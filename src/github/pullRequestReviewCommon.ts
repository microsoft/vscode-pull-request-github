/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
'use strict';

import * as vscode from 'vscode';
import { addAttestationCommit } from './attestationCommit';
import { FolderRepositoryManager } from './folderRepositoryManager';
import { GithubItemStateEnum, IAccount, isITeam, ITeam, MergeMethod, MergeQueueEntry, PullRequestMergeability, reviewerId, ReviewState } from './interface';
import { BranchInfo } from './pullRequestGitHelper';
import { PullRequestModel } from './pullRequestModel';
import { ConvertToDraftReply, MergeStackArgs, OpenCheckDetailsArgs, PullRequest, ReadyForReviewReply, ReviewType, StackMergeResult, SubmitReviewReply } from './views';
import { openWithDefaultExternalOpener } from '../common/externalUri';
import Logger from '../common/logger';
import { DEFAULT_DELETION_METHOD, DELETE_BRANCH_AFTER_MERGE, PR_SETTINGS_NAMESPACE, SELECT_LOCAL_BRANCH, SELECT_REMOTE, SELECT_WORKTREE } from '../common/settingKeys';
import { CommitEvent, ReviewEvent, TimelineEvent } from '../common/timelineEvent';
import { Schemes } from '../common/uri';
import { formatError } from '../common/utils';
import { IRequestMessage } from '../common/webview';

/**
 * Context required by review utility functions
 */
export interface ReviewContext {
	item: PullRequestModel;
	folderRepositoryManager: FolderRepositoryManager;
	existingReviewers: ReviewState[];
	postMessage(message: any): Promise<void>;
	replyMessage(message: IRequestMessage<any>, response: any): void;
	throwError(message: IRequestMessage<any> | undefined, error: string): void;
	getTimeline(): Promise<TimelineEvent[] | undefined>;
}

/**
 * Utility functions for handling pull request reviews.
 * These are shared between PullRequestOverviewPanel and PullRequestViewProvider.
 */
export namespace PullRequestReviewCommon {
	export async function mergeStack(ctx: ReviewContext, message: IRequestMessage<MergeStackArgs>): Promise<void> {
		try {
			const { item, folderRepositoryManager } = ctx;
			const stack = await item.getStack();
			if (!stack) {
				throw new Error(vscode.l10n.t('This pull request is no longer part of a stack. Refresh and try again.'));
			}
			const status = await item.mergeStack(folderRepositoryManager.repository, stack, message.args.method, stack.mergeQueueMethod ? 'merge_queue' : 'direct_merge',
				message.args.upTo ?? item.number);
			const result: StackMergeResult = {
				status,
				state: status === 'merged' ? GithubItemStateEnum.Merged : undefined,
			};
			ctx.replyMessage(message, result);

			if (status === 'pending') {
				void vscode.window.showInformationMessage(vscode.l10n.t('The stack merge is still processing on GitHub. Refresh the pull request to check its status.'));
			} else if (status === 'enqueued') {
				void vscode.window.showInformationMessage(vscode.l10n.t('The pull request stack has been added to the merge queue.'));
			}
			if (status === 'merged' || status === 'enqueued') {
				void item.githubRepository.getPullRequest(item.number, 'mergeStack').then(refreshed => {
					if (!refreshed) {
						Logger.error(`Unable to refresh pull request #${item.number} after stack merge`, 'PullRequestReviewCommon');
					}
				}, error => Logger.error(`Unable to refresh stack merge: ${formatError(error)}`, 'PullRequestReviewCommon'));
			}
		} catch (error) {
			Logger.error(`Failed to merge pull request stack: ${formatError(error)}`, 'PullRequestReviewCommon');
			void vscode.window.showErrorMessage(vscode.l10n.t('Unable to merge pull request stack: {0}', formatError(error)));
			ctx.throwError(message, formatError(error));
		}
	}

