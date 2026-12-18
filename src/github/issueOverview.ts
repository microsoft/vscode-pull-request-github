/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
'use strict';

import * as vscode from 'vscode';
import { CloseResult, OpenLocalFileArgs } from '../../common/views';
import { RemoteOnlyRepository } from '../api/remoteOnlyRepository';
import { openItemOnGitHub } from '../commands';
import { decodeBase64, guessExtensionFromMime, pickFilesForUpload, placeholdersForNames, runFileUploads, runPendingUploads } from './fileUpload';
import { FolderRepositoryManager } from './folderRepositoryManager';
import { GitHubRepository } from './githubRepository';
import { GithubItemStateEnum, IAccount, IMilestone, IProject, IProjectItem, RepoAccessAndMergeMethods, SubIssueReference } from './interface';
import { IssueModel } from './issueModel';
import { getMathResourceRoots, getMathStyleUris, processMath } from './markdownMath';
import { openIssueOrPullRequestOnGitHub } from './openOnGitHub';
import { getAssigneesQuickPickItems, getLabelOptions, getMilestoneFromQuickPick, getProjectFromQuickPick } from './quickPicks';
import type { RepositoriesManager } from './repositoriesManager';
import { isInCodespaces, processPermalinks, vscodeDevPrLink } from './utils';
import { ChangeAssigneesReply, DeleteCommentReply, DisplayLabel, FileUploadCompletedMessage, Issue, IssuePreview, OverviewItemPreview, ProjectItemsReply, SubmitReviewArgs, SubmitReviewReply, UnresolvedIdentity, UploadFilesReply, UploadPastedFilesArgs } from './views';
import { COPILOT_ACCOUNTS, IComment } from '../common/comment';
import { emojify, ensureEmojis } from '../common/emoji';
import Logger from '../common/logger';
import { PR_SETTINGS_NAMESPACE, WEBVIEW_REFRESH_INTERVAL } from '../common/settingKeys';
import { ITelemetry } from '../common/telemetry';
import { CommentEvent, EventType, ReviewStateValue, TimelineEvent } from '../common/timelineEvent';
import { toOpenIssueWebviewUri } from '../common/uri';
import { asPromise, formatError } from '../common/utils';
import { generateUuid } from '../common/uuid';
import { IRequestMessage, WebviewBase } from '../common/webview';
import { ISSUE_DESCRIPTION_COLLAPSED } from '../extensionState';

export function panelKey(owner: string, repo: string, number: number): string {
	return `${owner}/${repo}#${number}`;
}

export class IssueOverviewPanel<TItem extends IssueModel = IssueModel> extends WebviewBase {
	public static ID: string = 'IssueOverviewPanel';
	/**
	 * All open panels, keyed by "owner/repo#number".
	 */
	protected static _panels: Map<string, IssueOverviewPanel> = new Map();
	protected static _repositoriesManager: RepositoriesManager | undefined;

	public static readonly viewType: string = 'IssueOverview';

	protected readonly _panel: vscode.WebviewPanel;
	protected _item: TItem;
	protected _identity: UnresolvedIdentity;
	protected readonly _initialFolderRepositoryManager: FolderRepositoryManager;
	protected _localFolderRepositoryManager: FolderRepositoryManager | undefined;
	protected _scrollPosition = { x: 0, y: 0 };
	private _identityUpdateSequence = 0;
	protected readonly previewLog = { label: 'Issue', id: IssueOverviewPanel.ID };
	/** Where whether descriptions are collapsed is remembered, separately for issues and pull requests. */
	protected readonly descriptionCollapsedKey: string = ISSUE_DESCRIPTION_COLLAPSED;

	protected get _folderRepositoryManager(): FolderRepositoryManager {
		if (this._localFolderRepositoryManager) {
			return this._localFolderRepositoryManager;
		}
		const manager = this._initialFolderRepositoryManager;
		if (!this.isDisposed && manager.repository instanceof RemoteOnlyRepository && this._identity) {
			const localManager = IssueOverviewPanel._repositoriesManager?.getManagerForRepository(this._identity.owner, this._identity.repo);
			if (localManager && !(localManager.repository instanceof RemoteOnlyRepository)) {
				this._localFolderRepositoryManager = localManager;
				this.registerPrListeners();
				Logger.debug(`Upgraded remote-only manager for ${this._identity.owner}/${this._identity.repo} to ${localManager.repository.rootUri.toString()}`, this.previewLog.id);
				return localManager;
			}
		}
		return manager;
	}

	protected static registerRepositoriesManager(context: vscode.ExtensionContext, repositoriesManager: RepositoriesManager): void {
		IssueOverviewPanel._repositoriesManager = repositoriesManager;
		context.subscriptions.push(
			{
				dispose: () => {
					if (IssueOverviewPanel._repositoriesManager === repositoriesManager) {
						IssueOverviewPanel._repositoriesManager = undefined;
					}
				}
			},
		);
	}

	/**
	 * Whether the workspace has more than one GitHub repository folder, in which case the repository is shown with branch names.
	 */
	protected static isMultiRepoWorkspace(): boolean {
		const folderManagers = IssueOverviewPanel._repositoriesManager?.folderManagers ?? [];
		return folderManagers.filter(manager => manager.gitHubRepositories.length > 0).length > 1;
	}

	protected static _getViewColumn(toTheSide: boolean, panel?: IssueOverviewPanel): number | undefined {
		const tabViewColumn = vscode.window.tabGroups.activeTabGroup.viewColumn;
		const activeColumn = toTheSide
			? vscode.ViewColumn.Beside
			: (panel ? undefined : tabViewColumn);
		return activeColumn;
	}

	public static async createOrShow(
		telemetry: ITelemetry,
		extensionUri: vscode.Uri,
		folderRepositoryManager: FolderRepositoryManager,
		identity: UnresolvedIdentity,
		issue?: IssueModel | Promise<IssueModel>,
		toTheSide: boolean = false,
		_preserveFocus: boolean = true,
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
			panel._panel.reveal(activeColumn, true);
		} else {
			const title = `#${identity.number.toString()}`;
			panel = new IssueOverviewPanel(
				telemetry,
				extensionUri,
				activeColumn || vscode.ViewColumn.Active,
				title,
				folderRepositoryManager,
				undefined,
				existingPanel,
				undefined
			);
			this._panels.set(key, panel);
		}

