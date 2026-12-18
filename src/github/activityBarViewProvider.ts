/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { openItemOnGitHub } from '../commands';
import { addAttestationCommit, isAttestationCommitsEnabled } from './attestationCommit';
import { deferAutoStashRestore } from './autoStash';
import { FolderRepositoryManager } from './folderRepositoryManager';
import { GithubItemStateEnum, IAccount, MergeMethod, PullRequestStack, ReviewEventEnum, ReviewState } from './interface';
import { isCopilotOnMyBehalf, PullRequestModel } from './pullRequestModel';
import { getDefaultMergeMethod } from './pullRequestOverview';
import { PullRequestReviewCommon, ReviewContext } from './pullRequestReviewCommon';
import { canUpdateStack, findStackRepository, getCheckedOutPullRequestNumber, getStackUpdateEligibility, updatePullRequestStack } from './pullRequestStackUpdate';
import { isInCodespaces, parseReviewers } from './utils';
import { MergeArguments, PullRequest, ReviewType, SubmitReviewArgs } from './views';
import { IComment } from '../common/comment';
import { emojify, ensureEmojis } from '../common/emoji';
import { disposeAll } from '../common/lifecycle';
import Logger from '../common/logger';
import { CHECKOUT_DEFAULT_BRANCH, CHECKOUT_PULL_REQUEST_BASE_BRANCH, POST_DONE, PR_SETTINGS_NAMESPACE } from '../common/settingKeys';
import { ReviewEvent, TimelineEvent } from '../common/timelineEvent';
import { formatError } from '../common/utils';
import { generateUuid } from '../common/uuid';
import { IRequestMessage, WebviewViewBase } from '../common/webview';
import { ReviewManager } from '../view/reviewManager';

export class PullRequestViewProvider extends WebviewViewBase implements vscode.WebviewViewProvider {
	public override readonly viewType = 'github:activePullRequest';
	private _existingReviewers: ReviewState[] = [];
	private _updatingPromise: Promise<unknown> | undefined;
	private _stackUpdateSequence = 0;
	private _hasWritePermission = false;

	constructor(
		extensionUri: vscode.Uri,
		private readonly _folderRepositoryManager: FolderRepositoryManager,
		private readonly _reviewManager: Pick<ReviewManager, 'createPullRequest'>,
		private _item: PullRequestModel,
	) {
		super(extensionUri);

		this._register(vscode.commands.registerCommand('pr.readyForReview', async () => {
			return this.readyForReviewCommand();
		}));
		this._register(vscode.commands.registerCommand('pr.readyForReviewAndMerge', async (context: { mergeMethod: MergeMethod }) => {
			return this.readyForReviewAndMergeCommand(context);
		}));
		this._register(vscode.commands.registerCommand('review.approve', (e: SubmitReviewArgs) => this.approvePullRequestCommand(e)));
		this._register(vscode.commands.registerCommand('review.comment', (e: { body: string }) => this.submitReviewCommand(e)));
		this._register(vscode.commands.registerCommand('review.requestChanges', (e: { body: string }) => this.requestChangesCommand(e)));
		this._register(vscode.commands.registerCommand('review.approveOnDotCom', () => {
			return openItemOnGitHub(this._item, this._folderRepositoryManager.telemetry);
		}));
		this._register(vscode.commands.registerCommand('review.requestChangesOnDotCom', () => {
			return openItemOnGitHub(this._item, this._folderRepositoryManager.telemetry);
		}));
	}

	public override resolveWebviewView(
		webviewView: vscode.WebviewView,
		_context: vscode.WebviewViewResolveContext,
		_token: vscode.CancellationToken,
	) {
		super.resolveWebviewView(webviewView, _context, _token);
		webviewView.webview.html = this._getHtmlForWebview();

		this.updatePullRequest(this._item);
	}

	private async updateBranch(message: IRequestMessage<string>): Promise<void> {
		return PullRequestReviewCommon.updateBranch(
			this.getReviewContext(),
			message,
			() => this.refresh()
		);
	}

	private updateStack(message: IRequestMessage<undefined>): Promise<void> {
		return updatePullRequestStack({
			item: this._item,
			folderRepositoryManager: this._folderRepositoryManager,
			replyMessage: (request, response) => this._replyMessage(request, response),
			throwError: (request, error) => this._throwError(request, error),
			getCheckedOutPullRequestNumber: () => getCheckedOutPullRequestNumber([this._folderRepositoryManager], this._item),
			getStackRepository: () => findStackRepository([this._folderRepositoryManager], this._folderRepositoryManager, this._item),
		}, message);
	}