	/**
	 * Find currently configured user's review status for the current PR
	 */
	export function getCurrentUserReviewState(reviewers: ReviewState[], currentUser: IAccount): string | undefined {
		const review = reviewers.find(r => reviewerId(r.reviewer) === currentUser.login);
		// There will always be a review. If not then the PR shouldn't have been or fetched/shown for the current user
		return review?.state;
	}

	function updateReviewers(existingReviewers: ReviewState[], review?: ReviewEvent): void {
		if (review && review.state) {
			const existingReviewer = existingReviewers.find(
				reviewer => review.user.login === reviewerId(reviewer.reviewer),
			);
			if (existingReviewer) {
				existingReviewer.state = review.state;
			} else {
				existingReviewers.push({
					reviewer: review.user,
					state: review.state,
				});
			}
		}
	}

	export async function doReviewCommand(
		ctx: ReviewContext,
		context: { body: string },
		reviewType: ReviewType,
		needsTimelineRefresh: boolean,
		action: (body: string) => Promise<ReviewEvent>,
		additionalEvents?: TimelineEvent[],
	): Promise<ReviewEvent | undefined> {
		const submittingMessage = {
			command: 'pr.submitting-review',
			lastReviewType: reviewType
		};
		ctx.postMessage(submittingMessage);
		try {
			const review = await action(context.body);
			updateReviewers(ctx.existingReviewers, review);
			const allEvents = needsTimelineRefresh ? await ctx.getTimeline() : [];
			const reviewMessage: SubmitReviewReply & { command: string } = {
				command: 'pr.append-review',
				reviewedEvent: review,
				events: allEvents,
				additionalEvents,
				reviewers: ctx.existingReviewers
			};
			await ctx.postMessage(reviewMessage);
			return review;
		} catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Submitting review failed. {0}', formatError(e)));
			ctx.throwError(undefined, `${formatError(e)}`);
			await ctx.postMessage({ command: 'pr.append-review' });
		}
	}

	/**
	 * Adds an attestation commit ahead of a review submitted through a webview
	 * context-menu command. Signing and pushing can take a while, so the webview
	 * is marked busy up front rather than only once the review itself is sent.
	 * If the attestation fails, the busy state is cleared and `undefined` is returned.
	 */
	export async function addAttestationForReviewCommand(
		ctx: ReviewContext,
		reviewType: ReviewType,
	): Promise<{ sha: string; event: CommitEvent } | undefined> {
		await ctx.postMessage({
			command: 'pr.submitting-review',
			lastReviewType: reviewType
		});
		const result = await addAttestationCommit(ctx.folderRepositoryManager, ctx.item);
		if (!result) {
			await ctx.postMessage({ command: 'pr.append-review' });
		}
		return result;
	}

	export async function doReviewMessage(
		ctx: ReviewContext,
		message: IRequestMessage<string>,
		needsTimelineRefresh: boolean,
		action: (body: string) => Promise<ReviewEvent>,
		additionalEvents?: TimelineEvent[],
	): Promise<ReviewEvent | undefined> {
		try {
			const review = await action(message.args);
			updateReviewers(ctx.existingReviewers, review);
			const allEvents = needsTimelineRefresh ? await ctx.getTimeline() : [];
			const reply: SubmitReviewReply = {
				reviewedEvent: review,
				events: allEvents,
				additionalEvents,
				reviewers: ctx.existingReviewers,
			};
			ctx.replyMessage(message, reply);
			return review;
		} catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Submitting review failed. {0}', formatError(e)));
			ctx.throwError(message, `${formatError(e)}`);
		}
	}

	export async function reRequestReview(ctx: ReviewContext, message: IRequestMessage<string>): Promise<void> {
		let targetReviewer: ReviewState | undefined;
		const userReviewers: IAccount[] = [];
		const teamReviewers: ITeam[] = [];

		for (const reviewer of ctx.existingReviewers) {
			let id = reviewer.reviewer.id;
			if (id && ((reviewer.state === 'REQUESTED') || (id === message.args))) {
				if (id === message.args) {
					targetReviewer = reviewer;
				}
			}
		}

		if (targetReviewer && isITeam(targetReviewer.reviewer)) {
			teamReviewers.push(targetReviewer.reviewer);
		} else if (targetReviewer && !isITeam(targetReviewer.reviewer)) {
			userReviewers.push(targetReviewer.reviewer);
		}

		try {
			await ctx.item.requestReview(userReviewers, teamReviewers, true);
		} catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Re-requesting review failed. {0}', formatError(e)));
			return ctx.throwError(message, formatError(e));
		}
		if (targetReviewer) {
			targetReviewer.state = 'REQUESTED';
		}
		ctx.replyMessage(message, {
			reviewers: ctx.existingReviewers,
		});
	}

	export async function checkoutDefaultBranch(ctx: ReviewContext, message: IRequestMessage<string>): Promise<void> {
		try {
			const prBranch = ctx.folderRepositoryManager.repository.state.HEAD?.name;
			await ctx.folderRepositoryManager.checkoutDefaultBranch(message.args, ctx.item);
			if (ctx.folderRepositoryManager.stashedOnCheckout) {
				try {
					Logger.appendLine('Popping stash after returning to default branch', 'PullRequestReviewCommon');
					await vscode.commands.executeCommand('git.stashPop', ctx.folderRepositoryManager.repository);
					ctx.folderRepositoryManager.stashedOnCheckout = false;
					Logger.appendLine('Stash popped successfully', 'PullRequestReviewCommon');
				} catch (popError) {
					Logger.error(`Failed to pop stash: ${formatError(popError)}`, 'PullRequestReviewCommon');
					void vscode.window.showWarningMessage(vscode.l10n.t('Failed to restore stashed changes: {0}', formatError(popError)));
				}
			}
			if (prBranch) {
				await ctx.folderRepositoryManager.cleanupAfterPullRequest(prBranch, ctx.item);
			}
		} finally {
			// Complete webview promise so that button becomes enabled again
			ctx.replyMessage(message, {});
		}
	}

	export async function enqueue(ctx: ReviewContext, message: IRequestMessage<void>): Promise<void> {
		let result: MergeQueueEntry | undefined;
		try {
			result = await ctx.item.enqueuePullRequest();
		} catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Adding the pull request to the merge queue failed. {0}', formatError(e)));
			return ctx.throwError(message, formatError(e));
		}

		const deleteBranchAfterMerge = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean>(DELETE_BRANCH_AFTER_MERGE, false);
		if (deleteBranchAfterMerge && result) {
			// For merge queues, only delete the local branch since the PR isn't merged yet
			try {
				await autoDeleteLocalBranchAfterEnqueue(ctx.folderRepositoryManager, ctx.item);
			} catch (e) {
				Logger.appendLine(`Auto-delete local branch after enqueue failed: ${formatError(e)}`, 'PullRequestReviewCommon');
				void vscode.window.showWarningMessage(vscode.l10n.t('Auto-deleting the local branch after enqueueing to the merge queue failed.'));
			}
		}

		ctx.replyMessage(message, { mergeQueueEntry: result });
	}

	export async function dequeue(ctx: ReviewContext, message: IRequestMessage<void>): Promise<void> {
		let isDequeued: boolean;
		try {
			isDequeued = await ctx.item.dequeuePullRequest();
		} catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Removing the pull request from the merge queue failed. {0}', formatError(e)));
			return ctx.throwError(message, formatError(e));
		}
		ctx.replyMessage(message, isDequeued);
	}

	/**
	 * Opens the details of a check in the browser. Checks without details of their own link to the pull request, which
	 * the extension's link opener would otherwise open in the overview that the check is shown in.
	 */
	export async function openCheckDetails(ctx: ReviewContext, message: IRequestMessage<OpenCheckDetailsArgs>): Promise<void> {
		try {
			const uri = vscode.Uri.parse(message.args.url, true);
			if (uri.scheme !== 'http' && uri.scheme !== 'https') {
				throw new Error(`Check details must be a web page, not ${uri.scheme}.`);
			}
			await openWithDefaultExternalOpener(uri);
			ctx.replyMessage(message, {});
		} catch (e) {
			Logger.error(`Opening check details failed: ${formatError(e)}`, 'PullRequestReviewCommon');
			ctx.throwError(message, formatError(e));
		}
	}

	export async function updateBranch(
		ctx: ReviewContext,
		message: IRequestMessage<string>,
		refreshAfterUpdate: () => Promise<void>,
		checkUpdateEnabled?: () => boolean
	): Promise<void> {
		// When there are conflicts and the PR is not checked out, we need local checkout to resolve them
		const hasConflicts = ctx.item.item.mergeable === PullRequestMergeability.Conflict;
		if (hasConflicts && checkUpdateEnabled && !checkUpdateEnabled()) {
			await vscode.window.showErrorMessage(vscode.l10n.t('The pull request branch must be checked out to resolve conflicts.'), { modal: true });
			return ctx.replyMessage(message, {});
		}

		// Working tree/index checks only apply when the PR is checked out
		if (ctx.item.isActive && (ctx.folderRepositoryManager.repository.state.workingTreeChanges.length > 0 || ctx.folderRepositoryManager.repository.state.indexChanges.length > 0)) {
			await vscode.window.showErrorMessage(vscode.l10n.t('The pull request branch cannot be updated when there are changed files in the working tree or index. Stash or commit all change and then try again.'), { modal: true });
			return ctx.replyMessage(message, {});
		}
		const mergeSucceeded = await ctx.folderRepositoryManager.tryMergeBaseIntoHead(ctx.item, true);
		// The mergability of the PR doesn't update immediately. Poll.
		let mergability = PullRequestMergeability.Unknown;
		let attemptsRemaining = 5;
		do {
			mergability = (await ctx.item.getMergeability()).mergeability;
			attemptsRemaining--;
			await new Promise(c => setTimeout(c, 1000));
		} while (attemptsRemaining > 0 && mergability === PullRequestMergeability.Unknown);

		const result: Partial<PullRequest> = {
			events: await ctx.getTimeline(),
			mergeable: mergability,
			canUpdateBranch: !mergeSucceeded,
		};
		await refreshAfterUpdate();

		ctx.replyMessage(message, result);
	}

	export async function setReadyForReview(ctx: ReviewContext, message: IRequestMessage<{}>): Promise<void> {
		try {
			const result = await ctx.item.setReadyForReview();
			ctx.replyMessage(message, result);
		} catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Unable to set pull request ready for review. {0}', formatError(e)));
			ctx.throwError(message, '');
		}
	}

	export async function setReadyForReviewAndMerge(ctx: ReviewContext, message: IRequestMessage<{ mergeMethod: MergeMethod }>): Promise<void> {
		try {
			const readyResult = await ctx.item.setReadyForReview();

			try {
				await ctx.item.approve(ctx.folderRepositoryManager.repository, '');
			} catch (e) {
				vscode.window.showErrorMessage(`Pull request marked as ready for review, but failed to approve. ${formatError(e)}`);
				ctx.replyMessage(message, readyResult);
				return;
			}

			try {
				await ctx.item.enableAutoMerge(message.args.mergeMethod);
			} catch (e) {
				vscode.window.showErrorMessage(`Pull request marked as ready and approved, but failed to enable auto-merge. ${formatError(e)}`);
				ctx.replyMessage(message, readyResult);
				return;
			}

			ctx.replyMessage(message, readyResult);
		} catch (e) {
			vscode.window.showErrorMessage(`Unable to mark pull request as ready for review. ${formatError(e)}`);
			ctx.throwError(message, '');
		}
	}

	export async function setConvertToDraft(ctx: ReviewContext, _message: IRequestMessage<{}>): Promise<void> {
		try {
			const result: ConvertToDraftReply = await ctx.item.convertToDraft();
			ctx.replyMessage(_message, result);
		} catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Unable to convert pull request to draft. {0}', formatError(e)));
			ctx.throwError(_message, '');
		}
	}

	export async function readyForReviewCommand(ctx: ReviewContext): Promise<void> {
		ctx.postMessage({
			command: 'pr.readying-for-review'
		});
		try {
			const result = await ctx.item.setReadyForReview();

			const readiedResult: ReadyForReviewReply = {
				isDraft: result.isDraft
			};
			await ctx.postMessage({
				command: 'pr.readied-for-review',
				result: readiedResult
			});
		} catch (e) {
			vscode.window.showErrorMessage(`Unable to set pull request ready for review. ${formatError(e)}`);
			ctx.throwError(undefined, e.message);
		}
	}

	export async function readyForReviewAndMergeCommand(ctx: ReviewContext, context: { mergeMethod: MergeMethod }): Promise<void> {
		ctx.postMessage({
			command: 'pr.readying-for-review'
		});
		try {
			const [readyResult, approveResult] = await Promise.all([ctx.item.setReadyForReview(), ctx.item.approve(ctx.folderRepositoryManager.repository)]);
			await ctx.item.enableAutoMerge(context.mergeMethod);
			updateReviewers(ctx.existingReviewers, approveResult);

			const readiedResult: ReadyForReviewReply = {
				isDraft: readyResult.isDraft,
				autoMerge: true,
				reviewEvent: approveResult,
				reviewers: ctx.existingReviewers
			};
			await ctx.postMessage({
				command: 'pr.readied-for-review',
				result: readiedResult
			});
		} catch (e) {
			vscode.window.showErrorMessage(`Unable to set pull request ready for review. ${formatError(e)}`);
			ctx.throwError(undefined, e.message);
		}
	}

	interface SelectedAction {
		type: 'remoteHead' | 'local' | 'remote' | 'suspend' | 'worktree'
		/** Path to the worktree directory to remove. Only used when type is 'worktree'. */
		worktreePath?: string;
	};

	function isWorktreeInWorkspace(worktreePath: vscode.Uri): boolean {
		const worktreeFsPath = worktreePath.fsPath;
		return !!vscode.workspace.workspaceFolders?.some(folder => {
			const folderPath = folder.uri.fsPath;
			return folderPath === worktreeFsPath ||
				(process.platform === 'win32' && folderPath.toLowerCase() === worktreeFsPath.toLowerCase());
		});
	}

	function isBranchNotFoundError(error: unknown): boolean {
		const stderr = error && typeof error === 'object' ? Reflect.get(error, 'stderr') : undefined;
		return typeof stderr === 'string' && stderr.includes('not found');
	}

	export async function deleteBranch(folderRepositoryManager: FolderRepositoryManager, item: PullRequestModel, remoteBranchDeletedOnMerge = false): Promise<{ isReply: boolean, message: any }> {
		const branchInfo = await folderRepositoryManager.getBranchNameForPullRequest(item);
		const actions: (vscode.QuickPickItem & SelectedAction)[] = [];
		const defaultBranch = await folderRepositoryManager.getPullRequestRepositoryDefaultBranch(item);

		if (item.isResolved()) {
			const branchHeadRef = item.head.ref;
			const headRepo = folderRepositoryManager.findRepo(repo => repo.remote.owner === item.head.owner && repo.remote.repositoryName === item.remote.repositoryName);

			const isDefaultBranch = defaultBranch === item.head.ref;
			if (!isDefaultBranch && !item.isRemoteHeadDeleted && !remoteBranchDeletedOnMerge) {
				const remoteBranch = headRepo ? `${headRepo.remote.remoteName}/${branchHeadRef}` : branchHeadRef;
				actions.push({
					label: vscode.l10n.t('Delete remote branch {0}', remoteBranch),
					description: `${item.remote.normalizedHost}/${item.head.repositoryCloneUrl.owner}/${item.head.repositoryCloneUrl.repositoryName}`,
					type: 'remoteHead',
					picked: true,
				});
			}
		}

		if (branchInfo) {
			const preferredLocalBranchDeletionMethod = vscode.workspace
				.getConfiguration(PR_SETTINGS_NAMESPACE)
				.get<boolean>(`${DEFAULT_DELETION_METHOD}.${SELECT_LOCAL_BRANCH}`);
			actions.push({
				label: vscode.l10n.t('Delete local branch {0}', branchInfo.branch),
				type: 'local',
				picked: !!preferredLocalBranchDeletionMethod,
			});

			const preferredRemoteDeletionMethod = vscode.workspace
				.getConfiguration(PR_SETTINGS_NAMESPACE)
				.get<boolean>(`${DEFAULT_DELETION_METHOD}.${SELECT_REMOTE}`);

			if (branchInfo.remote && branchInfo.createdForPullRequest && !branchInfo.remoteInUse) {
				actions.push({
					label: vscode.l10n.t('Delete remote {0}, which is no longer used by any other branch', branchInfo.remote),
					type: 'remote',
					picked: !!preferredRemoteDeletionMethod,
				});
			}

			const worktreePath = folderRepositoryManager.getWorktreeForBranch(branchInfo.branch);
			if (worktreePath && !isWorktreeInWorkspace(worktreePath)) {
				const preferredWorktreeDeletion = vscode.workspace
					.getConfiguration(PR_SETTINGS_NAMESPACE)
					.get<boolean>(`${DEFAULT_DELETION_METHOD}.${SELECT_WORKTREE}`);
				actions.push({
					label: vscode.l10n.t('Remove worktree {0}', worktreePath.fsPath),
					type: 'worktree',
					worktreePath: worktreePath.fsPath,
					picked: !!preferredWorktreeDeletion,
				});
			}
		}

		if (vscode.env.remoteName === 'codespaces') {
			actions.push({
				label: vscode.l10n.t('Suspend Codespace'),
				type: 'suspend'
			});
		}

		if (!actions.length) {
			if (!remoteBranchDeletedOnMerge) {
				vscode.window.showWarningMessage(
					vscode.l10n.t('There is no longer an upstream or local branch for Pull Request #{0}', item.number),
				);
			}
			return {
				isReply: true,
				message: {
					cancelled: true
				}
			};
		}

		const selectedActions = await vscode.window.showQuickPick(actions, {
			canPickMany: true,
			ignoreFocusOut: true,
		});

		if (selectedActions) {
			const deletedBranchTypes: string[] = await performBranchDeletion(folderRepositoryManager, item, defaultBranch, branchInfo!, selectedActions);

			return {
				isReply: false,
				message: {
					command: 'pr.deleteBranch',
					branchTypes: deletedBranchTypes
				}
			};
		} else {
			return {
				isReply: true,
				message: {
					cancelled: true
				}
			};
		}
	}

	export async function handleBranchDeletionAfterMerge(folderRepositoryManager: FolderRepositoryManager, item: PullRequestModel): Promise<{ command: string, branchTypes: string[] } | undefined> {
		try {
			const deleteBranchAfterMerge = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean>(DELETE_BRANCH_AFTER_MERGE, false);
			if (deleteBranchAfterMerge) {
				await autoDeleteBranchesAfterMerge(folderRepositoryManager, item);
			} else if ((await item.githubRepository.getMetadata()).delete_branch_on_merge) {
				const remoteBranchDeletedOnMerge = item.head?.repositoryCloneUrl.equals(item.base.repositoryCloneUrl) ?? false;
				const result = await deleteBranch(folderRepositoryManager, item, remoteBranchDeletedOnMerge);
				return result.isReply ? undefined : result.message;
			}
		} catch (e) {
			Logger.error(`Branch cleanup after merge failed: ${formatError(e)}`, 'PullRequestReviewCommon');
		}
	}

	async function performBranchDeletion(folderRepositoryManager: FolderRepositoryManager, item: PullRequestModel, defaultBranch: string, branchInfo: BranchInfo, selectedActions: SelectedAction[]): Promise<string[]> {
		const isBranchActive = item.equals(folderRepositoryManager.activePullRequest) || (folderRepositoryManager.repository.state.HEAD?.name && folderRepositoryManager.repository.state.HEAD.name === branchInfo?.branch);
		const deletedBranchTypes: string[] = [];

		// Remove worktree first, before deleting the branch, since a branch checked out
		// in a worktree cannot be deleted.
		const worktreeAction = selectedActions.find(a => a.type === 'worktree');
		if (worktreeAction?.worktreePath) {
			await folderRepositoryManager.removeWorktree(worktreeAction.worktreePath);
			deletedBranchTypes.push(worktreeAction.type);
		}

		const remainingActions = selectedActions.filter(a => a.type !== 'worktree');
		const promises = remainingActions.map(async action => {
			switch (action.type) {
				case 'remoteHead':
					await folderRepositoryManager.deleteBranch(item);
					deletedBranchTypes.push(action.type);
					await folderRepositoryManager.repository.fetch({ prune: true });
					// If we're in a remote repository, then we should checkout the default branch.
					if (folderRepositoryManager.repository.rootUri.scheme === Schemes.VscodeVfs) {
						await folderRepositoryManager.repository.checkout(defaultBranch);
					}
					return;
				case 'local':
					if (isBranchActive) {
						if (folderRepositoryManager.repository.state.workingTreeChanges.length) {
							const yes = vscode.l10n.t('Yes');
							const response = await vscode.window.showWarningMessage(
								vscode.l10n.t('Your local changes will be lost, do you want to continue?'),
								{ modal: true },
								yes,
							);
							if (response === yes) {
								await vscode.commands.executeCommand('git.cleanAll');
							} else {
								return;
							}
						}
						await folderRepositoryManager.checkoutDefaultBranch(defaultBranch, item);
					}
					try {
						await folderRepositoryManager.repository.deleteBranch(branchInfo!.branch, true);
					} catch (error) {
						if (!isBranchNotFoundError(error)) {
							throw error;
						}
						Logger.debug(`Local branch ${branchInfo!.branch} no longer exists.`, 'PullRequestReviewCommon');
					}
					return deletedBranchTypes.push(action.type);
				case 'remote':
					deletedBranchTypes.push(action.type);
					return folderRepositoryManager.repository.removeRemote(branchInfo!.remote!);
				case 'suspend':
					deletedBranchTypes.push(action.type);
					return vscode.commands.executeCommand('github.codespaces.disconnectSuspend');
			}
		});

		await Promise.all(promises);
		return deletedBranchTypes;
	}

	/**
	 * Automatically delete the local branch after adding to a merge queue.
	 * Only deletes the local branch since the PR isn't merged yet.
	 */
	export async function autoDeleteLocalBranchAfterEnqueue(folderRepositoryManager: FolderRepositoryManager, item: PullRequestModel): Promise<void> {
		const branchInfo = await folderRepositoryManager.getBranchNameForPullRequest(item);
		const defaultBranch = await folderRepositoryManager.getPullRequestRepositoryDefaultBranch(item);

		// Get user preference for local branch deletion
		const deleteLocalBranch = vscode.workspace
			.getConfiguration(PR_SETTINGS_NAMESPACE)
			.get<boolean>(`${DEFAULT_DELETION_METHOD}.${SELECT_LOCAL_BRANCH}`, true);

		if (!branchInfo || !deleteLocalBranch) {
			return;
		}

		const selectedActions: SelectedAction[] = [{ type: 'local' }];

		// Execute deletion
		const deletedBranchTypes = await performBranchDeletion(folderRepositoryManager, item, defaultBranch, branchInfo, selectedActions);

		// Show notification
		if (deletedBranchTypes.includes('local')) {
			const branchName = branchInfo.branch || item.head?.ref;
			if (branchName) {
				vscode.window.showInformationMessage(
					vscode.l10n.t('Deleted local branch {0}.', branchName)
				);
			}
		}
	}

	/**
	 * Automatically delete branches after merge based on user preferences.
	 * This function does not show any prompts - it uses the default deletion method preferences.
	 */
	export async function autoDeleteBranchesAfterMerge(folderRepositoryManager: FolderRepositoryManager, item: PullRequestModel): Promise<void> {
		const branchInfo = await folderRepositoryManager.getBranchNameForPullRequest(item);
		const defaultBranch = await folderRepositoryManager.getPullRequestRepositoryDefaultBranch(item);

		// Get user preferences for automatic deletion
		const deleteLocalBranch = vscode.workspace
			.getConfiguration(PR_SETTINGS_NAMESPACE)
			.get<boolean>(`${DEFAULT_DELETION_METHOD}.${SELECT_LOCAL_BRANCH}`, true);

		const deleteRemote = vscode.workspace
			.getConfiguration(PR_SETTINGS_NAMESPACE)
			.get<boolean>(`${DEFAULT_DELETION_METHOD}.${SELECT_REMOTE}`, true);

		const selectedActions: SelectedAction[] = [];

		// Delete remote head branch if it's not the default branch
		if (item.isResolved()) {
			const isDefaultBranch = defaultBranch === item.head.ref;
			if (!isDefaultBranch && !item.isRemoteHeadDeleted) {
				selectedActions.push({ type: 'remoteHead' });
			}
		}

		// Delete local branch if preference is set
		if (branchInfo && deleteLocalBranch) {
			selectedActions.push({ type: 'local' });
		}

		// Delete remote if it's no longer used and preference is set
		if (branchInfo && branchInfo.remote && branchInfo.createdForPullRequest && !branchInfo.remoteInUse && deleteRemote) {
			selectedActions.push({ type: 'remote' });
		}

		// Remove worktree if preference is set
		const deleteWorktree = vscode.workspace
			.getConfiguration(PR_SETTINGS_NAMESPACE)
			.get<boolean>(`${DEFAULT_DELETION_METHOD}.${SELECT_WORKTREE}`, false);
		if (branchInfo && deleteWorktree) {
			const worktreePath = folderRepositoryManager.getWorktreeForBranch(branchInfo.branch);
			if (worktreePath && !isWorktreeInWorkspace(worktreePath)) {
				selectedActions.push({ type: 'worktree', worktreePath: worktreePath.fsPath });
			}
		}

		// Execute all deletions in parallel
		const deletedBranchTypes = await performBranchDeletion(folderRepositoryManager, item, defaultBranch, branchInfo!, selectedActions);

		// Show notification to the user about what was deleted
		if (deletedBranchTypes.length > 0) {
			const wasLocalDeleted = deletedBranchTypes.includes('local');
			const wasRemoteDeleted = deletedBranchTypes.includes('remoteHead') || deletedBranchTypes.includes('remote');
			const branchName = branchInfo?.branch || item.head?.ref;

			// Only show notification if we have a branch name
			if (branchName) {
				if (wasLocalDeleted && wasRemoteDeleted) {
					vscode.window.showInformationMessage(
						vscode.l10n.t('Deleted local and remote branches for {0}.', branchName)
					);
				} else if (wasLocalDeleted) {
					vscode.window.showInformationMessage(
						vscode.l10n.t('Deleted local branch {0}.', branchName)
					);
				} else {
					vscode.window.showInformationMessage(
						vscode.l10n.t('Deleted remote branch {0}.', branchName)
					);
				}
			}
		}
	}
}
