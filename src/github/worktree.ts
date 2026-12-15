/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as path from 'path';
import * as vscode from 'vscode';
import { PullRequestGitHelper } from './pullRequestGitHelper';
import { PullRequestModel } from './pullRequestModel';
import { confirmForkTrust, isForkTrustRevoked, isPullRequestTrusted } from './pullRequestTrust';
import { Repository } from '../api/api';
import { commands } from '../common/executeCommands';
import Logger from '../common/logger';
import { ITelemetry } from '../common/telemetry';

const logId = 'Worktree';

function getErrorMessages(e: unknown): { summary: string; details: string } {
	const stderr = e && typeof e === 'object' ? Reflect.get(e, 'stderr') : undefined;
	const details = typeof stderr === 'string' ? stderr.trim() : '';
	if (!details) {
		const message = e instanceof Error ? e.message : String(e);
		return { summary: message, details: message };
	}

	// Git also writes progress such as "Preparing worktree (new branch '...')" to stderr, so only summarize the error lines.
	const errorLines = details.split(/\r?\n/).map(line => line.trim()).filter(line => /^(?:fatal|error):/.test(line));
	return { summary: errorLines.length ? errorLines.join(' ') : details, details };
}

/**
 * Checks out a pull request in a new git worktree.
 * @param telemetry Telemetry instance for tracking usage
 * @param repository The repository to create the worktree from
 * @param pullRequestModel The pull request to checkout
 */