	private canUpdateStack(stack: PullRequestStack | undefined): boolean {
		const managers = [this._folderRepositoryManager];
		return canUpdateStack(getStackUpdateEligibility(stack), getCheckedOutPullRequestNumber(managers, this._item),
			this._hasWritePermission, () => !!findStackRepository(managers, this._folderRepositoryManager, this._item));
	}

	protected override async _onDidReceiveMessage(message: IRequestMessage<any>) {
		const result = await super._onDidReceiveMessage(message);
		if (result !== this.MESSAGE_UNHANDLED) {
			return;
		}

		switch (message.command) {
			case 'alert':
				vscode.window.showErrorMessage(message.args);
				return;
			case 'pr.close':
				return this.close(message);
			case 'pr.comment':
				return this.createComment(message);
			case 'pr.merge':
				return this.mergePullRequest(message);
			case 'pr.merge-stack':
				return PullRequestReviewCommon.mergeStack(this.getReviewContext(), message);
			case 'pr.update-stack':
				return this.updateStack(message);
			case 'pr.open-create':
				return this.create();
			case 'pr.deleteBranch':
				return this.deleteBranch(message);
			case 'pr.readyForReview':
				return this.setReadyForReview(message);
			case 'pr.approve':
				return this.approvePullRequestMessage(message);
			case 'pr.request-changes':
				return this.requestChangesMessage(message);
			case 'pr.submit':
				return this.submitReviewMessage(message);
			case 'pr.openOnGitHub':
				return openItemOnGitHub(this._item, this._folderRepositoryManager.telemetry);
			case 'pr.checkout-default-branch':
				return this.checkoutDefaultBranch(message);
			case 'pr.update-branch':
				return this.updateBranch(message);
			case 'pr.re-request-review':
				return this.reRequestReview(message);
			case 'pr.enqueue': {
				const context = this.getReviewContext();
				return deferAutoStashRestore(this._folderRepositoryManager.repository, () => PullRequestReviewCommon.enqueue(context, message));
			}
			case 'pr.dequeue':
				return PullRequestReviewCommon.dequeue(this.getReviewContext(), message);
			case 'pr.open-check-details':
				return PullRequestReviewCommon.openCheckDetails(this.getReviewContext(), message);
			case 'pr.add-attestation-commit':
				return this.addAttestationCommitMessage(message);
		}
	}

	private async checkoutDefaultBranch(message: IRequestMessage<string>): Promise<void> {
		const context = this.getReviewContext();
		return deferAutoStashRestore(this._folderRepositoryManager.repository, () => PullRequestReviewCommon.checkoutDefaultBranch(context, message));
	}

	private reRequestReview(message: IRequestMessage<string>): Promise<void> {
		return PullRequestReviewCommon.reRequestReview(this.getReviewContext(), message);
	}

	private async addAttestationCommitMessage(message: IRequestMessage<void>): Promise<void> {
		const result = await addAttestationCommit(this._folderRepositoryManager, this._item);
		this._replyMessage(message, { success: !!result, sha: result?.sha });
	}

	public async refresh(): Promise<void> {
		return vscode.window.withProgress({ location: { viewId: 'github:activePullRequest' } }, async () => {
			await this._item.initializeReviewThreadCache();
			await this.updatePullRequest(this._item);
		});
	}

	private getCurrentUserReviewState(reviewers: ReviewState[], currentUser: IAccount): string | undefined {
		return PullRequestReviewCommon.getCurrentUserReviewState(reviewers, currentUser);
	}

	/**
	 * Get the review context for helper functions
	 */
	private getReviewContext(): ReviewContext {
		return {
			item: this._item,
			folderRepositoryManager: this._folderRepositoryManager,
			existingReviewers: this._existingReviewers,
			postMessage: (message: any) => this._postMessage(message),
			replyMessage: (message: IRequestMessage<any>, response: any) => this._replyMessage(message, response),
			throwError: (message: IRequestMessage<any> | undefined, error: string) => this._throwError(message, error),
			getTimeline: () => this._item.getTimelineEvents()
		};
	}

