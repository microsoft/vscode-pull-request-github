/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as nodePath from 'path';
import { bulkhead } from 'cockatiel';
import * as vscode from 'vscode';
import { OctokitCommon } from './common';
import { ConflictModel } from './conflictGuide';
import { ConflictResolutionCoordinator } from './conflictResolutionCoordinator';
import { Conflict, ConflictResolutionModel } from './conflictResolutionModel';
import { CredentialStore } from './credentials';
import { CopilotWorkingStatus, GitHubRepository, isRateLimitError, ItemsData, PULL_REQUEST_PAGE_SIZE, PullRequestChangeEvent, PullRequestData, TeamReviewerRefreshKind, ViewerPermission } from './githubRepository';
import { PullRequestState } from './graphql';
import { IAccount, ILabel, IMilestone, IProject, IPullRequestsPagingOptions, Issue, ITeam, MergeMethod, PRType, PullRequestMergeability, RepoAccessAndMergeMethods, User } from './interface';
import { IssueModel } from './issueModel';
import { getErrorCode } from './loggingOctokit';
import { PullRequestGitHelper, PullRequestMetadata } from './pullRequestGitHelper';
import { IResolvedPullRequestModel, PullRequestModel } from './pullRequestModel';
import { getForkTrustUri, isPullRequestTrusted, watchForkTrust } from './pullRequestTrust';
import {
	convertRESTIssueToRawPullRequest,
	convertRESTPullRequestToRawPullRequest,
	getOverrideBranch,
	getPRFetchQuery,
	getStateFromQuery,
	loginComparator,
	teamComparator,
	variableSubstitution,
} from './utils';
import type { Branch, Commit, Repository, UpstreamRef } from '../api/api';
import { GitApiImpl, GitErrorCodes } from '../api/api1';
import { GitHubManager } from '../authentication/githubServer';
import { AuthProvider, GitHubServerType, isSamlError } from '../common/authentication';
import { commands, contexts } from '../common/executeCommands';
import { InMemFileChange, SlimFileChange } from '../common/file';
import { findLocalRepoRemoteFromGitHubRef } from '../common/githubRef';
import { stripCoAuthoredByTrailers, unwrapCommitMessageBody } from '../common/gitUtils';
import { Disposable, disposeAll } from '../common/lifecycle';
import Logger from '../common/logger';
import { Protocol, ProtocolType } from '../common/protocol';
import { GitHubRemote, parseRemote, parseRepositoryRemotesAsync, Remote, resolveGitUrl } from '../common/remote';
import {
	ALLOW_FETCH,
	AUTO_STASH,
	CHAT_SETTINGS_NAMESPACE,
	CHECKOUT_DEFAULT_BRANCH,
	CHECKOUT_PULL_REQUEST_BASE_BRANCH,
	DEFAULT_DELETION_METHOD,
	DISABLE_AI_FEATURES,
	GIT,
	GITHUB_ENTERPRISE,
	POST_DONE,
	PR_SETTINGS_NAMESPACE,
	PULL_BEFORE_CHECKOUT,
	PULL_BRANCH,
	REMOTES,
	SELECT_WORKTREE,
	UPSTREAM_REMOTE,
	URI,
	URIS,
} from '../common/settingKeys';
import { ITelemetry } from '../common/telemetry';
import { EventType } from '../common/timelineEvent';
import { Schemes } from '../common/uri';
import { AsyncPredicate, batchPromiseAll, compareIgnoreCase, formatError, Predicate } from '../common/utils';
import { PULL_REQUEST_OVERVIEW_VIEW_TYPE } from '../common/webview';
import { BRANCHES_ASSOCIATED_WITH_PRS, LAST_USED_EMAIL, NEVER_SHOW_PULL_NOTIFICATION, REPO_KEYS, ReposState } from '../extensionState';
import { git } from '../gitProviders/gitCommands';
import { IThemeWatcher } from '../themeWatcher';
import { CreatePullRequestHelper } from '../view/createPullRequestHelper';

async function createConflictResolutionModel(pullRequest: PullRequestModel): Promise<ConflictResolutionModel | undefined> {
	const head = pullRequest.head;
	if (!head) {
		throw new Error('No head found for pull request');
	}
	const baseCommitSha = await pullRequest.getLatestBaseCommitSha();
	const prBaseOwner = pullRequest.base.owner;
	const prHeadOwner = head.owner;
	const prHeadRef = head.ref;
	const repositoryName = (await pullRequest.githubRepository.ensure()).remote.repositoryName;
	const potentialMergeConflicts: Conflict[] = [];
	if (pullRequest.item.mergeable === PullRequestMergeability.Conflict) {
		const mergeBaseIntoPrCompareData = await pullRequest.compareBaseBranchForMerge(prHeadOwner, prHeadRef, prBaseOwner, baseCommitSha);
		if ((pullRequest.item.mergeable === PullRequestMergeability.Conflict) && (mergeBaseIntoPrCompareData.length >= 300)) {
			// API limitation: it only returns the first 300 files
			return undefined;
		}

		const previousFilenames: Map<string, SlimFileChange | InMemFileChange> = new Map();
		// We must also check all the previous file names of the files in the PR. Assemble a map with this info
		for (const fileChange of pullRequest.fileChanges.values()) {
			if (fileChange.previousFileName) {
				previousFilenames.set(fileChange.previousFileName, fileChange);
			}
		}
		const knownConflicts = new Set<string>(pullRequest.conflicts);
		for (const mergeFile of mergeBaseIntoPrCompareData) {
			const fileChange = pullRequest.fileChanges.get(mergeFile.filename) ?? previousFilenames.get(mergeFile.filename);
			if (fileChange && (knownConflicts.size === 0 || knownConflicts.has(fileChange.fileName))) {
				const prHeadFilePath = fileChange.fileName;
				let contentsConflict = false;
				let filePathConflict = false;
				let modeConflict = false;
				if (mergeFile.status === 'modified') {
					contentsConflict = true;
				}
				if (mergeFile.previous_filename || fileChange.previousFileName) {
					filePathConflict = true;
				}
				potentialMergeConflicts.push({ prHeadFilePath, contentsConflict, filePathConflict, modeConflict });
			}
		}
	}
	return new ConflictResolutionModel(potentialMergeConflicts, repositoryName, prBaseOwner, baseCommitSha, prHeadOwner, prHeadRef,
		pullRequest.base.ref, pullRequest.mergeBase!);
}

interface PageInformation {
	pullRequestPage: number;
	hasMorePages: boolean | null;
}

export interface ItemsResponseResult<T> {
	items: T[];
	hasMorePages: boolean;
	hasUnsearchedRepositories: boolean;
	totalCount?: number;
	// Pages reached across repositories, including pages with no matching items.
	paginationProgress?: number;
}

export class NoGitHubReposError extends Error {
	constructor(public readonly repository: Repository) {
		super();
	}

	override get message() {
		return vscode.l10n.t('{0} has no GitHub remotes', this.repository.rootUri.toString());
	}
}

export class DetachedHeadError extends Error {
	constructor(public readonly repository: Repository) {
		super();
	}

	override get message() {
		return vscode.l10n.t('{0} has a detached HEAD (create a branch first)', this.repository.rootUri.toString());
	}
}

export class BadUpstreamError extends Error {
	constructor(public readonly branchName: string, public readonly upstreamRef: UpstreamRef, public readonly problem: string) {
		super();
	}

	override get message() {
		const {
			upstreamRef: { remote, name },
			branchName,
			problem,
		} = this;
		return vscode.l10n.t('The upstream ref {0} for branch {1} {2}.', `${remote}/${name}`, branchName, problem);
	}
}

export const ReposManagerStateContext: string = 'ReposManagerStateContext';

export enum ReposManagerState {
	Initializing = 'Initializing',
	NeedsAuthentication = 'NeedsAuthentication',
	RepositoriesLoaded = 'RepositoriesLoaded',
}

export interface PullRequestDefaults {
	owner: string;
	repo: string;
	base: string;
}

enum PagedDataType {
	PullRequest,
	IssueSearch,
}

const CACHED_TEMPLATE_BODY = 'templateBody';

type UserCacheKind = 'assignableUsers' | 'teamReviewers' | 'mentionableUsers' | 'orgProjects';

export class FolderRepositoryManager extends Disposable {
	static ID = 'FolderRepositoryManager';

	private _state: ReposManagerState = ReposManagerState.Initializing;
	private _activePullRequest?: PullRequestModel;
	private _activePullRequestBranch?: string;
	private _forkTrustWatcher?: { branch: string; fork: string; disposable: vscode.Disposable };
	private _activeIssue?: IssueModel;
	private _githubRepositories: GitHubRepository[];
	private _allGitHubRemotes: GitHubRemote[] = [];
	private _unrecognizedRemotes: Remote[] = [];
	private _mentionableUsers?: { [key: string]: IAccount[] };
	private _fetchMentionableUsersPromise?: Promise<{ [key: string]: IAccount[] }>;
	private _assignableUsers?: { [key: string]: IAccount[] };
	private _teamReviewers?: { [key: string]: ITeam[] };
	private _fetchAssignableUsersPromise?: Promise<{ [key: string]: IAccount[] }>;
	private _fetchTeamReviewersPromise?: Promise<{ [key: string]: ITeam[] }>;
	private _accountCacheToken = {};
	private _gitBlameCache: { [key: string]: string } = {};
	private _githubManager: GitHubManager;
	private _repositoryPageInformation: Map<string, PageInformation> = new Map<string, PageInformation>();
	private _addedUpstreamCount: number = 0;

	private _onDidChangeActivePullRequest = this._register(new vscode.EventEmitter<{ new: PullRequestModel | undefined, old: PullRequestModel | undefined }>());
	readonly onDidChangeActivePullRequest: vscode.Event<{ new: PullRequestModel | undefined, old: PullRequestModel | undefined }> = this._onDidChangeActivePullRequest.event;
	private _onDidChangeActiveIssue = this._register(new vscode.EventEmitter<void>());
	readonly onDidChangeActiveIssue: vscode.Event<void> = this._onDidChangeActiveIssue.event;

	private _onDidLoadRepositories = this._register(new vscode.EventEmitter<ReposManagerState>());
	readonly onDidLoadRepositories: vscode.Event<ReposManagerState> = this._onDidLoadRepositories.event;

	private _onDidChangeRepositories = this._register(new vscode.EventEmitter<{ added: boolean }>());
	readonly onDidChangeRepositories: vscode.Event<{ added: boolean }> = this._onDidChangeRepositories.event;

	private _onDidChangeAssignableUsers = this._register(new vscode.EventEmitter<IAccount[]>());
	readonly onDidChangeAssignableUsers: vscode.Event<IAccount[]> = this._onDidChangeAssignableUsers.event;

	private _onDidChangeGithubRepositories = this._register(new vscode.EventEmitter<GitHubRepository[]>());
	readonly onDidChangeGithubRepositories: vscode.Event<GitHubRepository[]> = this._onDidChangeGithubRepositories.event;

	private _onDidChangePullRequestsEvents: vscode.Disposable[] = [];
	private readonly _onDidChangeAnyPullRequests = this._register(new vscode.EventEmitter<PullRequestChangeEvent[]>());
	readonly onDidChangeAnyPullRequests: vscode.Event<PullRequestChangeEvent[]> = this._onDidChangeAnyPullRequests.event;
	private readonly _onDidAddPullRequest = this._register(new vscode.EventEmitter<IssueModel>());
	readonly onDidAddPullRequest: vscode.Event<IssueModel> = this._onDidAddPullRequest.event;

	private _onDidDispose = this._register(new vscode.EventEmitter<void>());
	readonly onDidDispose: vscode.Event<void> = this._onDidDispose.event;

	private _sessionIgnoredRemoteNames: Set<string> = new Set();
	private _inaccessibleRepos: Set<string> = new Set();
	private _samlRefusedRemotes: GitHubRemote[] = [];

	constructor(
		private readonly _id: number,
		public readonly context: vscode.ExtensionContext,
		private _repository: Repository,
		public readonly telemetry: ITelemetry,
		private readonly _git: GitApiImpl,
		private readonly _credentialStore: CredentialStore,
		public readonly createPullRequestHelper: CreatePullRequestHelper,
		public readonly themeWatcher: IThemeWatcher
	) {
		super();
		this._githubRepositories = [];
		this._githubManager = new GitHubManager(this._credentialStore, this.telemetry);

		this._register(
			vscode.workspace.onDidChangeConfiguration(async e => {
				if (e.affectsConfiguration(`${PR_SETTINGS_NAMESPACE}.${REMOTES}`)
					|| e.affectsConfiguration(`${GITHUB_ENTERPRISE}.${URIS}`)
					|| e.affectsConfiguration(`${GITHUB_ENTERPRISE}.${URI}`)) {
					await this.updateRepositories();
				}
			}),
		);

		this._register(_credentialStore.onDidInitialize(() => this.updateRepositories()));
		// A new session, such as one from a SAML sign-in requested by another folder, may have access to refused repositories.
		this._register(_credentialStore.onDidGetSession(() => {
			if (!this._requestingSamlAccess && (this._samlRefusedRemotes.length > 0)) {
				void this.retrySamlRefusedRemotes();
			}
		}));
		this._register(vscode.workspace.onDidGrantWorkspaceTrust(() => this.updateRepositories()));
		this._register({ dispose: () => disposeAll(this._onDidChangePullRequestsEvents) });

		this.cleanStoredRepoState();
	}

	private cleanStoredRepoState() {
		const deleteDate: number = new Date().valueOf() - 30 /*days*/ * 86400000 /*milliseconds in a day*/;
		const reposState = this.context.globalState.get<ReposState>(REPO_KEYS);
		if (reposState?.repos) {
			let keysChanged = false;
			Object.keys(reposState.repos).forEach(repo => {
				const repoState = reposState.repos[repo];
				if ((repoState.stateModifiedTime ?? 0) < deleteDate) {
					keysChanged = true;
					delete reposState.repos[repo];
				}
			});
			if (keysChanged) {
				this.context.globalState.update(REPO_KEYS, reposState);
			}
		}
	}

	private get id(): string {
		return `${FolderRepositoryManager.ID}+${this._id}`;
	}

	get gitHubRepositories(): GitHubRepository[] {
		return this._githubRepositories;
	}

	public async computeAllUnknownRemotes(): Promise<Remote[]> {
		const remotes = await parseRepositoryRemotesAsync(this.repository);
		const potentialRemotes = remotes.filter(remote => remote.host);
		const serverTypes = await Promise.all(
			potentialRemotes.map(remote => this._githubManager.isGitHub(remote)),
		).catch(e => {
			Logger.error(`Resolving GitHub remotes failed: ${e}`, this.id);
			vscode.window.showErrorMessage(vscode.l10n.t('Resolving GitHub remotes failed: {0}', formatError(e)));
			return [];
		});
		const unknownRemotes: Remote[] = [];
		let i = 0;
		for (const potentialRemote of potentialRemotes) {
			if (serverTypes[i] === GitHubServerType.None) {
				unknownRemotes.push(potentialRemote);
			}
			i++;
		}
		return unknownRemotes;
	}

	public async computeAllGitHubRemotes(): Promise<GitHubRemote[]> {
		const remotes = await parseRepositoryRemotesAsync(this.repository);
		const potentialRemotes = remotes.filter(remote => remote.host);
		const serverTypes = await Promise.all(
			potentialRemotes.map(remote => this._githubManager.isGitHub(remote)),
		).catch(e => {
			Logger.error(`Resolving GitHub remotes failed: ${e}`, this.id);
			vscode.window.showErrorMessage(vscode.l10n.t('Resolving GitHub remotes failed: {0}', formatError(e)));
			return [];
		});
		const githubRemotes: GitHubRemote[] = [];
		let i = 0;
		for (const potentialRemote of potentialRemotes) {
			if (serverTypes[i] !== GitHubServerType.None) {
				githubRemotes.push(GitHubRemote.remoteAsGitHub(potentialRemote, serverTypes[i]));
			}
			i++;
		}
		return githubRemotes;
	}

	public getActiveGitHubRemotes(allGitHubRemotes: readonly GitHubRemote[] = this._allGitHubRemotes): GitHubRemote[] {
		const remotesSetting = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<string[]>(REMOTES);

		if (!remotesSetting) {
			Logger.error(`Unable to read remotes setting`, this.id);
			return [];
		}

		const missingRemotes = remotesSetting.filter(remote => {
			return !allGitHubRemotes.some(repo => repo.remoteName === remote);
		});

		if (missingRemotes.length === remotesSetting.length) {
			Logger.warn(`No remotes found. The following remotes are missing: ${missingRemotes.join(', ')}`);
		} else {
			Logger.debug(`Not all remotes found. The following remotes are missing: ${missingRemotes.join(', ')}`, this.id);
		}

		Logger.debug(`Displaying configured remotes: ${remotesSetting.join(', ')}`, this.id);

		return remotesSetting
			.map(remote => allGitHubRemotes.find(repo => repo.remoteName === remote))
			.filter((repo: GitHubRemote | undefined): repo is GitHubRemote => !!repo && !this._sessionIgnoredRemoteNames.has(repo.remoteName));
	}

	get activeIssue(): IssueModel | undefined {
		return this._activeIssue;
	}

	set activeIssue(issue: IssueModel | undefined) {
		this._activeIssue = issue;
		this._onDidChangeActiveIssue.fire();
	}

	get activePullRequest(): PullRequestModel | undefined {
		return this._activePullRequest;
	}

	set activePullRequest(pullRequest: PullRequestModel | undefined) {
		if (pullRequest === this._activePullRequest) {
			return;
		}
		const oldPR = this._activePullRequest;
		if (this._activePullRequest) {
			this._activePullRequest.isActive = false;
		}

		if (pullRequest) {
			pullRequest.isActive = true;
			pullRequest.githubRepository.commentsHandler?.unregisterCommentController(pullRequest.number);
			this.watchPullRequestBranch(pullRequest);
		}

		this._activePullRequest = pullRequest;
		this._activePullRequestBranch = pullRequest ? this.repository.state.HEAD?.name : undefined;
		this._onDidChangeActivePullRequest.fire({ old: oldPR, new: pullRequest });
	}

	private disposeForkTrustWatcher(): void {
		this._forkTrustWatcher?.disposable.dispose();
		this._forkTrustWatcher = undefined;
	}