		await panel.updateWithIdentity(identity, issue);
	}

	public static refresh(owner: string, repo: string, number: number): void {
		const panel = this.findPanel(owner, repo, number);
		if (panel) {
			panel.refreshPanel();
		}
	}

	/**
	 * Return the panel whose webview is currently active (focused),
	 * or `undefined` when no issue/PR panel is active.
	 */
	public static getActivePanel(): IssueOverviewPanel | undefined {
		for (const panel of this._panels.values()) {
			if (panel._panel.active) {
				return panel;
			}
		}
		return undefined;
	}

	/**
	 * Find the panel showing a specific issue.
	 */
	public static findPanel(owner: string, repo: string, number: number): IssueOverviewPanel | undefined {
		return this._panels.get(panelKey(owner, repo, number));
	}

	public static clearAll(): void {
		const panels = Array.from(this._panels.values());
		this._panels.clear();
		panels.forEach(panel => panel.dispose());
	}

	/**
	 * Build a short panel title: `#<number> <truncated title>`.
	 * The item title is truncated to approximately `maxLength` characters on a
	 * word boundary and suffixed with "..." when it doesn't fit in full.
	 */
	protected buildPanelTitle(itemNumber: number, itemTitle: string, maxLength: number = 20): string {
		let truncated = itemTitle;
		if (itemTitle.length > maxLength) {
			const lastSpace = itemTitle.lastIndexOf(' ', maxLength);
			const cutOff = lastSpace > 0 ? lastSpace : maxLength;
			truncated = itemTitle.substring(0, cutOff) + '...';
		}
		return `#${itemNumber} ${truncated}`;
	}

	protected setPanelTitle(title: string): void {
		try {
			this._panel.title = title;
		} catch (e) {
			// The webview can be disposed at the time that we try to set the title if the user has closed
			// it while it's still loading.
		}
	}

	protected constructor(
		protected readonly _telemetry: ITelemetry,
		protected readonly _extensionUri: vscode.Uri,
		column: vscode.ViewColumn,
		title: string,
		folderRepositoryManager: FolderRepositoryManager,
		private readonly type: string = IssueOverviewPanel.viewType,
		existingPanel?: vscode.WebviewPanel,
		iconSubpath: {
			light: string,
			dark: string,
		} = {
				light: 'resources/icons/issue_webview.svg',
				dark: 'resources/icons/dark/issue_webview.svg',
			}
	) {
		super();
		this._initialFolderRepositoryManager = folderRepositoryManager;

		const webviewOptions: vscode.WebviewOptions = {
			// Enable javascript in the webview
			enableScripts: true,

			// And restrict the webview to only loading content from our extension's `dist` directory and the math styles.
			localResourceRoots: [vscode.Uri.joinPath(_extensionUri, 'dist'), ...getMathResourceRoots()],
		};
		// Create and show a new webview panel
		this._panel = existingPanel ?? this._register(vscode.window.createWebviewPanel(type, title, column, {
			...webviewOptions,
			retainContextWhenHidden: true,
			enableFindWidget: true
		}));
		if (existingPanel) {
			// A restored panel has the options it was created with, which may refer to an older location of the math styles.
			existingPanel.webview.options = webviewOptions;
		}

		this._panel.iconPath = {
			dark: vscode.Uri.joinPath(_extensionUri, iconSubpath.dark),
			light: vscode.Uri.joinPath(_extensionUri, iconSubpath.light)
		};

		this._webview = this._panel.webview;
		super.initialize();

		// Listen for when the panel is disposed
		// This happens when the user closes the panel or when the panel is closed programmatically
		this._register(this._panel.onDidDispose(() => this.dispose()));

		this._register(folderRepositoryManager.credentialStore.onDidUpgradeSession(() => {
			this.updateItem(this._item);
		}));

		this._register(this._panel.onDidChangeViewState(e => this.onDidChangeViewState(e)));
		this.pollForUpdates(true);
		this._register(vscode.workspace.onDidChangeConfiguration(e => {
			if (e.affectsConfiguration(`${PR_SETTINGS_NAMESPACE}.${WEBVIEW_REFRESH_INTERVAL}`)) {
				this.pollForUpdates(this._panel.visible, true);
			}
		}));
		this._register({ dispose: () => clearTimeout(this.timeout) });

	}

	private getRefreshInterval(): number {
		return vscode.workspace.getConfiguration().get<number>(`${PR_SETTINGS_NAMESPACE}.${WEBVIEW_REFRESH_INTERVAL}`) || 60;
	}

	protected onDidChangeViewState(e: vscode.WebviewPanelOnDidChangeViewStateEvent): void {
		if (e.webviewPanel.visible) {
			this.pollForUpdates(true, true);
		}
	}

	private timeout: NodeJS.Timeout | undefined = undefined;
	private lastRefreshTime: Date | undefined;
	private pollForUpdates(isVisible: boolean, refreshImmediately: boolean = false): void {
		clearTimeout(this.timeout);
		if (this.isDisposed) {
			return;
		}
		const refresh = async () => {
			const item = this._item;
			if (!item || !this.lastRefreshTime || this.isDisposed || !this._panel.visible) {
				return;
			}
			try {
				const previousRefreshTime = this.lastRefreshTime;
				const lastRefreshTime = await item.getLastUpdateTime(previousRefreshTime);
				if (this.isDisposed || item !== this._item || !this._panel.visible) {
					return;
				}
				if (lastRefreshTime.getTime() > previousRefreshTime.getTime()) {
					await this.refreshPanel();
				}
				this.lastRefreshTime = lastRefreshTime;
			} catch (error) {
				Logger.error(`Failed to poll overview updates: ${formatError(error)}`, IssueOverviewPanel.ID);
			}
		};

		if (refreshImmediately) {
			void refresh();
		}
		const webview = isVisible || vscode.window.tabGroups.all.find(group => group.activeTab?.input instanceof vscode.TabInputWebview && group.activeTab.input.viewType.endsWith(this.type));
		const timeoutDuration = 1000 * (webview ? this.getRefreshInterval() : (5 * 60));
		this.timeout = setTimeout(async () => {
			await refresh();
			this.pollForUpdates(this._panel.visible);
		}, timeoutDuration);
	}

	public async refreshPanel(): Promise<void> {
		if (this._panel && this._panel.visible) {
			await this.updateItem(this._item);
		}
	}

	protected continueOnGitHub() {
		return isInCodespaces();
	}

	/** Whether the description opens collapsed, which is how the last description of this kind was left. */
	protected isDescriptionCollapsed(): boolean {
		return this._folderRepositoryManager.context.globalState.get<boolean>(this.descriptionCollapsedKey, false);
	}

	private async setDescriptionCollapsed(message: IRequestMessage<boolean>): Promise<void> {
		try {
			await this._folderRepositoryManager.context.globalState.update(this.descriptionCollapsedKey, message.args === true);
		} finally {
			await this._replyMessage(message, {});
		}
	}

	protected async getInitializeContext(currentUser: IAccount, issue: IssueModel, timelineEvents: TimelineEvent[], repositoryAccess: RepoAccessAndMergeMethods, viewerCanEdit: boolean, assignableUsers: IAccount[]): Promise<Issue> {
		const hasWritePermission = repositoryAccess.hasWritePermission;
		const canEdit = hasWritePermission || viewerCanEdit;
		const labels = issue.item.labels.map(label => ({
			...label,
			displayName: emojify(label.name)
		}));
		const [bodyHTML, events] = await Promise.all([
			this.processLinksInBodyHtml(issue.bodyHTML),
			this.processTimelineEvents(timelineEvents),
		]);

		const context: Issue = {
			owner: issue.remote.owner,
			repo: issue.remote.repositoryName,
			number: issue.number,
			title: issue.title,
			titleHTML: issue.titleHTML,
			url: issue.html_url,
			createdAt: issue.createdAt,
			body: issue.body,
			bodyHTML,
			labels: labels,
			author: issue.author,
			state: issue.state,
			stateReason: issue.stateReason,
			events,
			continueOnGitHub: this.continueOnGitHub(),
			canEdit,
			hasWritePermission,
			isIssue: true,
			projectItems: issue.item.projectItems,
			milestone: issue.milestone,
			assignees: issue.assignees ?? [],
			isEnterprise: issue.githubRepository.remote.isEnterprise,
			isDarkTheme: vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark,
			canAssignCopilot: assignableUsers.find(user => COPILOT_ACCOUNTS[user.login]) !== undefined,
			canRequestCopilotReview: false,
			reactions: issue.item.reactions,
			isAuthor: issue.author.login === currentUser.login,
			isDescriptionCollapsed: this.isDescriptionCollapsed(),
		};

		return context;
	}

	protected async updateItem(issueModel: TItem): Promise<void> {
		// Calls can overlap, so an older call can finish after a newer one. A call commits its item (sets _item) only if no
		// newer call has committed before it. It publishes only if it is still the latest committed call. A newer call that
		// fails never commits, so it does not suppress an older call that succeeded.
		const updateSequence = ++this._updateItemSequence;
		try {
			if (!this._item) {
				this._postMessage({
					command: 'pr.preview',
					pullrequest: {
						number: issueModel.number,
						title: issueModel.title,
						titleHTML: issueModel.titleHTML,
						url: issueModel.html_url,
						body: issueModel.body,
						bodyHTML: issueModel.bodyHTML,
						author: issueModel.author,
						createdAt: issueModel.createdAt,
						state: issueModel.state,
						stateReason: issueModel.stateReason,
						isIssue: true,
						isDescriptionCollapsed: this.isDescriptionCollapsed(),
					} satisfies IssuePreview,
				});
				Logger.debug('Issue overview preview loaded from model', IssueOverviewPanel.ID);
			}

			const timelineSequence = ++this._timelineFetchSequence;
			const issuePromise = this._folderRepositoryManager.resolveIssue(
				issueModel.remote.owner,
				issueModel.remote.repositoryName,
				issueModel.number,
			);
			const [
				issue,
				timelineEvents,
				repositoryAccess,
				viewerCanEdit,
				assignableUsers,
				currentUser,
				subIssues,
				parentIssue,
			] = await Promise.all([
				issuePromise,
				this.fetchTimelineEvents(issueModel),
				this._folderRepositoryManager.getPullRequestRepositoryAccessAndMergeMethods(issueModel),
				issueModel.canEdit(),
				this._folderRepositoryManager.getAssignableUsers(),
				this._folderRepositoryManager.getCurrentUser(),
				this.fetchSubIssues(issueModel, issuePromise),
				this.fetchParentIssue(issueModel, issuePromise),
				ensureEmojis(this._folderRepositoryManager.context),
			]);

			if (!issue) {
				throw new Error(
					`Fail to resolve issue #${issueModel.number} in ${issueModel.remote.owner}/${issueModel.remote.repositoryName}`,
				);
			}

			if (updateSequence < this._committedUpdateSequence) {
				// A newer call has already committed, so this older call must not replace its item.
				return;
			}
			this._committedUpdateSequence = updateSequence;
			this._item = issue as TItem;
			this.setPanelTitle(this.buildPanelTitle(issueModel.number, issueModel.title));

			// Process permalinks in bodyHTML before sending to webview
			const context = await this.getInitializeContext(currentUser, issue, timelineEvents ?? [], repositoryAccess, viewerCanEdit, assignableUsers[issue.remote.remoteName] ?? []);
			context.subIssues = await this.resolveSubIssueLinks(subIssues, issue.githubRepository.remote.isEnterprise);
			context.parentIssue = parentIssue ? await this.resolveIssueReferenceLink(parentIssue, issue.githubRepository.remote.isEnterprise) : undefined;
			if (updateSequence !== this._committedUpdateSequence) {
				// A newer call committed while this one was awaiting, so its item is the current one. Do not publish this one.
				return;
			}
			context.events = this.freshestTimeline(issue as TItem, timelineSequence, context.events);

			Logger.debug('pr.initialize', IssueOverviewPanel.ID);
			this._postMessage({
				command: 'pr.initialize',
				pullrequest: context,
			});

		} catch (e) {
			// Only the newest call reports its error, so an older call that finishes later does not add a second one.
			if (updateSequence === this._updateItemSequence) {
				vscode.window.showErrorMessage(`Error updating issue description: ${formatError(e)}`);
			}
		}
	}

	private async resolveIssueReferenceLink(ref: SubIssueReference, isEnterprise: boolean): Promise<SubIssueReference> {
		if (isEnterprise) {
			// toOpenIssueWebviewUri has no host identity; keep html_url for Enterprise remotes
			return ref;
		}
		try {
			const uri = await toOpenIssueWebviewUri({ owner: ref.owner, repo: ref.repo, issueNumber: ref.number });
			return { ...ref, url: uri.toString() };
		} catch (e) {
			Logger.debug(`Failed to resolve issue reference link for #${ref.number} - ${formatError(e)}`, IssueOverviewPanel.ID);
			return ref;
		}
	}

	private async resolveSubIssueLinks(subIssues: SubIssueReference[], isEnterprise: boolean): Promise<SubIssueReference[]> {
		return Promise.all(subIssues.map(s => this.resolveIssueReferenceLink(s, isEnterprise)));
	}

	/**
	 * The sub-issue total from the issue query lets us skip the REST request for the common issue without sub-issues.
	 * Once the repository is known to use the limited schema (Enterprise, or after the undefined-field fallback),
	 * the total is never selected, so sub-issues are listed in parallel with the issue query, as before.
	 * Before that is known (`areQueriesLimited` is only set by `ensure()`), the first load waits for the issue and,
	 * finding no total, still lists sub-issues: correct, just not parallel.
	 * `getSubIssues()` catches all of its own errors and never rejects, so starting it eagerly cannot leave
	 * an unhandled rejection if the issue query fails.
	 */
	private async fetchSubIssues(issueModel: TItem, issuePromise: Promise<IssueModel | undefined>): Promise<SubIssueReference[]> {
		if (issueModel.githubRepository.areQueriesLimited) {
			return issueModel.getSubIssues();
		}
		const issue = await issuePromise;
		if (!issue || issue.item.subIssuesTotal === 0) {
			return [];
		}
		return issue.getSubIssues();
	}

	/**
	 * Limited-schema repositories don't select `Issue.parent`, so the parent is loaded through REST and cached on the model.
	 * On GitHub.com the GraphQL parent is used, and REST is only needed when the repository turns out to be limited.
	 */
	private async fetchParentIssue(issueModel: TItem, issuePromise: Promise<IssueModel | undefined>): Promise<SubIssueReference | undefined> {
		if (issueModel.githubRepository.areQueriesLimited) {
			return issueModel.getParentIssue();
		}
		const issue = await issuePromise;
		if (!issue) {
			return undefined;
		}
		if (issue.item.parentIssue || !issue.githubRepository.areQueriesLimited) {
			return issue.item.parentIssue;
		}
		return issue.getParentIssue();
	}

	protected registerPrListeners() {
		// none for issues
	}

	/**
	 * Resolve a model from an unresolved identity.
	 * Subclasses can override to resolve different types (e.g., pull requests vs issues).
	 */
	protected async resolveModel(identity: UnresolvedIdentity): Promise<TItem | undefined> {
		return this._folderRepositoryManager.resolveIssue(
			identity.owner,
			identity.repo,
			identity.number
		) as Promise<TItem | undefined>;
	}

	/**
	 * Get the display name for the item type (for error messages).
	 */
	protected getItemTypeName(): string {
		return 'issue';
	}

	protected getPreview(repository: GitHubRepository, number: number): Promise<OverviewItemPreview> {
		return repository.getIssuePreview(number);
	}

	/**
	 * Update the panel with an unresolved identity and optional model.
	 * If no model is provided, it will be resolved from the identity.
	 * Repository manager selection is handled by the panel, not by updates.
	 */
	public async updateWithIdentity(identity: UnresolvedIdentity, issueModel?: TItem | Promise<TItem | undefined>, progressLocation?: string): Promise<void> {
		const updateSequence = ++this._identityUpdateSequence;
		let loading = true;
		const isLoading = () => loading && !this.isDisposed && updateSequence === this._identityUpdateSequence;
		this._identity = identity;

		this._postMessage({
			command: 'set-scroll',
			scrollPosition: this._scrollPosition,
		});

		if (!this._panel.webview.html) {
			this._panel.webview.html = this.getHtmlForWebview();
			if (this._item) {
				this._postMessage({ command: 'pr.clear' });
			}
		}

		if (isLoading() && (!issueModel || issueModel instanceof Promise)) {
			void (async () => {
				try {
					const start = Date.now();
					const repository = await this._folderRepositoryManager.createGitHubRepositoryFromOwnerName(identity.owner, identity.repo, false);
					if (!isLoading()) {
						return;
					}
					if (!repository) {
						throw new Error(`Unable to find repository for ${identity.owner}/${identity.repo}`);
					}
					const preview = await this.getPreview(repository, identity.number);
					if (isLoading()) {
						await this._postMessage({ command: 'pr.preview', pullrequest: { ...preview, isDescriptionCollapsed: this.isDescriptionCollapsed() } });
						Logger.debug(`${this.previewLog.label} overview preview loaded in ${Date.now() - start}ms`, this.previewLog.id);
					}
				} catch (error) {
					Logger.error(`Unable to load ${this.previewLog.label} overview preview: ${formatError(error)}`, this.previewLog.id);
				}
			})();
		}

		try {
			if (issueModel instanceof Promise) {
				try {
					issueModel = await issueModel;
				} catch (error) {
					if (updateSequence === this._identityUpdateSequence && !this._item) {
						this.dispose();
					}
					throw error;
				}
			}
			if (this.isDisposed || updateSequence !== this._identityUpdateSequence) {
				return;
			}

			// If no model provided, resolve it from the identity
			if (!issueModel) {
				const resolvedModel = await this.resolveModel(identity);
				if (!resolvedModel) {
					throw new Error(
						`Failed to resolve ${this.getItemTypeName()} #${identity.number} in ${identity.owner}/${identity.repo}`,
					);
				}
				issueModel = resolvedModel;
			}

			if (this.isDisposed || updateSequence !== this._identityUpdateSequence) {
				return;
			}

			if (issueModel instanceof Promise) {
				throw new Error(`Failed to resolve ${this.getItemTypeName()} #${identity.number} in ${identity.owner}/${identity.repo}`);
			}
			const resolvedIssueModel = issueModel;
			// Snapshot before initialization yields: other consumers can update the shared model while the panel is hidden.
			this.lastRefreshTime ??= new Date(resolvedIssueModel.item.updatedAt);
			if (progressLocation) {
				return await vscode.window.withProgress({ location: { viewId: progressLocation } }, () => this.updateItem(resolvedIssueModel));
			} else {
				return await this.updateItem(resolvedIssueModel);
			}
		} finally {
			loading = false;
		}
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
			case 'pr.submit':
				return this.submitReviewMessage(message);
			case 'scroll':
				this._scrollPosition = message.args.scrollPosition;
				return;
			case 'pr.edit-comment':
				return this.editComment(message);
			case 'pr.delete-comment':
				return this.deleteComment(message);
			case 'pr.edit-description':
				return this.editDescription(message);
			case 'pr.edit-title':
				return this.editTitle(message);
			case 'pr.refresh':
				try {
					this._item.clearParentIssueCache();
					await this.refreshPanel();
				} finally {
					await this._replyMessage(message, {});
				}
				return;
			case 'pr.add-labels':
				return this.addLabels(message);
			case 'pr.remove-label':
				return this.removeLabel(message);
			case 'pr.change-assignees':
				return this.changeAssignees(message);
			case 'pr.remove-milestone':
				return this.removeMilestone(message);
			case 'pr.add-milestone':
				return this.addMilestone(message);
			case 'pr.change-projects':
				return this.changeProjects(message);
			case 'pr.remove-project':
				return this.removeProject(message);
			case 'pr.add-assignee-yourself':
				return this.addAssigneeYourself(message);
			case 'pr.add-assignee-copilot':
				return this.addAssigneeCopilot(message);
			case 'pr.copy-prlink':
				return this.copyItemLink(message);
			case 'pr.copy-vscodedevlink':
				return this.copyVscodeDevLink();
			case 'pr.openOnGitHub':
				if (!this._item && typeof message.args?.url === 'string') {
					return openIssueOrPullRequestOnGitHub(vscode.Uri.parse(message.args.url), this.type === IssueOverviewPanel.viewType ? 'issue' : 'pullRequest', this._telemetry);
				}
				return openItemOnGitHub(this._item, this._telemetry);
			case 'pr.open-local-file':
				return this.openLocalFile(message);
			case 'pr.debug':
				return this.webviewDebug(message);
			case 'pr.upload-files':
				return this.uploadFiles(message);
			case 'pr.upload-pasted-files':
				return this.uploadPastedFiles(message);
			case 'pr.set-description-collapsed':
				return this.setDescriptionCollapsed(message);
			default:
				return this.MESSAGE_UNHANDLED;
		}
	}

	protected async submitReviewMessage(message: IRequestMessage<SubmitReviewArgs>) {
		const body = message.args?.body ?? '';
		const comment = await this._item.createIssueComment(body);
		const commentedEvent: CommentEvent = {
			...comment,
			event: EventType.Commented
		};
		const allEvents = await this._getTimeline();
		const reply: SubmitReviewReply = {
			events: allEvents,
			reviewedEvent: commentedEvent,
		};
		this.tryScheduleCopilotRefresh(comment.body);
		return this._replyMessage(message, reply);
	}

	private _scheduledRefresh: Promise<void> | undefined;
	protected async tryScheduleCopilotRefresh(commentBody: string, reviewType?: ReviewStateValue) {
		if (!this._scheduledRefresh) {
			this._scheduledRefresh = this.doScheduleCopilotRefresh(commentBody, reviewType)
				.finally(() => {
					this._scheduledRefresh = undefined;
				});
		}
	}

	private async doScheduleCopilotRefresh(commentBody: string, reviewType?: ReviewStateValue) {
		if (!COPILOT_ACCOUNTS[this._item.author.login]) {
			return;
		}

		if (!commentBody.includes('@copilot') && !commentBody.includes('@Copilot') && reviewType !== 'CHANGES_REQUESTED') {
			return;
		}

		const initialTimeline = await this._getTimeline();
		const delays = [250, 500, 1000, 2000];

		for (const delay of delays) {
			await new Promise(resolve => setTimeout(resolve, delay));
			if (this._isDisposed) {
				return;
			}

			try {
				const currentTimeline = await this._getTimeline();

				// Check if we have any new CopilotStarted events
				if (currentTimeline.length > initialTimeline.length) {
					// Found a new CopilotStarted event, refresh and stop
					this.refreshPanel();
					return;
				}
			} catch (error) {
				// If timeline fetch fails, continue with the next retry
				Logger.warn(`Failed to fetch timeline during Copilot refresh retry: ${error}`, IssueOverviewPanel.ID);
			}
		}

		// If no new CopilotStarted events were found after all retries, still refresh once
		if (!this._isDisposed) {
			this.refreshPanel();
		}
	}

	private async addLabels(message: IRequestMessage<void>): Promise<void> {
		const quickPick = vscode.window.createQuickPick<(vscode.QuickPickItem & { name: string })>();
		let labelsChanged = false;
		try {
			let newLabels: DisplayLabel[] = [];

			quickPick.busy = true;
			quickPick.canSelectMany = true;
			quickPick.show();
			quickPick.items = await (getLabelOptions(this._folderRepositoryManager, this._item.item.labels, this._item.remote.owner, this._item.remote.repositoryName).then(options => {
				newLabels = options.newLabels;
				return options.labelPicks;
			}));
			quickPick.selectedItems = quickPick.items.filter(item => item.picked);

			quickPick.busy = false;
			const acceptPromise = asPromise<void>(quickPick.onDidAccept).then(() => {
				return quickPick.selectedItems;
			});
			const hidePromise = asPromise<void>(quickPick.onDidHide);
			const labelsToAdd = await Promise.race<readonly (vscode.QuickPickItem & { name: string })[] | void>([acceptPromise, hidePromise]);
			quickPick.busy = true;
			quickPick.enabled = false;

			if (labelsToAdd) {
				await this._item.setLabels(labelsToAdd.map(r => r.name));
				const addedLabels: DisplayLabel[] = labelsToAdd.map(label => newLabels.find(l => l.name === label.name)!);

				await this._replyMessage(message, {
					added: addedLabels,
				});
				labelsChanged = true;
			}
		} catch (e) {
			vscode.window.showErrorMessage(formatError(e));
		} finally {
			quickPick.hide();
			quickPick.dispose();
		}
		// Refresh after the quick pick is closed so that it doesn't stay open while the timeline loads.
		if (labelsChanged) {
			await this.refreshTimeline();
		}
	}

	private async removeLabel(message: IRequestMessage<string>): Promise<void> {
		try {
			await this._item.removeLabel(message.args);
			await this._replyMessage(message, {});
			await this.refreshTimeline();
		} catch (e) {
			vscode.window.showErrorMessage(formatError(e));
			this._throwError(message, formatError(e));
		}
	}

	private webviewDebug(message: IRequestMessage<string>): void {
		Logger.debug(message.args, IssueOverviewPanel.ID);
	}

	private async uploadFiles(message: IRequestMessage<void>): Promise<void> {
		const uploads = await pickFilesForUpload();
		if (!uploads) {
			const empty: UploadFilesReply = { uploads: [] };
			return this._replyMessage(message, empty);
		}

		const reply: UploadFilesReply = { uploads: uploads.map(u => ({ name: u.name, placeholder: u.placeholder })) };
		await this._replyMessage(message, reply);

		runFileUploads(
			this._item.githubRepository,
			uploads,
			IssueOverviewPanel.ID,
			(placeholder, name, markdown) => this._postMessage({
				command: 'pr.file-upload-completed',
				placeholder,
				name,
				markdown,
			} satisfies FileUploadCompletedMessage),
			(placeholder, name, error) => this._postMessage({
				command: 'pr.file-upload-completed',
				placeholder,
				name,
				error,
			} satisfies FileUploadCompletedMessage),
		);
	}

	private async uploadPastedFiles(message: IRequestMessage<UploadPastedFilesArgs>): Promise<void> {
		const files = message.args?.files ?? [];
		if (files.length === 0) {
			const empty: UploadFilesReply = { uploads: [] };
			return this._replyMessage(message, empty);
		}

		const names = files.map(f => f.name.includes('.') ? f.name : `${f.name}${guessExtensionFromMime(f.type)}`);
		const placeholders = placeholdersForNames(names);
		const reply: UploadFilesReply = { uploads: placeholders };
		await this._replyMessage(message, reply);

		runPendingUploads(
			this._item.githubRepository,
			files.map((f, i) => ({
				name: placeholders[i].name,
				placeholder: placeholders[i].placeholder,
				getBytes: () => Promise.resolve(decodeBase64(f.bytesBase64)),
			})),
			IssueOverviewPanel.ID,
			(placeholder, name, markdown) => this._postMessage({
				command: 'pr.file-upload-completed',
				placeholder,
				name,
				markdown,
			} satisfies FileUploadCompletedMessage),
			(placeholder, name, error) => this._postMessage({
				command: 'pr.file-upload-completed',
				placeholder,
				name,
				error,
			} satisfies FileUploadCompletedMessage),
		);
	}


	/**
	 * Process code reference links and math in bodyHTML. Can be overridden by subclasses (e.g., PullRequestOverviewPanel)
	 * to provide custom processing logic for different item types.
	 * Returns undefined if bodyHTML is undefined.
	 */
	protected async processLinksInBodyHtml(bodyHTML: string | undefined): Promise<string | undefined> {
		if (!bodyHTML) {
			return bodyHTML;
		}
		const result = await processPermalinks(
			bodyHTML,
			this._item.githubRepository,
			this._item.githubRepository.rootUri
		);
		return processMath(result);
	}

	/**
	 * Process code reference links in timeline events (comments, reviews, commits).
	 * Updates bodyHTML fields for all events that contain them, and emoji in label names.
	 */
	protected async processTimelineEvents(events: TimelineEvent[] | undefined): Promise<TimelineEvent[]> {
		if (!events) {
			return [];
		}
		const hasLabelEvents = events.some(event => event.event === EventType.Labeled || event.event === EventType.Unlabeled);
		if (hasLabelEvents) {
			// The emoji map may not have been loaded yet when the timeline events were parsed.
			await ensureEmojis(this._folderRepositoryManager.context);
		}
		return Promise.all(events.map(async (event) => {
			// Create a shallow copy to avoid mutating the original
			const processedEvent = { ...event };

			if (processedEvent.event === EventType.Commented || processedEvent.event === EventType.Reviewed || processedEvent.event === EventType.Committed) {
				processedEvent.bodyHTML = await this.processLinksInBodyHtml(processedEvent.bodyHTML);
				// ReviewEvent also has comments array
				if (processedEvent.event === EventType.Reviewed && processedEvent.comments) {
					processedEvent.comments = await Promise.all(processedEvent.comments.map(async (comment: IComment) => ({
						...comment,
						bodyHTML: await this.processLinksInBodyHtml(comment.bodyHTML)
					})));
				}
			} else if (processedEvent.event === EventType.Labeled || processedEvent.event === EventType.Unlabeled) {
				processedEvent.label = { ...processedEvent.label, displayName: emojify(processedEvent.label.name) };
			}
			return processedEvent;
		}));
	}

	private async editDescription(message: IRequestMessage<{ text: string }>) {
		try {
			const result = await this._item.edit({ body: message.args.text });
			const bodyHTML = await this.processLinksInBodyHtml(result.bodyHTML);
			this._replyMessage(message, { body: result.body, bodyHTML });
		} catch (e) {
			this._throwError(message, e);
			vscode.window.showErrorMessage(`Editing description failed: ${formatError(e)}`);
		}
	}
	private editTitle(message: IRequestMessage<{ text: string }>) {
		return this._item
			.edit({ title: message.args.text })
			.then(async result => {
				await this._replyMessage(message, { titleHTML: result.titleHTML });
				await this.refreshTimeline();
			})
			.catch(e => {
				this._throwError(message, e);
				vscode.window.showErrorMessage(`Editing title failed: ${formatError(e)}`);
			});
	}

	protected fetchTimelineEvents(item: TItem): Promise<TimelineEvent[] | undefined> {
		return item.getIssueTimelineEvents();
	}

	// Bumped by every updateItem() call, so that only the newest call reports its error.
	private _updateItemSequence = 0;
	// The newest updateItem() call that has committed its item. An older call that finishes later must not publish.
	private _committedUpdateSequence = 0;
	private _timelineFetchSequence = 0;
	private _freshestTimeline: { item: IssueModel; sequence: number; events: TimelineEvent[] } | undefined;

	/**
	 * Fetches the timeline of `item` and returns the freshest one known, see {@link freshestTimeline}.
	 * Send the result to the webview right away, so that a fresher timeline can't be sent before it.
	 */
	protected async _getTimeline(item: TItem = this._item): Promise<TimelineEvent[]> {
		const sequence = ++this._timelineFetchSequence;
		const events = await this.processTimelineEvents(await this.fetchTimelineEvents(item));
		return this.freshestTimeline(item, sequence, events);
	}

	/**
	 * Timeline fetches can finish in any order, and the webview shows the timeline it was sent last. To keep it from going
	 * back to an older timeline, every timeline sent to the webview goes through here: a fetch that finishes after a fetch
	 * that started later gets that fresher timeline instead of its own.
	 * @param sequence When the fetch started, from `_timelineFetchSequence`, or 0 for a cached timeline.
	 */
	protected freshestTimeline(item: TItem, sequence: number, events: TimelineEvent[]): TimelineEvent[] {
		// An empty timeline is more likely a failed query than a real one, so it's left to the caller.
		if (events.length === 0) {
			return events;
		}
		const freshest = this._freshestTimeline;
		if (freshest?.item === item && freshest.sequence > sequence) {
			return freshest.events;
		}
		this._freshestTimeline = { item, sequence, events };
		return events;
	}

	/**
	 * Re-fetches the timeline after a change made from the overview so that the events it creates
	 * (labels, milestones, title changes, ...) show up without waiting for the next poll.
	 * Call it after replying so that the change itself isn't delayed by the timeline query.
	 */
	protected async refreshTimeline(): Promise<void> {
		const item = this._item;
		try {
			const events = await this._getTimeline(item);
			if (this.isDisposed || item !== this._item || events.length === 0) {
				return;
			}
			await this._postMessage({
				command: 'pr.update',
				pullrequest: { events } satisfies Partial<Issue>,
			});
		} catch (e) {
			Logger.error(`Failed to refresh the timeline: ${formatError(e)}`, IssueOverviewPanel.ID);
		}
	}

	private async changeAssignees(message: IRequestMessage<void>): Promise<void> {
		const quickPick = vscode.window.createQuickPick<vscode.QuickPickItem & { user?: IAccount }>();

		try {
			quickPick.busy = true;
			quickPick.canSelectMany = true;
			quickPick.matchOnDescription = true;
			quickPick.show();
			quickPick.items = await getAssigneesQuickPickItems(this._folderRepositoryManager, undefined, this._item.remote.remoteName, this._item.assignees ?? [], this._item);
			quickPick.selectedItems = quickPick.items.filter(item => item.picked);

			quickPick.busy = false;
			const acceptPromise = asPromise<void>(quickPick.onDidAccept).then(() => {
				return quickPick.selectedItems.filter(item => item.user) as (vscode.QuickPickItem & { user: IAccount })[] | undefined;
			});
			const hidePromise = asPromise<void>(quickPick.onDidHide);
			const allAssignees = await Promise.race<(vscode.QuickPickItem & { user: IAccount })[] | void>([acceptPromise, hidePromise]);
			quickPick.busy = true;
			quickPick.enabled = false;

			if (allAssignees) {
				const newAssignees: IAccount[] = allAssignees.map(item => item.user);
				await this._item.replaceAssignees(newAssignees);
				const events = await this._getTimeline();
				const reply: ChangeAssigneesReply = {
					assignees: newAssignees,
					events
				};
				await this._replyMessage(message, reply);
			}
		} catch (e) {
			vscode.window.showErrorMessage(formatError(e));
		} finally {
			quickPick.hide();
			quickPick.dispose();
		}
	}


	private async addMilestone(message: IRequestMessage<void>): Promise<void> {
		return getMilestoneFromQuickPick(this._folderRepositoryManager, this._item.githubRepository, this._item.milestone, (milestone) => this.updateMilestone(milestone, message));
	}

	private async updateMilestone(milestone: IMilestone | undefined, message: IRequestMessage<void>) {
		if (!milestone) {
			return this.removeMilestone(message);
		}
		await this._item.updateMilestone(milestone.id);
		await this._replyMessage(message, {
			added: milestone,
		});
		await this.refreshTimeline();
	}

	private async removeMilestone(message: IRequestMessage<void>): Promise<void> {
		try {
			await this._item.updateMilestone('null');
			await this._replyMessage(message, {});
			await this.refreshTimeline();
		} catch (e) {
			vscode.window.showErrorMessage(formatError(e));
			this._throwError(message, formatError(e));
		}
	}

	private async changeProjects(message: IRequestMessage<void>): Promise<void> {
		const repository = this._item.githubRepository;
		try {
			if (!(await repository.canGetProjectsNow())) {
				await repository.ensureAdditionalScopes();
				if (!(await repository.canGetProjectsNow())) {
					return this._replyMessage(message, { projectItems: this._item.item.projectItems });
				}
				const refreshed = await this.resolveModel(this._identity);
				if (!refreshed) {
					throw new Error(vscode.l10n.t('Unable to load current project associations.'));
				}
				this._item = refreshed;
			}
			const projects = await getProjectFromQuickPick(this._folderRepositoryManager, this._item.githubRepository, this._item.item.projectItems?.map(item => item.project));
			if (!projects) {
				return this._replyMessage(message, { projectItems: this._item.item.projectItems });
			}
			return await this.updateProjects(projects, message);
		} catch (error) {
			const errorMessage = vscode.l10n.t('Unable to load or update projects: {0}', formatError(error));
			vscode.window.showErrorMessage(errorMessage);
			return this._throwError(message, errorMessage);
		}
	}

	private async updateProjects(projects: IProject[] | undefined, message: IRequestMessage<void>) {
		let newProjects: IProjectItem[] = [];
		if (projects) {
			newProjects = (await this._item.updateProjects(projects)) ?? [];
		}
		const projectItemsReply: ProjectItemsReply = {
			projectItems: newProjects,
		};
		return this._replyMessage(message, projectItemsReply);
	}

	private async removeProject(message: IRequestMessage<IProjectItem>): Promise<void> {
		try {
			await this._item.removeProjects([message.args]);
			return this._replyMessage(message, {});
		} catch (e) {
			vscode.window.showErrorMessage(formatError(e));
			return this._throwError(message, formatError(e));
		}
	}

	private async addAssigneeYourself(message: IRequestMessage<void>): Promise<void> {
		try {
			const currentUser = await this._folderRepositoryManager.getCurrentUser();
			const alreadyAssigned = this._item.assignees?.find(user => user.login === currentUser.login);
			if (!alreadyAssigned) {
				const newAssignees = (this._item.assignees ?? []).concat(currentUser);
				await this._item.replaceAssignees(newAssignees);
			}
			const events = await this._getTimeline();
			const reply: ChangeAssigneesReply = {
				assignees: this._item.assignees ?? [],
				events
			};
			this._replyMessage(message, reply);
		} catch (e) {
			vscode.window.showErrorMessage(formatError(e));
			this._throwError(message, formatError(e));
		}
	}

	private async addAssigneeCopilot(message: IRequestMessage<void>): Promise<void> {
		try {
			const copilotUser = (await this._folderRepositoryManager.getAssignableUsers())[this._item.remote.remoteName].find(user => COPILOT_ACCOUNTS[user.login]);
			if (copilotUser) {
				const newAssignees = (this._item.assignees ?? []).concat(copilotUser);
				await this._item.replaceAssignees(newAssignees);
			}
			const events = await this._getTimeline();
			const reply: ChangeAssigneesReply = {
				assignees: this._item.assignees ?? [],
				events
			};
			this._replyMessage(message, reply);
		} catch (e) {
			vscode.window.showErrorMessage(formatError(e));
			this._throwError(message, formatError(e));
		}
	}

	/** The webview shows whether the link was copied, so a failure is only logged here. */
	private async copyItemLink(message: IRequestMessage<void>): Promise<void> {
		try {
			await vscode.env.clipboard.writeText(this._item.html_url);
			return this._replyMessage(message, {});
		} catch (e) {
			Logger.error(`Copying the link failed: ${formatError(e)}`, IssueOverviewPanel.ID);
			return this._throwError(message, formatError(e));
		}
	}

	private async copyVscodeDevLink(): Promise<void> {
		return vscode.env.clipboard.writeText(vscodeDevPrLink(this._item));
	}

	protected editCommentPromise(comment: IComment, text: string): Promise<IComment> {
		return this._item.editIssueComment(comment, text);
	}

	private async editComment(message: IRequestMessage<{ comment: IComment; text: string }>) {
		try {
			const result = await this.editCommentPromise(message.args.comment, message.args.text);
			const bodyHTML = await this.processLinksInBodyHtml(result.bodyHTML);
			this._replyMessage(message, { body: result.body, bodyHTML });
		} catch (e) {
			this._throwError(message, e);
			vscode.window.showErrorMessage(formatError(e));
		}
	}

	protected deleteCommentPromise(comment: IComment): Promise<void> {
		return this._item.deleteIssueComment(comment.id.toString());
	}

	private async deleteComment(message: IRequestMessage<IComment>): Promise<void> {
		const value = await vscode.window.showWarningMessage(vscode.l10n.t('Are you sure you want to delete this comment?'), { modal: true }, 'Delete');
		if (value !== 'Delete') {
			const reply: DeleteCommentReply = { deleted: false };
			return this._replyMessage(message, reply);
		}
		try {
			await this.deleteCommentPromise(message.args);
			const reply: DeleteCommentReply = { deleted: true };
			return this._replyMessage(message, reply);
		} catch (e) {
			this._throwError(message, e);
			vscode.window.showErrorMessage(formatError(e));
		}
	}

	protected async openLocalFile(message: IRequestMessage<OpenLocalFileArgs>): Promise<void> {
		try {
			const { file, startLine, endLine } = message.args;
			// Resolve relative path to absolute using repository root
			const fileUri = vscode.Uri.joinPath(
				this._item.githubRepository.rootUri,
				file
			);
			const selection = new vscode.Range(
				new vscode.Position(startLine - 1, 0),
				new vscode.Position(endLine - 1, Number.MAX_SAFE_INTEGER)
			);
			await vscode.window.showTextDocument(fileUri, {
				selection,
				viewColumn: vscode.ViewColumn.One
			});
		} catch (e) {
			Logger.error(`Open local file failed: ${formatError(e)}`, IssueOverviewPanel.ID);
			// Fallback to opening external URL
			await vscode.env.openExternal(vscode.Uri.parse(message.args.href));
		}
	}

	protected async close(message: IRequestMessage<string>) {
		try {
			let comment: IComment | undefined;
			if (message.args) {
				comment = await this._item.createIssueComment(message.args);
			}
			const closeUpdate = await this._item.close();
			const result: CloseResult = {
				state: closeUpdate.item.state.toUpperCase() as GithubItemStateEnum,
				commentEvent: comment ? {
					...comment,
					event: EventType.Commented
				} : undefined,
				closeEvent: closeUpdate.closedEvent
			};
			this._replyMessage(message, result);
		} catch (e) {
			Logger.error(`Closing failed: ${formatError(e)}`, IssueOverviewPanel.ID);
			vscode.window.showErrorMessage(vscode.l10n.t('Closing failed. {0}', formatError(e)));
			this._throwError(message, formatError(e));
		}
	}

	protected _removeFromPanels(): void {
		if (this._identity) {
			const key = panelKey(this._identity.owner, this._identity.repo, this._identity.number);
			// Use the subclass's own static _panels map via this.constructor
			(this.constructor as unknown as typeof IssueOverviewPanel)._panels.delete(key);
		}
	}

	public override dispose() {
		super.dispose();
		this._removeFromPanels();
		this._webview = undefined;
	}

	protected getHtmlForWebview() {
		const nonce = generateUuid();

		const uri = vscode.Uri.joinPath(this._extensionUri, 'dist', 'webview-pr-description.js');
		const mathStyles = getMathStyleUris().map(style => `<link rel="stylesheet" href="${this._webview!.asWebviewUri(style).toString()}">`).join('');

		return `<!DOCTYPE html>
<html lang="en">
	<head>
		<meta charset="UTF-8">
		<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src vscode-resource: https:; media-src https:; script-src 'nonce-${nonce}'; style-src vscode-resource: 'unsafe-inline' http: https: data:; font-src ${this._webview!.cspSource};">

		<meta name="viewport" content="width=device-width, initial-scale=1.0">
		${mathStyles}
	</head>
	<body class="${process.platform}">
		<div id=app></div>
		<script nonce="${nonce}" src="${this._webview!.asWebviewUri(uri).toString()}"></script>
	</body>
</html>`;
	}

	public getCurrentTitle(): string {
		return this._panel.title;
	}

	public getCurrentItem(): TItem | undefined {
		return this._item;
	}
}