	private _prDisposables: vscode.Disposable[] | undefined = undefined;
	private registerPrSpecificListeners(pullRequestModel: PullRequestModel) {
		if (this._prDisposables !== undefined) {
			disposeAll(this._prDisposables);
		}
		this._prDisposables = [];
		this._prDisposables.push(pullRequestModel.onDidChange(e => {
			if ((e.state || e.comments || e.reviewers) && !this._updatingPromise) {
				this.updatePullRequest(pullRequestModel);
			}
		}));
		this._prDisposables.push(pullRequestModel.onDidChangePendingReviewState(() => this.updatePullRequest(pullRequestModel)));
		this._prDisposables.push(pullRequestModel.githubRepository.onDidChangeStack(numbers => {
			if (numbers.includes(this._item.number)) {
				void this.refreshStack();
			}
		}));
	}

	public override dispose(): void {
		disposeAll(this._prDisposables ?? []);
		this._updatePendingVisibility?.dispose();
		super.dispose();
	}

	private async refreshStack(): Promise<void> {
		const updateSequence = ++this._stackUpdateSequence;
		const pullRequest = this._item;
		if (this.isDisposed || !this._view) {
			return;
		}
		try {
			// Without a stack, the pull request merges into its own base, so that branch's merge queue is looked up at the same time.
			const [stack, baseMergeQueueMethod] = await Promise.all([
				pullRequest.getStack(),
				this._folderRepositoryManager.mergeQueueMethodForBranch(pullRequest.base.ref, pullRequest.remote.owner, pullRequest.remote.repositoryName),
			]);
			if (this.isDisposed || updateSequence !== this._stackUpdateSequence) {
				return;
			}
			const mergeQueueMethod = stack ? stack.mergeQueueMethod : baseMergeQueueMethod;
			await this._postMessage({
				command: 'pr.update',
				pullrequest: {
					stack: stack ?? null,
					stackLoaded: true,
					stackLoadError: false,
					canUpdateStack: this.canUpdateStack(stack),
					mergeQueueMethod: mergeQueueMethod ?? null,
				} satisfies Partial<PullRequest>,
			});
		} catch (error) {
			Logger.error(`Failed to load active pull request stack: ${formatError(error)}`, PullRequestViewProvider.name);
			if (!this.isDisposed && updateSequence === this._stackUpdateSequence) {
				void this._postMessage({ command: 'pr.update', pullrequest: { stackLoadError: true, canUpdateStack: false } satisfies Partial<PullRequest> });
			}
		}
	}