export async function checkoutPRInWorktree(
	telemetry: ITelemetry,
	repository: Repository,
	pullRequestModel: PullRequestModel,
): Promise<void> {
	if (!await confirmForkTrust(pullRequestModel) || !pullRequestModel.head) {
		return;
	}
	const prHead = pullRequestModel.head;
	const isFork = !prHead.repositoryCloneUrl.equals(pullRequestModel.base.repositoryCloneUrl);

	/* __GDPR__
		"pr.checkoutInWorktree" : {}
	*/
	telemetry.sendTelemetryEvent('pr.checkoutInWorktree');

	// Prepare for operations
	const repoRootPath = repository.rootUri.fsPath;
	const parentDir = path.dirname(repoRootPath);
	const repoFolderName = path.basename(repoRootPath);
	const defaultWorktreePath = path.join(parentDir, `${repoFolderName}.worktrees`, `pr-${pullRequestModel.number}`);

	// Ask user for worktree location first (not in progress)
	const worktreeUri = await vscode.window.showSaveDialog({
		defaultUri: vscode.Uri.file(defaultWorktreePath),
		title: vscode.l10n.t('Select Worktree Location'),
		saveLabel: vscode.l10n.t('Create Worktree'),
	});

	if (!worktreeUri) {
		return; // User cancelled
	}

	const worktreePath = worktreeUri.fsPath;
	let worktreeCreated = false;

	// Trust can be revoked in another window while dialogs or Git operations run.
	const abortIfUntrusted = async (): Promise<boolean> => {
		if (await isPullRequestTrusted(pullRequestModel)) {
			return false;
		}
		if (!worktreeCreated) {
			if (isFork) {
				await PullRequestGitHelper.removePullRequestRemotes(
					repository,
					prHead.repositoryCloneUrl,
					() => isForkTrustRevoked(pullRequestModel),
				);
			}
			const reason = vscode.l10n.t('Pull request #{0} is no longer trusted.', pullRequestModel.number);
			Logger.error(`Failed to create worktree: ${reason}`, logId);
			vscode.window.showErrorMessage(vscode.l10n.t('Failed to create worktree: {0}', reason));
			return true;
		}

		let removed = false;
		if (repository.deleteWorktree) {
			try {
				await repository.deleteWorktree(worktreePath, { force: true });
				removed = true;
			} catch (error) {
				Logger.error(`Failed to remove untrusted worktree ${worktreePath}: ${getErrorMessages(error).details}`, logId);
			}
		} else {
			Logger.error(`Failed to remove untrusted worktree ${worktreePath}: Git worktree deletion API is not available.`, logId);
		}
		if (isFork) {
			await PullRequestGitHelper.removePullRequestRemotes(
				repository,
				prHead.repositoryCloneUrl,
				() => isForkTrustRevoked(pullRequestModel),
			);
		}
		const message = removed
			? vscode.l10n.t('Pull request #{0} is no longer trusted. The worktree was removed.', pullRequestModel.number)
			: vscode.l10n.t('Pull request #{0} is no longer trusted. Remove the worktree at {1} manually.', pullRequestModel.number, worktreePath);
		Logger.error(message, logId);
		vscode.window.showErrorMessage(message);
		return true;
	};

	if (await abortIfUntrusted()) {
		return;
	}

	try {
		// Check if the createWorktree API is available
		if (!repository.createWorktree) {
			throw new Error(vscode.l10n.t('Git worktree API is not available. Please update VS Code to the latest version.'));
		}

		// Start progress for fetch and worktree creation
		const created = await vscode.window.withProgress(
			{
				location: vscode.ProgressLocation.Notification,
				title: vscode.l10n.t('Creating worktree for Pull Request #{0}...', pullRequestModel.number),
			},
			async () => {
				const remoteName = isFork
					? await PullRequestGitHelper.createRemote(repository, pullRequestModel.remote, prHead.repositoryCloneUrl)
					: pullRequestModel.remote.remoteName;
				const trackedBranchName = `${remoteName}/${prHead.ref}`;

				// Fetch into the remote-tracking ref explicitly: a plain `git fetch <remote> <ref>` only updates it when the
				// remote's configured refspec covers the branch, which isn't the case for e.g. single-branch or shallow clones
				await repository.fetch({ remote: remoteName, ref: `+refs/heads/${prHead.ref}:refs/remotes/${trackedBranchName}` });

				// Fork PRs always get a new unique branch name, so only same-repository PRs can reuse a local branch
				let branchExists = false;
				if (!isFork) {
					try {
						await repository.getBranch(prHead.ref);
						branchExists = true;
					} catch {
						// Branch doesn't exist locally, we'll create it
					}
				}

				// Like a regular checkout, a new branch for a same-repository PR keeps the PR's branch name unless the
				// checkout branch name template is configured
				const branchName = branchExists || (!isFork && !PullRequestGitHelper.isCheckoutBranchTitleConfigured(repository))
					? prHead.ref
					: await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequestModel);

				if (await abortIfUntrusted()) {
					return false;
				}
				// Use the git extension's createWorktree API
				// If branch already exists, don't specify the branch parameter to avoid "branch already exists" error
				if (branchExists) {
					await repository.createWorktree!({
						path: worktreePath,
						commitish: branchName
					});
				} else {
					await repository.createWorktree!({
						path: worktreePath,
						commitish: trackedBranchName,
						branch: branchName
					});
				}
				worktreeCreated = true;

				// Branch config is shared by all worktrees, so this links the worktree's branch to the PR
				await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequestModel, branchName);
				if (await abortIfUntrusted()) {
					return false;
				}
				return true;
			}
		);

		if (!created) {
			return;
		}

		// Ask user how they want to open the worktree (modal dialog)
		const openInNewWindow = vscode.l10n.t('New Window');
		const openInCurrentWindow = vscode.l10n.t('Current Window');
		const result = await vscode.window.showInformationMessage(
			vscode.l10n.t('Worktree created for Pull Request #{0}. How would you like to open it?', pullRequestModel.number),
			{ modal: true },
			openInNewWindow,
			openInCurrentWindow
		);

		if (await abortIfUntrusted()) {
			return;
		}
		if (result === openInNewWindow) {
			await commands.openFolder(worktreeUri, { forceNewWindow: true });
		} else if (result === openInCurrentWindow) {
			await commands.openFolder(worktreeUri, { forceNewWindow: false });
		}
	} catch (e) {
		const { summary, details } = getErrorMessages(e);
		Logger.error(`Failed to create worktree: ${details}`, logId);
		vscode.window.showErrorMessage(vscode.l10n.t('Failed to create worktree: {0}', summary));
	}
}
