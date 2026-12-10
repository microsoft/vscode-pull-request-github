/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { byRemoteName, FolderRepositoryManager } from './folderRepositoryManager';
import { GitHubRepository } from './githubRepository';
import type { BaseBranchMetadata } from './pullRequestGitHelper';
import type { Branch, UpstreamRef } from '../api/api';
import { GitHubServerType } from '../common/authentication';
import Logger from '../common/logger';
import { Protocol } from '../common/protocol';
import { GitHubRemote, Remote } from '../common/remote';
import { CREATE_BASE_BRANCH, PR_SETTINGS_NAMESPACE, PUSH_BRANCH } from '../common/settingKeys';
import { compareIgnoreCase, formatError } from '../common/utils';

const ID = 'PushHelpers';

/** Whether `remote` is on the GitHub server of `githubRemote`. */
export function isOnSameServer(remote: Remote, githubRemote: GitHubRemote): boolean {
	const serverUri = githubRemote.githubServerType === GitHubServerType.GitHubDotCom ? 'https://github.com' : githubRemote.normalizedHost;
	return remote.matchesServerUri(vscode.Uri.parse(serverUri));
}

/**
 * Finds the branch that a branch was created from, which is the base of its pull request unless the `createDefaultBaseBranch`
 * setting asks for the default branch of the repository. In `auto` mode, branches of forks use the default branch.
 * @param compareOwner The owner of the repository that the pull request is created from.
 * @param compareRepositoryName The name of the repository that the pull request is created from.
 * @returns The branch and its repository, or undefined if the default branch should be used or the branch it was created from is unknown.
 */
export async function detectCreatedFromBase(folderManager: FolderRepositoryManager, branchName: string | undefined, compareOwner: string, compareRepositoryName: string): Promise<BaseBranchMetadata | undefined> {
	const settingValue = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<'repositoryDefault' | 'createdFromBranch' | 'auto'>(CREATE_BASE_BRANCH);
	if (!branchName || settingValue === 'repositoryDefault') {
		return undefined;
	}
	const githubRepo = folderManager.findRepo(repo => compareIgnoreCase(repo.remote.owner, compareOwner) === 0 && compareIgnoreCase(repo.remote.repositoryName, compareRepositoryName) === 0);
	if (settingValue === 'auto' && (await githubRepo?.getMetadata())?.fork) {
		return undefined;
	}

	try {
		const baseFromProvider = await folderManager.repository.getBranchBase(branchName);
		if (baseFromProvider?.name) {
			const repo = folderManager.findRepo(repo => repo.remote.remoteName === baseFromProvider.remote);
			if (repo) {
				return {
					// A branch created from `<remote>/HEAD` is based on the branch that the remote's HEAD points to, which is the default branch.
					branch: baseFromProvider.name === 'HEAD' ? await repo.getDefaultBranch() : baseFromProvider.name,
					owner: repo.remote.owner,
					repositoryName: repo.remote.repositoryName
				};
			}
		}
	} catch (e) {
		// Not all providers will support `getBranchBase`
	}
	return undefined;
}

/**
 * Publishes a branch that has no remote branch yet to the Git remote that pushes to `owner/repositoryName`. Without
 * permission to push to that repository, the user is offered to fork it, and the branch is published to the fork instead.
 * @returns The remote that the branch was published to and its repository, or undefined if there is no Git remote that
 * pushes to the repository or the branch wasn't published.
 */
export async function pushUpstream(folderManager: FolderRepositoryManager, owner: string, repositoryName: string, branchName: string): Promise<{ compareUpstream: GitHubRemote, repo: GitHubRepository | undefined } | undefined> {
	let createdPushRemote: GitHubRemote | undefined;
	const pushRemote = folderManager.repository.state.remotes.find(localRemote => {
		if (!localRemote.pushUrl) {
			return false;
		}
		const testRemote = new GitHubRemote(localRemote.name, localRemote.pushUrl, new Protocol(localRemote.pushUrl), GitHubServerType.GitHubDotCom);
		if ((testRemote.owner.toLowerCase() === owner.toLowerCase()) && (testRemote.repositoryName.toLowerCase() === repositoryName.toLowerCase())) {
			createdPushRemote = testRemote;
			return true;
		}
		return false;
	});

	if (pushRemote && createdPushRemote) {
		Logger.appendLine(`Found push remote ${pushRemote.name} for ${owner}/${repositoryName} and branch ${branchName}`, ID);
		const actualPushRemote = await folderManager.publishBranch(createdPushRemote, branchName);
		if (!actualPushRemote) {
			return undefined;
		}
		return { compareUpstream: actualPushRemote, repo: folderManager.findRepo(byRemoteName(actualPushRemote.remoteName)) };
	}
}

