/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { RemoteInfo } from '../../../common/types';
import { AuthenticationError } from '../../common/authentication';
import { Remote } from '../../common/remote';
import { DEV_MODE, GITHUB_ENTERPRISE, PR_SETTINGS_NAMESPACE, URIS } from '../../common/settingKeys';
import { ITelemetry } from '../../common/telemetry';
import { toQueryUri } from '../../common/uri';
import { formatError } from '../../common/utils';
import { isCopilotQuery } from '../../github/copilotPrWatcher';
import { FolderRepositoryManager, ItemsResponseResult } from '../../github/folderRepositoryManager';
import { PRType } from '../../github/interface';
import { IssueChangeEvent, IssueModel } from '../../github/issueModel';
import { isAuthError } from '../../github/loggingOctokit';
import { PullRequestModel } from '../../github/pullRequestModel';
import { extractRepoFromQuery } from '../../github/utils';
import { PrsTreeModel } from '../prsTreeModel';
import { PRNode } from './pullRequestNode';
import { TreeNode, TreeNodeParent } from './treeNode';
import { IQueryInfo } from './workspaceFolderNode';
import { NotificationsManager } from '../../notifications/notificationsManager';

export type PRQueryGroup = 'repository' | 'milestone';

export function normalizePRGroupBy(value: unknown): PRQueryGroup[] {
	if (!Array.isArray(value)) return [];
	const valid: PRQueryGroup[] = ['repository', 'milestone'];
	const seen = new Set<PRQueryGroup>();
	const result: PRQueryGroup[] = [];
	for (const v of value) {
		if (valid.includes(v) && !seen.has(v)) {
			seen.add(v);
			result.push(v);
		}
	}
	return result;
}

// GitHub node_ids are never empty strings, so the empty string is a safe sentinel for the "no milestone" bucket.
const NO_MILESTONE_KEY = '';

// Milestone node ids are only unique per server, so milestone keys also carry the server.
export function getMilestoneKey(remote: Remote, milestoneId: string): string {
	return `${remote.normalizedHost.toLowerCase()}|${milestoneId}`;
}

export function getPullRequestGroupKey(pr: PullRequestModel, group: PRQueryGroup): string {
	if (group === 'repository') {
		return `${pr.remote.owner}/${pr.remote.repositoryName}`;
	}
	return pr.milestone ? getMilestoneKey(pr.remote, pr.milestone.id) : NO_MILESTONE_KEY;
}

export function getPullRequestGroupLabel(pr: PullRequestModel, group: PRQueryGroup): string {
	if (group === 'repository') {
		return `${pr.remote.owner}/${pr.remote.repositoryName}`;
	}
	return pr.milestone?.title ?? vscode.l10n.t('No Milestone');
}

export enum PRCategoryActionType {
	Empty,
	More,
	TryOtherRemotes,
	Login,
	LoginEnterprise,
	NoRemotes,
	NoMatchingRemotes,
	ConfigureRemotes,
	ConfigureEnterprise,
}

export class PRCategoryActionNode extends TreeNode implements vscode.TreeItem {
	public collapsibleState: vscode.TreeItemCollapsibleState;
	public iconPath?: { light: vscode.Uri; dark: vscode.Uri };
	public type: PRCategoryActionType;
	public command?: vscode.Command;

