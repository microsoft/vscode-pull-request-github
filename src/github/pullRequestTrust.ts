/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { PullRequestGitHelper } from './pullRequestGitHelper';
import type { PullRequestModel } from './pullRequestModel';
import type { Repository } from '../api/api';
import { GitErrorCodes } from '../api/api1';
import { throttle } from '../common/async';
import Logger from '../common/logger';
import { Protocol, ProtocolType } from '../common/protocol';
import { Schemes } from '../common/uri';
import { formatError } from '../common/utils';

function isRepository(repo: Protocol | undefined): boolean {
	if (!repo?.host || !repo.url || repo.type === ProtocolType.Local || repo.type === ProtocolType.OTHER) {
		return false;
	}
	const { path, query, fragment } = repo.url;
	// Trust must never resolve to a parent of the repository.
	return !query && !fragment && !path.includes('\\') && !path.includes('//')
		&& !path.split('/').some(part => part === '.' || part === '..')
		&& [repo.owner, repo.repositoryName].every(part => /^[\w.-]+$/.test(part) && part !== '.' && part !== '..');
}

function forkUri(head: Protocol): vscode.Uri {
	const server = head.normalizedHost;
	// Match vscode.dev on GitHub.com. Enterprise virtual URIs need a provider that may not be installed locally.
	return server === 'https://github.com'
		? vscode.Uri.from({ scheme: Schemes.VscodeVfs, authority: 'github', path: `/${head.nameWithOwner}` })
		: vscode.Uri.parse(`${server}/${head.nameWithOwner}`);
}

export async function confirmForkTrust(pr: PullRequestModel): Promise<boolean> {
	if (!pr.validatePullRequestModel()) {
		return false;
	}
	const head = pr.head.repositoryCloneUrl;
	if (!isRepository(head) || !isRepository(pr.base?.repositoryCloneUrl)) {
		vscode.window.showErrorMessage(vscode.l10n.t('Unable to identify the source or target repository for pull request #{0}.', pr.number));
		return false;
	}
	if (head.equals(pr.base.repositoryCloneUrl)) {
		return true;
	}
	return requestForkTrust(head, pr.number);
}

async function requestForkTrust(head: Protocol, number: number): Promise<boolean> {
	const source = `${head.normalizedHost}/${head.nameWithOwner}`;
	try {
		return await vscode.workspace.requestResourceTrust({
			uri: forkUri(head),
			message: vscode.l10n.t('Code from `{0}` may run in your workspace. Trusting this fork applies to all its branches and pull requests, not just pull request #{1}.', source, number),
		}) === true;
	} catch (error) {
		Logger.error(`Failed to request fork trust: ${formatError(error)}`, 'PullRequestTrust');
		vscode.window.showErrorMessage(vscode.l10n.t('Unable to verify trust for {0}: {1}', source, formatError(error)));
		return false;
	}
}

/** Background updates must never prompt to trust a fork. */
export async function isPullRequestTrusted(pr: PullRequestModel): Promise<boolean> {
	const head = pr.head?.repositoryCloneUrl;
	if (!head || !isRepository(head) || !isRepository(pr.base?.repositoryCloneUrl)) {
		return false;
	}
	return head.equals(pr.base.repositoryCloneUrl) || await readTrust(forkUri(head)) === true;
}

export function getForkTrustUri(pr: PullRequestModel): vscode.Uri | undefined {
	const head = pr.head?.repositoryCloneUrl;
	if (!head || !isRepository(head) || !isRepository(pr.base?.repositoryCloneUrl) || head.equals(pr.base.repositoryCloneUrl)) {
		return undefined;
	}
	return forkUri(head);
}

export async function isForkTrustRevoked(pr: PullRequestModel): Promise<boolean> {
	const uri = getForkTrustUri(pr);
	return !!uri && await readTrust(uri) === false;
}

async function readTrust(uri: vscode.Uri): Promise<boolean | undefined> {
	try {
		return await vscode.workspace.isResourceTrusted(uri);
	} catch (error) {
		Logger.error(`Failed to read fork trust: ${formatError(error)}`, 'PullRequestTrust');
		return undefined;
	}
}