	// Leaving review mode doesn't necessarily change the code in the working tree.
	public watchPullRequestBranch(pullRequest: PullRequestModel): void {
		if (this.isDisposed) {
			return;
		}
		const branch = this.repository.state.HEAD?.name;
		const fork = getForkTrustUri(pullRequest)?.toString();
		if (!branch || !fork) {
			this.disposeForkTrustWatcher();
			return;
		}
		if (this._forkTrustWatcher?.branch === branch && this._forkTrustWatcher.fork === fork) {
			return;
		}
		this.disposeForkTrustWatcher();
		const trust = watchForkTrust(pullRequest, this.repository);
		if (!trust) {
			return;
		}
		const watcher: { branch: string; fork: string; disposable: vscode.Disposable } = {
			branch,
			fork,
			disposable: vscode.Disposable.from(trust, this.repository.state.onDidChange(() => {
				if (this.repository.state.HEAD?.name !== branch && this._forkTrustWatcher === watcher) {
					this.disposeForkTrustWatcher();
				}
			})),
		};
		this._forkTrustWatcher = watcher;
	}

	get repository(): Repository {
		return this._repository;
	}

	async openWorktreeRepository(uri: vscode.Uri): Promise<Repository | null> {
		const provider = this._git.getGitProvider(this._repository.rootUri);
		if (!provider?.openWorktreeRepository) {
			throw new Error(vscode.l10n.t('The Git provider cannot open a temporary worktree.'));
		}
		return provider.openWorktreeRepository(uri);
	}

	set repository(repository: Repository) {
		if (this._repository !== repository) {
			this.disposeForkTrustWatcher();
			this._activePullRequestBranch = undefined;
		}
		this._repository = repository;
	}

	get credentialStore(): CredentialStore {
		return this._credentialStore;
	}

	/**
	 * Using these contexts is fragile in a multi-root workspace where multiple PRs are checked out.
	 * If you have two active PRs that have the same file path relative to their rootdir, then these context can get confused.
	 */
	public setFileViewedContext() {
		const states = this.activePullRequest?.getViewedFileStates();
		if (states) {
			commands.setContext(contexts.VIEWED_FILES, Array.from(states.viewed));
			commands.setContext(contexts.UNVIEWED_FILES, Array.from(states.unviewed));
		} else {
			this.clearFileViewedContext();
		}
	}

	private clearFileViewedContext() {
		commands.setContext(contexts.VIEWED_FILES, []);
		commands.setContext(contexts.UNVIEWED_FILES, []);
	}

	public async loginAndUpdate() {
		if (!this._credentialStore.isAnyAuthenticated()) {
			const waitForRepos = new Promise<void>(c => {
				const onReposChange = this.onDidChangeRepositories(() => {
					onReposChange.dispose();
					c();
				});
			});
			await this._credentialStore.login(AuthProvider.github);
			await waitForRepos;
		}
	}

	private async getActiveRemotes(): Promise<GitHubRemote[]> {
		this._allGitHubRemotes = await this.computeAllGitHubRemotes();
		const activeRemotes = this.getActiveGitHubRemotes();

		if (activeRemotes.length) {
			await vscode.commands.executeCommand('setContext', 'github:hasGitHubRemotes', true);
			Logger.appendLine(`Found GitHub remote for folder ${this.repository.rootUri.fsPath}`, this.id);
			if (this._allGitHubRemotes.length > 1) {
				await vscode.commands.executeCommand('setContext', 'github:hasMultipleGitHubRemotes', true);
			}
		} else {
			Logger.appendLine(`No GitHub remotes found for folder ${this.repository.rootUri.fsPath}`, this.id);
		}

		return activeRemotes;
	}

	private _updatingRepositories: Promise<boolean> | undefined;
	async updateRepositories(silent: boolean = false, clearUserCache: boolean = false): Promise<boolean> {
		if (this._updatingRepositories) {
			await this._updatingRepositories;
		}
		this._updatingRepositories = this.doUpdateRepositories(silent, clearUserCache);
		return this._updatingRepositories;
	}

	private checkForAuthMatch(activeRemotes: GitHubRemote[]): boolean {
		// Check that our auth matches the remote.
		let dotComCount = 0;
		let enterpriseCount = 0;
		for (const remote of activeRemotes) {
			if (remote.githubServerType === GitHubServerType.GitHubDotCom) {
				dotComCount++;
			} else if (remote.githubServerType === GitHubServerType.Enterprise) {
				enterpriseCount++;
			}
		}

		let isAuthenticated = this._credentialStore.isAuthenticated(AuthProvider.github) || this._credentialStore.isAuthenticated(AuthProvider.githubEnterprise);
		if ((dotComCount > 0) && this._credentialStore.isAuthenticated(AuthProvider.github)) {
			// good
		} else if ((enterpriseCount > 0) && activeRemotes.some(remote => this.matchesEnterpriseSession(remote))) {
			// also good
		} else if (isAuthenticated && ((dotComCount > 0) || (enterpriseCount > 0))) {
			// Not good. We have a mismatch between auth type and server type.
			isAuthenticated = false;
		}
		vscode.commands.executeCommand('setContext', 'github:authenticated', isAuthenticated);
		return isAuthenticated;
	}

	private matchesEnterpriseSession(remote: Remote): boolean {
		const hub = this._credentialStore.getHub(AuthProvider.githubEnterprise);
		return remote.isEnterprise && !!hub && remote.matchesServerUri(hub.serverUri);
	}

	get state(): ReposManagerState {
		return this._state;
	}

	/**
	 * Remotes whose host was not recognized as GitHub and is not a known non-GitHub host or an unsupported GitHub
	 * repository, for example an unconfigured GitHub Enterprise instance whose API could not be reached. Only computed
	 * while signed in and the repository has no recognized GitHub remotes.
	 */
	get unrecognizedRemotes(): readonly Remote[] {
		return this._unrecognizedRemotes;
	}

	/**
	 * Remotes that were skipped because their organization requires SAML single sign-on that the current
	 * GitHub sign-in does not have. Access is only requested when the user acts on this folder, see `requestSamlAccess`.
	 */
	get samlRefusedRemotes(): readonly GitHubRemote[] {
		return this._samlRefusedRemotes;
	}

	private _requestingSamlAccess: Promise<boolean> | undefined;
	/**
	 * Asks the user to sign in again so that the repositories in `samlRefusedRemotes` can be used.
	 * Only call this from a user action that needs one of those repositories.
	 * @returns true if every refused repository can be used now.
	 */
	async requestSamlAccess(): Promise<boolean> {
		if (!this._requestingSamlAccess) {
			this._requestingSamlAccess = this.doRequestSamlAccess().finally(() => {
				this._requestingSamlAccess = undefined;
			});
		}
		return this._requestingSamlAccess;
	}

	private async doRequestSamlAccess(): Promise<boolean> {
		const openSsoPage: vscode.MessageItem = { title: vscode.l10n.t('Open Single Sign-On Page') };
		const signInAgain: vscode.MessageItem = { title: vscode.l10n.t('Sign In Again') };
		let signedIn = false;
		while (this._samlRefusedRemotes.length > 0) {
			const remotes = [...this._samlRefusedRemotes];
			const repositories = remotes.map(remote => `${remote.owner}/${remote.repositoryName}`).join(', ');
			const folder = this.repository.rootUri.fsPath;
			const ssoPages = new Map<string, vscode.Uri>();
			for (const remote of remotes) {
				const page = vscode.Uri.joinPath(vscode.Uri.parse(remote.normalizedHost), 'orgs', remote.owner, 'sso');
				ssoPages.set(page.toString(), page);
			}
			const message = signedIn
				? vscode.l10n.t('Your new GitHub sign-in doesn\'t have SAML single sign-on access to {0} in {1}.', repositories, folder)
				: vscode.l10n.t('Your GitHub sign-in doesn\'t have SAML single sign-on access to {0} in {1}.', repositories, folder);
			const detail = vscode.l10n.t('Start a single sign-on session at {0} first, then sign in again. A new sign-in only gets access to organizations that have an active single sign-on session.\n\nSigning in again replaces the GitHub sign-in used elsewhere in VS Code.', [...ssoPages.values()].map(page => page.toString(true)).join(', '));
			const choice = await vscode.window.showWarningMessage(message, { modal: true, detail }, openSsoPage, signInAgain);
			if (this.isDisposed) {
				return false;
			}
			if (choice === openSsoPage) {
				for (const page of ssoPages.values()) {
					await vscode.env.openExternal(page);
				}
				continue;
			}
			if (choice !== signInAgain) {
				return false;
			}
			const result = await this._credentialStore.showSamlMessageAndAuth([...new Set(remotes.map(remote => remote.owner))]);
			if (result.canceled || this.isDisposed) {
				return false;
			}
			signedIn = true;
			await this.retrySamlRefusedRemotes();
		}
		return true;
	}

	private async retrySamlRefusedRemotes(): Promise<void> {
		for (const remote of this._samlRefusedRemotes) {
			this._sessionIgnoredRemoteNames.delete(remote.remoteName);
		}
		this._samlRefusedRemotes = [];
		await this.updateRepositories();
	}

	clearForAuthChange(): void {
		this._sessionIgnoredRemoteNames.clear();
		this._inaccessibleRepos.clear();
		this._samlRefusedRemotes = [];
		this._repositoryPageInformation.clear();
		this._gitBlameCache = {};
		this._mentionableUsers = undefined;
		this._fetchMentionableUsersPromise = undefined;
		this._assignableUsers = undefined;
		this._fetchAssignableUsersPromise = undefined;
		this._teamReviewers = undefined;
		this._fetchTeamReviewersPromise = undefined;
		this._accountCacheToken = {};
		this._updatingRepositories = undefined;
	}

	private set state(state: ReposManagerState) {
		if (state !== this._state) {
			this._state = state;
			this._onDidLoadRepositories.fire(state);
		}
	}

	private async doUpdateRepositories(silent: boolean, clearUserCache: boolean): Promise<boolean> {
		if (this._git.state === 'uninitialized') {
			Logger.appendLine('Cannot updates repositories as git is uninitialized', this.id);

			return false;
		}

		const activeRemotes = await this.getActiveRemotes();
		const isAuthenticated = this.checkForAuthMatch(activeRemotes);
		let unrecognizedRemotes: Remote[] = [];
		if (this.credentialStore.isAnyAuthenticated() && (activeRemotes.length === 0)) {
			const allUnknownRemotes = await this.computeAllUnknownRemotes();
			const enterpriseCandidates = allUnknownRemotes.filter(remote =>
				!GitHubManager.isNeverGitHub(vscode.Uri.parse(remote.normalizedHost).authority) && !GitHubManager.isUnsupportedRepository(remote));
			if ((allUnknownRemotes.length > 0) && (enterpriseCandidates.length === 0)) {
				this._unrecognizedRemotes = [];
				Logger.appendLine('No GitHub remotes found and all remotes are marked as never GitHub or are unsupported.', this.id);
				this.state = ReposManagerState.RepositoriesLoaded;
				return true;
			}
			// GitHub remotes excluded by the remotes setting need remote configuration, not Enterprise setup.
			if (this._allGitHubRemotes.length === 0) {
				unrecognizedRemotes = enterpriseCandidates;
			}
		}
		this._unrecognizedRemotes = unrecognizedRemotes;
		const repositories: GitHubRepository[] = [];
		const resolveRemotePromises: Promise<boolean>[] = [];
		const oldRepositories: GitHubRepository[] = [];
		this._githubRepositories.forEach(repo => oldRepositories.push(repo));

		const authenticatedRemotes = activeRemotes.filter(remote =>
			this._credentialStore.isAuthenticated(remote.authProviderId)
			&& (!remote.isEnterprise || this.matchesEnterpriseSession(remote))
			&& !this._inaccessibleRepos.has(`${remote.owner.toLowerCase()}/${remote.repositoryName.toLowerCase()}`)
		);
		for (const remote of authenticatedRemotes) {
			const repository = await this.createGitHubRepository(remote, this._credentialStore);
			resolveRemotePromises.push(repository.resolveRemote());
			repositories.push(repository);
		}

		return Promise.all(resolveRemotePromises).then(async (remoteResults: boolean[]) => {
			const inaccessibleRepositories: GitHubRepository[] = [];
			const missingSaml: GitHubRepository[] = [];
			for (let i = 0; i < remoteResults.length; i++) {
				if (!remoteResults[i]) {
					if (repositories[i].isInaccessible) {
						inaccessibleRepositories.push(repositories[i]);
					} else {
						missingSaml.push(repositories[i]);
					}
				}
			}
			for (const inaccessible of inaccessibleRepositories) {
				this._sessionIgnoredRemoteNames.add(inaccessible.remote.remoteName);
				this._inaccessibleRepos.add(`${inaccessible.remote.owner.toLowerCase()}/${inaccessible.remote.repositoryName.toLowerCase()}`);
				this.removeGitHubRepository(inaccessible.remote);
				const index = repositories.indexOf(inaccessible);
				if (index > -1) {
					repositories.splice(index, 1);
				}
				// The folder may have been closed while its remotes were resolving.
				if (!this.isDisposed) {
					void this._credentialStore.showAccountPreferencesForInaccessibleRepository(inaccessible.remote.authProviderId, `${inaccessible.remote.owner}/${inaccessible.remote.repositoryName}`);
				}
				inaccessible.dispose();
			}
			// Don't ask for SAML access here: this runs at startup for every repository Git has open, including ones the
			// user isn't working in. Access is requested when a pull request feature needs the repository.
			for (const refused of missingSaml) {
				const remote = refused.remote;
				Logger.warn(`Skipping ${remote.owner}/${remote.repositoryName} (remote "${remote.remoteName}" in ${this.repository.rootUri.fsPath}): the current GitHub sign-in has no SAML single sign-on access to the ${remote.owner} organization.`, this.id);
				this._sessionIgnoredRemoteNames.add(remote.remoteName);
				if (!this._samlRefusedRemotes.some(existing => existing.equals(remote))) {
					this._samlRefusedRemotes.push(remote);
				}
				this.removeGitHubRepository(remote);
				const index = repositories.indexOf(refused);
				if (index > -1) {
					repositories.splice(index, 1);
				}
				refused.dispose();
			}

			disposeAll(this._onDidChangePullRequestsEvents);
			this._githubRepositories = repositories;
			for (const repo of this._githubRepositories) {
				this._onDidChangePullRequestsEvents.push(repo.onDidChangePullRequests(e => this._onDidChangeAnyPullRequests.fire(e)));
				this._onDidChangePullRequestsEvents.push(repo.onDidAddPullRequest(e => this._onDidAddPullRequest.fire(e)));
			}
			oldRepositories.filter(old => this._githubRepositories.indexOf(old) < 0).forEach(repo => repo.dispose());

			const repositoriesAdded =
				oldRepositories.length !== this._githubRepositories.length ?
					this.gitHubRepositories.filter(repo =>
						!oldRepositories.some(oldRepo => oldRepo.remote.equals(repo.remote)),
					) : [];

			if (repositoriesAdded.length > 0) {
				this._onDidChangeGithubRepositories.fire(this._githubRepositories);
			}

			if (this._githubRepositories.length && repositoriesAdded.length > 0) {
				if (await this.checkIfMissingUpstream()) {
					this.updateRepositories(silent);
					return true;
				}
			}

			const shouldClearUserCache = clearUserCache || repositoriesAdded.length > 0;
			if (this.activePullRequest) {
				this.getMentionableUsers(shouldClearUserCache);
			}

			this.getAssignableUsers(shouldClearUserCache);
			if (isAuthenticated && activeRemotes.length) {
				this.state = ReposManagerState.RepositoriesLoaded;
				// On first activation, associate local branches with PRs
				// Do this asynchronously to not block the main flow
				this.associateLocalBranchesWithPRsOnFirstActivation().catch(e => {
					Logger.error(`Failed to associate branches with PRs: ${e}`, this.id);
				});
			} else if (isAuthenticated && (this._unrecognizedRemotes.length || this._allGitHubRemotes.length)) {
				// Finish loading so the view can offer remote or GitHub Enterprise configuration instead of loading indefinitely.
				if (this._unrecognizedRemotes.length) {
					Logger.appendLine(`No GitHub remotes found. Hosts not recognized as GitHub: ${[...new Set(this._unrecognizedRemotes.map(remote => remote.normalizedHost))].join(', ')}`, this.id);
				}
				this.state = ReposManagerState.RepositoriesLoaded;
			} else if (!isAuthenticated) {
				this.state = ReposManagerState.NeedsAuthentication;
			}
			if (!silent) {
				this._onDidChangeRepositories.fire({ added: repositoriesAdded.length > 0 });
			}
			return true;
		});
	}