	private _updatePendingVisibility: vscode.Disposable | undefined = undefined;
	public async updatePullRequest(pullRequestModel: PullRequestModel): Promise<void> {
		const isSamePullRequest = pullRequestModel.equals(this._item);
		if (this._updatingPromise && isSamePullRequest) {
			Logger.error('Already updating pull request view', PullRequestViewProvider.name);
			return;
		} else if (this._updatingPromise && !isSamePullRequest) {
			this._item = pullRequestModel;
			await this._updatingPromise;
		} else {
			this._item = pullRequestModel;
		}

		try {
			this._stackUpdateSequence++;
			if (this._view && !this._view.visible) {
				this._updatePendingVisibility?.dispose();
				this._updatePendingVisibility = this._view.onDidChangeVisibility(async () => {
					this.updatePullRequest(pullRequestModel);
					this._updatePendingVisibility?.dispose();
				});
			}

			if ((this._prDisposables === undefined) || !isSamePullRequest) {
				this.registerPrSpecificListeners(pullRequestModel);
			}
			this._item = pullRequestModel;
			const updatingPromise = Promise.all([
				this._folderRepositoryManager.resolvePullRequest(
					pullRequestModel.remote.owner,
					pullRequestModel.remote.repositoryName,
					pullRequestModel.number,
				),
				this._folderRepositoryManager.getPullRequestRepositoryAccessAndMergeMethods(pullRequestModel),
				pullRequestModel.getTimelineEvents(),
				pullRequestModel.getReviewRequests(),
				this._folderRepositoryManager.getBranchNameForPullRequest(pullRequestModel),
				this._folderRepositoryManager.getPullRequestRepositoryDefaultBranch(pullRequestModel),
				this._folderRepositoryManager.getCurrentUser(pullRequestModel.githubRepository),
				pullRequestModel.canEdit(),
				pullRequestModel.validateDraftMode(),
				pullRequestModel.getCoAuthors(),
				this._folderRepositoryManager.mergeQueueMethodForBranch(pullRequestModel.base.ref, pullRequestModel.remote.owner, pullRequestModel.remote.repositoryName),
				ensureEmojis(this._folderRepositoryManager.context),
			]);
			const clearingPromise = updatingPromise.finally(() => {
				if (this._updatingPromise === clearingPromise) {
					this._updatingPromise = undefined;
				}
			});
			this._updatingPromise = clearingPromise;
			const [pullRequest, repositoryAccess, timelineEvents, requestedReviewers, branchInfo, defaultBranch, currentUser, viewerCanEdit, hasReviewDraft, coAuthors, mergeQueueMethod] = await updatingPromise;

			if (!pullRequest) {
				throw new Error(
					`Fail to resolve Pull Request #${pullRequestModel.number} in ${pullRequestModel.remote.owner}/${pullRequestModel.remote.repositoryName}`,
				);
			}

			if (!this._item.equals(pullRequestModel)) {
				return;
			}

			this._item = pullRequest;
			if (!this._view) {
				// If the there is no PR webview, then there is nothing else to update.
				return;
			}

			try {
				this._view.title = `${vscode.l10n.t('Review Pull Request')} #${pullRequestModel.number.toString()}`;
			} catch (e) {
				// If we ry to set the title of the webview too early it will throw an error.
			}

			const isCurrentlyCheckedOut = pullRequestModel.equals(this._folderRepositoryManager.activePullRequest);
			const hasWritePermission = repositoryAccess!.hasWritePermission;
			this._hasWritePermission = hasWritePermission;
			const mergeMethodsAvailability = repositoryAccess!.mergeMethodsAvailability;
			const canEdit = hasWritePermission || viewerCanEdit;
			const defaultMergeMethod = getDefaultMergeMethod(mergeMethodsAvailability);
			this._existingReviewers = parseReviewers(
				requestedReviewers ?? [],
				timelineEvents ?? [],
				pullRequest.author,
			);

			const isCrossRepository =
				pullRequest.base &&
				pullRequest.head &&
				!pullRequest.base.repositoryCloneUrl.equals(pullRequest.head.repositoryCloneUrl);

			const continueOnGitHub = !!(isCrossRepository && isInCodespaces());
			const reviewState = this.getCurrentUserReviewState(this._existingReviewers, currentUser);

			const postDoneAction = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<string>(POST_DONE, CHECKOUT_DEFAULT_BRANCH);
			const doneCheckoutBranch = postDoneAction.startsWith(CHECKOUT_PULL_REQUEST_BASE_BRANCH)
				? pullRequest.base.ref
				: defaultBranch;
			const head = pullRequest.head ? `${pullRequest.head.owner}/${pullRequest.head.name}:${pullRequest.head.ref}` : '';

			const context: Partial<PullRequest> = {
				number: pullRequest.number,
				title: pullRequest.title,
				url: pullRequest.html_url,
				createdAt: pullRequest.createdAt,
				body: pullRequest.body,
				bodyHTML: pullRequest.bodyHTML,
				labels: pullRequest.item.labels.map(label => ({ ...label, displayName: emojify(label.name) })),
				author: {
					login: pullRequest.author.login,
					name: pullRequest.author.name,
					avatarUrl: pullRequest.userAvatar,
					url: pullRequest.author.url,
					email: pullRequest.author.email,
					id: pullRequest.author.id,
					accountType: pullRequest.author.accountType,
				},
				state: pullRequest.state,
				isCurrentlyCheckedOut: isCurrentlyCheckedOut,
				isRemoteBaseDeleted: pullRequest.isRemoteBaseDeleted,
				base: `${pullRequest.base.owner}/${pullRequest.base.name}:${pullRequest.base.ref}`,
				isRemoteHeadDeleted: pullRequest.isRemoteHeadDeleted,
				isLocalHeadDeleted: !branchInfo,
				head,
				qualifiedHead: head,
				canEdit: canEdit,
				hasWritePermission,
				mergeable: pullRequest.item.mergeable,
				isDraft: pullRequest.isDraft,
				status: null,
				reviewRequirement: null,
				canUpdateBranch: !!pullRequest.item.viewerCanUpdate,
				events: timelineEvents,
				mergeMethodsAvailability,
				defaultMergeMethod,
				mergeQueueMethod,
				mergeQueueEntry: pullRequest.mergeQueueEntry,
				stack: pullRequest.item.stack,
				stackLoaded: false,
				stackLoadError: false,
				repositoryDefaultBranch: defaultBranch,
				doneCheckoutBranch,
				isIssue: false,
				isAuthor: currentUser.login === pullRequest.author.login,
				reviewers: this._existingReviewers,
				continueOnGitHub,
				isDarkTheme: vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark,
				isEnterprise: pullRequest.githubRepository.remote.isEnterprise,
				hasReviewDraft,
				currentUserReviewState: reviewState,
				isCopilotOnMyBehalf: await isCopilotOnMyBehalf(pullRequest, currentUser, coAuthors),
				attestationCommitsEnabled: isAttestationCommitsEnabled()
			};

			this._postMessage({
				command: 'pr.initialize',
				pullrequest: context,
			});
			void this.refreshStack();

		} catch (e) {
			vscode.window.showErrorMessage(`Error updating active pull request view: ${formatError(e)}`);
		}
	}