	constructor(parent: TreeNodeParent, type: PRCategoryActionType, node?: CategoryTreeNode) {
		super(parent);
		this.type = type;
		this.collapsibleState = vscode.TreeItemCollapsibleState.None;
		switch (type) {
			case PRCategoryActionType.Empty:
				this.label = vscode.l10n.t('0 pull requests in this category');
				break;
			case PRCategoryActionType.More:
				this.label = vscode.l10n.t('Load more');
				this.command = { title: vscode.l10n.t('Load more'), command: 'pr.loadMore', arguments: [node] };
				break;
			case PRCategoryActionType.TryOtherRemotes:
				this.label = vscode.l10n.t('Continue fetching from other remotes');
				this.command = { title: vscode.l10n.t('Continue fetching from other remotes'), command: 'pr.loadMore', arguments: [node] };
				break;
			case PRCategoryActionType.Login:
				this.label = vscode.l10n.t('Sign in');
				this.command = {
					title: vscode.l10n.t('Sign in'),
					command: 'pr.signinAndRefreshList',
					arguments: [],
				};
				break;
			case PRCategoryActionType.LoginEnterprise:
				this.label = vscode.l10n.t('Sign in with GitHub Enterprise...');
				this.command = {
					title: vscode.l10n.t('Sign in'),
					command: 'pr.signinenterprise',
					arguments: [],
				};
				break;
			case PRCategoryActionType.NoRemotes:
				this.label = vscode.l10n.t('No GitHub repositories found.');
				break;
			case PRCategoryActionType.NoMatchingRemotes:
				this.label = vscode.l10n.t('No remotes match the current setting.');
				break;
			case PRCategoryActionType.ConfigureRemotes:
				this.label = vscode.l10n.t('Configure remotes...');
				this.command = {
					title: vscode.l10n.t('Configure remotes'),
					command: 'pr.configureRemotes',
					arguments: [],
				};
				break;
			case PRCategoryActionType.ConfigureEnterprise:
				this.label = vscode.l10n.t('Configure GitHub Enterprise...');
				this.command = {
					title: vscode.l10n.t('Configure GitHub Enterprise'),
					command: 'workbench.action.openSettings',
					arguments: [`${GITHUB_ENTERPRISE}.${URIS}`],
				};
				break;
			default:
				break;
		}
	}

	getTreeItem(): vscode.TreeItem {
		return this;
	}
}

export function collectPRNodes(node: TreeNode): PRNode[] {
	// Only reads cached children - never builds unloaded groups.
	const result: PRNode[] = [];
	for (const child of node.children ?? []) {
		if (child instanceof PRNode) {
			result.push(child);
		} else if (child instanceof PRGroupTreeNode) {
			result.push(...collectPRNodes(child));
		}
	}
	return result;
}

export async function findPullRequestNode(nodes: readonly TreeNode[], pullRequest: PullRequestModel): Promise<PRNode | undefined> {
	for (const child of nodes) {
		if (child instanceof PRNode && child.pullRequestModel.equals(pullRequest)) {
			return child;
		}
		if (child instanceof PRGroupTreeNode) {
			if (!child.pullRequests.some(pr => pr.equals(pullRequest))) {
				continue;
			}
			const found = await findPullRequestNode(await child.getChildren(false), pullRequest);
			if (found) return found;
		}
	}
	return undefined;
}

export class PRGroupTreeNode extends TreeNode implements vscode.TreeItem {
	public collapsibleState: vscode.TreeItemCollapsibleState;

	constructor(
		parent: CategoryTreeNode | PRGroupTreeNode,
		public readonly category: CategoryTreeNode,
		public readonly level: number,
		public readonly groupKey: string,
		groupLabel: string,
		public readonly pullRequests: PullRequestModel[],
		private readonly _prsTreeModel: PrsTreeModel,
	) {
		super(parent);
		const parentId = parent.id;
		if (typeof parentId !== 'string') {
			throw new Error('PRGroupTreeNode requires a parent with an id');
		}
		this.label = groupLabel;
		this.id = `${parentId}/${category.groupBy[level]}:${groupKey}`;
		const expandedQueries = _prsTreeModel.expandedQueries;
		if (expandedQueries === undefined) {
			this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
		} else {
			this.collapsibleState = expandedQueries.has(this.id)
				? vscode.TreeItemCollapsibleState.Expanded
				: vscode.TreeItemCollapsibleState.Collapsed;
		}
	}

	override getTreeItem(): vscode.TreeItem {
		return this;
	}

	// _shouldDispose is intentionally ignored: a group's PR list is fixed for its lifetime;
	// category refreshes replace the group node itself rather than re-building its children.
	override async getChildren(_shouldDispose: boolean = true): Promise<TreeNode[]> {
		// A group's pull requests are fixed for its lifetime; category refreshes replace the group itself.
		if (!this._children) {
			this._children = this.category.createPullRequestChildren(this, this.level + 1, this.pullRequests);
		}
		return this._children;
	}