	private async checkIfMissingUpstream(): Promise<boolean> {
		try {
			const origin = await this.getOrigin();
			const metadata = await origin.getMetadata();
			const configuration = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE);
			if (metadata.fork && metadata.parent && (configuration.get<'add' | 'never'>(UPSTREAM_REMOTE, 'add') === 'add')) {
				const parentUrl = new Protocol(metadata.parent.git_url);
				const missingParentRemote = !this._githubRepositories.some(
					repo =>
						(compareIgnoreCase(repo.remote.owner, parentUrl.owner) === 0) &&
						(compareIgnoreCase(repo.remote.repositoryName, parentUrl.repositoryName) === 0),
				);

				if (missingParentRemote) {
					const upstreamAvailable = !this.repository.state.remotes.some(remote => remote.name === 'upstream');
					const remoteName = upstreamAvailable ? 'upstream' : metadata.parent.owner?.login;
					if (remoteName) {
						// check the remotes to see what protocol is being used
						const isSSH = this.gitHubRepositories[0].remote.gitProtocol.type === ProtocolType.SSH;
						if (isSSH) {
							await this.repository.addRemote(remoteName, metadata.parent.ssh_url);
						} else {
							await this.repository.addRemote(remoteName, metadata.parent.clone_url);
						}
						this._addedUpstreamCount++;
						if (this._addedUpstreamCount > 1) {
							// We've already added this remote, which means the user likely removed it. Let the user know they can disable this feature.
							const neverOption = vscode.l10n.t('Set to `never`');
							vscode.window.showInformationMessage(vscode.l10n.t('An `upstream` remote has been added for this repository. You can disable this feature by setting `githubPullRequests.upstreamRemote` to `never`.'), neverOption)
								.then(choice => {
									if (choice === neverOption) {
										configuration.update(UPSTREAM_REMOTE, 'never', vscode.ConfigurationTarget.Global);
									}
								});
						}
						return true;
					}
				}
			}
		} catch (e) {
			Logger.appendLine(`Missing upstream check failed: ${e}`, this.id);
			// ignore
		}
		return false;
	}

	getAllAssignableUsers(): IAccount[] | undefined {
		if (this._assignableUsers) {
			const allAssignableUsers: IAccount[] = [];
			Object.keys(this._assignableUsers).forEach(k => {
				allAssignableUsers.push(...this._assignableUsers![k]);
			});

			return allAssignableUsers;
		}

		return undefined;
	}

	private async getCachedFromGlobalState<T>(userKind: UserCacheKind): Promise<{ [key: string]: T[] } | undefined> {
		Logger.appendLine(`Trying to use globalState for ${userKind}.`, this.id);

		const cache: { [key: string]: T[] } = {};
		const hasAllRepos = (await Promise.all(this._githubRepositories.map(async (repo) => {
			const usersCacheLocation = this.getAccountCacheLocation(userKind, repo);
			if (!usersCacheLocation) {
				return false;
			}
			const key = `${repo.remote.owner}/${repo.remote.repositoryName}.json`;
			const repoSpecificFile = vscode.Uri.joinPath(usersCacheLocation, key);
			let repoSpecificCache;
			let cacheAsJson;
			try {
				repoSpecificCache = await vscode.workspace.fs.readFile(repoSpecificFile);
				cacheAsJson = JSON.parse(repoSpecificCache.toString());
			} catch (e) {
				if (e instanceof Error && e.message.includes('Unexpected non-whitespace character after JSON')) {
					Logger.error(`Error parsing ${userKind} cache for ${repo.remote.remoteName}.`, this.id);
				}
				// file doesn't exist
			}
			if (repoSpecificCache && repoSpecificCache.toString()) {
				cache[repo.remote.remoteName] = cacheAsJson ?? [];
				return true;
			}
		}))).every(value => value);
		if (hasAllRepos) {
			Logger.appendLine(`Using globalState ${userKind} for ${Object.keys(cache).length}.`, this.id);
			return cache;
		}

		Logger.appendLine(`No globalState for ${userKind}.`, this.id);
		return undefined;
	}

	private getAccountCacheLocation(userKind: UserCacheKind, repo: GitHubRepository): vscode.Uri | undefined {
		const accountId = this._credentialStore.getAccountId(repo.remote.authProviderId);
		if (!accountId) {
			return undefined;
		}
		if (repo.remote.isEnterprise) {
			const hub = this._credentialStore.getHub(AuthProvider.githubEnterprise);
			if (!hub || !repo.remote.matchesServerUri(hub.serverUri)) {
				Logger.debug('Enterprise user cache is unavailable for this authentication session.', this.id);
				return undefined;
			}
			return vscode.Uri.joinPath(this.context.globalStorageUri, userKind, encodeURIComponent(repo.remote.authProviderId), encodeURIComponent(hub.serverUri.toString()), encodeURIComponent(accountId));
		}
		return vscode.Uri.joinPath(this.context.globalStorageUri, userKind, encodeURIComponent(repo.remote.authProviderId), encodeURIComponent(accountId));
	}

	private async saveInGlobalState<T>(userKind: UserCacheKind, cache: { [key: string]: T[] }): Promise<void> {
		const repositories = [...this._githubRepositories];
		await Promise.all(repositories.map(async (repo) => {
			const cacheLocation = this.getAccountCacheLocation(userKind, repo);
			if (!cacheLocation) {
				return;
			}
			const key = `${repo.remote.owner}/${repo.remote.repositoryName}.json`;
			const repoSpecificFile = vscode.Uri.joinPath(cacheLocation, key);
			await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(cacheLocation, repo.remote.owner));
			await vscode.workspace.fs.writeFile(repoSpecificFile, new TextEncoder().encode(JSON.stringify(cache[repo.remote.remoteName])));
		}));
	}

	private createFetchMentionableUsersPromise(): Promise<{ [key: string]: IAccount[] }> {
		const accountCacheToken = this._accountCacheToken;
		const cache: { [key: string]: IAccount[] } = {};
		return new Promise<{ [key: string]: IAccount[] }>((resolve, reject) => {
			const promises = this._githubRepositories.map(async githubRepository => {
				const data = await githubRepository.getMentionableUsers();
				cache[githubRepository.remote.remoteName] = data;
				return;
			});

			Promise.all(promises).then(() => {
				if (accountCacheToken !== this._accountCacheToken) {
					resolve({});
					return;
				}
				this._mentionableUsers = cache;
				this._fetchMentionableUsersPromise = undefined;
				this.saveInGlobalState('mentionableUsers', cache)
					.then(() => resolve(cache), reject);
			}, reject);
		});
	}

	async getMentionableUsers(clearCache?: boolean): Promise<{ [key: string]: IAccount[] }> {
		const accountCacheToken = this._accountCacheToken;
		if (clearCache) {
			delete this._mentionableUsers;
			delete this._fetchMentionableUsersPromise;
		}

		if (this._mentionableUsers) {
			Logger.appendLine('Using in-memory cached mentionable users.', this.id);
			return this._mentionableUsers;
		}

		const globalStateMentionableUsers = clearCache ? undefined : await this.getCachedFromGlobalState<IAccount>('mentionableUsers');
		if (accountCacheToken !== this._accountCacheToken) {
			return {};
		}

		if (!this._fetchMentionableUsersPromise) {
			this._fetchMentionableUsersPromise = this.createFetchMentionableUsersPromise();
			return globalStateMentionableUsers ?? this._fetchMentionableUsersPromise;
		}

		return globalStateMentionableUsers ?? this._fetchMentionableUsersPromise;
	}

	async getAssignableUsers(clearCache?: boolean): Promise<{ [key: string]: IAccount[] }> {
		const accountCacheToken = this._accountCacheToken;
		if (clearCache) {
			delete this._assignableUsers;
			delete this._fetchAssignableUsersPromise;
		}

		if (this._assignableUsers) {
			Logger.appendLine('Using in-memory cached assignable users.', this.id);
			return this._assignableUsers;
		}

		const globalStateAssignableUsers = clearCache ? undefined : await this.getCachedFromGlobalState<IAccount>('assignableUsers');
		if (accountCacheToken !== this._accountCacheToken) {
			return {};
		}

		if (!this._fetchAssignableUsersPromise) {
			const cache: { [key: string]: IAccount[] } = {};
			const allAssignableUsers: IAccount[] = [];
			this._fetchAssignableUsersPromise = new Promise((resolve, reject) => {
				const promises = this._githubRepositories.map(async githubRepository => {
					const data = await githubRepository.getAssignableUsers();
					cache[githubRepository.remote.remoteName] = data.sort(loginComparator);
					allAssignableUsers.push(...data);
					return;
				});

				Promise.all(promises).then(() => {
					if (accountCacheToken !== this._accountCacheToken) {
						resolve({});
						return;
					}
					this._assignableUsers = cache;
					this._fetchAssignableUsersPromise = undefined;
					this.saveInGlobalState('assignableUsers', cache).then(() => {
						if (accountCacheToken !== this._accountCacheToken) {
							resolve({});
							return;
						}
						resolve(cache);
						this._onDidChangeAssignableUsers.fire(allAssignableUsers);
					}, reject);
				}, reject);
			});
			return globalStateAssignableUsers ?? this._fetchAssignableUsersPromise;
		}

		return globalStateAssignableUsers ?? this._fetchAssignableUsersPromise;
	}

	async getTeamReviewers(refreshKind: TeamReviewerRefreshKind): Promise<{ [key: string]: ITeam[] }> {
		const accountCacheToken = this._accountCacheToken;
		if (refreshKind === TeamReviewerRefreshKind.Force) {
			delete this._teamReviewers;
		}

		if (this._teamReviewers) {
			Logger.appendLine('Using in-memory cached team reviewers.', this.id);
			return this._teamReviewers;
		}

		const globalStateTeamReviewers = (refreshKind === TeamReviewerRefreshKind.Force) ? undefined : await this.getCachedFromGlobalState<ITeam>('teamReviewers');
		if (accountCacheToken !== this._accountCacheToken) {
			return {};
		}
		if (globalStateTeamReviewers) {
			this._teamReviewers = globalStateTeamReviewers;
			return globalStateTeamReviewers || {};
		}
		if (!this._fetchTeamReviewersPromise) {
			const cache: { [key: string]: ITeam[] } = {};
			return (this._fetchTeamReviewersPromise = new Promise(async (resolve, reject) => {
				// Keep track of the org teams we have already gotten so we don't make duplicate calls
				const orgTeams: Map<string, (ITeam & { repositoryNames: string[] })[]> = new Map();
				// Go through one github repo at a time so that we don't make overlapping auth calls
				for (const githubRepository of this._githubRepositories) {
					if (!orgTeams.has(githubRepository.remote.owner)) {
						try {
							const data = await githubRepository.getOrgTeams(refreshKind);
							orgTeams.set(githubRepository.remote.owner, data);
						} catch (e) {
							break;
						}
					}
					const allTeamsForOrg = orgTeams.get(githubRepository.remote.owner) ?? [];
					cache[githubRepository.remote.remoteName] = allTeamsForOrg.filter(team => team.repositoryNames.includes(githubRepository.remote.repositoryName)).sort(teamComparator);
				}

				if (accountCacheToken !== this._accountCacheToken) {
					resolve({});
					return;
				}
				this._teamReviewers = cache;
				this._fetchTeamReviewersPromise = undefined;
				this.saveInGlobalState('teamReviewers', cache)
					.then(() => resolve(accountCacheToken === this._accountCacheToken ? cache : {}), reject);
			}));
		}

		return this._fetchTeamReviewersPromise;
	}

	private createFetchOrgProjectsPromise(): Promise<{ [key: string]: IProject[] }> {
		const accountCacheToken = this._accountCacheToken;
		const cache: { [key: string]: IProject[] } = {};
		return new Promise<{ [key: string]: IProject[] }>(async (resolve, reject) => {
			// Keep track of the org teams we have already gotten so we don't make duplicate calls
			const orgProjects: Map<string, IProject[]> = new Map();
			// Go through one github repo at a time so that we don't make overlapping auth calls
			for (const githubRepository of this._githubRepositories) {
				if (!orgProjects.has(githubRepository.remote.owner)) {
					try {
						const data = await githubRepository.getOrgProjects();
						orgProjects.set(githubRepository.remote.owner, data);
					} catch (e) {
						break;
					}
				}
				cache[githubRepository.remote.remoteName] = orgProjects.get(githubRepository.remote.owner) ?? [];
			}

			if (accountCacheToken !== this._accountCacheToken) {
				resolve({});
				return;
			}
			this.saveInGlobalState('orgProjects', cache)
				.then(() => resolve(accountCacheToken === this._accountCacheToken ? cache : {}), reject);
		});
	}

	async getOrgProjects(clearCache?: boolean): Promise<{ [key: string]: IProject[] }> {
		if (clearCache) {
			return this.createFetchOrgProjectsPromise();
		}

		const accountCacheToken = this._accountCacheToken;
		const globalStateProjects = await this.getCachedFromGlobalState<IProject>('orgProjects');
		if (accountCacheToken !== this._accountCacheToken) {
			return {};
		}
		return globalStateProjects ?? this.createFetchOrgProjectsPromise();
	}

	async getAllProjects(githubRepository: GitHubRepository, clearOrgCache?: boolean): Promise<IProject[]> {
		const isInOrganization = !!(await githubRepository.getMetadata()).organization;
		const projectsAvailable = await githubRepository.canGetProjectsNow();
		const repoProjectsPromise = githubRepository.getProjects();
		const orgProjectsPromise = !isInOrganization ? undefined
			: (projectsAvailable
				? this.getOrgProjects(clearOrgCache)
				: repoProjectsPromise.then(async () => (
					(await githubRepository.canGetProjectsNow())
						? this.getOrgProjects(true)
						: undefined
				)));
		const [repoProjects, orgProjects] = await Promise.all([repoProjectsPromise, orgProjectsPromise]);
		return [...(repoProjects ?? []), ...(orgProjects?.[githubRepository.remote.remoteName] ?? [])];
	}

	async getOrgTeamsCount(repository: GitHubRepository): Promise<number> {
		if ((await repository.getMetadata()).organization) {
			return repository.getOrgTeamsCount();
		}
		return 0;
	}

	async getPullRequestParticipants(githubRepository: GitHubRepository, pullRequestNumber: number): Promise<{ participants: IAccount[], viewer: IAccount }> {
		return {
			participants: await githubRepository.getPullRequestParticipants(pullRequestNumber),
			viewer: await this.getCurrentUser(githubRepository)
		};
	}

	/**
	 * Returns the remotes that are currently active, which is those that are important by convention (origin, upstream),
	 * or the remotes configured by the setting githubPullRequests.remotes
	 */
	async getGitHubRemotes(): Promise<GitHubRemote[]> {
		const githubRepositories = this._githubRepositories;

		if (!githubRepositories || !githubRepositories.length) {
			return [];
		}

		const remotes = githubRepositories.map(repo => repo.remote).flat();

		const serverTypes = await Promise.all(
			remotes.map(remote => this._githubManager.isGitHub(remote)),
		).catch(e => {
			Logger.error(`Resolving GitHub remotes failed: ${e}`, this.id);
			vscode.window.showErrorMessage(vscode.l10n.t('Resolving GitHub remotes failed: {0}', formatError(e)));
			return [];
		});

		const githubRemotes = remotes.map((remote, index) => GitHubRemote.remoteAsGitHub(remote, serverTypes[index]));
		if (this.checkForAuthMatch(githubRemotes)) {
			return githubRemotes;
		}
		return [];
	}

	/**
	 * Returns all remotes from the repository.
	 */
	async getAllGitHubRemotes(): Promise<GitHubRemote[]> {
		return await this.computeAllGitHubRemotes();
	}

	async getLocalPullRequests(): Promise<PullRequestModel[]> {
		const githubRepositories = this._githubRepositories;

		if (!githubRepositories || !githubRepositories.length || !this.repository.getRefs) {
			return [];
		}

		const localBranches = (await this.repository.getRefs({ pattern: 'refs/heads/' }))
			.filter(r => r.name !== undefined)
			.map(r => r.name!);
		const matchingMetadata = await PullRequestGitHelper.getMatchingPullRequestMetadataForBranches(this.repository, localBranches);

		// Chunk localBranches into chunks of 100 to avoid hitting the GitHub API rate limit
		const chunkedLocalBranches: string[][] = [];
		const chunkSize = 100;
		for (let i = 0; i < localBranches.length; i += chunkSize) {
			const chunk = localBranches.slice(i, i + chunkSize);
			chunkedLocalBranches.push(chunk);
		}

		const models: (PullRequestModel | undefined)[] = [];
		for (const chunk of chunkedLocalBranches) {
			models.push(...await Promise.all(chunk.map(async localBranchName => {
				const matchingPRMetadata = matchingMetadata.get(localBranchName);

				if (matchingPRMetadata) {
					const { owner, prNumber } = matchingPRMetadata;
					const githubRepo = githubRepositories.find(
						repo => repo.remote.owner.toLocaleLowerCase() === owner.toLocaleLowerCase(),
					);

					if (githubRepo) {
						const pullRequest: PullRequestModel | undefined = await githubRepo.getPullRequest(prNumber, 'FolderRepositoryManager.getLocalPullRequests');

						if (pullRequest) {
							pullRequest.localBranchName = localBranchName;
							return pullRequest;
						}
					}
				}
			})));
		}

		return models.filter(value => value !== undefined) as PullRequestModel[];
	}

	/**
	 * On first activation, iterate through local branches and associate them with PRs if they match.
	 * This helps discover PRs that were created before the extension was installed or in other ways.
	 */
	private async associateLocalBranchesWithPRsOnFirstActivation(): Promise<void> {
		const stateKey = `${BRANCHES_ASSOCIATED_WITH_PRS}.${this.repository.rootUri.fsPath}`;
		const hasRun = this.context.globalState.get<boolean>(stateKey, false);

		if (hasRun) {
			Logger.debug('Branch association has already run for this workspace folder', this.id);
			return;
		}

		Logger.appendLine('First activation: associating local branches with PRs', this.id);

		const githubRepositories = this._githubRepositories;
		if (!githubRepositories || !githubRepositories.length || !this.repository.getRefs) {
			Logger.debug('No GitHub repositories or getRefs not available, skipping branch association', this.id);
			await this.context.globalState.update(stateKey, true);
			return;
		}

		try {
			// Only check the 10 most recently used branches to minimize API calls
			const localBranches = (await this.repository.getRefs({
				pattern: 'refs/heads/',
				sort: 'committerdate',
				count: 10
			}))
				.filter(r => r.name !== undefined)
				.map(r => r.name!);

			Logger.debug(`Found ${localBranches.length} local branches to check`, this.id);

			const matchingMetadata = await PullRequestGitHelper.getMatchingPullRequestMetadataForBranches(this.repository, localBranches);
			const associationResults: boolean[] = [];

			// Process the selected branches in parallel
			const chunkResults = await Promise.all(localBranches.map(async branchName => {
				try {
					// Check if this branch already has PR metadata
					if (matchingMetadata.has(branchName)) {
						// Branch already has PR metadata, skip
						return false;
					}

					// Get the branch to check its upstream
					const branch = await this.repository.getBranch(branchName);
					if (!branch.upstream) {
						// No upstream, can't match to a PR
						return false;
					}

					// Try to find a matching PR on GitHub
					const remoteName = branch.upstream.remote;
					const upstreamBranchName = branch.upstream.name;
					const upstreamMatch = await this.getUpstreamPullRequestMatch(branchName, upstreamBranchName);
					if (upstreamMatch === 'none') {
						return false;
					}

					const githubRepo = githubRepositories.find(
						repo => repo.remote.remoteName === remoteName,
					);

					if (!githubRepo) {
						return false;
					}

					// Get the metadata of the GitHub repository to find owner
					const metadata = await githubRepo.getMetadata();
					if (!metadata?.owner) {
						return false;
					}

					// Search for a PR with this head branch
					const matchingPR = await githubRepo.getPullRequestForBranch(upstreamBranchName, metadata.owner.login);

					if (matchingPR && (upstreamMatch === 'all' || matchingPR.isOpen)) {
						Logger.appendLine(`Found PR #${matchingPR.number} for branch ${branchName}, associating...`, this.id);
						await PullRequestGitHelper.associateBranchWithPullRequest(
							this.repository,
							matchingPR,
							branchName,
						);
						return true;
					}
					return false;
				} catch (e) {
					Logger.debug(`Error checking branch ${branchName}: ${e}`, this.id);
					// Continue with other branches even if one fails
					return false;
				}
			}));
			associationResults.push(...chunkResults);

			const associatedCount = associationResults.filter(r => r).length;
			Logger.appendLine(`Branch association complete: ${associatedCount} branches associated with PRs`, this.id);
		} catch (e) {
			Logger.error(`Error during branch association: ${e}`, this.id);
		} finally {
			// Mark as complete even if there were errors
			await this.context.globalState.update(stateKey, true);
		}
	}

	async getLabels(issue?: IssueModel, repoInfo?: { owner: string; repo: string }): Promise<ILabel[]> {
		const repo = issue
			? issue.githubRepository
			: this._githubRepositories.find(
				r => r.remote.owner === repoInfo?.owner && r.remote.repositoryName === repoInfo?.repo,
			);
		if (!repo) {
			throw new Error(`No matching repository found for getting labels.`);
		}

		const { remote, octokit } = await repo.ensure();
		let hasNextPage = false;
		let page = 1;
		let results: ILabel[] = [];

		do {
			const result = await octokit.call(octokit.api.issues.listLabelsForRepo, {
				owner: remote.owner,
				repo: remote.repositoryName,
				per_page: 100,
				page,
			});

			results = results.concat(
				result.data.map(label => {
					return {
						name: label.name,
						color: label.color,
						description: label.description ?? undefined
					};
				}),
			);

			results = results.sort((a, b) => a.name.localeCompare(b.name));

			hasNextPage = !!result.headers.link && result.headers.link.indexOf('rel="next"') > -1;
			page += 1;
		} while (hasNextPage);

		return results;
	}

	async deleteLocalPullRequest(pullRequest: PullRequestModel, force?: boolean): Promise<void> {
		if (!pullRequest.localBranchName) {
			return;
		}
		await this.repository.deleteBranch(pullRequest.localBranchName, force);

		let remoteName: string | undefined = undefined;
		try {
			remoteName = await this.repository.getConfig(`branch.${pullRequest.localBranchName}.remote`);
		} catch (e) { }

		if (!remoteName) {
			return;
		}

		// If the extension created a remote for the branch, remove it if there are no other branches associated with it
		const isPRRemote = await PullRequestGitHelper.isRemoteCreatedForPullRequest(this.repository, remoteName);
		if (isPRRemote) {
			const configs = await this.repository.getConfigs();
			const hasOtherAssociatedBranches = configs.some(
				({ key, value }) => /^branch.*\.remote$/.test(key) && value === remoteName,
			);

			if (!hasOtherAssociatedBranches) {
				await this.repository.removeRemote(remoteName);
			}
		}

		/* __GDPR__
			"branch.delete" : {}
		*/
		this.telemetry.sendTelemetryEvent('branch.delete');
	}

	// Track reached pages, including failed requests, so reloading retries all of them.
	private totalFetchedPages = new Map<string, number>();

	/**
	 * This method works in three different ways:
	 * 1) Initialize: fetch the first page of the first remote that has pages
	 * 2) Fetch Next: fetch the next page from this remote, or if it has no more pages, the first page from the next remote that does have pages
	 * 3) Restore: fetch all the pages you previously have fetched
	 *
	 * When `options.fetchNextPage === true`, we are in case 2.
	 * Otherwise:
	 *   If `this.totalFetchedPages.get(queryId)` is zero or unset, we are in case 1.
	 *   Otherwise, we're in case 3.
	 */
	private async fetchPagedData<T>(
		options: IPullRequestsPagingOptions = { fetchNextPage: false },
		queryId: string,
		pagedDataType: PagedDataType = PagedDataType.PullRequest,
		type: PRType = PRType.All,
		query?: string,
	): Promise<ItemsResponseResult<T>> {
		const githubRepositoriesWithGitRemotes = pagedDataType === PagedDataType.PullRequest ? this._githubRepositories.filter(repo => this.repository.state.remotes.find(r => r.name === repo.remote.remoteName)) : this._githubRepositories;
		if (!githubRepositoriesWithGitRemotes.length) {
			return {
				items: [],
				hasMorePages: false,
				hasUnsearchedRepositories: false,
				totalCount: 0,
				paginationProgress: 0
			};
		}

		const getTotalFetchedPages = () => this.totalFetchedPages.get(queryId) || 0;
		const setTotalFetchedPages = (numPages: number) => this.totalFetchedPages.set(queryId, numPages);

		for (const repository of githubRepositoriesWithGitRemotes) {
			const remoteId = repository.remote.url.toString() + queryId;
			if (!this._repositoryPageInformation.get(remoteId)) {
				this._repositoryPageInformation.set(remoteId, {
					pullRequestPage: 0,
					hasMorePages: null,
				});
			}
		}

		let pagesFetched = 0;
		const itemData: ItemsData<T> = { hasMorePages: false, items: [], totalCount: 0 };
		const addPage = (page: ItemsData<T> | undefined) => {
			pagesFetched++;
			if (page) {
				itemData.items = itemData.items.concat(page.items);
				itemData.hasMorePages = page.hasMorePages;
				itemData.totalCount = page.totalCount;
			}
		};

		const activeGitHubRemotes = this.getActiveGitHubRemotes();

		// Check if user has explicitly configured remotes (not using defaults)
		const remotesConfig = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).inspect<string[]>(REMOTES);
		const hasUserConfiguredRemotes = !!(remotesConfig?.globalValue || remotesConfig?.workspaceValue || remotesConfig?.workspaceFolderValue);

		const githubRepositories = this._githubRepositories.filter(repo => {
			if (!activeGitHubRemotes.find(r => r.equals(repo.remote))) {
				return false;
			}

			const info = this._repositoryPageInformation.get(repo.remote.url.toString() + queryId);
			// If we are in case 1 or 3, don't filter out repos that are out of pages, as we will be querying from the start.
			return info && (options.fetchNextPage === false || info.hasMorePages !== false);
		});
		const hasMorePages = () => githubRepositories.some(repo =>
			this._repositoryPageInformation.get(repo.remote.url.toString() + queryId)?.hasMorePages === true
		);
		const paginationProgress = () => githubRepositoriesWithGitRemotes.reduce((total, repo) =>
			total + (this._repositoryPageInformation.get(repo.remote.url.toString() + queryId)?.pullRequestPage ?? 0), 0
		);

		for (let i = 0; i < githubRepositories.length; i++) {
			const githubRepository = githubRepositories[i];
			const remoteId = githubRepository.remote.url.toString() + queryId;
			let storedPageInfo = this._repositoryPageInformation.get(remoteId);
			if (!storedPageInfo) {
				Logger.warn(`No page information for ${remoteId}`);
				storedPageInfo = { pullRequestPage: 0, hasMorePages: null };
				this._repositoryPageInformation.set(remoteId, storedPageInfo);
			}
			const pageInformation = storedPageInfo;

			const fetchPage = async (
				pageNumber: number,
			): Promise<{ items: any[]; hasMorePages: boolean, totalCount?: number } | undefined> => {
				// Resolve variables in the query with each repo
				const resolvedQuery = query ? variableSubstitution(query, undefined,
					{ base: await githubRepository.getDefaultBranch(), owner: githubRepository.remote.owner, repo: githubRepository.remote.repositoryName }) : undefined;
				switch (pagedDataType) {
					case PagedDataType.PullRequest: {
						if (type === PRType.All) {
							return githubRepository.getAllPullRequests(pageNumber);
						} else {
							return this.getPullRequestsForCategory(githubRepository, resolvedQuery || '', pageNumber);
						}
					}
					case PagedDataType.IssueSearch: {
						return githubRepository.getIssues(pageInformation.pullRequestPage, resolvedQuery);
					}
				}
			};

			if (options.fetchNextPage) {
				// Case 2. Advance both counters before fetching so failures don't shorten the restore limit.
				pageInformation.pullRequestPage++;
				setTotalFetchedPages(getTotalFetchedPages() + 1);
				addPage(await fetchPage(pageInformation.pullRequestPage));
			} else {
				// Case 1&3. Fetch all the pages we have fetched in the past, or in case 1, just a single page.

				if (pageInformation.pullRequestPage === 0) {
					// Case 1. Pretend we have previously fetched the first page, then hand off to the case 3 machinery to "fetch all pages we have fetched in the past"
					pageInformation.pullRequestPage = 1;
					setTotalFetchedPages(getTotalFetchedPages() + 1);
				}

				const pages = await Promise.all(
					Array.from({ length: pageInformation.pullRequestPage }).map((_, j) => fetchPage(j + 1)),
				);
				pages.forEach(page => addPage(page));
			}

			pageInformation.hasMorePages = itemData.hasMorePages;

			// Determine if we should break early from the loop:
			// 1) we've received data AND
			// 2) either we're fetching just the next page (case 2)
			//    OR we're fetching all (cases 1&3), and we've fetched as far as we had previously (or further, in case 1).
			// 3) AND the user hasn't explicitly configured remotes (if they have, we should search all of them)
			const hasReceivedData = itemData.items.length > 0;
			const isFetchingNextPage = options.fetchNextPage;
			const hasReachedPreviousFetchLimit = (options.fetchNextPage === false) && !options.fetchOnePagePerRepo && (pagesFetched >= getTotalFetchedPages());
			const shouldBreakEarly = hasReceivedData && (isFetchingNextPage || hasReachedPreviousFetchLimit) && !hasUserConfiguredRemotes;

			if (shouldBreakEarly) {
				return {
					items: itemData.items,
					hasMorePages: hasMorePages(),
					hasUnsearchedRepositories: i < githubRepositories.length - 1,
					totalCount: itemData.totalCount,
					paginationProgress: paginationProgress()
				};
			}
		}

		return {
			items: itemData.items,
			hasMorePages: hasMorePages(),
			hasUnsearchedRepositories: false,
			totalCount: itemData.totalCount,
			paginationProgress: paginationProgress()
		};
	}

	async getPullRequestsForCategory(githubRepository: GitHubRepository, categoryQuery: string, page?: number): Promise<PullRequestData | undefined> {
		try {
			Logger.debug(`Fetch pull request category ${categoryQuery} - enter`, this.id);
			const { octokit } = await githubRepository.ensure();

			/* __GDPR__
				"pr.search.category" : {
				}
			*/
			this.telemetry.sendTelemetryEvent('pr.search.category');

			const user = (await githubRepository.getAuthenticatedUser()).login;
			const { data, headers } = await octokit.call(octokit.api.search.issuesAndPullRequests, {
				q: getPRFetchQuery(user, categoryQuery),
				per_page: PULL_REQUEST_PAGE_SIZE,
				advanced_search: 'true',
				page: page || 1,
			});

			const promises: Promise<{ data: PullRequestModel | undefined, repo: GitHubRepository } | undefined>[] = data.items.map(async (item) => {
				const protocol = new Protocol(item.repository_url);

				const prRepo = await this.createGitHubRepositoryFromOwnerName(protocol.owner, protocol.repositoryName);
				if (!prRepo) {
					return undefined;
				}
				const data = await prRepo.getPullRequest(item.number, 'FolderRepositoryManager.getPullRequestsForCategory', false, true);
				return { data, repo: prRepo };
			});

			const hasMorePages = !!headers.link && headers.link.indexOf('rel="next"') > -1;
			const pullRequestResponses = await Promise.all(promises);

			const pullRequests = (await Promise.all(pullRequestResponses
				.map(async response => {
					if (!response?.data) {
						Logger.appendLine('Pull request doesn\'t appear to exist.', this.id);
						return null;
					}

					return response.data;
				})))
				.filter(item => item !== null) as PullRequestModel[];

			// GitHub's search API can return stale results whose state doesn't match the query.
			// Post-filter to ensure only PRs with the requested state are included.
			const queryState = getStateFromQuery(categoryQuery);
			const filteredPullRequests = queryState
				? pullRequests.filter(pr => pr.state === queryState)
				: pullRequests;

			Logger.debug(`Fetch pull request category ${categoryQuery} - done`, this.id);

			return {
				items: filteredPullRequests,
				hasMorePages,
				totalCount: data.total_count - (pullRequests.length - filteredPullRequests.length)
			};
		} catch (e) {
			Logger.error(`Fetching pull request with query failed: ${e}`, this.id);
			if (e.status === 404) {
				// not found
				vscode.window.showWarningMessage(
					`Fetching pull requests for remote ${githubRepository.remote.remoteName} with query failed, please check if the repo ${githubRepository.remote.owner}/${githubRepository.remote.repositoryName} is valid.`,
				);
			} else {
				throw e;
			}
		}
		return undefined;
	}

	isPullRequestAssociatedWithOpenRepository(pullRequest: PullRequestModel): boolean {
		const remote = pullRequest.githubRepository.remote;
		const repository = this.repository.state.remotes.find(repo => repo.name === remote.remoteName);
		if (repository) {
			return true;
		}

		return false;
	}

	async getPullRequests(
		type: PRType,
		options: IPullRequestsPagingOptions = { fetchNextPage: false },
		query?: string,
	): Promise<ItemsResponseResult<PullRequestModel>> {
		const queryId = type.toString() + (query || '');
		return this.fetchPagedData<PullRequestModel>(options, queryId, PagedDataType.PullRequest, type, query);
	}

	async createMilestone(repository: GitHubRepository, milestoneTitle: string): Promise<IMilestone | undefined> {
		try {
			const { data } = await repository.octokit.call(repository.octokit.api.issues.createMilestone, {
				owner: repository.remote.owner,
				repo: repository.remote.repositoryName,
				title: milestoneTitle
			});
			return {
				title: data.title,
				dueOn: data.due_on,
				createdAt: data.created_at,
				id: data.node_id,
				number: data.number
			};
		}
		catch (e) {
			vscode.window.showErrorMessage(vscode.l10n.t('Failed to create a milestone\n{0}', formatError(e)));
			return undefined;
		}
	}

	private async getRepoForIssue(parsedIssue: Issue): Promise<GitHubRepository> {
		const remote = new Remote(
			parsedIssue.repositoryName!,
			parsedIssue.repositoryUrl!,
			new Protocol(parsedIssue.repositoryUrl!),
		);
		return this.createGitHubRepository(remote, this.credentialStore, true, true);

	}

	/**
	 * Pull request defaults in the query, like owner and repository variables, will be resolved.
	 */
	async getIssues(
		query?: string, options: IPullRequestsPagingOptions = { fetchNextPage: false, fetchOnePagePerRepo: false }
	): Promise<ItemsResponseResult<IssueModel> | undefined> {
		if (this.gitHubRepositories.length === 0) {
			return undefined;
		}
		try {
			const data = await this.fetchPagedData<Issue>(options, `issuesKey${query}`, PagedDataType.IssueSearch, PRType.All, query);
			const mappedData: ItemsResponseResult<IssueModel> = {
				items: [],
				hasMorePages: data.hasMorePages,
				hasUnsearchedRepositories: data.hasUnsearchedRepositories,
				totalCount: data.totalCount
			};
			for (const issue of data.items) {
				const githubRepository = await this.getRepoForIssue(issue);
				mappedData.items.push(new IssueModel(this.telemetry, githubRepository, githubRepository.remote, issue));
			}
			return mappedData;
		} catch (e) {
			Logger.error(`Error fetching issues with query ${query}: ${e instanceof Error ? e.message : e}`, this.id);
			return { hasMorePages: false, hasUnsearchedRepositories: false, items: [], totalCount: 0 };
		}
	}

	async getMaxIssue(repository: Repository): Promise<number> {
		const remoteNames = new Set(repository.state.remotes.map(remote => remote.name));
		const ghRepo = this._githubRepositories.find(repo => remoteNames.has(repo.remote.remoteName));
		if (!ghRepo) {
			return 0;
		}

		const reposToCheck: GitHubRepository[] = [ghRepo];
		const metadata = await ghRepo.getMetadata();
		if (metadata.fork) {
			for (const repo of this._githubRepositories) {
				if (repo !== ghRepo && repo.remote.repositoryName === ghRepo.remote.repositoryName) {
					reposToCheck.push(repo);
				}
			}
		}

		const maxIssues = await Promise.all(reposToCheck.map(repo => repo.getMaxIssue()));
		let max = 0;
		for (const value of maxIssues) {
			if (value !== undefined) {
				max = Math.max(max, value);
			}
		}
		return max;
	}

	async getIssueTemplates(): Promise<vscode.Uri[]> {
		const mdPattern = '{docs,.github}/ISSUE_TEMPLATE/*.md';
		const ymlPattern = '{docs,.github}/ISSUE_TEMPLATE/*.yml';
		const [mdTemplates, ymlTemplates] = await Promise.all([
			vscode.workspace.findFiles(new vscode.RelativePattern(this._repository.rootUri, mdPattern), null),
			vscode.workspace.findFiles(new vscode.RelativePattern(this._repository.rootUri, ymlPattern), null)
		]);
		return [...mdTemplates, ...ymlTemplates];
	}

	async getPullRequestTemplateBody(owner: string): Promise<string | undefined> {
		try {
			const template = await this.getPullRequestTemplateWithCache(owner);
			if (template) {
				return template;
			}

			// If there's no local template, look for a owner-wide template
			return this.getOwnerPullRequestTemplate(owner);
		} catch (e) {
			Logger.error(`Error fetching pull request template for ${owner}: ${e instanceof Error ? e.message : e}`, this.id);
		}
	}

	async getAllPullRequestTemplates(owner: string): Promise<string[] | undefined> {
		try {
			const repository = this.gitHubRepositories.find(repo => repo.remote.owner === owner);
			if (!repository) {
				return undefined;
			}
			const templates = await repository.getPullRequestTemplates();
			if (templates && templates.length > 0) {
				return templates;
			}

			// If there's no local template, look for owner-wide templates
			const githubRepository = await this.createGitHubRepositoryFromOwnerName(owner, '.github');
			if (!githubRepository) {
				return undefined;
			}
			return githubRepository.getPullRequestTemplates();
		} catch (e) {
			Logger.error(`Error fetching pull request templates for ${owner}: ${e instanceof Error ? e.message : e}`, this.id);
			return undefined;
		}
	}

	private async getPullRequestTemplateWithCache(owner: string): Promise<string | undefined> {
		const cacheLocation = `${CACHED_TEMPLATE_BODY}+${this.repository.rootUri.toString()}`;

		const findTemplate = this.getPullRequestTemplate(owner).then((template) => {
			//update cache
			if (template) {
				this.context.workspaceState.update(cacheLocation, template);
			} else {
				this.context.workspaceState.update(cacheLocation, null);
			}
			return template;
		});
		const hasCachedTemplate = this.context.workspaceState.keys().includes(cacheLocation);
		const cachedTemplate = this.context.workspaceState.get<string | null>(cacheLocation);
		if (hasCachedTemplate) {
			if (cachedTemplate === null) {
				return undefined;
			} else if (cachedTemplate) {
				return cachedTemplate;
			}
		}
		return findTemplate;
	}

	private async getOwnerPullRequestTemplate(owner: string): Promise<string | undefined> {
		const githubRepository = await this.createGitHubRepositoryFromOwnerName(owner, '.github');
		if (!githubRepository) {
			return undefined;
		}
		const templates = await githubRepository.getPullRequestTemplates();
		if (templates && templates?.length > 0) {
			return templates[0];
		}
	}

	private async getPullRequestTemplate(owner: string): Promise<string | undefined> {
		const repository = this.gitHubRepositories.find(repo => repo.remote.owner === owner);
		if (!repository) {
			return;
		}
		const templates = await repository.getPullRequestTemplates();
		return templates ? templates[0] : undefined;
	}

	async getPullRequestDefaults(branch?: Branch): Promise<PullRequestDefaults> {
		if (!branch && !this.repository.state.HEAD) {
			throw new DetachedHeadError(this.repository);
		}

		const origin = await this.getOrigin(branch);
		const meta = await origin.getMetadata();
		const remotesSettingDefault = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).inspect<string[]>(REMOTES)?.defaultValue;
		const remotesSettingSetValue = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<string[]>(REMOTES);
		const settingsEqual = (!remotesSettingSetValue || remotesSettingDefault?.every((value, index) => remotesSettingSetValue[index] === value));
		const parent = (meta.fork && meta.parent && settingsEqual)
			? meta.parent
			: await (this.findRepo(byRemoteName('upstream')) || origin).getMetadata();

		return {
			owner: parent.owner!.login,
			repo: parent.name,
			base: getOverrideBranch() ?? parent.default_branch,
		};
	}

	async getPullRequestDefaultRepo(): Promise<GitHubRepository> {
		const defaults = await this.getPullRequestDefaults();
		return this.findRepo(repo => repo.remote.owner === defaults.owner && repo.remote.repositoryName === defaults.repo) || this._githubRepositories[0];
	}

	async getMetadata(remote: string): Promise<any> {
		const repo = this.findRepo(byRemoteName(remote));
		return repo && repo.getMetadata();
	}

	async getHeadCommitMessage(): Promise<string> {
		const { repository } = this;
		if (repository.state.HEAD && repository.state.HEAD.commit) {
			const { message } = await repository.getCommit(repository.state.HEAD.commit);
			return message;
		}

		return '';
	}

	async getTipCommitMessage(branch: string): Promise<string | undefined> {
		Logger.debug(`Git tip message for branch ${branch} - enter`, this.id);
		const { repository } = this;
		let { commit } = await repository.getBranch(branch);
		let message: string = '';
		let count = 0;
		do {
			if (commit) {
				let fullCommit: Commit = await repository.getCommit(commit);
				if (fullCommit.parents.length <= 1) {
					message = fullCommit.message;
					break;
				} else {
					commit = fullCommit.parents[0];
				}
			}
			count++;
		} while (message === '' && commit && count < 5);


		Logger.debug(`Git tip message for branch ${branch} - done`, this.id);
		return message;
	}

	async getOrigin(branch?: Branch): Promise<GitHubRepository> {
		if (!this._githubRepositories.length) {
			throw new NoGitHubReposError(this.repository);
		}

		const upstreamRef = branch ? branch.upstream : this.upstreamRef;
		// A remote of "." means the branch tracks another local branch.
		if (upstreamRef && upstreamRef.remote !== '.') {
			// If our current branch has an upstream ref set, find its GitHubRepository.
			const upstream = this.findRepo(byRemoteName(upstreamRef.remote));
			if (upstream) {
				return upstream;
			}

			// If the upstream wasn't listed in the remotes setting, create a GitHubRepository
			// object for it if is does point to GitHub.
			const remote = (await this.getAllGitHubRemotes()).find(r => r.remoteName === upstreamRef.remote);
			if (remote) {
				return this.createAndAddGitHubRepository(remote, this._credentialStore);
			}
		}

		// If no GitHub upstream is set, let's go digging.
		const [first, ...rest] = this._githubRepositories;
		return !rest.length // Is there only one GitHub remote?
			? first // I GUESS THAT'S WHAT WE'RE GOING WITH, THEN.
			: // Otherwise, let's try...
			this.findRepo(byRemoteName('origin')) || // by convention
			await this.findRepoAsync(ownedByMe) || // bc maybe we can push there
			first; // out of raw desperation
	}

	findRepo(where: Predicate<GitHubRepository>): GitHubRepository | undefined {
		return this._githubRepositories.filter(where)[0];
	}

	findRepoAsync(where: AsyncPredicate<GitHubRepository>): Promise<GitHubRepository | undefined> {
		return (async () => {
			for (const repo of this._githubRepositories) {
				if (await where(repo)) {
					return repo;
				}
			}
			return undefined;
		})();
	}

	get upstreamRef(): UpstreamRef | undefined {
		const { HEAD } = this.repository.state;
		return HEAD && HEAD.upstream;
	}

	async createPullRequest(params: OctokitCommon.PullsCreateParams, isRetryAfterPush: boolean = false): Promise<PullRequestModel | undefined> {
		const repo = this._githubRepositories.find(
			r => r.remote.owner === params.owner && r.remote.repositoryName === params.repo,
		);
		if (!repo) {
			throw new Error(`No matching repository ${params.repo} found for ${params.owner}`);
		}

		let pullRequestModel: PullRequestModel | undefined;
		try {
			pullRequestModel = await repo.createPullRequest(params);

			const branchNameSeparatorIndex = params.head.indexOf(':');
			const branchName = params.head.slice(branchNameSeparatorIndex + 1);
			await PullRequestGitHelper.associateBranchWithPullRequest(this._repository, pullRequestModel, branchName);

			/* __GDPR__
				"pr.create.success" : {
					"isDraft" : { "classification": "SystemMetaData", "purpose": "FeatureInsight" }
				}
			*/
			this.telemetry.sendTelemetryEvent('pr.create.success', { isDraft: (params.draft || '').toString() });
			return pullRequestModel;
		} catch (e) {
			// If there are still no commits after pushing, then pushing again won't help.
			if (!isRetryAfterPush && e.message.indexOf('No commits between ') > -1) {
				// There are unpushed commits
				if (this._repository.state.HEAD?.ahead) {
					// Offer to push changes
					const pushCommits = vscode.l10n.t({ message: 'Push Commits', comment: 'Pushes the local commits to the remote.' });
					const shouldPush = await vscode.window.showInformationMessage(
						vscode.l10n.t('There are no commits between \'{0}\' and \'{1}\'.\n\nDo you want to push your local commits and create the pull request?', params.base, params.head),
						{ modal: true },
						pushCommits,
					);
					if (shouldPush === pushCommits) {
						await this._repository.push();
						return this.createPullRequest(params, true);
					} else {
						return;
					}
				}

				// There are uncommitted changes
				if (this._repository.state.workingTreeChanges.length || this._repository.state.indexChanges.length) {
					const commitChanges = vscode.l10n.t('Commit Changes');
					const shouldCommit = await vscode.window.showInformationMessage(
						vscode.l10n.t('There are no commits between \'{0}\' and \'{1}\'.\n\nDo you want to commit your changes and create the pull request?', params.base, params.head),
						{ modal: true },
						commitChanges,
					);
					if (shouldCommit === commitChanges) {
						await this._repository.add(this._repository.state.indexChanges.map(change => change.uri.fsPath));
						await this.repository.commit(`${params.title}${params.body ? `\n${params.body}` : ''}`);
						await this._repository.push();
						return this.createPullRequest(params, true);
					} else {
						return;
					}
				}
			}

			Logger.error(`Creating pull requests failed: ${e}`, this.id);

			/* __GDPR__
				"pr.create.failure" : {
					"isDraft" : { "classification": "SystemMetaData", "purpose": "FeatureInsight" }
				}
			*/
			this.telemetry.sendTelemetryErrorEvent('pr.create.failure', {
				isDraft: (params.draft || '').toString(),
			});

			if (pullRequestModel) {
				// We have created the pull request but something else failed (ex., modifying the git config)
				// We shouldn't show an error as the pull request was successfully created
				return pullRequestModel;
			}
			throw new Error(formatError(e));
		}
	}

	async createIssue(params: OctokitCommon.IssuesCreateParams): Promise<IssueModel | undefined> {
		try {
			const repo = this._githubRepositories.find(
				r => r.remote.owner === params.owner && r.remote.repositoryName === params.repo,
			);
			if (!repo) {
				throw new Error(`No matching repository ${params.repo} found for ${params.owner}`);
			}

			await repo.ensure();

			// Create PR
			const { data } = await repo.octokit.call(repo.octokit.api.issues.create, params);
			const item = convertRESTIssueToRawPullRequest(data, repo);
			const issueModel = new IssueModel(this.telemetry, repo, repo.remote, item);

			/* __GDPR__
				"issue.create.success" : {
				}
			*/
			this.telemetry.sendTelemetryEvent('issue.create.success');
			return issueModel;
		} catch (e) {
			Logger.error(` Creating issue failed: ${e}`, this.id);

			/* __GDPR__
				"issue.create.failure" : {}
			*/
			this.telemetry.sendTelemetryErrorEvent('issue.create.failure');
			vscode.window.showWarningMessage(vscode.l10n.t('Creating issue failed: {0}', formatError(e)));
		}

		return undefined;
	}

	async assignIssue(issue: IssueModel, login: string): Promise<void> {
		try {
			const repo = this._githubRepositories.find(
				r => r.remote.owner === issue.remote.owner && r.remote.repositoryName === issue.remote.repositoryName,
			);
			if (!repo) {
				throw new Error(
					`No matching repository ${issue.remote.repositoryName} found for ${issue.remote.owner}`,
				);
			}

			await repo.ensure();

			const param: OctokitCommon.IssuesAssignParams = {
				assignees: [login],
				owner: issue.remote.owner,
				repo: issue.remote.repositoryName,
				issue_number: issue.number,
			};
			await repo.octokit.call(repo.octokit.api.issues.addAssignees, param);

			/* __GDPR__
				"issue.assign.success" : {
				}
			*/
			this.telemetry.sendTelemetryEvent('issue.assign.success');
		} catch (e) {
			Logger.error(`Assigning issue failed: ${e}`, this.id);

			/* __GDPR__
				"issue.assign.failure" : {
				}
			*/
			this.telemetry.sendTelemetryErrorEvent('issue.assign.failure');
			vscode.window.showWarningMessage(vscode.l10n.t('Assigning issue failed: {0}', formatError(e)));
		}
	}

	getCurrentUser(githubRepository?: GitHubRepository): Promise<IAccount> {
		if (!githubRepository) {
			githubRepository = this.gitHubRepositories[0];
		}
		return this._credentialStore.getCurrentUser(githubRepository.remote.authProviderId);
	}

	async deleteBranch(pullRequest: PullRequestModel) {
		await pullRequest.githubRepository.deleteBranch(pullRequest);
	}

	private async getBranchDeletionItems() {
		interface BranchDeletionMetadata extends PullRequestMetadata {
			isOpen?: boolean;
		}

		const allConfigs = await this.repository.getConfigs();
		const branchInfos: Map<string, { remote?: string; metadata?: BranchDeletionMetadata[] }> = new Map();

		allConfigs.forEach(config => {
			const key = config.key;
			const matches = /^branch\.(.*)\.(.*)$/.exec(key);

			if (matches && matches.length === 3) {
				const branchName = matches[1];

				if (!branchInfos.has(branchName)) {
					branchInfos.set(branchName, {});
				}

				const value = branchInfos.get(branchName)!;
				if (matches[2] === 'remote') {
					value['remote'] = config.value;
				}

				if (matches[2] === 'github-pr-owner-number') {
					const metadata = PullRequestGitHelper.parsePullRequestMetadata(config.value);
					if (!value?.metadata) {
						value['metadata'] = [];
					}
					if (metadata) {
						// Check if the metadata already exists in the array
						const existingMetadata = value.metadata.find(m => m.owner === metadata.owner && m.repositoryName === metadata.repositoryName && m.prNumber === metadata.prNumber);
						if (!existingMetadata) {
							value['metadata'].push(metadata);
						}
					}
				}

				branchInfos.set(branchName, value!);
			}
		});
		Logger.debug(`Found ${branchInfos.size} possible branches to delete`, this.id);
		Logger.trace(`Branches to delete: ${JSON.stringify(Array.from(branchInfos.keys()))}`, this.id);

		const actions: (vscode.QuickPickItem & { metadata: BranchDeletionMetadata[]; legacy?: boolean })[] = [];
		branchInfos.forEach((value, key) => {
			if (value.metadata) {
				const activePRUrl = this.activePullRequest && this.activePullRequest.base.repositoryCloneUrl;
				const activeMetadata = value.metadata.find(metadata =>
					metadata.owner === activePRUrl?.owner &&
					metadata.repositoryName === activePRUrl?.repositoryName &&
					metadata.prNumber === this.activePullRequest?.number
				);

				if (!activeMetadata) {
					actions.push({
						label: `${key}`,
						picked: false,
						metadata: value.metadata,
					});
				} else {
					Logger.debug(`Skipping ${activeMetadata.prNumber}, active PR is #${this.activePullRequest?.number}`, this.id);
					Logger.trace(`Skipping active branch ${key}`, this.id);
				}
			}
		});

		const results = await Promise.all(
			actions.map(async action => {
				const allOld = (await Promise.all(
					action.metadata.map(async metadata => {
						const githubRepo = this._githubRepositories.find(
							repo =>
								repo.remote.owner.toLowerCase() === metadata!.owner.toLowerCase() &&
								repo.remote.repositoryName.toLowerCase() === metadata!.repositoryName.toLowerCase(),
						);

						if (!githubRepo) {
							return action;
						}

						const { remote, query, schema } = await githubRepo.ensure();
						try {
							const { data } = await query<PullRequestState>({
								query: schema.PullRequestState,
								variables: {
									owner: remote.owner,
									name: remote.repositoryName,
									number: metadata!.prNumber,
								},
							});
							metadata.isOpen = data.repository?.pullRequest.state === 'OPEN';
							return data.repository?.pullRequest.state !== 'OPEN';
						} catch { }
						return false;
					}))).every(result => result);
				if (allOld) {
					action.legacy = true;
				}

				return action;
			}),
		);

		results.forEach(result => {
			if (result.metadata.length === 0) {
				return;
			}
			result.description = `${result.metadata[0].repositoryName}/${result.metadata[0].owner} ${result.metadata.map(metadata => {
				const prString = `#${metadata.prNumber}`;
				return metadata.isOpen ? vscode.l10n.t('{0} is open', prString) : prString;
			}).join(', ')}`;
			if (result.legacy) {
				result.picked = true;
			}
		});

		return results;
	}

	public gitRelativeRootPath(path: string) {
		// get path relative to git root directory. Handles windows path by converting it to unix path.
		return nodePath.relative(this._repository.rootUri.path, path).replace(/\\/g, '/');
	}

	public async cleanupAfterPullRequest(branchName: string, pullRequest: PullRequestModel) {
		const defaults = await this.getPullRequestDefaults();
		if (branchName === defaults.base) {
			Logger.debug('Not cleaning up default branch.', this.id);
			return;
		}
		if (pullRequest.author.login === (await this.getCurrentUser()).login) {
			Logger.debug('Not cleaning up user\'s branch.', this.id);
			return;
		}
		const branch = await this.repository.getBranch(branchName);
		const remote = branch.upstream?.remote;
		try {
			Logger.debug(`Cleaning up branch ${branchName}`, this.id);
			await this.repository.deleteBranch(branchName);
		} catch (e) {
			// The branch probably had unpushed changes and cannot be deleted.
			return;
		}
		if (!remote) {
			return;
		}
		const remotes = await this.getDeleatableRemotes(undefined);
		if (remotes.has(remote) && remotes.get(remote)!.createdForPullRequest) {
			Logger.debug(`Cleaning up remote ${remote}`, this.id);
			this.repository.removeRemote(remote);
		}
	}

	private async getDeleatableRemotes(nonExistantBranches?: Set<string>) {
		const newConfigs = await this.repository.getConfigs();
		const remoteInfos: Map<
			string,
			{ branches: Set<string>; url?: string; createdForPullRequest?: boolean }
		> = new Map();

		newConfigs.forEach(config => {
			const key = config.key;
			let matches = /^branch\.(.*)\.(.*)$/.exec(key);

			if (matches && matches.length === 3) {
				const branchName = matches[1];

				if (matches[2] === 'remote') {
					const remoteName = config.value;

					if (!remoteInfos.has(remoteName)) {
						remoteInfos.set(remoteName, { branches: new Set() });
					}

					if (!nonExistantBranches?.has(branchName)) {
						const value = remoteInfos.get(remoteName);
						value!.branches.add(branchName);
					}
				}
			}

			matches = /^remote\.(.*)\.(.*)$/.exec(key);

			if (matches && matches.length === 3) {
				const remoteName = matches[1];

				if (!remoteInfos.has(remoteName)) {
					remoteInfos.set(remoteName, { branches: new Set() });
				}

				const value = remoteInfos.get(remoteName);

				if (matches[2] === 'github-pr-remote') {
					value!.createdForPullRequest = config.value === 'true';
				}

				if (matches[2] === 'url') {
					value!.url = config.value;
				}
			}
		});
		return remoteInfos;
	}

	private async getRemoteDeletionItems(nonExistantBranches: Set<string>) {
		// check if there are remotes that should be cleaned
		const remoteInfos = await this.getDeleatableRemotes(nonExistantBranches);
		const remoteItems: (vscode.QuickPickItem & { remote: string })[] = [];

		remoteInfos.forEach((value, key) => {
			if (value.branches.size === 0) {
				let description = value.createdForPullRequest ? '' : vscode.l10n.t('Not created by GitHub Pull Request extension');
				if (value.url) {
					description = description ? `${description} ${value.url}` : value.url;
				}

				remoteItems.push({
					label: key,
					description: description,
					picked: value.createdForPullRequest,
					remote: key,
				});
			}
		});

		return remoteItems;
	}

	private async deleteBranches(picks: readonly vscode.QuickPickItem[], nonExistantBranches: Set<string>, progress: vscode.Progress<{ message?: string; increment?: number; }>, totalBranches: number, deletedBranches: number, needsRetry?: vscode.QuickPickItem[]) {
		const reportProgress = () => {
			deletedBranches++;
			progress.report({ message: vscode.l10n.t('Deleted {0} of {1} branches', deletedBranches, totalBranches) });
		};

		// batch deleting the branches to avoid consuming all available resources
		await batchPromiseAll(picks, 5, async (pick) => {
			try {
				await this.repository.deleteBranch(pick.label, true);
				reportProgress();
			} catch (e) {
				if (typeof e.stderr === 'string' && e.stderr.includes('not found')) {
					nonExistantBranches.add(pick.label);
					reportProgress();
				} else if (typeof e.stderr === 'string' && e.stderr.includes('unable to access') && needsRetry) {
					// There is contention for the related git files
					needsRetry.push(pick);
				} else {
					throw e;
				}
			}
		});

		// Git removes the whole config section when deleting a branch, including keys with multiple values.
		// Recreate deleted branches when a provider leaves config behind so Git can perform that cleanup again.
		// The last dot separates the variable name from the section; a branch name can contain dots.
		const configSection = (key: string) => key.slice(0, key.lastIndexOf('.'));
		const sectionsAfterDeletion = new Set((await this.repository.getConfigs()).map(({ key }) => configSection(key)));
		const branchesNeedingRetry = new Set(needsRetry?.map(pick => pick.label));
		const branchesToClean = picks.filter(pick => !branchesNeedingRetry.has(pick.label));
		const sectionsNeedingCleanup = new Set<string>();
		for (const { label } of branchesToClean) {
			const section = `branch.${label}`;
			if (!sectionsAfterDeletion.has(section)) {
				continue;
			}
			sectionsNeedingCleanup.add(section);
			try {
				await this.repository.createBranch(label, false, 'HEAD');
				await this.repository.deleteBranch(label, true);
			} catch (e) {
				Logger.error(`Failed to remove leftover git config section for ${label}: ${e}`, this.id);
			}
		}

		// Clear associations serially before refreshing the remaining config.
		for (const { label } of branchesToClean) {
			await PullRequestGitHelper.associateBaseBranchWithBranch(this.repository, label, undefined);
			await PullRequestGitHelper.associateBranchWithPullRequest(this.repository, undefined, label);
		}

		// Refresh after the fallback deletions, then remove remaining keys serially.
		if (this.repository.unsetConfig && sectionsNeedingCleanup.size) {
			for (const { key } of await this.repository.getConfigs()) {
				if (!sectionsNeedingCleanup.has(configSection(key))) {
					continue;
				}
				try {
					await this.repository.unsetConfig(key);
				} catch (e) {
					Logger.error(`Failed to remove leftover git config ${key}: ${e}`, this.id);
				}
			}
		}
		if (needsRetry && needsRetry.length) {
			await this.deleteBranches(needsRetry, nonExistantBranches, progress, totalBranches, deletedBranches);
		}
	}

	private async deleteRemotes(picks: readonly vscode.QuickPickItem[]): Promise<{ label: string; error: unknown }[]> {
		const failures: { label: string; error: unknown }[] = [];
		for (const pick of picks) {
			try {
				await this.repository.removeRemote(pick.label);
			} catch (error) {
				Logger.error(`Failed to delete remote ${pick.label}: ${formatError(error)}`, this.id);
				failures.push({ label: pick.label, error });
			}
		}
		return failures;
	}

	async deleteLocalBranchesNRemotes() {
		return new Promise<void>(async resolve => {
			const quickPick = vscode.window.createQuickPick();
			quickPick.canSelectMany = true;
			quickPick.ignoreFocusOut = true;
			quickPick.placeholder = vscode.l10n.t('Choose local branches you want to delete permanently');
			quickPick.show();
			quickPick.busy = true;

			// Check local branches
			const results = await this.getBranchDeletionItems();
			const defaults = await this.getPullRequestDefaults();
			quickPick.items = results;
			quickPick.selectedItems = results.filter(result => {
				// Do not pick the default branch for the repo.
				return result.picked && !((result.label === defaults.base) && (result.metadata.find(metadata => metadata.owner === defaults.owner && metadata.repositoryName === defaults.repo)));
			});
			quickPick.busy = false;
			if (results.length === 0) {
				quickPick.canSelectMany = false;
				quickPick.items = [{ label: vscode.l10n.t('No local branches to delete'), picked: false }];
			}

			let step: 'branches' | 'worktrees' | 'remotes' = 'branches';
			let nonExistantBranches = new Set<string>();
			let branchPicks: readonly vscode.QuickPickItem[] = [];

			const showWorktreeStep = (worktreeItems: (vscode.QuickPickItem & { worktreePath: string })[]) => {
				quickPick.canSelectMany = true;
				quickPick.value = '';
				quickPick.placeholder = vscode.l10n.t('Do you want to delete the associated worktrees?');
				quickPick.items = worktreeItems;
				quickPick.selectedItems = worktreeItems.filter(item => item.picked);
				step = 'worktrees';
			};

			const deleteBranchesAndShowRemoteStep = async () => {
				if (branchPicks.length) {
					await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Cleaning up') }, async (progress) => {
						try {
							await this.deleteBranches(branchPicks, nonExistantBranches, progress, branchPicks.length, 0, []);
						} catch (e) {
							quickPick.hide();
							vscode.window.showErrorMessage(vscode.l10n.t('Deleting branches failed: {0} {1}', e.message, e.stderr));
						}
					});
				}

				const remoteItems = await this.getRemoteDeletionItems(nonExistantBranches);
				if (remoteItems && remoteItems.length) {
					quickPick.canSelectMany = true;
					quickPick.placeholder = vscode.l10n.t('Choose remotes you want to delete permanently');
					quickPick.items = remoteItems;
					quickPick.selectedItems = remoteItems.filter(item => item.picked);
					step = 'remotes';
				} else {
					quickPick.hide();
				}
			};

			quickPick.onDidAccept(async () => {
				quickPick.busy = true;

				if (step === 'branches') {
					branchPicks = quickPick.selectedItems;
					nonExistantBranches = new Set<string>();

					// Find which selected branches have worktrees (must be deleted before the branch)
					const preferredWorktreeDeletion = !!vscode.workspace
						.getConfiguration(PR_SETTINGS_NAMESPACE)
						.get<boolean>(`${DEFAULT_DELETION_METHOD}.${SELECT_WORKTREE}`);
					const worktreeItems: (vscode.QuickPickItem & { worktreePath: string })[] = [];
					for (const pick of branchPicks) {
						const worktreeUri = this.getWorktreeForBranch(pick.label);
						if (worktreeUri && !vscode.workspace.workspaceFolders?.some(folder =>
							folder.uri.fsPath === worktreeUri.fsPath ||
							(process.platform === 'win32' && folder.uri.fsPath.toLowerCase() === worktreeUri.fsPath.toLowerCase())
						)) {
							worktreeItems.push({
								label: pick.label,
								description: worktreeUri.fsPath,
								picked: preferredWorktreeDeletion,
								worktreePath: worktreeUri.fsPath,
							});
						}
					}

					if (worktreeItems.length && this.repository.deleteWorktree) {
						showWorktreeStep(worktreeItems);
					} else {
						await deleteBranchesAndShowRemoteStep();
					}
				} else if (step === 'worktrees') {
					const picks = quickPick.selectedItems as readonly (vscode.QuickPickItem & { worktreePath: string })[];
					if (picks.length) {
						await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Deleting {0} worktrees...', picks.length) }, async () => {
							for (const pick of picks) {
								try {
									await this.removeWorktree(pick.worktreePath);
								} catch (e) {
									Logger.error(`Failed to delete worktree ${pick.worktreePath}: ${e}`, this.id);
								}
							}
						});
					}
					await deleteBranchesAndShowRemoteStep();
				} else {
					const picks = quickPick.selectedItems;
					if (picks.length) {
						await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Deleting {0} remotes...', picks.length) }, async () => {
							const failures = await this.deleteRemotes(picks);
							if (failures.length) {
								const message = failures.map(({ label, error }) => `${label}: ${formatError(error)}`).join('\n');
								await vscode.window.showErrorMessage(vscode.l10n.t('Deleting remotes failed:\n{0}', message));
							}
						});
					}
					quickPick.hide();
				}
				quickPick.busy = false;
			});

			quickPick.onDidHide(() => {
				resolve();
			});
		});
	}

	async revert(pullRequest: PullRequestModel, title: string, body: string, draft: boolean): Promise<PullRequestModel | undefined> {
		const repo = this._githubRepositories.find(
			r => r.remote.owner === pullRequest.remote.owner && r.remote.repositoryName === pullRequest.remote.repositoryName,
		);
		if (!repo) {
			throw new Error(`No matching repository ${pullRequest.remote.repositoryName} found for ${pullRequest.remote.owner}`);
		}

		const pullRequestModel: PullRequestModel | undefined = await repo.revertPullRequest(pullRequest.graphNodeId, title, body, draft);
		return pullRequestModel;
	}

	async getPullRequestRepositoryDefaultBranch(issue: IssueModel): Promise<string> {
		const branch = await issue.githubRepository.getDefaultBranch();
		return branch;
	}

	async getPullRequestRepositoryAccessAndMergeMethods(
		issue: IssueModel,
	): Promise<RepoAccessAndMergeMethods> {
		const mergeOptions = await issue.githubRepository.getRepoAccessAndMergeMethods();
		return mergeOptions;
	}

	async mergeQueueMethodForBranch(branch: string, owner: string, repoName: string): Promise<MergeMethod | undefined> {
		return (await this.gitHubRepositories.find(repository => repository.remote.owner === owner && repository.remote.repositoryName === repoName)?.mergeQueueMethodForBranch(branch));
	}

	async fulfillPullRequestMissingInfo(pullRequest: PullRequestModel): Promise<void> {
		try {
			if (!pullRequest.isResolved()) {
				return;
			}

			Logger.debug(`Fulfill pull request missing info - start`, this.id);
			const githubRepository = pullRequest.githubRepository;
			const { octokit, remote } = await githubRepository.ensure();

			if (!pullRequest.base) {
				const { data } = await octokit.call(octokit.api.pulls.get, {
					owner: remote.owner,
					repo: remote.repositoryName,
					pull_number: pullRequest.number,
				});
				pullRequest.update(convertRESTPullRequestToRawPullRequest(data, githubRepository));
			}

			if (!pullRequest.mergeBase) {
				try {
					const { data } = await octokit.call(octokit.api.repos.compareCommits, {
						repo: remote.repositoryName,
						owner: remote.owner,
						base: `${pullRequest.base.repositoryCloneUrl.owner}:${pullRequest.base.ref}`,
						head: `${pullRequest.head.repositoryCloneUrl.owner}:${pullRequest.head.ref}`,
					});

					pullRequest.mergeBase = data.merge_base_commit.sha;
				} catch (e) {
					// Computing the merge base via the compare-commits API can fail (for example,
					// returning 404 for cross-fork pull requests with divergent histories or when
					// a fork has been deleted). This is non-fatal enrichment data, so log and fall
					// back to the base sha rather than surfacing an error popup to the user.
					Logger.warn(`Fetching Pull Request merge base failed: ${formatError(e)}`, this.id);
					pullRequest.mergeBase = pullRequest.base.sha;
				}
			}
		} catch (e) {
			Logger.error(`Fulfill pull request missing info failed: ${formatError(e)}`, this.id);
		}
		Logger.debug(`Fulfill pull request missing info - done`, this.id);
	}

	//#region Git related APIs

	private async resolveItem(owner: string, repositoryName: string, resolveMetadata: boolean = true): Promise<GitHubRepository | undefined> {
		let githubRepo = this._githubRepositories.find(repo => {
			const ret =
				repo.remote.owner.toLowerCase() === owner.toLowerCase() &&
				repo.remote.repositoryName.toLowerCase() === repositoryName.toLowerCase();
			return ret;
		});

		if (!githubRepo) {
			Logger.appendLine(`GitHubRepository not found: ${owner}/${repositoryName}`, this.id);
			// try to create the repository
			githubRepo = await this.createGitHubRepositoryFromOwnerName(owner, repositoryName, resolveMetadata);
		}
		return githubRepo;
	}

	async resolveIssueOrPullRequest(owner: string, repositoryName: string, issueOrPullRequestNumber: number): Promise<PullRequestModel | IssueModel | undefined> {
		let issueOrPullRequest: IssueModel | PullRequestModel | undefined = await this.resolveIssue(owner, repositoryName, issueOrPullRequestNumber, true);
		if (!issueOrPullRequest) {
			issueOrPullRequest = await this.resolvePullRequest(owner, repositoryName, issueOrPullRequestNumber);
		}
		return issueOrPullRequest;
	}

	async resolvePullRequest(
		owner: string,
		repositoryName: string,
		pullRequestNumber: number,
		useCache: boolean = false,
		loadMode: 'default' | 'overview' = 'default',
	): Promise<PullRequestModel | undefined> {
		const githubRepo = await this.resolveItem(owner, repositoryName, loadMode !== 'overview');
		Logger.trace(`Found GitHub repo for pr #${pullRequestNumber}: ${githubRepo ? 'yes' : 'no'}`, this.id);
		if (githubRepo) {
			const pullRequestPromise = githubRepo.getPullRequest(pullRequestNumber, 'FolderRepositoryManager.resolvePullRequest', useCache, false, loadMode);
			let pr: PullRequestModel | undefined;
			if (loadMode === 'overview') {
				// Both are needed to render the overview, but neither depends on the other.
				const [accessibleRepository, pullRequest] = await Promise.all([
					this.validateGitHubRepositoryAccess(githubRepo),
					pullRequestPromise,
				]);
				pr = accessibleRepository ? pullRequest : undefined;
			} else {
				pr = await pullRequestPromise;
			}
			Logger.trace(`Found GitHub pr repo for pr #${pullRequestNumber}: ${pr ? 'yes' : 'no'}`, this.id);
			return pr;
		}
		return undefined;
	}

	async resolveIssue(
		owner: string,
		repositoryName: string,
		pullRequestNumber: number,
		withComments: boolean = false,
		useCache: boolean = false
	): Promise<IssueModel | undefined> {
		const githubRepo = await this.resolveItem(owner, repositoryName);
		Logger.trace(`Found GitHub repo for issue #${pullRequestNumber}: ${githubRepo ? 'yes' : 'no'}`, this.id);
		if (githubRepo) {
			const issue = await githubRepo.getIssue(pullRequestNumber, withComments, useCache);
			Logger.trace(`Found GitHub issue repo for issue #${pullRequestNumber}: ${issue ? 'yes' : 'no'}`, this.id);
			return issue;
		}
		return undefined;
	}

	async resolveUser(owner: string, repositoryName: string, login: string): Promise<User | undefined> {
		Logger.debug(`Fetch user ${login}`, this.id);
		const githubRepository = await this.createGitHubRepositoryFromOwnerName(owner, repositoryName);
		return githubRepository?.resolveUser(login);
	}

	async getMatchingPullRequestMetadataFromGitHub(branch: Branch, remoteName?: string, remoteUrl?: string, upstreamBranchName?: string): Promise<
		(PullRequestMetadata & { model: PullRequestModel }) | null
	> {
		try {
			const upstreamMatch = await this.getUpstreamPullRequestMatch(branch.name, upstreamBranchName);
			if (upstreamMatch === 'none') {
				return null;
			}
			const openOnly = upstreamMatch === 'open';
			if (remoteName) {
				return this.getMatchingPullRequestMetadataFromGitHubWithRemoteName(remoteName, upstreamBranchName, openOnly);
			}
			return this.getMatchingPullRequestMetadataFromGitHubWithUrl(branch, remoteUrl, upstreamBranchName, openOnly);
		} catch (e) {
			Logger.error(`Unable to get matching pull request metadata from GitHub: ${e}`, this.id);
			return null;
		}
	}

	async getMatchingPullRequestMetadataFromGitHubWithUrl(branch: Branch, remoteUrl?: string, upstreamBranchName?: string, openOnly: boolean = false): Promise<
		(PullRequestMetadata & { model: PullRequestModel }) | null
	> {
		Logger.debug(`Searching GitHub for a PR with branch ${upstreamBranchName} and remote ${remoteUrl}`, this.id);

		if (!remoteUrl) {
			return null;
		}
		const protocol: Protocol = new Protocol(remoteUrl);
		let headGitHubRepo = this.findRepo((input) => compareIgnoreCase(input.remote.owner, protocol.owner) === 0 && compareIgnoreCase(input.remote.repositoryName, protocol.repositoryName) === 0);
		if (!headGitHubRepo && this.gitHubRepositories.length > 0) {
			const remote = parseRemote(protocol.repositoryName, remoteUrl, protocol);
			if (remote) {
				headGitHubRepo = await this.createGitHubRepository(remote, this.credentialStore, true, true);
			}
		}
		const matchingPR = await this.doGetMatchingPullRequestMetadataFromGitHub(headGitHubRepo, upstreamBranchName, openOnly);
		const headBranchName = matchingPR?.model.head?.ref;
		if (matchingPR && headBranchName && (branch.upstream === undefined) && headGitHubRepo && branch.name) {
			// Setting up the upstream is best effort: a failed fetch (for example, an SSH key that needs a passphrase)
			// must not prevent the branch from being recognized as the pull request's branch.
			try {
				const newRemote = await PullRequestGitHelper.createRemote(this.repository, headGitHubRepo.remote, protocol);
				await this.repository.fetch({ remote: newRemote, ref: headBranchName });
				await this.repository.setBranchUpstream(branch.name, `refs/remotes/${newRemote}/${headBranchName}`);
			} catch (e) {
				Logger.warn(`Unable to set the upstream of branch ${branch.name} for pull request #${matchingPR.prNumber}: ${formatError(e)}`, this.id);
			}
		}

		return matchingPR;
	}

	async getMatchingPullRequestMetadataFromGitHubWithRemoteName(remoteName?: string, upstreamBranchName?: string, openOnly: boolean = false): Promise<
		(PullRequestMetadata & { model: PullRequestModel }) | null
	> {
		Logger.debug(`Searching GitHub for a PR with branch ${upstreamBranchName} and remote ${remoteName}`, this.id);
		if (!remoteName) {
			return null;
		}

		let headGitHubRepo = this.gitHubRepositories.find(
			repo => repo.remote.remoteName === remoteName,
		);

		if (!headGitHubRepo && this.gitHubRepositories.length > 0) {
			const gitRemote = this.repository.state.remotes.find(remote => remote.name === remoteName);
			const remoteUrl = gitRemote?.fetchUrl ?? gitRemote?.pushUrl;
			if (!remoteUrl) {
				return null;
			}
			const protocol = new Protocol(remoteUrl ?? '');
			const remote = parseRemote(remoteName, remoteUrl, protocol);
			if (remote) {
				headGitHubRepo = await this.createGitHubRepository(remote, this.credentialStore, true, true);
			}
		}

		return this.doGetMatchingPullRequestMetadataFromGitHub(headGitHubRepo, upstreamBranchName, openOnly);
	}

	private async doGetMatchingPullRequestMetadataFromGitHub(headGitHubRepo?: GitHubRepository, upstreamBranchName?: string, openOnly: boolean = false): Promise<
		(PullRequestMetadata & { model: PullRequestModel }) | null
	> {
		if (!headGitHubRepo || !upstreamBranchName) {
			return null;
		}

		const headRepoMetadata = await headGitHubRepo?.getMetadata();
		if (!headRepoMetadata?.owner) {
			return null;
		}

		const parentRepos = this.gitHubRepositories.filter(repo => {
			if (headRepoMetadata.fork) {
				return repo.remote.owner === headRepoMetadata.parent?.owner?.login && repo.remote.repositoryName === headRepoMetadata.parent.name;
			} else {
				return repo.remote.owner === headRepoMetadata.owner?.login && repo.remote.repositoryName === headRepoMetadata.name;
			}
		});

		// Search through each github repo to see if it has a PR with this head branch.
		for (const repo of parentRepos) {
			const matchingPullRequest = await repo.getPullRequestForBranch(upstreamBranchName, headRepoMetadata.owner.login);
			if (matchingPullRequest && openOnly && !matchingPullRequest.isOpen) {
				Logger.debug(`Pull request #${matchingPullRequest.number} for ${upstreamBranchName} is not open, not matching it to a branch that tracks ${upstreamBranchName} under another name`, this.id);
			} else if (matchingPullRequest) {
				return {
					owner: repo.remote.owner,
					repositoryName: repo.remote.repositoryName,
					prNumber: matchingPullRequest.number,
					model: matchingPullRequest,
				};
			}
		}
		return null;
	}

	async getBranchNameForPullRequest(pullRequest: PullRequestModel) {
		return await PullRequestGitHelper.getBranchNRemoteForPullRequest(this.repository, pullRequest);
	}

	getWorktreeForBranch(branchName: string): vscode.Uri | undefined {
		const worktrees = this.repository.state.worktrees;
		if (!worktrees) {
			return undefined;
		}
		const refsHeadsPrefix = 'refs/heads/';
		const worktree = worktrees.find(wt => {
			if (wt.main) {
				return false;
			}
			const ref = wt.ref.startsWith(refsHeadsPrefix) ? wt.ref.substring(refsHeadsPrefix.length) : wt.ref;
			return ref === branchName;
		});
		return worktree ? vscode.Uri.file(worktree.path) : undefined;
	}

	/**
	 * A branch created from a base branch (e.g. `git checkout -b my-feature origin/dev`) tracks that base branch, so its
	 * upstream name isn't the branch's own name on the remote and matches pull requests from the base branch instead.
	 * Such a branch is only matched to an open pull request by its upstream, since tracking another pull request's branch
	 * under a different name is a legitimate setup, and isn't matched at all when it's checked out in a worktree.
	 * Branches created for a pull request (e.g. fork pull requests checked out as `pr/<author>/<number>`) also track a
	 * branch with another name, but they're associated with the pull request when they're created.
	 */
	private async getUpstreamPullRequestMatch(branchName: string | undefined, upstreamBranchName: string | undefined): Promise<'all' | 'open' | 'none'> {
		if (!branchName || !upstreamBranchName || branchName === upstreamBranchName) {
			return 'all';
		}
		const metadata = await PullRequestGitHelper.getMatchingPullRequestMetadataForBranches(this.repository, [branchName]);
		if (metadata.has(branchName)) {
			return 'all';
		}
		if (this.getWorktreeForBranch(branchName)) {
			Logger.debug(`Branch ${branchName} is checked out in a worktree and tracks ${upstreamBranchName}, not looking for a pull request by its upstream`, this.id);
			return 'none';
		}
		return 'open';
	}

	async removeWorktree(worktreePath: string): Promise<void> {
		if (!this.repository.deleteWorktree) {
			Logger.error(`deleteWorktree is not available on this repository`, this.id);
			return;
		}
		try {
			await this.repository.deleteWorktree(worktreePath);
		} catch (e) {
			Logger.error(`Failed to remove worktree ${worktreePath}: ${e}`, this.id);
			throw e;
		}
	}

	async fetchAndCheckout(pullRequest: PullRequestModel, progress: vscode.Progress<{ message?: string; increment?: number }>): Promise<void> {
		await PullRequestGitHelper.fetchAndCheckout(this.repository, this._allGitHubRemotes, pullRequest, progress);
	}

	async checkout(branchName: string): Promise<void> {
		return this.repository.checkout(branchName);
	}

	async tryMergeBaseIntoHead(pullRequest: PullRequestModel, push: boolean): Promise<boolean> {
		if (await this.isHeadUpToDateWithBase(pullRequest)) {
			return true;
		}

		const isBrowser = (vscode.env.appHost === 'vscode.dev' || vscode.env.appHost === 'github.dev');

		if (pullRequest.item.mergeable !== PullRequestMergeability.Conflict && !pullRequest.githubRepository.remote.isEnterprise) {
			const result = await vscode.window.withProgress(
				{ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Updating branch...') },
				async () => {
					const success = await pullRequest.updateBranchWithGraphQL();
					if (success && pullRequest.isActive && await this.canPullActivePullRequest(pullRequest)) {
						await this.repository.pull();
					}
					return success;
				}
			);
			return result;
		}

		if (!pullRequest.isActive || isBrowser) {
			const conflictModel = await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Finding conflicts...') }, () => createConflictResolutionModel(pullRequest));
			if (conflictModel === undefined) {
				await vscode.window.showErrorMessage(vscode.l10n.t('Unable to resolved conflicts for this pull request. There are too many file changes.'), { modal: true, detail: isBrowser ? undefined : vscode.l10n.t('Please check out the pull request to resolve conflicts.') });
				return false;
			}
			let continueWithMerge = true;
			if (pullRequest.item.mergeable === PullRequestMergeability.Conflict) {
				const githubRepoResults = await Promise.all([this.createGitHubRepositoryFromOwnerName(pullRequest.head!.owner, pullRequest.head!.repositoryCloneUrl.repositoryName), this.createGitHubRepositoryFromOwnerName(pullRequest.base.owner, pullRequest.base.repositoryCloneUrl.repositoryName)]);
				const githubRepos = githubRepoResults.filter((r): r is GitHubRepository => !!r);
				const coordinator = new ConflictResolutionCoordinator(this.telemetry, conflictModel, githubRepos);
				continueWithMerge = await coordinator.enterConflictResolutionAndWaitForExit();
				coordinator.dispose();
			}

			if (continueWithMerge) {
				return pullRequest.updateBranch(conflictModel);
			} else {
				return false;
			}
		}

		if (this.repository.state.workingTreeChanges.length > 0 || this.repository.state.indexChanges.length > 0) {
			await vscode.window.showErrorMessage(vscode.l10n.t('The pull request branch cannot be updated when the there changed files in the working tree or index. Stash or commit all change and then try again.'), { modal: true });
			return false;
		}
		const baseRemote = findLocalRepoRemoteFromGitHubRef(this.repository, pullRequest.base)?.name;
		if (!baseRemote) {
			return false;
		}
		const qualifiedUpstream = `${baseRemote}/${pullRequest.base.ref}`;
		await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification }, async (progress) => {
			progress.report({ message: vscode.l10n.t('Fetching branch {0}', qualifiedUpstream) });
			await this.repository.fetch({ ref: pullRequest.base.ref, remote: baseRemote });
			progress.report({ message: vscode.l10n.t('Merging branch {0} into {1}', qualifiedUpstream, this.repository.state.HEAD!.name!) });
			try {
				await this.repository.merge(qualifiedUpstream);
			} catch (e) {
				if (e.gitErrorCode !== GitErrorCodes.Conflict) {
					throw e;
				}
			}
		});

		if (pullRequest.item.mergeable === PullRequestMergeability.Conflict) {
			const wizard = await ConflictModel.begin(this.repository, pullRequest.base.ref, this.repository.state.HEAD!.name!, push);
			await wizard?.finished();
			wizard?.dispose();
		} else {
			await this.repository.push();
		}
		return true;
	}

	async isHeadUpToDateWithBase(pullRequestModel: PullRequestModel): Promise<boolean> {
		if (!pullRequestModel.head) {
			return false;
		}
		const repo = this._githubRepositories.find(
			r => r.remote.owner === pullRequestModel.remote.owner && r.remote.repositoryName === pullRequestModel.remote.repositoryName,
		);
		const headBranch = `${pullRequestModel.head.owner}:${pullRequestModel.head.ref}`;
		const baseBranch = `${pullRequestModel.base.owner}:${pullRequestModel.base.ref}`;
		const log = await repo?.compareCommits(baseBranch, headBranch);
		return log?.behind_by === 0;
	}

	async fetchById(githubRepo: GitHubRepository, id: number): Promise<PullRequestModel | undefined> {
		const pullRequest = await githubRepo.getPullRequest(id, 'FolderRepositoryManager.fetchById');
		if (pullRequest) {
			return pullRequest;
		} else {
			vscode.window.showErrorMessage(vscode.l10n.t('Pull request number {0} does not exist in {1}', id, `${githubRepo.remote.owner}/${githubRepo.remote.repositoryName}`), { modal: true });
		}
	}

	public async checkoutDefaultBranch(branch: string, pullRequestModel: PullRequestModel | undefined): Promise<void> {
		const AND_PULL = 'AndPull';

		const postDoneAction = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<string>(POST_DONE, CHECKOUT_DEFAULT_BRANCH);

		// Determine which branch to checkout
		let targetBranch = branch;
		let remoteName: string | undefined = undefined;
		if (pullRequestModel && postDoneAction.startsWith(CHECKOUT_PULL_REQUEST_BASE_BRANCH)) {
			// Use the PR's base branch if the setting specifies it
			targetBranch = pullRequestModel.base.ref;
			remoteName = pullRequestModel.remote.remoteName;
		}

		if (postDoneAction.endsWith(AND_PULL)) {
			await this.checkoutDoneBranchAndPull(targetBranch, remoteName);
		} else {
			await this.checkoutDoneBranchOnly(targetBranch, remoteName);
		}
	}

	private async checkoutDoneBranchAndPull(branch: string, remoteName?: string): Promise<void> {
		await this.checkoutDoneBranchOnly(branch, remoteName);
		// After checking out, pull the latest changes if the branch has an upstream
		try {
			const branchObj = await this.repository.getBranch(branch);
			if (branchObj.upstream) {
				Logger.debug(`Pulling latest changes for branch ${branch}`, this.id);
				await this.repository.pull();
			}
		} catch (e) {
			Logger.warn(`Failed to pull latest changes for branch ${branch}: ${e}`, this.id);
			// Don't throw error - checkout succeeded, pull failure is non-critical
		}
	}

	private async fetchBranch(branch: string, remoteName: string) {
		try {
			await this.repository.fetch({ remote: remoteName, ref: branch });
			await this.repository.createBranch(branch, false);
			await this.repository.setBranchUpstream(branch, `refs/remotes/${remoteName}/${branch}`);
		} catch (e) {
			Logger.error(`Failed to fetch branch ${branch}: ${e}`, this.id);
			vscode.window.showErrorMessage(vscode.l10n.t('Failed to create branch {0}: {1}', branch, formatError(e)));
			return;
		}
	}

	private async checkoutDoneBranchOnly(branch: string, remoteName?: string): Promise<void> {
		let branchObj: Branch | undefined;
		try {
			branchObj = await this.repository.getBranch(branch);
		} catch (e) {
			if (e.message?.includes('No such branch') && remoteName) {
				await this.fetchBranch(branch, remoteName);
			}
		}

		try {
			branchObj = await this.repository.getBranch(branch);

			const currentBranch = this.repository.state.HEAD?.name;
			if (currentBranch === branchObj.name) {
				const chooseABranch = vscode.l10n.t('Choose a Branch');
				vscode.window.showInformationMessage(vscode.l10n.t('The default branch is already checked out.'), chooseABranch).then(choice => {
					if (choice === chooseABranch) {
						return git.checkout();
					}
				});
				return;
			}

			// respect the git setting to fetch before checkout
			if (vscode.workspace.getConfiguration(GIT).get<boolean>(PULL_BEFORE_CHECKOUT, false) && branchObj.upstream) {
				try {
					await this.repository.fetch({ remote: branchObj.upstream.remote, ref: `${branchObj.upstream.name}:${branchObj.name}` });
				} catch (e) {
					if (e.stderr?.startsWith && e.stderr.startsWith('fatal: refusing to fetch into branch')) {
						// This can happen when there's some state on the "main" branch
						// This could be unpushed commits or a bisect for example
						vscode.window.showErrorMessage(vscode.l10n.t('Unable to fetch the {0} branch. There is some state (bisect, unpushed commits, etc.) on {0} that is preventing the fetch.', [branchObj.name]));
					} else {
						throw e;
					}
				}
			}

			if (branchObj.upstream && branch === branchObj.upstream.name) {
				await this.repository.checkout(branch);
			} else {
				await git.checkout();
			}

			const fileClose: Thenable<boolean>[] = [];
			// Close the PR description and any open review scheme files.
			for (const tabGroup of vscode.window.tabGroups.all) {
				for (const tab of tabGroup.tabs) {
					let uri: vscode.Uri | string | undefined;
					if (tab.input instanceof vscode.TabInputText) {
						uri = tab.input.uri;
					} else if (tab.input instanceof vscode.TabInputTextDiff) {
						uri = tab.input.original;
					} else if (tab.input instanceof vscode.TabInputWebview) {
						uri = tab.input.viewType;
					}
					if ((uri instanceof vscode.Uri && uri.scheme === Schemes.Review) || (typeof uri === 'string' && uri.endsWith(PULL_REQUEST_OVERVIEW_VIEW_TYPE))) {
						fileClose.push(vscode.window.tabGroups.close(tab));
					}
				}
			}
			await Promise.all(fileClose);
		} catch (e) {
			if (e.gitErrorCode) {
				// for known git errors, we should provide actions for users to continue.
				if (e.gitErrorCode === GitErrorCodes.DirtyWorkTree) {
					vscode.window.showErrorMessage(
						vscode.l10n.t('Your local changes would be overwritten by checkout, please commit your changes or stash them before you switch branches'),
					);
					return;
				}
			}
			Logger.error(`Exiting failed: ${e}. Target branch ${branch} used to find branch ${branchObj?.name ?? 'unknown'} with upstream ${branchObj?.upstream?.name ?? 'unknown'}.`, this.id);
			vscode.window.showErrorMessage(`Exiting failed: ${e}`);
		}
	}

	private async pullBranchConfiguration(): Promise<'never' | 'prompt' | 'always'> {
		const neverShowPullNotification = this.context.globalState.get<boolean>(NEVER_SHOW_PULL_NOTIFICATION, false);
		if (neverShowPullNotification) {
			this.context.globalState.update(NEVER_SHOW_PULL_NOTIFICATION, false);
			await vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).update(PULL_BRANCH, 'never', vscode.ConfigurationTarget.Global);
		}
		return vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<'never' | 'prompt' | 'always'>(PULL_BRANCH, 'prompt');
	}

	public async canPullActivePullRequest(pullRequest: PullRequestModel | undefined = this._activePullRequest, expectedBranch?: string): Promise<boolean> {
		const headUrl = pullRequest?.head?.repositoryCloneUrl;
		if (!pullRequest || !headUrl || this._activePullRequest?.id !== pullRequest.id) {
			return false;
		}
		const branch = this._repository.state.HEAD;
		const branchName = branch?.name;
		if (!branchName || branchName !== this._activePullRequestBranch || (expectedBranch !== undefined && branchName !== expectedBranch)) {
			return false;
		}
		const upstreamRemote = branch.upstream?.remote;
		const fetchUrl = PullRequestGitHelper.getUpstreamFetchUrl(this._repository, upstreamRemote);
		if (!fetchUrl || !await PullRequestGitHelper.matchesFetchUrl(this._repository, fetchUrl, headUrl)) {
			return false;
		}
		if (!await isPullRequestTrusted(pullRequest)) {
			return false;
		}
		const currentHead = this._repository.state.HEAD;
		return this._activePullRequest?.id === pullRequest.id
			&& currentHead?.name === branchName
			&& currentHead?.upstream?.remote === upstreamRemote
			&& currentHead?.upstream?.name === branch.upstream?.name
			&& PullRequestGitHelper.getUpstreamFetchUrl(this._repository, currentHead?.upstream?.remote) === fetchUrl;
	}

	private async canPullBranch(pr: PullRequestModel, branch: Branch): Promise<boolean> {
		return this.canPullActivePullRequest(pr, branch.name);
	}

	private async pullBranch(pr: PullRequestModel, branch: Branch) {
		// Trust or the checked-out branch can change while a fetch or a pull prompt is pending.
		if (await this.canPullBranch(pr, branch)) {
			await this._repository.pull();
		}
	}

	private async promptPullBrach(pr: PullRequestModel, branch: Branch, autoStashSetting?: boolean) {
		if (!this._updateMessageShown || autoStashSetting) {
			// When the PR is from Copilot, we only want to show the notification when Copilot is done working
			const copilotStatus = await pr.copilotWorkingStatus();
			if (copilotStatus === CopilotWorkingStatus.InProgress) {
				return;
			}

			this._updateMessageShown = true;
			const pull = vscode.l10n.t('Pull');
			const always = vscode.l10n.t('Always Pull');
			const never = vscode.l10n.t('Never Show Again');
			const options = [pull];
			if (!autoStashSetting) {
				options.push(always, never);
			}
			const result = await vscode.window.showInformationMessage(
				vscode.l10n.t('There are updates available for pull request {0}.', `${pr.number}: ${pr.title}`),
				{},
				...options
			);

			if (result === pull) {
				await this.pullBranch(pr, branch);
				this._updateMessageShown = false;
			} else if (never) {
				await vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).update(PULL_BRANCH, 'never', vscode.ConfigurationTarget.Global);
			} else if (always) {
				await vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).update(PULL_BRANCH, 'always', vscode.ConfigurationTarget.Global);
				await this.pullBranch(pr, branch);
			}
		}
	}

	private _updateMessageShown: boolean = false;
	public async checkBranchUpToDate(pr: PullRequestModel & IResolvedPullRequestModel, shouldFetch: boolean): Promise<void> {
		if (this.activePullRequest?.id !== pr.id) {
			return;
		}
		const branch = this._repository.state.HEAD;
		if (branch && await this.canPullBranch(pr, branch)) {
			const remote = branch.upstream ? branch.upstream.remote : null;
			const remoteBranch = branch.upstream ? branch.upstream.name : branch.name;
			if (remote) {
				try {
					if (shouldFetch && vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean>(ALLOW_FETCH, true)) {
						await this._repository.fetch(remote, remoteBranch);
					}
				} catch (e) {
					if (e.stderr) {
						if ((e.stderr as string).startsWith('fatal: couldn\'t find remote ref')) {
							// We've managed to check out the PR, but the remote has been deleted. This is fine, but we can't fetch now.
						} else if ((e.stderr as string).includes('key_exchange_identification')) {
							// Another reason we can't fetch now. https://github.com/microsoft/vscode-pull-request-github/issues/6681
						} else {
							vscode.window.showErrorMessage(vscode.l10n.t('An error occurred when fetching the repository: {0}', e.stderr));
						}
					}
					Logger.error(`Error when fetching: ${e.stderr ?? e}`, this.id);
				}
				const pullBranchConfiguration = await this.pullBranchConfiguration();
				if (branch.behind !== undefined && branch.behind > 0) {
					switch (pullBranchConfiguration) {
						case 'always': {
							const autoStash = vscode.workspace.getConfiguration(GIT).get<boolean>(AUTO_STASH, false);
							if (autoStash) {
								return this.promptPullBrach(pr, branch, autoStash);
							} else {
								return this.pullBranch(pr, branch);
							}
						}
						case 'prompt': {
							return this.promptPullBrach(pr, branch);
						}
						case 'never': return;
					}
				}

			}
		}
	}

	public findExistingGitHubRepository(remote: { owner: string, repositoryName: string, remoteName?: string, normalizedHost?: string }): GitHubRepository | undefined {
		return this._githubRepositories.find(
			r =>
				(r.remote.owner.toLowerCase() === remote.owner.toLowerCase())
				&& (r.remote.repositoryName.toLowerCase() === remote.repositoryName.toLowerCase())
				&& (!remote.remoteName || (r.remote.remoteName === remote.remoteName))
				&& (!remote.normalizedHost || r.remote.normalizedHost === remote.normalizedHost),
		);
	}

	private async createAndAddGitHubRepository(remote: Remote, credentialStore: CredentialStore, silent?: boolean) {
		const repoId = this._id + (this._githubRepositories.length * 0.1);
		const repo = new GitHubRepository(repoId, GitHubRemote.remoteAsGitHub(remote, await this._githubManager.isGitHub(remote)), this.repository.rootUri, credentialStore, this.telemetry, silent);
		this._githubRepositories.push(repo);
		return repo;
	}

	private removeGitHubRepository(remote: Remote) {
		const index = this._githubRepositories.findIndex(
			r =>
				(r.remote.owner.toLowerCase() === remote.owner.toLowerCase())
				&& (r.remote.repositoryName.toLowerCase() === remote.repositoryName.toLowerCase())
				&& (!remote.remoteName || (r.remote.remoteName === remote.remoteName))
		);
		if (index > -1) {
			this._githubRepositories.splice(index, 1);
		}
	}

	private _createGitHubRepositoryBulkhead = bulkhead(1, 300);
	async createGitHubRepository(remote: Remote, credentialStore: CredentialStore, silent?: boolean, ignoreRemoteName: boolean = false): Promise<GitHubRepository> {
		const repoKey = `${remote.owner.toLowerCase()}/${remote.repositoryName.toLowerCase()}`;
		if (this._inaccessibleRepos.has(repoKey)) {
			throw new Error(`Repository ${remote.owner}/${remote.repositoryName} is not accessible.`);
		}
		// Use a bulkhead/semaphore to ensure that we don't create multiple GitHubRepositories for the same remote at the same time.
		return this._createGitHubRepositoryBulkhead.execute(async () => {
			return this.findExistingGitHubRepository({ owner: remote.owner, repositoryName: remote.repositoryName, remoteName: ignoreRemoteName ? undefined : remote.remoteName, normalizedHost: remote.normalizedHost }) ??
				await this.createAndAddGitHubRepository(remote, credentialStore, silent);
		});
	}

	async createGitHubRepositoryFromOwnerName(owner: string, repositoryName: string, resolveMetadata: boolean = true): Promise<GitHubRepository | undefined> {
		const existing = this.findExistingGitHubRepository({ owner, repositoryName });
		if (existing) {
			return existing;
		}
		const repoKey = `${owner.toLowerCase()}/${repositoryName.toLowerCase()}`;
		if (this._inaccessibleRepos.has(repoKey)) {
			Logger.debug(`Skipping inaccessible repository: ${owner}/${repositoryName}`, this.id);
			return undefined;
		}
		const gitRemotes = await parseRepositoryRemotesAsync(this.repository);
		const gitRemote = gitRemotes.find(r => r.owner === owner && r.repositoryName === repositoryName);
		const uri = gitRemote?.url ?? `https://github.com/${owner}/${repositoryName}`;
		const repo = await this.createGitHubRepository(new Remote(gitRemote?.remoteName ?? repositoryName, uri, new Protocol(uri)), this._credentialStore, undefined, true);
		return resolveMetadata ? this.validateGitHubRepositoryAccess(repo) : repo;
	}

	private async validateGitHubRepositoryAccess(repo: GitHubRepository): Promise<GitHubRepository | undefined> {
		const { owner, repositoryName } = repo.remote;
		let reason: string;
		try {
			await repo.getMetadata();
			return repo;
		} catch (e) {
			// Only a definitive not-found response should prevent subsequent retries.
			if (getErrorCode(e) !== '404' || isSamlError(e)) {
				Logger.warn(`Failed to validate repository ${owner}/${repositoryName}: ${formatError(e)}`, this.id);
				return undefined;
			}
			reason = 'error';
			Logger.appendLine(`Repository ${owner}/${repositoryName} is not accessible: ${e}`, this.id);
		}
		Logger.appendLine(`Repository ${owner}/${repositoryName} is not accessible.`, this.id);
		this._inaccessibleRepos.add(`${owner.toLowerCase()}/${repositoryName.toLowerCase()}`);
		this.removeGitHubRepository(repo.remote);
		const gitRemotes = await parseRepositoryRemotesAsync(this.repository);
		const hasLocalRemote = gitRemotes.some(remote => remote.owner === owner && remote.repositoryName === repositoryName);
		/* __GDPR__
			"repository.inaccessible" : {
				"hasLocalRemote" : { "classification": "SystemMetaData", "purpose": "FeatureInsight" },
				"reason" : { "classification": "SystemMetaData", "purpose": "FeatureInsight" }
			}
		*/
		this.telemetry.sendTelemetryEvent('repository.inaccessible', { hasLocalRemote: hasLocalRemote.toString(), reason });
		return undefined;
	}

	async findUpstreamForItem(item: {
		remote: Remote;
		githubRepository: GitHubRepository;
	}): Promise<{ needsFork: boolean; upstream?: GitHubRepository; remote?: Remote }> {
		let upstream: GitHubRepository | undefined;
		let existingForkRemote: Remote | undefined;
		for (const githubRepo of this.gitHubRepositories) {
			if (
				!upstream &&
				githubRepo.remote.owner === item.remote.owner &&
				githubRepo.remote.repositoryName === item.remote.repositoryName
			) {
				upstream = githubRepo;
				continue;
			}
			const forkDetails = await githubRepo.getRepositoryForkDetails();
			if (
				forkDetails &&
				forkDetails.isFork &&
				forkDetails.parent.owner.login === item.remote.owner &&
				forkDetails.parent.name === item.remote.repositoryName
			) {
				const foundforkPermission = await githubRepo.getViewerPermission();
				if (
					foundforkPermission === ViewerPermission.Admin ||
					foundforkPermission === ViewerPermission.Maintain ||
					foundforkPermission === ViewerPermission.Write
				) {
					existingForkRemote = githubRepo.remote;
					break;
				}
			}
		}
		let needsFork = false;
		if (upstream && !existingForkRemote) {
			const permission = await item.githubRepository.getViewerPermission();
			if (
				permission === ViewerPermission.Read ||
				permission === ViewerPermission.Triage ||
				permission === ViewerPermission.Unknown
			) {
				needsFork = true;
			}
		}
		return { needsFork, upstream, remote: existingForkRemote };
	}

	async forkWithProgress(
		progress: vscode.Progress<{ message?: string; increment?: number }>,
		githubRepository: GitHubRepository,
		repoString: string,
		matchingRepo: Repository,
	): Promise<string | undefined> {
		progress.report({ message: vscode.l10n.t('Forking {0}...', repoString) });
		const result = await githubRepository.fork();
		progress.report({ increment: 50 });
		if (!result) {
			vscode.window.showErrorMessage(
				vscode.l10n.t('Unable to create a fork of {0}. Check that your GitHub credentials are correct.', repoString),
			);
			return;
		}

		const workingRemoteName: string =
			matchingRepo.state.remotes.length > 1 ? 'origin' : matchingRepo.state.remotes[0].name;
		progress.report({ message: vscode.l10n.t('Adding remotes. This may take a few moments.') });
		const startingRepoCount = this.gitHubRepositories.length;
		await matchingRepo.renameRemote(workingRemoteName, 'upstream');
		await matchingRepo.addRemote(workingRemoteName, result);
		// Now the extension is responding to all the git changes.
		await new Promise<void>(resolve => {
			if ((this.gitHubRepositories.length === startingRepoCount) && vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<string[]>(REMOTES)?.includes('upstream')) {
				const disposable = this.onDidChangeRepositories(() => {
					if (this.gitHubRepositories.length > startingRepoCount) {
						disposable.dispose();
						resolve();
					}
				});
			} else {
				resolve();
			}
		});
		progress.report({ increment: 50 });
		return workingRemoteName;
	}

	async doFork(
		githubRepository: GitHubRepository,
		repoString: string,
		matchingRepo: Repository,
	): Promise<string | undefined> {
		return vscode.window.withProgress<string | undefined>(
			{ location: vscode.ProgressLocation.Notification, title: vscode.l10n.t('Creating Fork') },
			async progress => {
				try {
					return this.forkWithProgress(progress, githubRepository, repoString, matchingRepo);
				} catch (e) {
					vscode.window.showErrorMessage(`Creating fork failed: ${e}`);
				}
				return undefined;
			},
		);
	}

	async tryOfferToFork(githubRepository: GitHubRepository): Promise<string | false | undefined> {
		const repoString = `${githubRepository.remote.owner}/${githubRepository.remote.repositoryName}`;

		const fork = vscode.l10n.t('Fork');
		const dontFork = vscode.l10n.t('Don\'t Fork');
		const response = await vscode.window.showInformationMessage(
			vscode.l10n.t('You don\'t have permission to push to {0}. Do you want to fork {0}? This will modify your git remotes to set \`origin\` to the fork, and \`upstream\` to {0}.', repoString),
			{ modal: true },
			fork,
			dontFork,
		);
		switch (response) {
			case fork: {
				return this.doFork(githubRepository, repoString, this.repository);
			}
			case dontFork:
				return false;
			default:
				return undefined;
		}
	}

	/**
	 * Git pushes to a remote's push URL, which can point to a different repository than its fetch URL, such as a fork.
	 * @param remote The GitHub remote of the Git remote with the same name.
	 * @returns The remote for the repository that `git push` sends commits to, or undefined if there is no Git remote
	 * with this name or its push URL is on another server.
	 */
	public async getPushRemote(remote: GitHubRemote): Promise<GitHubRemote | undefined> {
		const gitRemote = this.repository.state.remotes.find(candidate => candidate.name === remote.remoteName);
		const pushUrl = gitRemote?.pushUrl ?? gitRemote?.fetchUrl;
		if (!gitRemote || !pushUrl) {
			return undefined;
		}
		if (pushUrl === gitRemote.fetchUrl) {
			return remote;
		}
		const pushRemote = parseRemote(remote.remoteName, await resolveGitUrl(pushUrl, this.repository));
		if (!pushRemote || !isOnServerOf(pushRemote, remote)) {
			return undefined;
		}
		return new GitHubRemote(remote.remoteName, pushRemote.url, pushRemote.gitProtocol, remote.githubServerType);
	}

	/** Whether the Git remote with the name of `remote` fetches from the repository of `remote`. */
	private async fetchesFrom(remote: GitHubRemote): Promise<boolean> {
		const fetchUrl = this.repository.state.remotes.find(candidate => candidate.name === remote.remoteName)?.fetchUrl;
		const fetchRemote = fetchUrl ? parseRemote(remote.remoteName, await resolveGitUrl(fetchUrl, this.repository)) : null;
		return !!fetchRemote && isOnServerOf(fetchRemote, remote) && isSameRepository(fetchRemote, remote);
	}

	/**
	 * Finds the remote of a fork of `githubRepository` that the user can push to, such as one created by an earlier attempt
	 * whose push failed. Only forks on the same server with a Git remote that fetches from and pushes to the fork are considered.
	 */
	private async findPushableFork(githubRepository: GitHubRepository): Promise<GitHubRemote | undefined> {
		const { owner, repositoryName } = githubRepository.remote;
		for (const candidate of this.gitHubRepositories) {
			// A repository that is only known through the API has its name as remote name, which an unrelated Git remote can also have.
			if ((candidate === githubRepository) || !isOnServerOf(candidate.remote, githubRepository.remote) || !(await this.fetchesFrom(candidate.remote))) {
				continue;
			}
			const pushRemote = await this.getPushRemote(candidate.remote);
			if (!pushRemote || !isSameRepository(pushRemote, candidate.remote)) {
				continue;
			}
			const forkDetails = await candidate.getRepositoryForkDetails();
			if (!forkDetails?.isFork || (compareIgnoreCase(forkDetails.parent.owner.login, owner) !== 0) || (compareIgnoreCase(forkDetails.parent.name, repositoryName) !== 0)) {
				continue;
			}
			const permission = await candidate.getViewerPermission();
			if ((permission === ViewerPermission.Admin) || (permission === ViewerPermission.Maintain) || (permission === ViewerPermission.Write)) {
				return candidate.remote;
			}
		}
		return undefined;
	}

	public async publishBranch(pushRemote: Remote, branchName: string): Promise<GitHubRemote | undefined> {
		const githubRepo = await this.createGitHubRepository(
			pushRemote,
			this.credentialStore,
		);
		let needsFork: boolean;
		let existingFork: GitHubRemote | undefined;
		try {
			const permission = await githubRepo.getViewerPermission();
			needsFork = permission === ViewerPermission.Read || permission === ViewerPermission.Triage || permission === ViewerPermission.Unknown;
			if (needsFork) {
				existingFork = await this.findPushableFork(githubRepo);
			}
		} catch (e) {
			if (isRateLimitError(e)) {
				vscode.window.showErrorMessage(vscode.l10n.t('GitHub API rate limit exceeded. Please wait and try again.'), { modal: true });
				return;
			}
			throw e;
		}
		let selectedRemote: GitHubRemote | undefined;
		if (existingFork) {
			selectedRemote = existingFork;
		} else if (needsFork) {
			// No permission to publish the branch to the chosen remote. Offer to fork.
			const fork = await this.tryOfferToFork(githubRepo);
			if (!fork) {
				return;
			}

			selectedRemote = (await this.getGitHubRemotes()).find(element => element.remoteName === fork);
		} else {
			// Keep the repository that the permission was checked for: a remote's push URL can point to a different
			// repository than its fetch URL, so looking the remote up by name could return the wrong one.
			selectedRemote = githubRepo.remote;
		}

		if (!selectedRemote) {
			return;
		}

		try {
			await this._repository.push(selectedRemote.remoteName, branchName, true);
			await this._repository.status();
			return selectedRemote;
		} catch (err) {
			if (err.gitErrorCode === GitErrorCodes.PushRejected) {
				vscode.window.showWarningMessage(
					vscode.l10n.t(`Can't push refs to remote, try running 'git pull' first to integrate with your change`),
					{
						modal: true,
					},
				);

				return undefined;
			}

			if (err.gitErrorCode === GitErrorCodes.RemoteConnectionError) {
				vscode.window.showWarningMessage(
					vscode.l10n.t(`Could not read from remote repository '{0}'. Please make sure you have the correct access rights and the repository exists.`, selectedRemote.remoteName),
					{
						modal: true,
					},
				);

				return undefined;
			}

			// we can't handle the error
			throw err;
		}
	}

	public saveLastUsedEmail(email: string | undefined) {
		return this.context.globalState.update(LAST_USED_EMAIL, email);
	}

	public async getPreferredEmail(pullRequest: PullRequestModel): Promise<string | undefined> {
		const isEmu = await this.credentialStore.getIsEmu(pullRequest.remote.authProviderId);
		if (isEmu) {
			return undefined;
		}

		const gitHubEmails = await pullRequest.githubRepository.getAuthenticatedUserEmails();
		const getMatch = (match: string | undefined) => match && gitHubEmails.find(email => email.toLowerCase() === match.toLowerCase());

		const gitEmail = await PullRequestGitHelper.getEmail(this.repository);
		let match = getMatch(gitEmail);
		if (match) {
			return match;
		}

		const lastUsedEmail = this.context.globalState.get<string>(LAST_USED_EMAIL);
		match = getMatch(lastUsedEmail);
		if (match) {
			return match;
		}

		return gitHubEmails[0];
	}

	public getTitleAndDescriptionProvider(searchTerm?: string) {
		if (vscode.workspace.getConfiguration(CHAT_SETTINGS_NAMESPACE).get<boolean>(DISABLE_AI_FEATURES, false)) {
			return undefined;
		}
		return this._git.getTitleAndDescriptionProvider(searchTerm);
	}

	public getAutoReviewer() {
		if (vscode.workspace.getConfiguration(CHAT_SETTINGS_NAMESPACE).get<boolean>(DISABLE_AI_FEATURES, false)) {
			return undefined;
		}
		return this._git.getReviewerCommentsProvider();
	}

	override dispose() {
		this.disposeForkTrustWatcher();
		this._onDidDispose.fire();
		super.dispose();
	}
}