/**
 * Pushes the commits of a branch to the remote it tracks. Without permission to push to that remote,
 * the user is offered to fork the repository, and the commits are pushed to the fork instead.
 * @returns The repository that the commits were pushed to when it isn't the one the branch tracks, such as a fork,
 * or undefined if the commits weren't pushed.
 */
export async function pushCommits(folderManager: FolderRepositoryManager, remoteName: string, branchName: string): Promise<{ headRemote?: GitHubRemote } | undefined> {
	const trackedRemote = folderManager.findRepo(byRemoteName(remoteName))?.remote;
	const pushRemote = trackedRemote ? await folderManager.getPushRemote(trackedRemote) : undefined;
	if (!trackedRemote || !pushRemote) {
		await folderManager.repository.push(remoteName, branchName);
		return {};
	}

	const pushedTo = await folderManager.publishBranch(pushRemote, branchName);
	if (!pushedTo) {
		return undefined;
	}
	const isTrackedRepository = (compareIgnoreCase(pushedTo.owner, trackedRemote.owner) === 0) && (compareIgnoreCase(pushedTo.repositoryName, trackedRemote.repositoryName) === 0);
	return { headRemote: isTrackedRepository ? undefined : pushedTo };
}

/**
 * The ahead count of a branch is relative to its upstream, but the branch is pushed to the remote branch with the same name.
 * When the upstream is a different branch (ex. the branch was created with `git switch -c feature origin/main`),
 * the unpushed commits are the ones that aren't on the remote branch with the same name.
 */
export async function getUnpushedCommitCount(folderManager: FolderRepositoryManager, branchName: string, branch: Branch, upstream: UpstreamRef): Promise<number> {
	if (upstream.name === branchName) {
		return branch.ahead ?? 0;
	}
	const repository = folderManager.repository;
	const remoteBranchRef = `refs/remotes/${upstream.remote}/${branchName}`;
	try {
		await repository.fetch(upstream.remote, branchName);
		const remoteBranch = await repository.getBranch(remoteBranchRef);
		if (remoteBranch.commit === branch.commit) {
			return 0;
		}
		return (await repository.log({ range: `${remoteBranchRef}..refs/heads/${branchName}` })).length;
	} catch (e) {
		// The branch hasn't been pushed yet, so all the commits that are ahead of the upstream are unpushed.
		Logger.debug(`Unable to compare ${branchName} with ${remoteBranchRef}: ${formatError(e)}`, ID);
		return branch.ahead ?? 0;
	}
}

/**
 * Asks whether to push the unpushed commits of a branch before creating a pull request.
 * @returns 'push' to push them, 'continue' to create the pull request without pushing them, or undefined if the user cancelled.
 */
export async function promptToPushCommits(commitCount: number, branchName: string): Promise<'push' | 'continue' | undefined> {
	const pushCommits = vscode.l10n.t('Push Commits');
	const continueWithoutPushing = vscode.l10n.t('Continue Without Pushing');
	const messageResult = await vscode.window.showInformationMessage(
		vscode.l10n.t({
			message: 'You have {0} unpushed commit(s) on \'{1}\'.\n\nDo you want to push them before creating the pull request?',
			comment: ['{0} is the number of commits, {1} is the branch name'],
			args: [commitCount, branchName]
		}),
		{ modal: true },
		pushCommits,
		continueWithoutPushing
	);
	if (messageResult === pushCommits) {
		return 'push';
	}
	if (messageResult === continueWithoutPushing) {
		return 'continue';
	}
	// The user cancelled (clicked X or pressed Escape).
	return undefined;
}

/**
 * Asks whether to publish a branch that has no remote branch on `owner/repositoryName` before creating a pull request,
 * unless the push branch setting says to always publish it. Choosing to always publish updates that setting.
 * @returns Whether to publish the branch.
 */
export async function promptToPublishBranch(owner: string, repositoryName: string, branchName: string): Promise<boolean> {
	const alwaysPublish = vscode.l10n.t('Always Publish Branch');
	const publish = vscode.l10n.t('Publish Branch');
	const pushBranchSetting =
		vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get(PUSH_BRANCH) === 'always';
	const messageResult = !pushBranchSetting ? await vscode.window.showInformationMessage(
		vscode.l10n.t('There is no remote branch on {0}/{1} for \'{2}\'.\n\nDo you want to publish it and then create the pull request?', owner, repositoryName, branchName),
		{ modal: true },
		publish,
		alwaysPublish)
		: publish;
	if (messageResult === alwaysPublish) {
		await vscode.workspace
			.getConfiguration(PR_SETTINGS_NAMESPACE)
			.update(PUSH_BRANCH, 'always', vscode.ConfigurationTarget.Global);
	}
	return (messageResult === alwaysPublish) || (messageResult === publish);
}