export function watchForkTrust(pr: PullRequestModel, repository: Repository): vscode.Disposable | undefined {
	const head = pr.head?.repositoryCloneUrl;
	if (!head || !isRepository(head) || !isRepository(pr.base?.repositoryCloneUrl) || head.equals(pr.base.repositoryCloneUrl) || repository.rootUri.scheme === Schemes.VscodeVfs) {
		return;
	}

	const branch = repository.state.HEAD?.name;
	if (!branch) {
		return;
	}
	const uri = forkUri(head);
	let disposed = false;
	const stillOnBranch = () => branch === repository.state.HEAD?.name;
	const stillCheckedOut = () => !disposed && stillOnBranch();
	// Check on startup too: trust may have been revoked before the watcher was installed.
	// Untrusted states are handled every time they're observed, since an earlier recovery attempt may not have left the fork.
	const checkTrust = throttle(async () => {
		if (!stillCheckedOut()) {
			return;
		}
		const current = await readTrust(uri);
		if (current !== false || !stillCheckedOut()) {
			return;
		}
		try {
			if (await offerToRestoreTrust(head, pr.number)) {
				return;
			}

			const failure = await leaveUntrustedBranch(pr, repository, uri, stillCheckedOut);
			// Switching branches disposes this watcher, but the fork's remotes still need cleanup.
			await PullRequestGitHelper.removePullRequestRemotes(repository, head, async () => await readTrust(uri) === false);

			if (failure !== undefined && stillOnBranch() && await readTrust(uri) !== true) {
				await vscode.window.showErrorMessage(
					vscode.l10n.t('Unable to switch to the default branch. VS Code will close this workspace.'),
					{ modal: true, detail: failure },
				);
				if (await readTrust(uri) !== true && stillOnBranch()) {
					await vscode.commands.executeCommand('workbench.action.closeFolder');
				}
			}
		} catch (error) {
			Logger.error(`Failed to handle fork trust revocation: ${formatError(error)}`, 'PullRequestTrust');
			vscode.window.showErrorMessage(vscode.l10n.t('Unable to leave the untrusted fork. Close the workspace manually. {0}', formatError(error)));
		}
	});
	let listener: vscode.Disposable;
	try {
		listener = vscode.workspace.onDidChangeWorkspaceTrustedFolders(checkTrust);
	} catch (error) {
		Logger.error(`Failed to watch fork trust: ${formatError(error)}`, 'PullRequestTrust');
		vscode.window.showErrorMessage(vscode.l10n.t('Unable to monitor trust for {0}: {1}', head.nameWithOwner, formatError(error)));
		return;
	}
	void checkTrust();
	return new vscode.Disposable(() => {
		disposed = true;
		listener.dispose();
	});
}

async function offerToRestoreTrust(head: Protocol, number: number): Promise<boolean> {
	const switchBack = vscode.l10n.t('Switch to Default Branch');
	const trustAgain = vscode.l10n.t('Trust Fork Again');
	const choice = await vscode.window.showWarningMessage(
		vscode.l10n.t('Trust was revoked for {0} while pull request #{1} is checked out.', `${head.normalizedHost}/${head.nameWithOwner}`, number),
		{
			modal: true,
			detail: vscode.l10n.t('Automatic pulls have stopped. Unless you trust the fork again, VS Code will switch to the default branch, stashing local changes if necessary, and remove any remote added for this fork. If switching fails, the workspace will close.'),
		},
		switchBack, trustAgain,
	);
	return choice === trustAgain && requestForkTrust(head, number);
}

async function leaveUntrustedBranch(pr: PullRequestModel, repository: Repository, uri: vscode.Uri, stillCheckedOut: () => boolean): Promise<string | undefined> {
	if (!stillCheckedOut()) {
		return;
	}

	try {
		// The usual exit flow can use a configured base branch, prompt, or pull. Only use the actual default here.
		const { default_branch: target } = await pr.githubRepository.getMetadata();
		if (!stillCheckedOut()) {
			return;
		}
		if (!target || target === repository.state.HEAD?.name) {
			throw new Error(vscode.l10n.t('No separate default branch is available.'));
		}
		// Verify the branch exists so Git cannot interpret the name as a file to restore.
		await repository.getBranch(target);
		await switchToDefaultBranch(repository, target, pr.number, uri, stillCheckedOut);
	} catch (error) {
		if (stillCheckedOut()) {
			const message = formatError(error);
			Logger.error(`Failed to leave untrusted fork: ${message}`, 'PullRequestTrust');
			return message;
		}
	}
}

async function switchToDefaultBranch(repository: Repository, target: string, number: number, uri: vscode.Uri, stillCheckedOut: () => boolean): Promise<void> {
	// Trust can be restored in another window while Git is working. Only abort on an explicit true so read failures still leave the fork.
	if (await readTrust(uri) === true || !stillCheckedOut()) {
		return;
	}
	try {
		await repository.checkout(target);
	} catch (error) {
		const dirty = error?.gitErrorCode === GitErrorCodes.DirtyWorkTree
			|| error?.gitErrorCode === GitErrorCodes.LocalChangesOverwritten
			|| (typeof error?.stderr === 'string' && error.stderr.includes('untracked working tree files would be overwritten by checkout'));
		if (!dirty || !repository.createStash || !stillCheckedOut()) {
			throw error;
		}
		if (await readTrust(uri) === true || !stillCheckedOut()) {
			return;
		}
		const message = vscode.l10n.t('Local changes from pull request #{0} after fork trust was revoked', number);
		await repository.createStash({ message, includeUntracked: true });
		vscode.window.showInformationMessage(vscode.l10n.t('Your local changes were saved in Git stash: {0}', message));
		if (await readTrust(uri) === true || !stillCheckedOut()) {
			return;
		}
		await repository.checkout(target);
	}
	if (stillCheckedOut() && repository.state.HEAD?.name !== target) {
		throw new Error(vscode.l10n.t('Git did not switch to {0}.', target));
	}
}