export function getEventType(text: string) {
	switch (text) {
		case 'committed':
			return EventType.Committed;
		case 'mentioned':
			return EventType.Mentioned;
		case 'subscribed':
			return EventType.Subscribed;
		case 'commented':
			return EventType.Commented;
		case 'reviewed':
			return EventType.Reviewed;
		default:
			return EventType.Other;
	}
}

const ownedByMe: AsyncPredicate<GitHubRepository> = async repo => {
	return repo.isCurrentUser(repo.remote.authProviderId, repo.remote.owner);
};

export const byRemoteName = (name: string): Predicate<GitHubRepository> => ({ remote: { remoteName } }) =>
	remoteName === name;

/** Whether `remote` is on the same server as `githubRemote`, which for GitHub.com includes its SSH host. */
function isOnServerOf(remote: Remote, githubRemote: GitHubRemote): boolean {
	const serverUri = githubRemote.githubServerType === GitHubServerType.GitHubDotCom ? 'https://github.com' : githubRemote.normalizedHost;
	return remote.matchesServerUri(vscode.Uri.parse(serverUri));
}

function isSameRepository(remote: Remote, other: Remote): boolean {
	return (compareIgnoreCase(remote.owner, other.owner) === 0) && (compareIgnoreCase(remote.repositoryName, other.repositoryName) === 0);
}

export const titleAndBodyFrom = async (promise: Promise<string | undefined>): Promise<{ title: string; body: string } | undefined> => {
	const message = await promise;
	if (!message) {
		return;
	}
	const idxLineBreak = message.indexOf('\n');
	const hasBody = idxLineBreak !== -1;
	const rawBody = hasBody ? stripCoAuthoredByTrailers(message.slice(idxLineBreak + 1)).trim() : '';
	return {
		title: hasBody ? message.slice(0, idxLineBreak) : message,

		body: unwrapCommitMessageBody(rawBody),
	};
};