	override dispose(): void {
		super.dispose();
		if (this._children) {
			this._children.forEach(c => c.dispose());
		}
	}
}

interface PageInformation {
	pullRequestPage: number;
	hasMorePages: boolean;
}

export namespace DefaultQueries {
	export namespace Queries {
		export const LOCAL = 'Local Pull Request Branches';
		export const ALL = 'All Open';
	}
	export namespace Values {
		export const DEFAULT = 'default';
	}
}

export function isLocalQuery(queryInfo: IQueryInfo): boolean {
	return queryInfo.label === DefaultQueries.Queries.LOCAL && queryInfo.query === DefaultQueries.Values.DEFAULT;
}

export function isAllQuery(queryInfo: IQueryInfo): boolean {
	return queryInfo.label === DefaultQueries.Queries.ALL && queryInfo.query === DefaultQueries.Values.DEFAULT;
}

export class CategoryTreeNode extends TreeNode implements vscode.TreeItem {
	public collapsibleState: vscode.TreeItemCollapsibleState;
	public prs: Map<number, PullRequestModel>;
	public repositoryPageInformation: Map<string, PageInformation> = new Map<string, PageInformation>();
	public fetchNextPage: boolean = false;
	public contextValue: string;
	public resourceUri: vscode.Uri;
	public tooltip?: string | vscode.MarkdownString | undefined;
	readonly isCopilot: boolean;
	public readonly groupBy: PRQueryGroup[];
	private _repo: RemoteInfo | undefined;

	constructor(
		parent: TreeNodeParent,
		readonly folderRepoManager: FolderRepositoryManager,
		private _telemetry: ITelemetry,
		public readonly type: PRType,
		private _notificationProvider: NotificationsManager,
		private _prsTreeModel: PrsTreeModel,
		_categoryLabel?: string,
		private _categoryQuery?: string,
		groupBy?: unknown,
	) {
		super(parent);

		this.prs = new Map();
		this.isCopilot = !!_categoryQuery && isCopilotQuery(_categoryQuery);
		this.groupBy = this.type === PRType.Query ? normalizePRGroupBy(groupBy) : [];

		switch (this.type) {
			case PRType.All:
				this.label = vscode.l10n.t('All Open');
				break;
			case PRType.Query:
				this.label = _categoryLabel!;
				break;
			case PRType.LocalPullRequest:
				this.label = vscode.l10n.t('Local Pull Request Branches');
				break;
			default:
				this.label = '';
				break;
		}

		this.id = parent instanceof TreeNode ? `${parent.id ?? parent.label}/${this.label}` : this.label;

		// Check if dev mode is enabled to collapse all queries
		const devMode = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean>(DEV_MODE, false);

		if (devMode) {
			this.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
		} else {
			if ((this._prsTreeModel.expandedQueries === undefined) && (this.type === PRType.All)) {
				this.collapsibleState = vscode.TreeItemCollapsibleState.Expanded;
			} else {
				this.collapsibleState =
					this._prsTreeModel.expandedQueries?.has(this.id)
						? vscode.TreeItemCollapsibleState.Expanded
						: vscode.TreeItemCollapsibleState.Collapsed;
			}
		}

		if (this._categoryQuery) {
			this.contextValue = this.isCopilot ? 'copilot-query' : 'query';
		}

		if (this.isCopilot) {
			this.tooltip = vscode.l10n.t('Pull requests you asked the coding agent to create');
		} else if (this.type === PRType.LocalPullRequest) {
			this.tooltip = vscode.l10n.t('Pull requests for branches you have locally');
		} else if (this.type === PRType.All) {
			this.tooltip = vscode.l10n.t('All open pull requests in the current repository');
		} else if (_categoryQuery) {
			this.tooltip = new vscode.MarkdownString(vscode.l10n.t('Pull requests for query: `{0}`', _categoryQuery));
		} else {
			this.tooltip = this.label;
		}
	}

	get repo(): RemoteInfo | undefined {
		return this._repo;
	}