	private close(message: IRequestMessage<string>): void {
		vscode.commands.executeCommand<IComment>('pr.close', this._item, message.args).then(comment => {
			if (comment) {
				this._replyMessage(message, {
					value: comment,
				});
			}
		});
	}

	private create() {
		this._reviewManager.createPullRequest();
	}

	private createComment(message: IRequestMessage<string>) {
		this._item.createIssueComment(message.args).then(comment => {
			this._replyMessage(message, {
				value: comment,
			});
		});
	}


	private async doReviewCommand(context: { body: string }, reviewType: ReviewType, action: (body: string) => Promise<ReviewEvent>, additionalEvents?: TimelineEvent[]) {
		return PullRequestReviewCommon.doReviewCommand(
			this.getReviewContext(),
			context,
			reviewType,
			false,
			action,
			additionalEvents,
		);
	}

	private async doReviewMessage(message: IRequestMessage<string>, action: (body) => Promise<ReviewEvent>, needsTimelineRefresh: boolean = false, additionalEvents?: TimelineEvent[]) {
		return PullRequestReviewCommon.doReviewMessage(
			this.getReviewContext(),
			message,
			needsTimelineRefresh,
			action,
			additionalEvents,
		);
	}

	/**
	 * Handles a review-submission message that may include a request to first
	 * push a signed attestation commit. If attestation fails, the review is
	 * NOT submitted.
	 */
	private async doReviewMessageWithAttestation(
		message: IRequestMessage<SubmitReviewArgs>,
		action: (body: string, expectedRemoteHead: string | undefined) => Promise<ReviewEvent>,
	): Promise<void> {
		const { body, addAttestation } = message.args ?? { body: '' };
		let attestationEvent: TimelineEvent | undefined;
		let attestationSha: string | undefined;
		if (addAttestation) {
			const result = await addAttestationCommit(this._folderRepositoryManager, this._item);
			if (!result) {
				this._throwError(message, 'Attestation commit failed; review was not submitted.');
				return;
			}
			attestationEvent = result.event;
			attestationSha = result.sha;
		}
		const forwarded: IRequestMessage<string> = { req: message.req, command: message.command, args: body };
		// Skip the timeline refetch when we have the attestation commit locally;
		// splice it into the webview state via `additionalEvents` instead.
		// Pass the attestation sha as the expected remote head so the approve
		// check waits for GitHub's PR API to catch up to *our* commit (a
		// concurrent third-party push would still be rejected).
		await this.doReviewMessage(forwarded, (b) => action(b, attestationSha), false, attestationEvent ? [attestationEvent] : undefined);
	}

	private approvePullRequest(body: string, expectedRemoteHead?: string): Promise<ReviewEvent> {
		return this._item.approve(this._folderRepositoryManager.repository, body, expectedRemoteHead);
	}

	private async approvePullRequestMessage(message: IRequestMessage<SubmitReviewArgs>): Promise<void> {
		await this.doReviewMessageWithAttestation(message, (body, expectedRemoteHead) => this.approvePullRequest(body, expectedRemoteHead));
	}

