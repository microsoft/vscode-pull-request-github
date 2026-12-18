/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
'use strict';

import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { OpenCommitChangesArgs, OpenLocalFileArgs } from '../../common/views';
import { openItemOnGitHub } from '../commands';
import { addAttestationCommit, isAttestationCommitsEnabled } from './attestationCommit';
import { deferAutoStashRestore } from './autoStash';
import { getCopilotApi } from './copilotApi';
import { SessionIdForPr } from './copilotRemoteAgent';
import { FolderRepositoryManager } from './folderRepositoryManager';
import { GitHubRepository } from './githubRepository';
import {
	GithubItemStateEnum,
	IAccount,
	isITeam,
	ITeam,
	MergeMethod,
	MergeMethodsAvailability,
	PullRequestCheckStatus,
	PullRequestMergeability,
	PullRequestStack,
	ReviewEventEnum,
	ReviewState,
	StackAutoMerge,
} from './interface';
import { IssueOverviewPanel, panelKey } from './issueOverview';
import { isCopilotOnMyBehalf, PullRequestModel } from './pullRequestModel';
import { PullRequestReviewCommon, ReviewContext } from './pullRequestReviewCommon';
import { addPullRequestsToStack, chooseStackAutoMerge, getStackCandidateForPullRequests, orderStackablePullRequests } from './pullRequestStack';
import {
	canUpdateStack,
	findStackRepository,
	getCheckedOutPullRequestNumber,
	getStackUpdateEligibility,
	lockedStacks,
	stackLockKey,
	StackRepositoryTarget,
	StackUpdateEligibility,
	updatePullRequestStack,
} from './pullRequestStackUpdate';
import { confirmForkTrust } from './pullRequestTrust';
import { branchPicks, pickEmail, reviewersQuickPick } from './quickPicks';
import type { RepositoriesManager } from './repositoriesManager';
import { addressCommentsInSession, fixChecksInSession } from './sessionPrompts';
import { getStackRecommendation, StackRecommendation } from './stackRecommendation';
import { getIssueOrURLExpression, getPullRequestBranchLabels, parseIssueExpressionOutput, parseReviewers, processDiffLinks, processPermalinks } from './utils';
import { ApproveWorkflowRunsArgs, ApproveWorkflowRunsReply, CancelCodingAgentReply, ChangeBaseReply, ChangeReviewersReply, CreateRecommendedStackArgs, DeleteReviewResult, MergeArguments, MergeMethodMenuContext, MergeResult, PullRequest, PullRequestPreview, ReadyForReviewAndMergeContext, ReadyForReviewContext, ReviewCommentContext, ReviewType, SubmitReviewArgs, UnresolvedIdentity, UnstackAllResult, UpdateStackAutoMergeArgs } from './views';
import { debounce } from '../common/async';
import { COPILOT_ACCOUNTS, IComment } from '../common/comment';
import { COPILOT_REVIEWER, COPILOT_REVIEWER_ACCOUNT, COPILOT_SWE_AGENT, copilotEventToStatus, CopilotPRStatus, mostRecentCopilotEvent } from '../common/copilot';
import { commands, contexts } from '../common/executeCommands';
import { openWithDefaultExternalOpener } from '../common/externalUri';
import { disposeAll } from '../common/lifecycle';
import Logger from '../common/logger';
import { CHECKOUT_DEFAULT_BRANCH, CHECKOUT_PULL_REQUEST_BASE_BRANCH, DEFAULT_MERGE_METHOD, EXPERIMENTAL_OVERVIEW_TABS, POST_DONE, PR_SETTINGS_NAMESPACE } from '../common/settingKeys';
import { ITelemetry } from '../common/telemetry';
import { EventType, ReviewEvent, SessionLinkInfo, TimelineEvent } from '../common/timelineEvent';
import { toOpenIssueWebviewUri, toOpenPullRequestWebviewUri } from '../common/uri';
import { asPromise, formatError } from '../common/utils';
import { IRequestMessage, PULL_REQUEST_OVERVIEW_VIEW_TYPE } from '../common/webview';
import { PULL_REQUEST_DESCRIPTION_COLLAPSED } from '../extensionState';
import { toCheckRunLogUri } from '../view/checkRunLogContentProvider';
import { getGitHubCommitFileSystemProvider } from '../view/githubFileContentProvider';

/** What the stack section shows, and when it started loading. */
interface StackData {
	stack: PullRequestStack | undefined;
	/** The merge queue of the branch that the pull request merges into: the stack's base, or its own when it is not stacked. */
	mergeQueueMethod: MergeMethod | undefined;
	stackAutoMerge: StackAutoMerge | null;
	start: number;
	duration: number;
}

export class PullRequestOverviewPanel extends IssueOverviewPanel<PullRequestModel> {
	public static override ID: string = 'PullRequestOverviewPanel';
	public static override readonly viewType = PULL_REQUEST_OVERVIEW_VIEW_TYPE;
	protected override readonly previewLog = { label: 'PR', id: PullRequestOverviewPanel.ID };
	protected override readonly descriptionCollapsedKey = PULL_REQUEST_DESCRIPTION_COLLAPSED;

	/**
	 * All open PR panels, keyed by "owner/repo#number".
	 */
	protected static override _panels: Map<string, PullRequestOverviewPanel> = new Map();

	/**
	 * Event emitter for when a PR overview becomes active
	 */
	private static _onVisible = new vscode.EventEmitter<PullRequestModel>();
	public static readonly onVisible = PullRequestOverviewPanel._onVisible.event;

	private _repositoryDefaultBranch: string;
	private _existingReviewers: ReviewState[] = [];
	private _assignableUsers: { [key: string]: IAccount[] } = {};
	private _diffLinkHashMapPromise: Promise<Record<string, string>> | undefined;

	private _prListeners: vscode.Disposable[] = [];
	private _pendingUpdate: PullRequestModel | undefined;
	private _refreshing = false;
	private _updateItemPromise: Promise<void> | undefined;
	private _updateSequence = 0;
	private _stackLoaded = false;
	private _stackPullRequestNumbers = new Set<number>();
	private _stackRefreshPending = false;
	private _stackRefreshPromise: Promise<void> | undefined;
	/** The stack, loaded while the rest of the page is so that the first stack load does not wait for it. */
	private _stackPrefetch: { updateSequence: number; data: Promise<StackData> } | undefined;
	/** The stack that was last shown with the merge status of its pull requests, while the pull request is still in it. */
	private _loadedStack: PullRequestStack | undefined;
	private _canUpdateStackAccess = false;
	private _stackUpdateEligibility: StackUpdateEligibility | undefined;
	private _stackRecommendation: StackRecommendation | undefined;
	/** Pull requests whose stack recommendation was dismissed, until this panel is closed. */
	private readonly _dismissedStackRecommendations = new Set<string>();
	private _isBranchUpToDateWithBase: boolean | undefined;
	private _branchStatusSequence = 0;
	private _resolveCommentThreadQueue: Promise<void> = Promise.resolve();

	private getStackManagers(): FolderRepositoryManager[] {
		return [...new Set([this._folderRepositoryManager, ...(PullRequestOverviewPanel._repositoriesManager?.folderManagers ?? [])])];
	}

	private getStackRepository(item: PullRequestModel): StackRepositoryTarget | undefined {
		return findStackRepository(this.getStackManagers(), this._folderRepositoryManager, item);
	}

	private postCheckoutStatus(): void {
		if (this._item) {
			this._postMessage({
				command: 'pr.update-checkout-status',
				isCurrentlyCheckedOut: this._item.equals(this._folderRepositoryManager.activePullRequest),
				canUpdateStack: this.canUpdateStack(this._item),
			});
		}
	}

	private canUpdateStack(item: PullRequestModel): boolean {
		return canUpdateStack(this._stackUpdateEligibility, this.getCheckedOutPullRequestNumber(item),
			this._canUpdateStackAccess, () => !!this.getStackRepository(item));
	}

	private getCheckedOutPullRequestNumber(item: PullRequestModel): number | undefined {
		return getCheckedOutPullRequestNumber(this.getStackManagers(), item);
	}

	public static override async createOrShow(
		telemetry: ITelemetry,
		extensionUri: vscode.Uri,
		folderRepositoryManager: FolderRepositoryManager,
		identity: UnresolvedIdentity,
		issue?: PullRequestModel | Promise<PullRequestModel>,
		toTheSide: boolean = false,
		preserveFocus: boolean = true,
		existingPanel?: vscode.WebviewPanel
	) {

		const key = panelKey(identity.owner, identity.repo, identity.number);
		let panel = this._panels.get(key);
		if (existingPanel && panel && panel._panel !== existingPanel) {
			panel.dispose();
			panel = undefined;
		}

		const activeColumn = IssueOverviewPanel._getViewColumn(toTheSide, panel);

		if (panel) {
			panel._panel.reveal(activeColumn, preserveFocus);
		} else {
			const title = `#${identity.number.toString()}`;
			panel = new PullRequestOverviewPanel(
				telemetry,
				extensionUri,
				activeColumn || vscode.ViewColumn.Active,
				title,
				folderRepositoryManager,
				existingPanel
			);
			this._panels.set(key, panel);
		}

		await panel.updateWithIdentity(identity, issue);
		if (!panel.isDisposed && panel._item) {
			/* __GDPR__
				"pr.openDescription" : {
					"isCopilot" : { "classification": "SystemMetaData", "purpose": "FeatureInsight" }
				}
			*/
			telemetry.sendTelemetryEvent('pr.openDescription', { isCopilot: (panel._item?.author.login === COPILOT_SWE_AGENT) ? 'true' : 'false' });
		}
	}

	public static scrollToReview(owner: string, repo: string, number: number): void {
		const panel = this.findPanel(owner, repo, number);
		if (panel) {
			panel.scrollToPendingReview();
		}
	}

	/**
	 * Scroll the webview to the pending review section.
	 */
	public scrollToPendingReview(): void {
		this._postMessage({ command: 'pr.scrollToPendingReview' });
	}

	/**
	 * Get the currently active pull request from the active panel
	 */
	public static getCurrentPullRequest(): PullRequestModel | undefined {
		return this.getActivePanel()?._item;
	}

	public static getCurrentPullRequestUrl(): vscode.Uri | undefined {
		const panel = this.getActivePanel();
		if (!panel) {
			return;
		}
		if (panel._item) {
			return vscode.Uri.parse(panel._item.html_url);
		}

		const identity = panel._identity;
		if (!identity) {
			return;
		}

		const repositories = panel._folderRepositoryManager.gitHubRepositories;
		const remote = (repositories.find(repository =>
			repository.remote.owner.toLocaleLowerCase() === identity.owner.toLocaleLowerCase()
			&& repository.remote.repositoryName.toLocaleLowerCase() === identity.repo.toLocaleLowerCase()
		) ?? repositories[0])?.remote;
		if (remote) {
			return vscode.Uri.joinPath(vscode.Uri.parse(remote.normalizedHost), identity.owner, identity.repo, 'pull', identity.number.toString());
		}
		return;
	}

	/**
	 * Return the panel whose webview is currently active (focused),
	 * or `undefined` when no PR panel is active.
	 */
	public static override getActivePanel(): PullRequestOverviewPanel | undefined {
		return super.getActivePanel() as PullRequestOverviewPanel | undefined;
	}