	private _getDescription(): string | undefined {
		if (!this.isCopilot || !this._repo) {
			return undefined;
		}
		const counts = this._prsTreeModel.getCopilotCounts(this._repo.owner, this._repo.repositoryName);
		if (counts.total === 0) {
			return undefined;
		} else if (counts.error > 0) {
			if (counts.inProgress > 0) {
				return vscode.l10n.t('{0} in progress, {1} with errors', counts.inProgress, counts.error);
			} else {
				return vscode.l10n.t('{0} with errors', counts.error);
			}
		} else if (counts.inProgress > 0) {
			return vscode.l10n.t('{0} in progress', counts.inProgress);
		} else {
			return vscode.l10n.t('done working on {0}', counts.total);
		}
	}

	public async expandPullRequest(pullRequest: PullRequestModel, retry: boolean = true): Promise<boolean> {
		if (!this._children && retry) {
			await this.getChildren();
			retry = false;
		}
		if (this._children) {
			const prNode = await findPullRequestNode(this._children, pullRequest);
			if (prNode) {
				this.reveal(prNode, { expand: true, select: true });
				return true;
			}
			// If we didn't find the PR, we might need to re-run the query
			if (retry) {
				await this.getChildren();
				return await this.expandPullRequest(pullRequest, false);
			}
		}
		return false;
	}

	public createPullRequestChildren(
		parent: CategoryTreeNode | PRGroupTreeNode,
		level: number,
		prs: PullRequestModel[],
	): (PRGroupTreeNode | PRNode)[] {
		if (level >= this.groupBy.length) {
			return prs.map(
				pr =>
					new PRNode(
						parent,
						this.folderRepoManager,
						pr,
						this.type === PRType.LocalPullRequest,
						this._notificationProvider,
						this._prsTreeModel,
					),
			);
		}
		const buckets = new Map<string, { label: string; prs: PullRequestModel[] }>();
		for (const pr of prs) {
			const group = this.groupBy[level];
			const key = getPullRequestGroupKey(pr, group);
			const milestoneTitle = group === 'milestone' && pr.milestone
				? this._prsTreeModel.getMilestoneTitle(pr.remote, pr.milestone.id)
				: undefined;
			const label = milestoneTitle ?? getPullRequestGroupLabel(pr, group);
			if (!buckets.has(key)) {
				buckets.set(key, { label, prs: [] });
			}
			buckets.get(key)!.prs.push(pr);
		}
		return Array.from(buckets.entries()).map(
			([key, bucket]) =>
				new PRGroupTreeNode(parent, this, level, key, bucket.label, bucket.prs, this._prsTreeModel),
		);
	}

	public needsRebuildForChange(model: IssueModel, event: IssueChangeEvent): boolean {
		const groupsByMilestone = this.groupBy.includes('milestone');
		if (this.prs.has(model.id)) {
			return !!event.state || (!!event.milestone && groupsByMilestone);
		}
		// A rename reported through a PR outside this category still relabels
		// this category's group for that milestone.
		const changedKey = model.milestone ? getMilestoneKey(model.remote, model.milestone.id) : undefined;
		if (!event.milestone || !groupsByMilestone || !changedKey) {
			return false;
		}
		for (const pr of this.prs.values()) {
			if (pr.milestone && getMilestoneKey(pr.remote, pr.milestone.id) === changedKey) {
				return true;
			}
		}
		return false;
	}

	override async getChildren(shouldDispose: boolean = true): Promise<TreeNode[]> {
		await super.getChildren(shouldDispose);
		if (!shouldDispose && this._children) {
			return this._children;
		}
		const isFirstLoad = !this._firstLoad;
		if (isFirstLoad) {
			this._firstLoad = this.doGetChildren();
			if (!this._prsTreeModel.hasLoaded) {
				this._firstLoad.then(() => this.refresh(this));
				return [];
			}
		}
		return isFirstLoad ? this._firstLoad! : this.doGetChildren();
	}