	private async approvePullRequestCommand(context: SubmitReviewArgs): Promise<void> {
		const result = context.addAttestation
			? await PullRequestReviewCommon.addAttestationForReviewCommand(this.getReviewContext(), ReviewType.Approve)
			: undefined;
		if (context.addAttestation && !result) {
			return;
		}
		await this.doReviewCommand(
			context,
			ReviewType.Approve,
			(body) => this.approvePullRequest(body, result?.sha),
			result ? [result.event] : undefined,
		);
	}

	private requestChanges(body: string): Promise<ReviewEvent> {
		return this._item.requestChanges(body);
	}

	private async requestChangesCommand(context: { body: string }): Promise<void> {
		await this.doReviewCommand(context, ReviewType.RequestChanges, (body) => this.requestChanges(body));
	}

	private async requestChangesMessage(message: IRequestMessage<SubmitReviewArgs>): Promise<void> {
		await this.doReviewMessageWithAttestation(message, (body) => this.requestChanges(body));
	}

	private submitReview(body: string): Promise<ReviewEvent> {
		return this._item.submitReview(ReviewEventEnum.Comment, body);
	}

	private submitReviewCommand(context: { body: string }) {
		return this.doReviewCommand(context, ReviewType.Comment, (body) => this.submitReview(body));
	}

	private submitReviewMessage(message: IRequestMessage<SubmitReviewArgs>) {
		return this.doReviewMessageWithAttestation(message, (body) => this.submitReview(body));
	}

	private async deleteBranch(message: IRequestMessage<any>) {
		const item = this._item;
		const result = await deferAutoStashRestore(this._folderRepositoryManager.repository, () => PullRequestReviewCommon.deleteBranch(this._folderRepositoryManager, item));
		await this._replyMessage(message, result.message);
	}

	private async setReadyForReview(message: IRequestMessage<Record<string, unknown>>): Promise<void> {
		return PullRequestReviewCommon.setReadyForReview(this.getReviewContext(), message);
	}

	private async readyForReviewCommand(): Promise<void> {
		return PullRequestReviewCommon.readyForReviewCommand(this.getReviewContext());
	}

	private async readyForReviewAndMergeCommand(context: { mergeMethod: MergeMethod }): Promise<void> {
		return PullRequestReviewCommon.readyForReviewAndMergeCommand(this.getReviewContext(), context);
	}

	private async mergePullRequest(
		message: IRequestMessage<MergeArguments>,
	): Promise<void> {
		const { title, description, method } = message.args;
		const item = this._item;
		const email = await this._folderRepositoryManager.getPreferredEmail(item);
		const yes = vscode.l10n.t('Yes');
		const confirmation = await vscode.window.showInformationMessage(
			vscode.l10n.t('Merge this pull request?'),
			{ modal: true },
			yes,
		);
		if (confirmation !== yes) {
			this._replyMessage(message, { state: GithubItemStateEnum.Open });
			return;
		}
		try {
			const result = await item.merge(this._folderRepositoryManager.repository, title, description, method, email);

			if (!result.merged) {
				vscode.window.showErrorMessage(vscode.l10n.t('Merging pull request failed: {0}', result?.message ?? ''));
			}

			this._replyMessage(message, {
				state: result.merged ? GithubItemStateEnum.Merged : GithubItemStateEnum.Open,
			});
			if (result.merged) {
				const branchDeletionMessage = await deferAutoStashRestore(this._folderRepositoryManager.repository, () => PullRequestReviewCommon.handleBranchDeletionAfterMerge(this._folderRepositoryManager, item));
				if (branchDeletionMessage) {
					this._postMessage(branchDeletionMessage);
				}
			}

		} catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Unable to merge pull request. {0}', formatError(e)));
			this._throwError(message, '');
		}
	}

	private _getHtmlForWebview() {
		const nonce = generateUuid();

		const uri = vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview-open-pr-view.js');

		return `<!DOCTYPE html>
<html lang="en">
	<head>
		<meta charset="UTF-8">
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src vscode-resource: https:; script-src 'nonce-${nonce}'; style-src vscode-resource: 'unsafe-inline' http: https: data:;">
		<meta name="viewport" content="width=device-width, initial-scale=1.0">

		<title>Active Pull Request</title>
	</head>
	<body>
		<div id="app"></div>
		<script nonce="${nonce}" src="${this._webview!.asWebviewUri(uri).toString()}"></script>
	</body>
</html>`;
	}
}