	/**
	 * Find the panel showing a specific pull request.
	 */
	public static override findPanel(owner: string, repo: string, number: number): PullRequestOverviewPanel | undefined {
		return super.findPanel(owner, repo, number) as PullRequestOverviewPanel | undefined;
	}

	/**
	 * Register the webview context-menu commands once globally,
	 * rather than per panel instance.  Each command receives the
	 * PR identity (owner / repo / number) from the webview context
	 * and looks up the matching panel.
	 */
	public static registerGlobalCommands(context: vscode.ExtensionContext, telemetry: ITelemetry, repositoriesManager: RepositoriesManager): void {
		IssueOverviewPanel.registerRepositoriesManager(context, repositoriesManager);
		context.subscriptions.push(
			repositoriesManager.onDidChangeActivePullRequest(manager => {
				for (const panel of this._panels.values()) {
					if ((panel._localFolderRepositoryManager ?? panel._initialFolderRepositoryManager) !== manager) {
						panel.postCheckoutStatus();
					}
				}
			}),
			vscode.commands.registerCommand('pr.readyForReviewDescription', async (ctx: ReadyForReviewContext) => {
				const panel = PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number);
				if (panel) {
					return panel.readyForReviewCommand();
				}
			}),
			vscode.commands.registerCommand('pr.readyForReviewAndMergeDescription', async (ctx: ReadyForReviewAndMergeContext) => {
				const panel = PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number);
				if (panel) {
					return panel.readyForReviewAndMergeCommand(ctx);
				}
			}),
			vscode.commands.registerCommand('pr.mergeMenuMerge', (ctx: MergeMethodMenuContext) => {
				return PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number)?.selectMergeMethod('merge', !!ctx.mergeNow);
			}),
			vscode.commands.registerCommand('pr.mergeMenuSquash', (ctx: MergeMethodMenuContext) => {
				return PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number)?.selectMergeMethod('squash', !!ctx.mergeNow);
			}),
			vscode.commands.registerCommand('pr.mergeMenuRebase', (ctx: MergeMethodMenuContext) => {
				return PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number)?.selectMergeMethod('rebase', !!ctx.mergeNow);
			}),
			vscode.commands.registerCommand('review.approveDescription', (ctx: ReviewCommentContext) => {
				const panel = PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number);
				if (panel) {
					return panel.approvePullRequestCommand(ctx);
				}
			}),
			vscode.commands.registerCommand('review.commentDescription', (ctx: ReviewCommentContext) => {
				const panel = PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number);
				if (panel) {
					return panel.submitReviewCommand(ctx);
				}
			}),
			vscode.commands.registerCommand('review.requestChangesDescription', (ctx: ReviewCommentContext) => {
				const panel = PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number);
				if (panel) {
					return panel.requestChangesCommand(ctx);
				}
			}),
			vscode.commands.registerCommand('review.approveOnDotComDescription', (ctx: ReviewCommentContext) => {
				const panel = PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number);
				if (panel) {
					return openItemOnGitHub(panel._item, telemetry);
				}
			}),
			vscode.commands.registerCommand('review.requestChangesOnDotComDescription', (ctx: ReviewCommentContext) => {
				const panel = PullRequestOverviewPanel.findPanel(ctx.owner, ctx.repo, ctx.number);
				if (panel) {
					return openItemOnGitHub(panel._item, telemetry);
				}
			}),
		);
	}

	protected constructor(
		telemetry: ITelemetry,
		extensionUri: vscode.Uri,
		column: vscode.ViewColumn,
		title: string,
		folderRepositoryManager: FolderRepositoryManager,
		existingPanel?: vscode.WebviewPanel
	) {
		super(telemetry, extensionUri, column, title, folderRepositoryManager, PullRequestOverviewPanel.viewType, existingPanel, {
			light: 'resources/icons/git-pull-request_webview.svg',
			dark: 'resources/icons/dark/git-pull-request_webview.svg'
		});

		this.registerPrListeners();
		this.setVisibilityContext();
	}

	protected override registerPrListeners() {
		disposeAll(this._prListeners);
		// Avoid re-entering the upgrading accessor while rebinding its listeners.
		const manager = this._localFolderRepositoryManager ?? this._initialFolderRepositoryManager;
		this._prListeners.push(manager.onDidChangeActivePullRequest(() => this.postCheckoutStatus()));

		if (this._item) {
			const repository = this._item.githubRepository;
			this._prListeners.push(repository.onDidChangeStack(numbers => {
				if (numbers.includes(this._item.number) || numbers.some(number => this._stackPullRequestNumbers.has(number))) {
					void this.refreshStack();
				}
			}));
			this._prListeners.push(repository.onDidChangePullRequests(changes => {
				if (changes.some(({ model, event }) => model.number !== this._item.number
					&& this._stackPullRequestNumbers.has(model.number)
					&& (event.state || event.draft || event.title || event.base || event.head || event.mergeability || event.mergeQueue))) {
					void this.refreshStack();
				}
			}));
			this._prListeners.push(this._item.onDidChange(e => {
				if (e.draft) {
					void this.refreshPanel();
				} else if ((e.state || e.comments) && !this._refreshing && !this._updateItemPromise) {
					this.refreshPanel();
				} else if (e.title || e.base || e.head || e.mergeability || e.mergeQueue) {
					void this.refreshStack();
				}
				if (e.base || e.head || e.mergeability) {
					void this.refreshBranchStatus(!!(e.base || e.head));
				}
			}));
		}
	}

	/**
	 * @param initialLoad Whether this is the first load after the page was set up, which can use the stack that was
	 * loaded while the page was. Any other refresh needs data from after it was requested.
	 */
	private refreshStack(initialLoad = false): Promise<void> {
		if (!initialLoad) {
			this._stackPrefetch = undefined;
		}
		if (this.isDisposed) {
			return Promise.resolve();
		}
		this._stackRefreshPending = true;
		this._stackRefreshPromise ??= this.processStackRefreshes();
		return this._stackRefreshPromise;
	}

	private async processStackRefreshes(): Promise<void> {
		// Let refreshStack store this promise before it can finish.
		await Promise.resolve();
		try {
			while (this._stackRefreshPending && !this.isDisposed && this._panel.visible) {
				this._stackRefreshPending = false;
				if (this._item) {
					await this.loadStack(this._item, this._updateSequence);
				}
			}
		} finally {
			// Nothing yields between the last check of the loop condition and this, so a refresh requested at any time
			// is either picked up by the loop or, once this is cleared, starts a new one.
			this._stackRefreshPromise = undefined;
		}
	}

	/**
	 * Override to process permalinks with PR-specific logic (including diff links).
	 * Returns undefined if bodyHTML is undefined.
	 */
	protected override async processLinksInBodyHtml(bodyHTML: string | undefined): Promise<string | undefined> {
		if (!bodyHTML) {
			return bodyHTML;
		}

		let result = await processPermalinks(
			bodyHTML,
			this._item.githubRepository,
			this._item.githubRepository.rootUri
		);
		result = await processDiffLinks(
			result,
			this._item.githubRepository,
			() => this.getDiffLinkHashMap(),
			this._item.number
		);
		return result;
	}

	private getDiffLinkHashMap(): Promise<Record<string, string>> {
		this._diffLinkHashMapPromise ??= (async () => {
			const rawFileChanges = this._item.rawFileChanges ?? await this._item.getRawFileChangesInfo(this._folderRepositoryManager.repository);
			const hashMap: Record<string, string> = {};
			rawFileChanges.forEach(file => {
				const hash = crypto.createHash('sha256').update(file.filename).digest('hex');
				hashMap[hash] = file.filename;
			});
			return hashMap;
		})();
		return this._diffLinkHashMapPromise;
	}

	protected override onDidChangeViewState(e: vscode.WebviewPanelOnDidChangeViewStateEvent): void {
		super.onDidChangeViewState(e);
		if (e.webviewPanel.visible && this._stackRefreshPending) {
			void this.refreshStack();
		}
		this.setVisibilityContext();

		// If the panel becomes visible and we have an item, notify that this PR is active
		if (this._panel.visible && this._item) {
			PullRequestOverviewPanel._onVisible.fire(this._item);
		}
	}

	private setVisibilityContext() {
		return commands.setContext(contexts.PULL_REQUEST_DESCRIPTION_VISIBLE, this._panel.visible);
	}

	/**
	 * Find currently configured user's review status for the current PR
	 * @param reviewers All the reviewers who have been requested to review the current PR
	 * @param pullRequestModel Model of the PR
	 */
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
			getTimeline: () => this._getTimeline()
		};
	}

	private isUpdateBranchWithGitHubEnabled(): boolean {
		// With the GraphQL UpdatePullRequestBranch API, we can update branches even when not checked out
		// (as long as there are no conflicts). If there are conflicts, we need the branch to be checked out.
		// GitHub Enterprise doesn't support the GraphQL UpdatePullRequestBranch mutation,
		// so we always need the branch to be checked out for enterprise.
		if (this._item.githubRepository.remote.isEnterprise) {
			return this._item.isActive;
		}
		const hasConflicts = this._item.item.mergeable === PullRequestMergeability.Conflict;
		if (hasConflicts) {
			return this._item.isActive;
		}
		return true;
	}

	private getCanUpdateBranch(isBranchUpToDateWithBase: boolean): boolean {
		return !!this._item.item.viewerCanUpdate && !isBranchUpToDateWithBase && this.isUpdateBranchWithGitHubEnabled();
	}

	/**
	 * Keeps the webview's merge status and "update branch" offer current when the model changes after the panel loaded,
	 * since moving the base branch does not change the PR's update time that the panel polls.
	 */
	private async refreshBranchStatus(baseOrHeadChanged: boolean): Promise<void> {
		const item = this._item;
		const updateSequence = this._updateSequence;
		// Before the initial comparison finishes, only a base or head change can make its result stale.
		const compareWithBase = baseOrHeadChanged || this._isBranchUpToDateWithBase !== undefined;
		const branchStatusSequence = compareWithBase ? ++this._branchStatusSequence : this._branchStatusSequence;
		try {
			if (compareWithBase) {
				const isBranchUpToDateWithBase = await this._folderRepositoryManager.isHeadUpToDateWithBase(item);
				if (this.isDisposed || item !== this._item || updateSequence !== this._updateSequence || branchStatusSequence !== this._branchStatusSequence) {
					return;
				}
				this._isBranchUpToDateWithBase = isBranchUpToDateWithBase;
			}
			const isBranchUpToDateWithBase = this._isBranchUpToDateWithBase;
			await this._postMessage({
				command: 'pr.update',
				pullrequest: {
					mergeable: item.item.mergeable ?? PullRequestMergeability.Unknown,
					allowAutoMerge: item.allowAutoMerge,
					...(isBranchUpToDateWithBase === undefined ? {} : { canUpdateBranch: this.getCanUpdateBranch(isBranchUpToDateWithBase) }),
				} satisfies Partial<PullRequest>,
			});
		} catch (error) {
			Logger.error(`Failed to refresh branch status: ${formatError(error)}`, PullRequestOverviewPanel.ID);
		}
	}

	protected override continueOnGitHub() {
		return super.continueOnGitHub() && this.isCrossRepository();
	}

	private isCrossRepository(pullRequest: PullRequestModel = this._item): boolean {
		return !!pullRequest.base &&
			!!pullRequest.head &&
			!pullRequest.base.repositoryCloneUrl.equals(pullRequest.head.repositoryCloneUrl);
	}

	protected override updateItem(pullRequestModel: PullRequestModel): Promise<void> {
		this._pendingUpdate = pullRequestModel;
		if (!this._updateItemPromise) {
			const updateItemPromise = this.processPendingUpdates().finally(() => {
				if (this._updateItemPromise === updateItemPromise) {
					this._updateItemPromise = undefined;
				}
			});
			this._updateItemPromise = updateItemPromise;
		}
		return this._updateItemPromise;
	}

	private async processPendingUpdates(): Promise<void> {
		// An update that was queued before the panel was closed cannot be shown.
		while (this._pendingUpdate && !this.isDisposed) {
			const pullRequestModel = this._pendingUpdate;
			this._pendingUpdate = undefined;
			await this.updateItemNow(pullRequestModel);
		}
	}

	private async updateItemNow(pullRequestModel: PullRequestModel): Promise<void> {
		const isReload = !!this._item && this.getStackRecommendationKey(this._item) === this.getStackRecommendationKey(pullRequestModel);
		this._item = pullRequestModel;
		this._diffLinkHashMapPromise = undefined;
		const updateSequence = ++this._updateSequence;
		this._stackLoaded = false;
		this._isBranchUpToDateWithBase = undefined;
		const branchStatusSequence = ++this._branchStatusSequence;
		const updateStart = performance.now();
		this._stackPrefetch = undefined;
		if (this._panel.visible) {
			// The stack only needs the pull request, so it loads while the rest of the page does, and is shown once the page is.
			const data = this.fetchStackData(pullRequestModel);
			// A failure is reported when the stack is shown.
			data.catch(() => undefined);
			this._stackPrefetch = { updateSequence, data };
		}

		try {
			const dataTimings = new Map<string, number>();
			// These are loaded together, so a failure says which one failed.
			const measure = async <T>(name: string, operation: string, promise: Promise<T>): Promise<T> => {
				const start = performance.now();
				try {
					return await promise;
				} catch (e) {
					throw new Error(vscode.l10n.t('{0} failed: {1}', operation, formatError(e)));
				} finally {
					dataTimings.set(name, performance.now() - start);
				}
			};
			const cachedTimelineEvents = [...(pullRequestModel.timelineEvents ?? [])];
			const updatingPromise = Promise.all([
				measure('defaultBranch', vscode.l10n.t('Getting the default branch'), this._folderRepositoryManager.getPullRequestRepositoryDefaultBranch(pullRequestModel)),
				measure('repositoryAccess', vscode.l10n.t('Getting repository permissions'), this._folderRepositoryManager.getPullRequestRepositoryAccessAndMergeMethods(pullRequestModel)),
				measure('currentUser', vscode.l10n.t('Getting the current user'), this._folderRepositoryManager.getCurrentUser(pullRequestModel.githubRepository)),
				measure('canEdit', vscode.l10n.t('Checking edit permissions'), pullRequestModel.canEdit()),
			]);

			const [
				defaultBranch,
				repositoryAccess,
				currentUser,
				viewerCanEdit,
			] = await updatingPromise;
			const pullRequest = pullRequestModel;
			const timelineEvents = cachedTimelineEvents;
			const dataLoadDuration = performance.now() - updateStart;
			const dataTimingSummary = [...dataTimings]
				.sort(([, firstDuration], [, secondDuration]) => secondDuration - firstDuration)
				.map(([name, duration]) => `${name}: ${Math.round(duration)}ms`)
				.join(', ');
			Logger.debug(`Data timings: ${dataTimingSummary}`, PullRequestOverviewPanel.ID);

			this._stackUpdateEligibility = undefined;
			this._item = pullRequest;
			this.registerPrListeners();
			this._repositoryDefaultBranch = defaultBranch!;
			this.setPanelTitle(this.buildPanelTitle(pullRequestModel.number, pullRequestModel.title));

			const mergeMethodsAvailability = repositoryAccess!.mergeMethodsAvailability;

			const defaultMergeMethod = getDefaultMergeMethod(mergeMethodsAvailability);
			this._existingReviewers = parseReviewers([], timelineEvents, pullRequest.author);
			const reviewState = this.getCurrentUserReviewState(this._existingReviewers, currentUser);

			Logger.debug('pr.initialize', PullRequestOverviewPanel.ID);
			const contextStart = performance.now();
			const closingIssuesPromise = (async () => {
				const enterpriseUri = pullRequest.remote.isEnterprise ? pullRequest.githubRepository.hub.serverUri : undefined;
				const issueOrUrlExpression = getIssueOrURLExpression(enterpriseUri);
				return Promise.all((pullRequest.closingIssues ?? []).map(async issue => {
					const parsed = parseIssueExpressionOutput(issue.url.match(issueOrUrlExpression));
					const owner = parsed?.owner ?? pullRequest.remote.owner;
					const repo = parsed?.name ?? pullRequest.remote.repositoryName;
					const webviewUri = await toOpenIssueWebviewUri({ owner, repo, issueNumber: issue.number });
					return { ...issue, url: webviewUri.toString() };
				}));
			})();
			const [baseContext, closingIssues, initialStack] = await Promise.all([
				this.getInitializeContext(currentUser, pullRequest, timelineEvents ?? [], repositoryAccess, viewerCanEdit, []),
				closingIssuesPromise,
				this.getInitialStack(pullRequest),
			]);
			const contextDuration = performance.now() - contextStart;
			this._canUpdateStackAccess = baseContext.hasWritePermission;
			// Reloading the pull request keeps the recommendation that is shown, so that the page does not move,
			// until the search for a new one finishes. A pull request that is in a stack has nothing to be stacked with.
			if (!isReload || initialStack) {
				this._stackRecommendation = undefined;
			}

			const postDoneAction = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<string>(POST_DONE, CHECKOUT_DEFAULT_BRANCH);
			const doneCheckoutBranch = postDoneAction.startsWith(CHECKOUT_PULL_REQUEST_BASE_BRANCH)
				? pullRequest.base.ref
				: defaultBranch;

			const context: Partial<PullRequest> = {
				...baseContext,
				// The model's cached timeline can be older than one the webview was already sent.
				events: this.freshestTimeline(pullRequest, 0, baseContext.events),
				canUpdateStack: this.canUpdateStack(pullRequest),
				canRequestCopilotReview: false,
				isCurrentlyCheckedOut: pullRequestModel.equals(this._folderRepositoryManager.activePullRequest),
				isRemoteBaseDeleted: pullRequest.isRemoteBaseDeleted,
				isRemoteHeadDeleted: pullRequest.isRemoteHeadDeleted,
				isLocalHeadDeleted: false,
				isCrossRepository: this.isCrossRepository(pullRequest),
				...this.getBranchLabels(pullRequest),
				qualifiedHead: pullRequest.head ? `${pullRequest.head.owner}/${pullRequest.remote.repositoryName}:${pullRequest.head.ref}` : '',
				repositoryDefaultBranch: defaultBranch,
				doneCheckoutBranch: doneCheckoutBranch,
				status: null,
				reviewRequirement: null,
				canUpdateBranch: false,
				mergeable: pullRequest.item.mergeable ?? PullRequestMergeability.Unknown,
				reviewers: this._existingReviewers,
				isDraft: pullRequest.isDraft,
				mergeMethodsAvailability,
				defaultMergeMethod,
				hasReviewDraft: pullRequest.hasPendingReview,
				autoMerge: pullRequest.autoMerge,
				allowAutoMerge: pullRequest.allowAutoMerge,
				autoMergeMethod: pullRequest.autoMergeMethod,
				mergeQueueMethod: undefined,
				mergeQueueEntry: pullRequest.mergeQueueEntry,
				mergeCommitMeta: pullRequest.mergeCommitMeta,
				squashCommitMeta: pullRequest.squashCommitMeta,
				isIssue: false,
				emailForCommit: undefined,
				currentUserReviewState: reviewState,
				revertable: pullRequest.state === GithubItemStateEnum.Merged,
				isCopilotOnMyBehalf: false,
				isAgentSessionsWorkspace: vscode.workspace.isAgentManaged,
				overviewTabs: vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean | 'agents'>(EXPERIMENTAL_OVERVIEW_TABS, false),
				stack: initialStack,
				stackLoaded: false,
				stackLoadError: false,
				stackMergeStatus: undefined,
				stackRecommendation: this._stackRecommendation?.preview,
				generateDescriptionTitle: this.getGenerateDescriptionTitle(),
				attestationCommitsEnabled: isAttestationCommitsEnabled(),
				closingIssues,
			};
			this._postMessage({
				command: 'pr.initialize',
				pullrequest: context
			});
			Logger.debug(`Initialized in ${Math.round(performance.now() - updateStart)}ms (data: ${Math.round(dataLoadDuration)}ms, context: ${Math.round(contextDuration)}ms)`, PullRequestOverviewPanel.ID);
			const deferredTimings = new Map<string, number>();
			const measureDeferred = async <T>(name: string, promise: Promise<T>): Promise<T> => {
				const start = performance.now();
				try {
					return await promise;
				} finally {
					deferredTimings.set(name, performance.now() - start);
				}
			};
			const reviewRequestsPromise = measureDeferred('reviewRequests', pullRequestModel.getReviewRequests());
			// Fetching all assignable users can require many pages on a cold open.
			// Neither rendering the PR nor loading its checks should wait for it.
			const assignableUsersStart = performance.now();
			void Promise.all([this._folderRepositoryManager.getAssignableUsers(), reviewRequestsPromise]).then(async ([assignableUsers, requestedReviewers]) => {
				if (updateSequence !== this._updateSequence) {
					return;
				}
				this._assignableUsers = assignableUsers;
				const users = assignableUsers[pullRequestModel.remote.remoteName] ?? [];
				const canAssignCopilot = users.some(user => COPILOT_ACCOUNTS[user.login]);
				const reviewers = parseReviewers(requestedReviewers, [...(pullRequestModel.timelineEvents ?? timelineEvents)], pullRequest.author);
				const isCopilotAlreadyReviewer = reviewers.some(reviewer => !isITeam(reviewer.reviewer) && reviewer.reviewer.login === COPILOT_REVIEWER);
				await this._postMessage({
					command: 'pr.update',
					pullrequest: {
						canAssignCopilot,
						canRequestCopilotReview: canAssignCopilot && !isCopilotAlreadyReviewer,
					} satisfies Partial<PullRequest>,
				});
				Logger.debug(`Deferred assignable users loaded in ${Math.round(performance.now() - assignableUsersStart)}ms`, PullRequestOverviewPanel.ID);
			}).catch(error => {
				Logger.error(`Failed to update deferred assignable users: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			});
			const deferredDataPromise = Promise.all([
				measureDeferred('statusChecks', pullRequestModel.getStatusChecks()),
				reviewRequestsPromise,
				measureDeferred('branchName', this._folderRepositoryManager.getBranchNameForPullRequest(pullRequestModel)),
				measureDeferred('mergeQueueMethod', this._folderRepositoryManager.mergeQueueMethodForBranch(pullRequestModel.base.ref, pullRequestModel.remote.owner, pullRequestModel.remote.repositoryName)),
				measureDeferred('headUpToDate', this._folderRepositoryManager.isHeadUpToDateWithBase(pullRequestModel)),
				measureDeferred('mergeability', pullRequestModel.getMergeability()),
				measureDeferred('preferredEmail', this._folderRepositoryManager.getPreferredEmail(pullRequestModel)),
				measureDeferred('coAuthors', COPILOT_ACCOUNTS[pullRequestModel.author.login] ? pullRequestModel.getCoAuthors() : Promise.resolve([])),
				measureDeferred('draftMode', pullRequestModel.validateDraftMode()),
			]);
			void deferredDataPromise.then(async ([
				status,
				requestedReviewers,
				branchInfo,
				mergeQueueMethod,
				isBranchUpToDateWithBase,
				mergeability,
				emailForCommit,
				coAuthors,
				hasReviewDraft,
			]) => {
				const latestTimelineEvents = [...(pullRequestModel.timelineEvents ?? timelineEvents)];
				const reviewers = parseReviewers(requestedReviewers!, latestTimelineEvents, pullRequest.author);
				const isCopilotOnBehalf = await isCopilotOnMyBehalf(pullRequest, currentUser, coAuthors);
				if (updateSequence !== this._updateSequence) {
					return;
				}
				this._existingReviewers = reviewers;
				// A base or head change during loading starts a newer comparison, which publishes the branch status itself,
				// with the mergeability and the auto-merge permission that depends on it.
				const isBranchStatusCurrent = branchStatusSequence === this._branchStatusSequence;
				if (isBranchStatusCurrent) {
					this._isBranchUpToDateWithBase = isBranchUpToDateWithBase;
				}
				await this._postMessage({
					command: 'pr.update',
					pullrequest: {
						status: status[0],
						reviewRequirement: status[1],
						isLocalHeadDeleted: !branchInfo,
						...(isBranchStatusCurrent ? {
							canUpdateBranch: this.getCanUpdateBranch(isBranchUpToDateWithBase),
							mergeable: mergeability.mergeability,
							// The pull request can be older than its merge state, which decides whether auto-merge can be enabled.
							...(mergeability.allowAutoMerge === undefined ? {} : { allowAutoMerge: mergeability.allowAutoMerge }),
						} : {}),
						reviewers,
						hasReviewDraft,
						...(this._stackLoaded ? {} : { mergeQueueMethod }),
						emailForCommit,
						currentUserReviewState: this.getCurrentUserReviewState(reviewers, currentUser),
						isCopilotOnMyBehalf: isCopilotOnBehalf,
					} satisfies Partial<PullRequest>,
				});
				const deferredTimingSummary = [...deferredTimings]
					.sort(([, firstDuration], [, secondDuration]) => secondDuration - firstDuration)
					.map(([name, duration]) => `${name}: ${Math.round(duration)}ms`)
					.join(', ');
				Logger.debug(`Deferred data timings: ${deferredTimingSummary}`, PullRequestOverviewPanel.ID);
			}, error => {
				Logger.error(`Failed to update deferred pull request data: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			});
			void this.refreshStack(true);
			const timelineStart = performance.now();
			void Promise.all([this._getTimeline(pullRequestModel), reviewRequestsPromise]).then(async ([events, requestedReviewers]) => {
				const reviewers = parseReviewers(requestedReviewers!, events, pullRequest.author);
				if (updateSequence !== this._updateSequence) {
					return;
				}
				this._existingReviewers = reviewers;
				await this._postMessage({
					command: 'pr.update',
					pullrequest: {
						events,
						reviewers,
						currentUserReviewState: this.getCurrentUserReviewState(reviewers, currentUser),
					} satisfies Partial<PullRequest>,
				});
				Logger.debug(`Deferred timeline loaded in ${Math.round(performance.now() - timelineStart)}ms`, PullRequestOverviewPanel.ID);
			}, error => {
				Logger.error(`Failed to update deferred timeline: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			});
			if (pullRequest.isResolved()) {
				this._folderRepositoryManager.checkBranchUpToDate(pullRequest, true);
			}
		} catch (e) {
			const message = vscode.l10n.t('Error loading pull request #{0}: {1}', pullRequestModel.number, formatError(e));
			Logger.error(message, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(message);
		}
	}

	private async fetchStackData(pullRequestModel: PullRequestModel): Promise<StackData> {
		const start = performance.now();
		// Auto-merge for the stack is loaded with the stack when the pull request is known to be in one, and after it otherwise.
		const prefetchedAutoMerge = pullRequestModel.item.stack ? this.fetchStackAutoMerge(pullRequestModel) : undefined;
		// The merge queue of the pull request's own base is only needed when it is not stacked, but that is not known yet.
		const [stack, baseMergeQueueMethod] = await Promise.all([
			pullRequestModel.getStack(),
			this._folderRepositoryManager.mergeQueueMethodForBranch(
				pullRequestModel.base.ref, pullRequestModel.remote.owner, pullRequestModel.remote.repositoryName),
		]);
		const stackAutoMerge = stack ? await (prefetchedAutoMerge ?? this.fetchStackAutoMerge(pullRequestModel)) : null;
		return {
			stack,
			mergeQueueMethod: stack ? stack.mergeQueueMethod : baseMergeQueueMethod,
			stackAutoMerge,
			start,
			duration: performance.now() - start,
		};
	}

	/** `null` when it could not be loaded, which should not keep the stack from being shown. */
	private async fetchStackAutoMerge(pullRequestModel: PullRequestModel): Promise<StackAutoMerge | null> {
		try {
			return await pullRequestModel.getStackAutoMerge();
		} catch (error) {
			Logger.error(`Failed to load auto-merge for the stack of #${pullRequestModel.number}: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			return null;
		}
	}

	/**
	 * Shows the stack, then, for a pull request that is not in one, the pull requests it could be stacked with,
	 * which take longer to find and are not needed to merge it.
	 */
	private async loadStack(pullRequestModel: PullRequestModel, updateSequence: number): Promise<void> {
		const prefetch = this._stackPrefetch;
		this._stackPrefetch = undefined;
		const isCurrent = () => !this.isDisposed && updateSequence === this._updateSequence;
		let stack: PullRequestStack | undefined;
		try {
			const data = await (prefetch?.updateSequence === updateSequence ? prefetch.data : this.fetchStackData(pullRequestModel));
			if (!isCurrent()) {
				return;
			}
			stack = data.stack;
			const linkedStack = stack && await this.linkStackEntries(pullRequestModel, stack);
			if (!isCurrent()) {
				return;
			}
			this._stackUpdateEligibility = getStackUpdateEligibility(stack);
			this._stackLoaded = true;
			this._loadedStack = linkedStack;
			if (stack) {
				this._stackRecommendation = undefined;
			}
			this._stackPullRequestNumbers = new Set([...(stack?.pullRequests ?? []), ...(this._stackRecommendation?.preview.stack.pullRequests ?? [])]
				.map(entry => entry.number));
			await this._postMessage({
				command: 'pr.update',
				pullrequest: {
					stack: linkedStack ?? null,
					stackLoaded: true,
					stackLoadError: false,
					stackAutoMerge: data.stackAutoMerge,
					canUpdateStack: this.canUpdateStack(pullRequestModel),
					mergeQueueMethod: data.mergeQueueMethod ?? null,
					// A recommendation that is shown stays until the search for a new one finishes.
					...(stack ? { stackRecommendation: null } : {}),
				} satisfies Partial<PullRequest>,
			});
			Logger.debug(`Stack of #${pullRequestModel.number} shown ${Math.round(performance.now() - data.start)}ms after it started loading (loading: ${Math.round(data.duration)}ms)`, PullRequestOverviewPanel.ID);
		} catch (error) {
			Logger.error(`Failed to load pull request stack: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			if (isCurrent()) {
				this._stackUpdateEligibility = undefined;
				this._stackRecommendation = undefined;
				this._loadedStack = undefined;
				void this._postMessage({
					command: 'pr.update',
					pullrequest: { stackLoadError: true, canUpdateStack: false, stackAutoMerge: null, stackRecommendation: null } satisfies Partial<PullRequest>,
				});
			}
			return;
		}
		if (stack || !isCurrent()) {
			return;
		}
		const recommendation = await this.findStackRecommendation(pullRequestModel);
		if (!isCurrent()) {
			return;
		}
		// The recommendation may have been dismissed while it was being found.
		this._stackRecommendation = this.isStackRecommendationDismissed(pullRequestModel) ? undefined : recommendation;
		this._stackPullRequestNumbers = new Set(this._stackRecommendation?.preview.stack.pullRequests.map(entry => entry.number));
		await this._postMessage({
			command: 'pr.update',
			pullrequest: { stackRecommendation: this._stackRecommendation?.preview ?? null } satisfies Partial<PullRequest>,
		});
	}

	private async linkStackEntries(pullRequestModel: PullRequestModel, stack: PullRequestStack): Promise<PullRequestStack> {
		const pullRequests = await Promise.all(stack.pullRequests.map(async entry => ({
			...entry,
			url: (await toOpenPullRequestWebviewUri({
				owner: pullRequestModel.remote.owner,
				repo: pullRequestModel.remote.repositoryName,
				pullRequestNumber: entry.number,
			})).toString(),
		})));
		return { ...stack, pullRequests };
	}

	/**
	 * The stack to show until it is loaded: the one already shown, when the pull request's stack has not changed,
	 * otherwise the one loaded with the pull request, without the merge status of its pull requests.
	 * @returns `null` when the pull request is not in a stack, and `undefined` when that is not known yet.
	 */
	private async getInitialStack(pullRequestModel: PullRequestModel): Promise<PullRequestStack | null | undefined> {
		const summary = pullRequestModel.item.stack;
		if (!summary) {
			return summary;
		}
		const loaded = this._loadedStack;
		const isUnchanged = loaded && loaded.position === summary.position && loaded.size === summary.size && loaded.base === summary.base
			&& loaded.pullRequests.length === summary.pullRequests.length
			&& loaded.pullRequests.every((entry, index) => {
				const { number, position, title, head, state, isDraft } = summary.pullRequests[index];
				return entry.number === number && entry.position === position && entry.title === title && entry.head === head
					&& entry.state === state && entry.isDraft === isDraft;
			});
		return isUnchanged ? loaded : this.linkStackEntries(pullRequestModel, summary);
	}

	/**
	 * Finds pull requests that could be stacked with this one, with the preview linked to them.
	 * Failing to find them does not affect the stack.
	 */
	private async findStackRecommendation(pullRequestModel: PullRequestModel): Promise<StackRecommendation | undefined> {
		if (!this._canUpdateStackAccess || this.isStackRecommendationDismissed(pullRequestModel)) {
			return;
		}
		try {
			const start = performance.now();
			const recommendation = await getStackRecommendation(pullRequestModel);
			Logger.debug(`Looked for pull requests to stack with #${pullRequestModel.number} in ${Math.round(performance.now() - start)}ms`, PullRequestOverviewPanel.ID);
			if (!recommendation) {
				return;
			}
			Logger.debug(`Pull request #${pullRequestModel.number} can be stacked as ${recommendation.pullRequestNumbers.map(number => `#${number}`).join(', ')}`, PullRequestOverviewPanel.ID);
			return { ...recommendation, preview: { ...recommendation.preview, stack: await this.linkStackEntries(pullRequestModel, recommendation.preview.stack) } };
		} catch (error) {
			Logger.error(`Failed to find pull requests to stack with #${pullRequestModel.number}: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			return;
		}
	}

	private isStackRecommendationDismissed(pullRequestModel: PullRequestModel): boolean {
		return this._dismissedStackRecommendations.has(this.getStackRecommendationKey(pullRequestModel));
	}

	private getStackRecommendationKey(pullRequestModel: PullRequestModel): string {
		return panelKey(pullRequestModel.remote.owner, pullRequestModel.remote.repositoryName, pullRequestModel.number).toLowerCase();
	}

	public override async refreshPanel(): Promise<void> {
		if (this.isDisposed || !this._panel.visible || this._refreshing) {
			return;
		}
		this._refreshing = true;
		try {
			const pullRequest = await this.resolveModel(this._identity);
			// The panel can be closed while the pull request is resolved, such as when merging it checks out the default branch.
			if (this.isDisposed) {
				return;
			}
			if (!pullRequest) {
				throw new Error(
					`Failed to resolve Pull Request #${this._identity.number} in ${this._identity.owner}/${this._identity.repo}`,
				);
			}
			await this.updateItem(pullRequest);
		} catch (error) {
			if (this.isDisposed) {
				Logger.debug(`Pull request description closed while refreshing: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			} else {
				vscode.window.showErrorMessage(`Error refreshing pull request description: ${formatError(error)}`);
			}
		} finally {
			this._refreshing = false;
		}
	}

	/**
	 * Override to resolve pull requests instead of issues.
	 */
	protected override async resolveModel(identity: UnresolvedIdentity): Promise<PullRequestModel | undefined> {
		return this._folderRepositoryManager.resolvePullRequest(
			identity.owner,
			identity.repo,
			identity.number,
			false,
			'overview',
		);
	}

	protected override getItemTypeName(): string {
		return 'Pull Request';
	}

	protected override getPreview(repository: GitHubRepository, number: number): Promise<PullRequestPreview> {
		return repository.getPullRequestPreview(number, PullRequestOverviewPanel.isMultiRepoWorkspace());
	}

	private getBranchLabels(pullRequest: PullRequestModel, baseRef: string = pullRequest.base.ref): { base: string; head: string } {
		return getPullRequestBranchLabels(
			pullRequest.remote.repositoryName,
			{ owner: pullRequest.base.owner, ref: baseRef },
			pullRequest.head ?? undefined,
			PullRequestOverviewPanel.isMultiRepoWorkspace(),
		);
	}

	public override async updateWithIdentity(
		identity: UnresolvedIdentity,
		pullRequestModel?: PullRequestModel | Promise<PullRequestModel>,
		progressLocation?: string
	): Promise<void> {
		await super.updateWithIdentity(identity, pullRequestModel, progressLocation);

		// Notify that this PR overview is now active
		if (!this.isDisposed && this._item) {
			PullRequestOverviewPanel._onVisible.fire(this._item);
		}
	}

	protected override async _onDidReceiveMessage(message: IRequestMessage<any>) {
		const result = await super._onDidReceiveMessage(message);
		if (result !== this.MESSAGE_UNHANDLED) {
			return;
		}
		switch (message.command) {
			case 'pr.checkout':
				return this.checkoutPullRequest(message);
			case 'pr.merge':
				return this.mergePullRequest(message);
			case 'pr.merge-stack':
				return PullRequestReviewCommon.mergeStack(this.getReviewContext(), message);
			case 'pr.unstack-all':
				return this.unstackAll(message);
			case 'pr.update-stack':
				return this.updateStack(message);
			case 'pr.create-recommended-stack':
				return this.createRecommendedStack(message);
			case 'pr.dismiss-stack-recommendation':
				return this.dismissStackRecommendation(message);
			case 'pr.change-email':
				return this.changeEmail(message);
			case 'pr.deleteBranch':
				return this.deleteBranch(message);
			case 'pr.readyForReview':
				return this.setReadyForReview(message);
			case 'pr.readyForReviewAndMerge':
				return this.setReadyForReviewAndMerge(message);
			case 'pr.convertToDraft':
				return this.setConvertToDraft(message);
			case 'pr.approve':
				return this.approvePullRequestMessage(message);
			case 'pr.request-changes':
				return this.requestChangesMessage(message);
			case 'pr.checkout-default-branch':
				return this.checkoutDefaultBranch(message);
			case 'pr.apply-patch':
				return this.applyPatch(message);
			case 'pr.open-diff':
				return this.openDiff(message);
			case 'pr.open-changes':
				return this.openChanges(message);
			case 'pr.view-changes':
				return this.viewChanges(message);
			case 'pr.resolve-comment-thread':
				return this.resolveCommentThread(message);
			case 'pr.checkMergeability':
				return this._replyMessage(message, await this._item.getMergeability());
			case 'pr.change-reviewers':
				return this.changeReviewers(message);
			case 'pr.update-automerge':
				return this.updateAutoMerge(message);
			case 'pr.update-stack-automerge':
				return this.updateStackAutoMerge(message);
			case 'pr.dequeue':
				return this.dequeue(message);
			case 'pr.enqueue':
				return this.enqueue(message);
			case 'pr.update-branch':
				return this.updateBranch(message);
			case 'pr.gotoChangesSinceReview':
				return this.gotoChangesSinceReview(message);
			case 'pr.re-request-review':
				return this.reRequestReview(message);
			case 'pr.add-reviewer-copilot':
				return this.addReviewerCopilot(message);
			case 'pr.revert':
				return this.revert(message);
			case 'pr.open-session-log':
				return this.openSessionLog(message);
			case 'pr.cancel-coding-agent':
				return this.cancelCodingAgent(message);
			case 'pr.view-check-logs':
				return this.viewCheckLogs(message);
			case 'pr.open-check-details':
				return PullRequestReviewCommon.openCheckDetails(this.getReviewContext(), message);
			case 'pr.fix-checks-in-session':
				return this.fixChecksInSession(message);
			case 'pr.address-comments-in-session':
				return this.addressCommentsInSession(message);
			case 'pr.approve-workflow-runs':
				return this.approveWorkflowRuns(message);
			case 'pr.openCommitChanges':
				return this.openCommitChanges(message);
			case 'pr.delete-review':
				return this.deleteReview(message);
			case 'pr.generate-description':
				return this.generateDescription(message);
			case 'pr.cancel-generate-description':
				return this.cancelGenerateDescription();
			case 'pr.change-base-branch':
				return this.changeBaseBranch(message);
			case 'pr.open-diff-from-link':
				return this.openDiffFromLink(message);
			case 'pr.add-attestation-commit':
				return this.addAttestationCommitMessage(message);
		}
	}

	private async addAttestationCommitMessage(message: IRequestMessage<void>): Promise<void> {
		const result = await addAttestationCommit(this._folderRepositoryManager, this._item);
		this._replyMessage(message, { success: !!result, sha: result?.sha });
	}

	private gotoChangesSinceReview(message: IRequestMessage<void>): Promise<void> {
		if (!this._item.showChangesSinceReview) {
			this._item.showChangesSinceReview = true;
		} else {
			PullRequestModel.openChanges(this._folderRepositoryManager, this._item);
		}
		return this._replyMessage(message, {});
	}

	private async changeReviewers(message: IRequestMessage<void>): Promise<void> {
		let quickPick: vscode.QuickPick<vscode.QuickPickItem & {
			user?: IAccount | ITeam | undefined;
		}> | undefined;
		let reviewersChanged = false;

		try {
			const teamsCount = await this._folderRepositoryManager.getOrgTeamsCount(this._item.githubRepository);
			quickPick = await reviewersQuickPick(this._folderRepositoryManager, this._item.remote.remoteName, this._item.base.isInOrganization, teamsCount, this._item.author, this._existingReviewers, this._item.suggestedReviewers);
			quickPick.busy = false;
			const acceptPromise: Promise<(IAccount | ITeam)[]> = asPromise<void>(quickPick.onDidAccept).then(() => {
				const pickedReviewers: (IAccount | ITeam)[] | undefined = quickPick?.selectedItems.filter(item => item.user).map(item => item.user) as (IAccount | ITeam)[];
				return pickedReviewers;
			});
			const hidePromise = asPromise<void>(quickPick.onDidHide);
			const allReviewers = await Promise.race<(IAccount | ITeam)[] | void>([acceptPromise, hidePromise]);
			quickPick.busy = true;
			quickPick.enabled = false;

			if (allReviewers) {
				const newUserReviewers: IAccount[] = [];
				const newTeamReviewers: ITeam[] = [];
				allReviewers.forEach(reviewer => {
					const newReviewers: (IAccount | ITeam)[] = isITeam(reviewer) ? newTeamReviewers : newUserReviewers;
					newReviewers.push(reviewer);
				});

				const removedUserReviewers: IAccount[] = [];
				const removedTeamReviewers: ITeam[] = [];
				this._existingReviewers.forEach(existing => {
					let newReviewers: (IAccount | ITeam)[] = isITeam(existing.reviewer) ? newTeamReviewers : newUserReviewers;
					let removedReviewers: (IAccount | ITeam)[] = isITeam(existing.reviewer) ? removedTeamReviewers : removedUserReviewers;
					if (!newReviewers.find(newTeamReviewer => newTeamReviewer.id === existing.reviewer.id)) {
						removedReviewers.push(existing.reviewer);
					}
				});

				await this._item.requestReview(newUserReviewers, newTeamReviewers);
				await this._item.deleteReviewRequest(removedUserReviewers, removedTeamReviewers);
				const addedReviewers: ReviewState[] = allReviewers.map(selected => {
					return {
						reviewer: selected,
						state: 'REQUESTED',
					};
				});

				this._existingReviewers = addedReviewers;
				await this._replyMessage(message, {
					reviewers: addedReviewers,
				});
				reviewersChanged = true;
			}
		} catch (e) {
			Logger.error(formatError(e), PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(formatError(e));
		} finally {
			quickPick?.hide();
			quickPick?.dispose();
		}
		// Refresh after the quick pick is closed so that it doesn't stay open while the timeline loads.
		if (reviewersChanged) {
			await this.refreshTimeline();
		}
	}

	private async applyPatch(message: IRequestMessage<{ comment: IComment }>): Promise<void> {
		try {
			if (!await confirmForkTrust(this._item)) {
				return this._replyMessage(message, {});
			}

			const comment = message.args.comment;
			const regex = /```diff\n([\s\S]*)\n```/g;
			const matches = regex.exec(comment.body);

			const tempUri = vscode.Uri.joinPath(this._folderRepositoryManager.repository.rootUri, '.git', `${comment.id}.diff`);

			const encoder = new TextEncoder();

			await vscode.workspace.fs.writeFile(tempUri, encoder.encode(matches![1]));
			await this._folderRepositoryManager.repository.apply(tempUri.fsPath);
			await vscode.workspace.fs.delete(tempUri);
			vscode.window.showInformationMessage('Patch applied!');
		} catch (e) {
			Logger.error(`Applying patch failed: ${e}`, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(`Applying patch failed: ${formatError(e)}`);
		}
		return this._replyMessage(message, {});
	}

	protected override fetchTimelineEvents(item: PullRequestModel): Promise<TimelineEvent[] | undefined> {
		return item.getTimelineEvents();
	}

	private async openDiff(message: IRequestMessage<{ comment: IComment }>): Promise<void> {
		try {
			const comment = message.args.comment;
			return PullRequestModel.openDiffFromComment(this._folderRepositoryManager, this._item, comment);
		} catch (e) {
			Logger.error(`Open diff view failed: ${formatError(e)}`, PullRequestOverviewPanel.ID);
		}
	}

	private async openDiffFromLink(message: IRequestMessage<OpenLocalFileArgs>): Promise<void> {
		try {
			const { file, startLine } = message.args;
			const fileChanges = await this._item.getFileChangesInfo(this._folderRepositoryManager.repository);
			const change = fileChanges.find(
				fileChange => fileChange.fileName === file || fileChange.previousFileName === file,
			);

			if (change) {

				const pathSegments = file.split('/');
				// GitHub line numbers are 1-indexed, VSCode selection API is 0-indexed
				await PullRequestModel.openDiff(
					this._folderRepositoryManager,
					this._item,
					change,
					pathSegments[pathSegments.length - 1],
					startLine - 1,
				);
				return;
			}
			Logger.warn(`Could not find file ${file} in PR changes`, PullRequestOverviewPanel.ID);
		} catch (e) {
			Logger.error(`Open diff from link failed: ${formatError(e)}`, PullRequestOverviewPanel.ID);
		}

		// Fallback to opening external URL
		await openWithDefaultExternalOpener(vscode.Uri.parse(message.args.href));
	}

	private async openSessionLog(message: IRequestMessage<{ link: SessionLinkInfo }>): Promise<void> {
		try {
			const resource = SessionIdForPr.getResource(this._item.number, message.args.link.sessionIndex);
			await vscode.commands.executeCommand('vscode.open', resource);
		} catch (e) {
			Logger.error(`Open session log view failed: ${formatError(e)}`, PullRequestOverviewPanel.ID);
		}
		return this._replyMessage(message, {});
	}

	private async viewCheckLogs(message: IRequestMessage<{ status: PullRequestCheckStatus }>): Promise<void> {
		try {
			const { status } = message.args;
			if (!status.databaseId) {
				return this._replyMessage(message, { error: 'Logs are only available for GitHub Actions check runs.' });
			}
			const uri = toCheckRunLogUri({
				owner: this._item.remote.owner,
				repo: this._item.remote.repositoryName,
				checkRunDatabaseId: status.databaseId,
				checkName: status.context,
			});

			await vscode.window.showTextDocument(uri, { preview: true, preserveFocus: false });
			return this._replyMessage(message, {});
		} catch (e) {
			Logger.error(`View check run logs failed: ${formatError(e)}`, PullRequestOverviewPanel.ID);
			return this._replyMessage(message, { error: formatError(e) });
		}
	}

	private async fixChecksInSession(message: IRequestMessage<void>): Promise<void> {
		/* __GDPR__
			"pr.fixChecksInSession" : {}
		*/
		this._telemetry.sendTelemetryEvent('pr.fixChecksInSession');
		try {
			await fixChecksInSession(this._item, this._folderRepositoryManager.context.globalStorageUri);
		} catch (e) {
			Logger.error(`Fix checks in session failed: ${formatError(e)}`, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Unable to fix the checks in the session: {0}', formatError(e)));
		}
		return this._replyMessage(message, {});
	}

	private async addressCommentsInSession(message: IRequestMessage<void>): Promise<void> {
		/* __GDPR__
			"pr.addressCommentsInSession" : {}
		*/
		this._telemetry.sendTelemetryEvent('pr.addressCommentsInSession');
		try {
			// The lines that comments are on are only those of the checked out files when the pull request is checked out.
			const checkoutRoot = this._item.equals(this._folderRepositoryManager.activePullRequest) ? this._folderRepositoryManager.repository.rootUri : undefined;
			await addressCommentsInSession(this._item, checkoutRoot);
		} catch (e) {
			Logger.error(`Address comments in session failed: ${formatError(e)}`, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Unable to address the comments in the session: {0}', formatError(e)));
		}
		return this._replyMessage(message, {});
	}

	private async approveWorkflowRuns(message: IRequestMessage<ApproveWorkflowRunsArgs>): Promise<void> {
		const results = await Promise.allSettled(message.args.workflowRunIds.map(id => this._item.githubRepository.approveWorkflowRun(id)));
		const failure = results.find((result): result is PromiseRejectedResult => result.status === 'rejected');
		if (failure) {
			Logger.error(`Approving workflow runs failed: ${formatError(failure.reason)}`, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Approving workflows failed. {0}', formatError(failure.reason)));
		}
		// Refresh the checks even after a failure, since some of the workflows may have been approved.
		try {
			const [status, reviewRequirement] = await this._item.getStatusChecks();
			const reply: ApproveWorkflowRunsReply = { status, reviewRequirement };
			return this._replyMessage(message, reply);
		} catch (e) {
			Logger.error(`Refreshing checks after approving workflow runs failed: ${formatError(e)}`, PullRequestOverviewPanel.ID);
			return this._throwError(message, formatError(e));
		}
	}

	private async cancelCodingAgent(message: IRequestMessage<TimelineEvent>): Promise<void> {
		try {
			let result = false;
			if (message.args.event !== EventType.CopilotStarted) {
				return this._replyMessage(message, { success: false, error: 'Invalid event type' });
			} else {
				const copilotApi = await getCopilotApi(this._folderRepositoryManager.credentialStore, this._telemetry, this._item.remote.authProviderId);
				if (copilotApi) {
					const session = (await copilotApi.getAllSessions(this._item.id))[0];
					if (session.state !== 'completed') {
						result = await this._item.githubRepository.cancelWorkflow(session.workflow_run_id);
					}
				}
			}
			// need to wait until we get the updated timeline events
			let events: TimelineEvent[] = [];
			if (result) {
				do {
					events = await this._getTimeline();
				} while (copilotEventToStatus(mostRecentCopilotEvent(events)) !== CopilotPRStatus.Completed && await new Promise<boolean>(c => setTimeout(() => c(true), 2000)));
			}
			const reply: CancelCodingAgentReply = {
				events
			};
			this._replyMessage(message, reply);
		} catch (e) {
			Logger.error(`Cancelling coding agent failed: ${formatError(e)}`, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Cannot cancel coding agent'));
			const reply: CancelCodingAgentReply = {
				events: [],
			};
			this._replyMessage(message, reply);
		}
	}

	private async openCommitChanges(message: IRequestMessage<OpenCommitChangesArgs>): Promise<void> {
		try {
			const { commitSha } = message.args;
			const fileSystemProvider = getGitHubCommitFileSystemProvider();
			if (!fileSystemProvider) {
				throw new Error('GitHub commit file system provider is not initialized.');
			}
			fileSystemProvider.registerGitHubRepository(this._item.githubRepository);
			await PullRequestModel.openCommitChanges(this._extensionUri, this._item.githubRepository, commitSha);
			await this._replyMessage(message, {});
		} catch (error) {
			Logger.error(`Failed to open commit changes: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Failed to open commit changes: {0}', formatError(error)));
			await this._throwError(message, formatError(error));
		}
	}

	private async openChanges(message: IRequestMessage<{ openToTheSide?: boolean }>): Promise<void> {
		const openToTheSide = message.args?.openToTheSide || false;
		try {
			await PullRequestModel.openChanges(this._folderRepositoryManager, this._item, openToTheSide);
			await this._replyMessage(message, {});
		} catch (error) {
			Logger.error(`Failed to open changes: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Failed to open changes: {0}', formatError(error)));
			await this._throwError(message, formatError(error));
		}
	}

	private async viewChanges(message: IRequestMessage<void>): Promise<void> {
		try {
			const fileSystemProvider = getGitHubCommitFileSystemProvider();
			if (!fileSystemProvider) {
				throw new Error('GitHub commit file system provider is not initialized.');
			}
			fileSystemProvider.registerGitHubRepository(this._item.githubRepository);
			// Match the overview tab title; the changes editor adds its own icon and file count.
			await PullRequestModel.openReadonlyChanges(this._folderRepositoryManager, this._item, this.getCurrentTitle());
			await this._replyMessage(message, {});
		} catch (error) {
			Logger.error(`Failed to view changes: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Failed to view changes: {0}', formatError(error)));
			await this._throwError(message, formatError(error));
		}
	}

	private resolveCommentThread(message: IRequestMessage<{ threadId: string, toResolve: boolean, thread: IComment[] }>) {
		// Serialize resolve/unresolve operations so that concurrent calls don't race.
		// Each call fetches the full timeline after its mutation, and without serialization
		// a stale timeline response from an earlier call can overwrite a newer one.
		// Normalize any prior rejection so one unexpected failure does not permanently
		// block later resolve/unresolve requests from running.
		this._resolveCommentThreadQueue = this._resolveCommentThreadQueue
			.catch(error => {
				Logger.error(`Resolve comment thread queue failed: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			})
			.then(async () => {
				try {
					if (message.args.toResolve) {
						await this._item.resolveReviewThread(message.args.threadId);
					}
					else {
						await this._item.unresolveReviewThread(message.args.threadId);
					}
					const timelineEvents = await this._getTimeline();
					this._replyMessage(message, timelineEvents);
				} catch (e) {
					Logger.error(`Failed to ${message.args.toResolve ? 'resolve' : 'unresolve'} comment thread: ${formatError(e)}`, PullRequestOverviewPanel.ID);
					vscode.window.showErrorMessage(vscode.l10n.t('Failed to {0} comment thread: {1}', message.args.toResolve ? 'resolve' : 'unresolve', formatError(e)));
					this._replyMessage(message, undefined);
				}
			});
	}

	/**
	 * Restored panels can keep a remote-only model after upgrading to a local repository.
	 * Local actions such as checkout need the model owned by that repository.
	 */
	private async getItemForFolderRepositoryManager(): Promise<PullRequestModel> {
		const item = this._item;
		const manager = this._folderRepositoryManager;
		if (manager.gitHubRepositories.includes(item.githubRepository)) {
			return item;
		}
		const localItem = await manager.resolvePullRequest(item.remote.owner, item.remote.repositoryName, item.number, true, 'overview');
		if (!localItem || this.isDisposed || item !== this._item) {
			return this._item;
		}
		await this.updateItem(localItem);
		return localItem;
	}

	private async checkoutPullRequest(message: IRequestMessage<undefined>): Promise<void> {
		try {
			await vscode.commands.executeCommand('pr.pick', await this.getItemForFolderRepositoryManager());
		} catch (e) {
			Logger.error(`Failed to check out pull request: ${formatError(e)}`, PullRequestOverviewPanel.ID);
		}
		const isCurrentlyCheckedOut = this._item.equals(this._folderRepositoryManager.activePullRequest);
		return this._replyMessage(message, { isCurrentlyCheckedOut });
	}

	private updateStack(message: IRequestMessage<undefined>): Promise<void> {
		return updatePullRequestStack({
			item: this._item,
			folderRepositoryManager: this._folderRepositoryManager,
			replyMessage: (request, response) => this._replyMessage(request, response),
			throwError: (request, error) => this._throwError(request, error),
			getCheckedOutPullRequestNumber: () => this.getCheckedOutPullRequestNumber(this._item),
			getStackRepository: () => this.getStackRepository(this._item),
		}, message);
	}

	private async createRecommendedStack(message: IRequestMessage<CreateRecommendedStackArgs>): Promise<void> {
		const changed = vscode.l10n.t('The pull requests that can be stacked have changed. Review the stack and try again.');
		try {
			const recommendation = this._stackRecommendation;
			const previewed = message.args?.pullRequests;
			const recommended = recommendation?.preview.stack.pullRequests.map(entry => entry.number);
			if (!recommendation || !Array.isArray(previewed) || previewed.length !== recommended!.length
				|| previewed.some((number, index) => number !== recommended![index])) {
				throw new Error(changed);
			}
			const access = await this._folderRepositoryManager.getPullRequestRepositoryAccessAndMergeMethods(this._item);
			if (!access.hasWritePermission) {
				throw new Error(vscode.l10n.t('You do not have permission to stack these pull requests.'));
			}
			const repository = this._item.githubRepository;
			const pullRequests = await Promise.all(recommendation.pullRequestNumbers.map(async number => {
				const pullRequest = await repository.getPullRequest(number, 'createRecommendedStack');
				if (!pullRequest) {
					throw new Error(vscode.l10n.t('Unable to load pull request #{0}.', number));
				}
				return pullRequest;
			}));
			const ordered = orderStackablePullRequests(pullRequests);
			if (!ordered || ordered.some((pullRequest, index) => pullRequest.number !== recommendation.pullRequestNumbers[index])) {
				throw new Error(changed);
			}
			const candidate = await getStackCandidateForPullRequests(ordered);
			if ((candidate.stackNumber !== undefined) !== (recommendation.preview.existingStackSize !== undefined)) {
				throw new Error(changed);
			}
			const autoMerge = ordered.filter(pullRequest => pullRequest.autoMerge);
			const autoMergeChoice = await chooseStackAutoMerge(ordered);
			if (!autoMergeChoice) {
				await this._replyMessage(message, {});
				return;
			}
			Logger.appendLine(`Stacking ${ordered.map(pullRequest => `#${pullRequest.number}`).join(', ')} as recommended for #${this._item.number}`, PullRequestOverviewPanel.ID);
			await addPullRequestsToStack(ordered, candidate, autoMerge.map(pullRequest => pullRequest.number), autoMergeChoice.stackAutoMergeMethod);
			await this._replyMessage(message, {});
		} catch (error) {
			Logger.error(`Failed to stack the recommended pull requests: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			await this._throwError(message, formatError(error));
			// Show what can be stacked now, in case that is why it failed.
			void this.refreshStack();
		}
	}

	private async dismissStackRecommendation(message: IRequestMessage<undefined>): Promise<void> {
		this._dismissedStackRecommendations.add(this.getStackRecommendationKey(this._item));
		this._stackRecommendation = undefined;
		// A recommendation is only found for a pull request that is not in a stack, so no other pull requests are shown.
		this._stackPullRequestNumbers = new Set();
		await this._replyMessage(message, {});
	}

	private async unstackAll(message: IRequestMessage<undefined>): Promise<void> {
		let acquiredLockKey: string | undefined;
		try {
			const access = await this._folderRepositoryManager.getPullRequestRepositoryAccessAndMergeMethods(this._item);
			if (!access.hasWritePermission) {
				throw new Error(vscode.l10n.t('You do not have permission to unstack these pull requests.'));
			}
			const stack = await this._item.getStack();
			if (!stack || !stack.pullRequests.some(pr => pr.state !== GithubItemStateEnum.Merged)) {
				throw new Error(vscode.l10n.t('No unmerged pull requests are available to unstack.'));
			}
			const expectedPullRequests = stack.pullRequests.map(pr => pr.number);
			const lockKey = stackLockKey(this._item, stack);
			if (lockedStacks.has(lockKey)) {
				throw new Error(vscode.l10n.t('The pull request stack is already being updated.'));
			}
			const action = vscode.l10n.t('Unstack all');
			const answer = await vscode.window.showWarningMessage(
				vscode.l10n.t('Unstack all eligible pull requests?'),
				{
					modal: true,
					detail: vscode.l10n.t('Eligible open, draft, and closed pull requests will be removed from this stack. Their base branches will not change. Merged, queued, and currently merging pull requests will remain in the stack.'),
				},
				action,
			);
			if (answer !== action) {
				await this._replyMessage(message, { cancelled: true } satisfies UnstackAllResult);
				return;
			}
			if (lockedStacks.has(lockKey)) {
				throw new Error(vscode.l10n.t('The pull request stack is already being updated.'));
			}
			acquiredLockKey = lockKey;
			lockedStacks.add(acquiredLockKey);
			const remainingPullRequests = await this._item.githubRepository.unstackAll(this._item.number, expectedPullRequests);
			await this._replyMessage(message, { cancelled: false, remainingPullRequests } satisfies UnstackAllResult);
			if (remainingPullRequests.length === stack.size) {
				void vscode.window.showInformationMessage(vscode.l10n.t('No pull requests were unstacked. Merged, queued, or currently merging pull requests remain in the stack.'));
			} else {
				void vscode.window.showInformationMessage(vscode.l10n.t('Eligible pull requests unstacked. {0} merged, queued, or currently merging pull requests remain in the stack.', remainingPullRequests.length));
			}
		} catch (error) {
			Logger.error(`Failed to unstack pull requests: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			void vscode.window.showErrorMessage(vscode.l10n.t('Unable to unstack pull requests: {0}', formatError(error)));
			await this._throwError(message, formatError(error));
		} finally {
			if (acquiredLockKey) {
				lockedStacks.delete(acquiredLockKey);
			}
		}
	}

	private async mergePullRequest(
		message: IRequestMessage<MergeArguments>,
	): Promise<void> {
		const { title, description, method, email } = message.args;
		const item = this._item;
		try {
			const result = await item.merge(this._folderRepositoryManager.repository, title, description, method, email);

			if (!result.merged) {
				vscode.window.showErrorMessage(`Merging pull request failed: ${result.message}`);
			}

			const mergeResult: MergeResult = {
				state: result.merged ? GithubItemStateEnum.Merged : GithubItemStateEnum.Open,
				revertable: result.merged,
				events: result.timeline
			};
			this._replyMessage(message, mergeResult);
			if (result.merged) {
				const branchDeletionMessage = await deferAutoStashRestore(this._folderRepositoryManager.repository, () => PullRequestReviewCommon.handleBranchDeletionAfterMerge(this._folderRepositoryManager, item));
				if (branchDeletionMessage) {
					this.refreshPanel();
					this._postMessage(branchDeletionMessage);
				}
			}
		} catch (e) {
			vscode.window.showErrorMessage(`Unable to merge pull request. ${formatError(e)}`);
			this._throwError(message, '');
		}
	}

	private async changeEmail(message: IRequestMessage<string>): Promise<void> {
		const email = await pickEmail(this._item.githubRepository, message.args);
		if (email) {
			this._folderRepositoryManager.saveLastUsedEmail(email);
		}
		return this._replyMessage(message, email ?? message.args);
	}

	private async deleteBranch(message: IRequestMessage<any>) {
		const item = this._item;
		const result = await deferAutoStashRestore(this._folderRepositoryManager.repository, () => PullRequestReviewCommon.deleteBranch(this._folderRepositoryManager, item));
		if (!result.isReply) {
			this.refreshPanel();
		}
		await this._replyMessage(message, result.message);
	}

	private async setReadyForReview(message: IRequestMessage<{}>): Promise<void> {
		return PullRequestReviewCommon.setReadyForReview(this.getReviewContext(), message);
	}

	private async setReadyForReviewAndMerge(message: IRequestMessage<{ mergeMethod: MergeMethod }>): Promise<void> {
		await PullRequestReviewCommon.setReadyForReviewAndMerge(this.getReviewContext(), message);
		// The draft change refreshes the panel before the approval and auto-merge are done.
		await this.refreshTimeline();
	}

	private async setConvertToDraft(message: IRequestMessage<{}>): Promise<void> {
		return PullRequestReviewCommon.setConvertToDraft(this.getReviewContext(), message);
	}

	private async readyForReviewCommand(): Promise<void> {
		return PullRequestReviewCommon.readyForReviewCommand(this.getReviewContext());
	}

	private async readyForReviewAndMergeCommand(context: { mergeMethod: MergeMethod }): Promise<void> {
		await PullRequestReviewCommon.readyForReviewAndMergeCommand(this.getReviewContext(), context);
		await this.refreshTimeline();
	}

	/** Merges with, or opens the merge confirmation for, a method chosen from a merge button's menu. */
	private async selectMergeMethod(method: MergeMethod, mergeNow: boolean): Promise<void> {
		await this._postMessage({ command: 'pr.select-merge-method', method, mergeNow });
	}

	private async checkoutDefaultBranch(message: IRequestMessage<string>): Promise<void> {
		const context = this.getReviewContext();
		return deferAutoStashRestore(this._folderRepositoryManager.repository, () => PullRequestReviewCommon.checkoutDefaultBranch(context, message));
	}

	private async doReviewCommand(context: { body: string }, reviewType: ReviewType, action: (body: string) => Promise<ReviewEvent>, additionalEvents?: TimelineEvent[]) {
		const result = await PullRequestReviewCommon.doReviewCommand(
			this.getReviewContext(),
			context,
			reviewType,
			!additionalEvents?.length,
			action,
			additionalEvents,
		);
		if (result) {
			this.tryScheduleCopilotRefresh(result.body, result.state);
		}
	}

	private async doReviewMessage(message: IRequestMessage<string>, action: (body) => Promise<ReviewEvent>, additionalEvents?: TimelineEvent[]) {
		const result = await PullRequestReviewCommon.doReviewMessage(
			this.getReviewContext(),
			message,
			// When we already have the just-pushed attestation commit locally, skip the
			// extra full-timeline fetch and let the webview splice it in itself.
			!additionalEvents?.length,
			action,
			additionalEvents,
		);
		if (result) {
			this.tryScheduleCopilotRefresh(result.body, result.state);
		}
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
		// Pass the attestation sha as the expected remote head so the approve
		// check waits for GitHub's PR API to catch up to *our* commit (a
		// concurrent third-party push would still be rejected).
		await this.doReviewMessage(forwarded, (b) => action(b, attestationSha), attestationEvent ? [attestationEvent] : undefined);
	}

	private approvePullRequest(body: string, expectedRemoteHead?: string): Promise<ReviewEvent> {
		return this._item.approve(this._folderRepositoryManager.repository, body, expectedRemoteHead);
	}

	private approvePullRequestMessage(message: IRequestMessage<SubmitReviewArgs>): Promise<void> {
		return this.doReviewMessageWithAttestation(message, (body, expectedRemoteHead) => this.approvePullRequest(body, expectedRemoteHead));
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

	private requestChangesCommand(context: { body: string }): Promise<void> {
		return this.doReviewCommand(context, ReviewType.RequestChanges, (body) => this.requestChanges(body));
	}

	private requestChangesMessage(message: IRequestMessage<SubmitReviewArgs>): Promise<void> {
		return this.doReviewMessageWithAttestation(message, (body) => this.requestChanges(body));
	}

	private submitReview(body: string): Promise<ReviewEvent> {
		return this._item.submitReview(ReviewEventEnum.Comment, body);
	}

	private submitReviewCommand(context: { body: string }) {
		return this.doReviewCommand(context, ReviewType.Comment, (body) => this.submitReview(body));
	}

	protected override submitReviewMessage(message: IRequestMessage<SubmitReviewArgs>) {
		return this.doReviewMessageWithAttestation(message, (body) => this.submitReview(body));
	}

	private async reRequestReview(message: IRequestMessage<string>): Promise<void> {
		await PullRequestReviewCommon.reRequestReview(this.getReviewContext(), message);
		await this.refreshTimeline();
	}

	private async addReviewerCopilot(message: IRequestMessage<void>): Promise<void> {
		try {
			const copilotUser = this._assignableUsers[this._item.remote.remoteName]?.find(user => COPILOT_ACCOUNTS[user.login]);
			if (copilotUser) {
				await this._item.requestReview([COPILOT_REVIEWER_ACCOUNT], []);
				const newReviewers = await this._item.getReviewRequests();
				this._existingReviewers = parseReviewers(newReviewers!, await this._item.getTimelineEvents(), this._item.author);
				const reply: ChangeReviewersReply = {
					reviewers: this._existingReviewers
				};
				await this._replyMessage(message, reply);
				await this.refreshTimeline();
			} else {
				this._throwError(message, 'Copilot reviewer not found.');
			}
		} catch (e) {
			vscode.window.showErrorMessage(formatError(e));
			this._throwError(message, formatError(e));
		}
	}

	private async revert(message: IRequestMessage<string>): Promise<void> {
		await this._folderRepositoryManager.createPullRequestHelper.revert(this._telemetry, this._extensionUri, this._folderRepositoryManager, this._item, async (pullRequest) => {
			const result: Partial<PullRequest> = { revertable: !pullRequest };
			return this._replyMessage(message, result);
		});
	}

	private async updateAutoMerge(message: IRequestMessage<{ autoMerge?: boolean, autoMergeMethod: MergeMethod }>): Promise<void> {
		let replyMessage: { autoMerge: boolean, autoMergeMethod?: MergeMethod };
		if (!message.args.autoMerge && !this._item.autoMerge) {
			replyMessage = { autoMerge: false };
		} else if ((message.args.autoMerge === false) && this._item.autoMerge) {
			await this._item.disableAutoMerge();
			replyMessage = { autoMerge: this._item.autoMerge };
		} else {
			if (this._item.autoMerge && message.args.autoMergeMethod !== this._item.autoMergeMethod) {
				await this._item.disableAutoMerge();
			}
			await this._item.enableAutoMerge(message.args.autoMergeMethod);
			replyMessage = { autoMerge: this._item.autoMerge, autoMergeMethod: this._item.autoMergeMethod };
		}
		await this._replyMessage(message, replyMessage);
		await this.refreshTimeline();
	}

	/**
	 * Enables or disables the auto-merge request that covers this pull request together with the unmerged pull requests
	 * below it, and replies with the request as it is now, also when the change failed.
	 */
	private async updateStackAutoMerge(message: IRequestMessage<UpdateStackAutoMergeArgs>): Promise<void> {
		const { autoMerge, autoMergeMethod, expectedEnabledThrough } = message.args;
		try {
			const { enabledThrough } = await this._item.getStackAutoMerge();
			if (enabledThrough !== expectedEnabledThrough) {
				throw new Error(vscode.l10n.t('Auto-merge for the stack was changed on GitHub. Review it and try again.'));
			}
			if (autoMerge && enabledThrough === undefined) {
				await this._item.enableAutoMerge(autoMergeMethod, true);
			} else if (!autoMerge && enabledThrough !== undefined) {
				await this._item.disableAutoMerge(true);
			}
		} catch (error) {
			Logger.error(`Failed to update auto-merge for the stack of #${this._item.number}: ${formatError(error)}`, PullRequestOverviewPanel.ID);
			void vscode.window.showErrorMessage(vscode.l10n.t('Unable to update auto-merge for the stack: {0}', formatError(error)));
		}
		await this._replyMessage(message, await this.fetchStackAutoMerge(this._item));
		await this.refreshTimeline();
	}

	private async dequeue(message: IRequestMessage<void>): Promise<void> {
		await PullRequestReviewCommon.dequeue(this.getReviewContext(), message);
		await this.refreshTimeline();
	}

	private async enqueue(message: IRequestMessage<void>): Promise<void> {
		const context = this.getReviewContext();
		await deferAutoStashRestore(this._folderRepositoryManager.repository, () => PullRequestReviewCommon.enqueue(context, message));
		await this.refreshTimeline();
	}

	private async updateBranch(message: IRequestMessage<string>): Promise<void> {
		return PullRequestReviewCommon.updateBranch(
			this.getReviewContext(),
			message,
			() => this.refreshPanel(),
			() => this.isUpdateBranchWithGitHubEnabled()
		);
	}

	protected override editCommentPromise(comment: IComment, text: string): Promise<IComment> {
		return this._item.editReviewComment(comment, text);
	}

	protected override deleteCommentPromise(comment: IComment): Promise<void> {
		return this._item.deleteReviewComment(comment.id.toString());
	}

	private async deleteReview(message: IRequestMessage<void>) {
		try {
			const result: DeleteReviewResult = await this._item.deleteReview();
			await this._replyMessage(message, result);
		} catch (e) {
			Logger.error(formatError(e), PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Deleting review failed. {0}', formatError(e)));
			this._throwError(message, `${formatError(e)}`);
		}
	}

	private getGenerateDescriptionTitle(): string | undefined {
		const provider = this._folderRepositoryManager.getTitleAndDescriptionProvider();
		return provider ? `Generate description with ${provider.title}` : undefined;
	}

	private generatingDescriptionCancellationToken: vscode.CancellationTokenSource | undefined;

	private async generateDescription(message: IRequestMessage<void>): Promise<void> {
		if (this.generatingDescriptionCancellationToken) {
			this.generatingDescriptionCancellationToken.cancel();
		}
		this.generatingDescriptionCancellationToken = new vscode.CancellationTokenSource();

		try {
			const provider = this._folderRepositoryManager.getTitleAndDescriptionProvider();
			if (!provider) {
				return this._replyMessage(message, { description: undefined });
			}

			// Get commits and raw file changes for the PR
			const [commits, rawFileChanges] = await Promise.all([
				this._item.getCommits(),
				this._item.getRawFileChangesInfo(this._folderRepositoryManager.repository)
			]);

			const commitMessages = commits.map(commit => commit.commit.message);
			const patches = rawFileChanges
				.filter(file => file.patch !== undefined)
				.map(file => {
					const fileUri = vscode.Uri.joinPath(this._folderRepositoryManager.repository.rootUri, file.filename).toString();
					const previousFileUri = file.previous_filename ?
						vscode.Uri.joinPath(this._folderRepositoryManager.repository.rootUri, file.previous_filename).toString() :
						undefined;
					return { patch: file.patch!, fileUri, previousFileUri };
				});

			// Get the PR template
			const templateContent = await this._folderRepositoryManager.getPullRequestTemplateBody(this._item.remote.owner);

			const result = await provider.provider.provideTitleAndDescription(
				{ commitMessages, patches, issues: [], template: templateContent, compareBranch: this._item.head?.ref },
				this.generatingDescriptionCancellationToken.token
			);

			/* __GDPR__
				"pr.generatedTitleAndDescription" : {
					"providerTitle" : { "classification": "SystemMetaData", "purpose": "FeatureInsight" },
					"source" : { "classification": "SystemMetaData", "purpose": "FeatureInsight" }
				}
			*/
			this._telemetry.sendTelemetryEvent('pr.generatedTitleAndDescription', { providerTitle: provider?.title, source: 'regenerate' });

			this.generatingDescriptionCancellationToken = undefined;
			return this._replyMessage(message, { description: result?.description });
		} catch (e) {
			Logger.error(`Error generating description: ${formatError(e)}`, PullRequestOverviewPanel.ID);
			this.generatingDescriptionCancellationToken = undefined;
			return this._replyMessage(message, { description: undefined });
		}
	}

	private async cancelGenerateDescription(): Promise<void> {
		if (this.generatingDescriptionCancellationToken) {
			this.generatingDescriptionCancellationToken.cancel();
			this.generatingDescriptionCancellationToken = undefined;
		}
	}

	private async changeBaseBranch(message: IRequestMessage<void>): Promise<void> {
		const quickPick = vscode.window.createQuickPick<vscode.QuickPickItem & { branch?: string }>();
		let updateCounter = 0;
		const updateItems = async (prefix: string | undefined) => {
			const currentUpdate = ++updateCounter;
			quickPick.busy = true;
			const items = await branchPicks(this._item.githubRepository, this._folderRepositoryManager, undefined, true, prefix);
			if (currentUpdate === updateCounter) {
				quickPick.items = items;
				quickPick.busy = false;
			}
		};
		const debounced = debounce(updateItems, 300);
		const onDidChangeValueDisposable = quickPick.onDidChangeValue(async value => {
			return debounced(value);
		});

		try {
			quickPick.busy = true;
			quickPick.canSelectMany = false;
			quickPick.placeholder = vscode.l10n.t('Select a new base branch');
			quickPick.show();
			// Register event handlers before awaiting async operations to avoid missing early user interactions
			const acceptPromise = asPromise<void>(quickPick.onDidAccept).then(() => {
				return (quickPick.selectedItems[0] ?? quickPick.activeItems[0])?.branch;
			});
			const hidePromise = asPromise<void>(quickPick.onDidHide);
			await updateItems(undefined);

			quickPick.busy = false;
			const selectedBranch = await Promise.race<string | void>([acceptPromise, hidePromise]);
			quickPick.busy = true;
			quickPick.enabled = false;

			if (selectedBranch) {
				try {
					await this._item.updateBaseBranch(selectedBranch);
					const events = await this._getTimeline();
					const reply: ChangeBaseReply = {
						base: this.getBranchLabels(this._item, selectedBranch).base,
						events
					};
					await this._replyMessage(message, reply);
				} catch (e) {
					Logger.error(formatError(e), PullRequestOverviewPanel.ID);
					vscode.window.showErrorMessage(vscode.l10n.t('Changing base branch failed. {0}', formatError(e)));
					this._throwError(message, `${formatError(e)}`);
				}
			}
		} catch (e) {
			Logger.error(formatError(e), PullRequestOverviewPanel.ID);
			vscode.window.showErrorMessage(formatError(e));
		} finally {
			quickPick.hide();
			onDidChangeValueDisposable.dispose();
			quickPick.dispose();
		}
	}

	override dispose() {
		++this._updateSequence;
		this._stackRefreshPending = false;
		super.dispose();
		disposeAll(this._prListeners);
	}

	/**
	 * Static dispose method to clean up static resources
	 */
	public static dispose() {
		PullRequestOverviewPanel._onVisible.dispose();
	}
}

export function getDefaultMergeMethod(
	methodsAvailability: MergeMethodsAvailability,
): MergeMethod {
	const userPreferred = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<MergeMethod>(DEFAULT_MERGE_METHOD);
	// Use default merge method specified by user if it is available
	if (userPreferred && methodsAvailability.hasOwnProperty(userPreferred) && methodsAvailability[userPreferred]) {
		return userPreferred;
	}
	const methods: MergeMethod[] = ['merge', 'squash', 'rebase'];
	// GitHub requires to have at least one merge method to be enabled; use first available as default
	return methods.find(method => methodsAvailability[method])!;
}