	private _firstLoad: Promise<TreeNode[]> | undefined;
	private async doGetChildren(): Promise<TreeNode[]> {
		let needLogin = false;
		let hasMorePages = false;
		let hasUnsearchedRepositories = false;
		const fetchNextPage = this.fetchNextPage;
		this.fetchNextPage = false;
		const fetchAllPages = this.groupBy.length > 0;
		if (this.type === PRType.LocalPullRequest) {
			try {
				this.prs.clear();
				(await this._prsTreeModel.getLocalPullRequests(this.folderRepoManager)).items.forEach(item => this.prs.set(item.id, item));
			} catch (e) {
				vscode.window.showErrorMessage(vscode.l10n.t('Fetching local pull requests failed: {0}', formatError(e)));
				needLogin = e instanceof AuthenticationError;
			}
		} else {
			try {
				let response: ItemsResponseResult<PullRequestModel>;
				switch (this.type) {
					case PRType.All:
						response = await this._prsTreeModel.getAllPullRequests(this.folderRepoManager, fetchNextPage);
						break;
					case PRType.Query:
						response = await this._prsTreeModel.getPullRequestsForQuery(this.folderRepoManager, fetchNextPage, this._categoryQuery!, false, fetchAllPages);
						break;
				}
				hasMorePages = response.hasMorePages;
				hasUnsearchedRepositories = response.hasUnsearchedRepositories ?? false;
				if (!fetchNextPage) {
					this.prs.clear();
				}
				response.items.forEach(item => this.prs.set(item.id, item));
			} catch (e) {
				if (this.isCopilot && (e?.response?.status === 422) && e.message?.includes('the users do not exist')) {
					// Skip it, it's copilot and the repo doesn't have copilot
				} else if (isAuthError(e)) {
					// Auth errors (revoked/expired token) are handled centrally by
					// CredentialStore.handleAuthError (wired up through RateLogger),
					// which prompts the user to re-authenticate. Showing an additional
					// "Fetching pull requests failed: Bad credentials" notification
					// here is redundant and on some platforms (e.g. macOS) the
					// notification can linger on screen after the user has already
					// completed the re-authentication flow, making it look like the
					// sign-in failed even when it succeeded. Just mark the tree as
					// needing login so the "Sign in" entry is shown.
					needLogin = true;
				} else {
					const error = formatError(e);
					const actions: string[] = [];
					if (error.includes('Bad credentials')) {
						actions.push(vscode.l10n.t('Login again'));
					}
					vscode.window.showErrorMessage(vscode.l10n.t('Fetching pull requests failed: {0}', formatError(e)), ...actions).then(action => {
						if (action && action === actions[0]) {
							this.folderRepoManager.credentialStore.recreate(vscode.l10n.t('Your login session is no longer valid.'));
						}
					});
					needLogin = e instanceof AuthenticationError;
				}
			}
		}

		if (this.prs.size > 0) {
			const allPrs = Array.from(this.prs.values());
			const nodes: (PRNode | PRGroupTreeNode | PRCategoryActionNode)[] = [
				...this.createPullRequestChildren(this, 0, allPrs),
			];
			if (!fetchAllPages) {
				if (hasMorePages) {
					nodes.push(new PRCategoryActionNode(this, PRCategoryActionType.More, this));
				} else if (hasUnsearchedRepositories) {
					nodes.push(new PRCategoryActionNode(this, PRCategoryActionType.TryOtherRemotes, this));
				}
			}

			this._children = nodes;
			return nodes;
		} else {
			const category = needLogin ? PRCategoryActionType.Login : PRCategoryActionType.Empty;
			const result = [new PRCategoryActionNode(this, category)];

			this._children = result;
			return result;
		}
	}

	async getTreeItem(): Promise<vscode.TreeItem> {
		this.description = this._getDescription();
		if (!this._repo) {
			this._repo = await extractRepoFromQuery(this.folderRepoManager, this._categoryQuery);
		}
		this.resourceUri = toQueryUri({ remote: this._repo, isCopilot: this.isCopilot });

		// Update contextValue based on current notification state
		if (this._categoryQuery) {
			const hasNotifications = this.isCopilot && this._repo && this._prsTreeModel.getCopilotNotificationsCount(this._repo.owner, this._repo.repositoryName) > 0;
			this.contextValue = this.isCopilot ?
				(hasNotifications ? 'copilot-query-with-notifications' : 'copilot-query') :
				'query';
		}

		return this;
	}
}
