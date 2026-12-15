/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as nodePath from 'path';
import * as vscode from 'vscode';
import type { Branch, Change, Repository } from '../api/api';
import { GitApiImpl, GitErrorCodes, Status } from '../api/api1';
import { openDescription } from '../commands';
import { CreatePullRequestHelper } from './createPullRequestHelper';
import { GitFileChangeModel, InMemFileChangeModel, RemoteFileChangeModel } from './fileChangeModel';
import { getInMemPRFileSystemProvider, provideDocumentContentForChangeModel } from './inMemPRContentProvider';
import { PullRequestChangesTreeDataProvider } from './prChangesTreeDataProvider';
import { ProgressHelper } from './progress';
import { PullRequestsTreeDataProvider } from './prsTreeDataProvider';
import { ReviewCommentController, SuggestionInformation } from './reviewCommentController';
import { ReviewModel } from './reviewModel';
import { DiffChangeType, DiffHunk, parsePatch, splitIntoSmallerHunks } from '../common/diffHunk';
import { commands } from '../common/executeCommands';
import { GitChangeType, InMemFileChange, SlimFileChange } from '../common/file';
import { Disposable, disposeAll, toDisposable } from '../common/lifecycle';
import Logger from '../common/logger';
import { parseRepositoryRemotes, Remote } from '../common/remote';
import {
	COMMENTS,
	CREATE_IN_BROWSER,
	FOCUSED_MODE,
	IGNORE_PR_BRANCHES,
	NEVER_IGNORE_DEFAULT_BRANCH,
	OPEN_VIEW,
	POST_CREATE,
	PR_SETTINGS_NAMESPACE,
	PULL_PR_BRANCH_BEFORE_CHECKOUT,
	PullPRBranchVariants,
	QUICK_DIFF,
} from '../common/settingKeys';
import { getReviewMode } from '../common/settingsUtils';
import { ITelemetry } from '../common/telemetry';
import { fromPRUri, fromReviewUri, KnownMediaExtensions, PRUriParams, Schemes, toReviewUri } from '../common/uri';
import { compareIgnoreCase, formatError, groupBy, onceEvent } from '../common/utils';
import { FOCUS_REVIEW_MODE } from '../constants';
import { GitHubCreatePullRequestLinkProvider } from '../github/createPRLinkProvider';
import { FolderRepositoryManager } from '../github/folderRepositoryManager';
import { GitHubRepository } from '../github/githubRepository';
import { GithubItemStateEnum } from '../github/interface';
import { PullRequestGitHelper, PullRequestMetadata } from '../github/pullRequestGitHelper';
import { IResolvedPullRequestModel, PullRequestModel } from '../github/pullRequestModel';
import { detectCreatedFromBase, getUnpushedCommitCount, isOnSameServer, promptToPublishBranch, promptToPushCommits, pushCommits } from '../github/pushHelpers';
import { GitFileChangeNode, gitFileChangeNodeFilter, RemoteFileChangeNode } from './treeNodes/fileChangeNode';
import { WebviewViewCoordinator } from './webviewViewCoordinator';

interface BranchLocation {
	owner: string;
	repo: string;
	branch: string;
}

function encodeRef(ref: string): string {
	return encodeURIComponent(ref).replace(/%2F/g, '/');
}

/**
 * Returns the URL of the page on which GitHub creates a pull request from `head` into `base`.
 * A head in another repository is qualified with its owner, and with its repository too when the fork was renamed.
 */
export function getCreatePullRequestInBrowserUrl(host: string, base: BranchLocation, head: BranchLocation): string {
	const sameOwner = compareIgnoreCase(base.owner, head.owner) === 0;
	const sameRepo = compareIgnoreCase(base.repo, head.repo) === 0;
	let headRef = encodeRef(head.branch);
	if (!sameOwner || !sameRepo) {
		headRef = sameRepo ? `${head.owner}:${headRef}` : `${head.owner}:${head.repo}:${headRef}`;
	}
	return `${host}/${base.owner}/${base.repo}/compare/${encodeRef(base.branch)}...${headRef}`;
}

export class ReviewManager extends Disposable {
	public static ID = 'Review';
	private static readonly MIN_POLL_INTERVAL_MS = 1000 * 60 * 5;
	private static readonly MAX_POLL_INTERVAL_MS = 1000 * 60 * 30;
	private static readonly POLL_BACKOFF_MULTIPLIER = 2;
	private readonly _localToDispose: vscode.Disposable[] = [];

	private readonly _reviewModel: ReviewModel = new ReviewModel();
	private _lastCommitSha?: string;
	private _validateStatusInProgress?: Promise<void>;
	private _reviewCommentController: ReviewCommentController | undefined;
	private _quickDiffProvider: vscode.Disposable | undefined;
	private _inMemGitHubContentProvider: vscode.Disposable | undefined;

	private _statusBarItem: vscode.StatusBarItem;
	private _prNumber?: number;
	private _isShowingLastReviewChanges: boolean = false;
	private _previousRepositoryState: {
		HEAD: Branch | undefined;
		remotes: Remote[];
	};

	private _switchingToReviewMode: boolean;
	private _stateValidated: boolean = false;
	private _changesSinceLastReviewProgress: ProgressHelper = new ProgressHelper();
	/**
	 * Cached max PR numbers per repo, keyed by `owner/repo`.
	 * Used to skip expensive `checkGitHubForPrBranch` calls when no new PRs
	 * have been created since the last check for the current branch.
	 */
	private _cachedMaxPRNumbers: Map<string, number> | undefined;
	private _cachedBranchName: string | undefined;
	/**
	 * Tracks branches for which we've already performed the one-shot GitHub
	 * re-check after detecting existing local PR metadata. This allows stale
	 * `branch.<name>.github-pr-owner-number` entries (e.g. pointing at a
	 * closed PR) to self-heal once, without bypassing the
	 * branch-change/new-PR cache on every subsequent `validateState` call.
	 */
	private readonly _staleMetadataCheckedBranches = new Set<string>();
	private _pollHandle: NodeJS.Timeout | undefined;
	private _pollIntervalMs = ReviewManager.MIN_POLL_INTERVAL_MS;
	/**
	 * Flag set when the "Checkout" action is used and cleared on the next git
	 * state update, once review mode has been entered. Used to disambiguate
	 * explicit user action from something like reloading on an existing PR branch.
	 */
	private justSwitchedToReviewMode: boolean = false;
	/**
	 * The last pull request the user explicitly switched to via the switch method.
	 * Used to enter review mode for this PR regardless of its state (open/closed/merged).
	 */
	private _switchedToPullRequest?: PullRequestModel;
	private _switchedToPullRequestBranch?: string;
	/**
	 * Track whether this repository is currently selected in the UI.
	 * Used to show/hide the status bar item based on repository selection.
	 */
	private _isRepositorySelected!: boolean;

	public get switchingToReviewMode(): boolean {
		return this._switchingToReviewMode;
	}

	public set switchingToReviewMode(newState: boolean) {
		this._switchingToReviewMode = newState;
		if (!newState) {
			this.updateState(true);
		}
	}

	private _isFirstLoad = true;

	constructor(
		private _id: number,
		private _context: vscode.ExtensionContext,
		private readonly _repository: Repository,
		private _folderRepoManager: FolderRepositoryManager,
		private _telemetry: ITelemetry,
		public changesInPrDataProvider: PullRequestChangesTreeDataProvider,
		private _pullRequestsTree: PullRequestsTreeDataProvider,
		private _showPullRequest: ShowPullRequest,
		private readonly _activePrViewCoordinator: WebviewViewCoordinator,
		private _createPullRequestHelper: CreatePullRequestHelper,
		private _gitApi: GitApiImpl
	) {
		super();
		this._switchingToReviewMode = false;
		this._isRepositorySelected = _repository.ui.selected;

		this._previousRepositoryState = {
			HEAD: _repository.state.HEAD,
			remotes: parseRepositoryRemotes(this._repository),
		};
		this._register(toDisposable(() => disposeAll(this._localToDispose)));

		this.registerListeners();

		if (_gitApi.state === 'initialized') {
			this.updateState(true);
		}
		this.pollForStateChange();
		this._register(vscode.window.onDidChangeWindowState(state => {
			if (state.focused && !this._pollHandle) {
				// Polling was skipped because the window was not focused. Schedule a
				// poll with a randomized delay (jitter) so that in multi-repo setups
				// all ReviewManagers don't poll at the same time. Reuse _pollHandle so
				// subsequent focus events don't trigger overlapping polls; doPoll
				// applies the normal backoff rules.
				const jitter = 15_000 + Math.floor(Math.random() * 45_000); // 15-60s
				this._pollHandle = setTimeout(() => this.doPoll(), jitter);
			}
		}));
		this._register(toDisposable(() => {
			if (this._pollHandle) {
				clearTimeout(this._pollHandle);
				this._pollHandle = undefined;
			}
		}));
	}

	private registerListeners(): void {
		this._register(this._repository.state.onDidChange(_ => {
			const oldHead = this._previousRepositoryState.HEAD;
			const newHead = this._repository.state.HEAD;

			if (!oldHead && !newHead) {
				// both oldHead and newHead are undefined
				return;
			}

			let sameUpstream: boolean | undefined;

			if (!oldHead || !newHead) {
				sameUpstream = false;
			} else {
				sameUpstream = !!oldHead.upstream
					? newHead.upstream &&
					oldHead.upstream.name === newHead.upstream.name &&
					oldHead.upstream.remote === newHead.upstream.remote
					: !newHead.upstream;
			}

			const sameHead =
				sameUpstream && // falsy if oldHead or newHead is undefined.
				oldHead!.ahead === newHead!.ahead &&
				oldHead!.behind === newHead!.behind &&
				oldHead!.commit === newHead!.commit &&
				oldHead!.name === newHead!.name &&
				oldHead!.remote === newHead!.remote &&
				oldHead!.type === newHead!.type;

			const remotes = parseRepositoryRemotes(this._repository);
			const sameRemotes =
				this._previousRepositoryState.remotes.length === remotes.length &&
				this._previousRepositoryState.remotes.every(remote => remotes.some(r => remote.equals(r)));

			if (!sameHead || !sameRemotes) {
				this._previousRepositoryState = {
					HEAD: this._repository.state.HEAD,
					remotes: remotes,
				};

				// The first time this event occurs we do want to do visible updates.
				// The first time, oldHead will be undefined.
				// For subsequent changes, we don't want to make visible updates.
				// This occurs on branch changes.
				// Note that the visible changes will occur when checking out a PR.
				this.updateState(true);
			}

			if (oldHead && newHead) {
				this.updateBaseBranchMetadata(oldHead, newHead);
			}
		}));

		this._register(vscode.workspace.onDidChangeConfiguration(e => {
			this.updateFocusedViewMode();
			if (e.affectsConfiguration(`${PR_SETTINGS_NAMESPACE}.${IGNORE_PR_BRANCHES}`)) {
				this.validateStateAndResetPromise(true, false);
			}
		}));

		this._register(this._folderRepoManager.onDidChangeActivePullRequest(_ => {
			this.updateFocusedViewMode();
			this.registerQuickDiff();
		}));

		this._register(this._repository.ui.onDidChange(() => {
			this._isRepositorySelected = this._repository.ui.selected;
			this.updateStatusBarVisibility();
		}));

		this._register(GitHubCreatePullRequestLinkProvider.registerProvider(this, this._folderRepoManager));
	}

	private pollForStateChange() {
		if (this._pollHandle) {
			clearTimeout(this._pollHandle);
		}
		this._pollHandle = setTimeout(() => this.doPoll(), this._pollIntervalMs);
	}

	private async doPoll() {
		if (this.isDisposed) {
			return;
		}
		this._pollHandle = undefined;
		if (!vscode.window.state.focused) {
			// Skip polling while the window is not focused. Polling will resume
			// immediately when the window regains focus (see onDidChangeWindowState).
			Logger.appendLine('Skipping poll: window is not focused', this.id);
			return;
		}
		Logger.appendLine('Polling for state change...', this.id);
		let hasDetectedChange = false;
		try {
			if (!this._validateStatusInProgress) {
				const shouldRefreshForActivePr = !!this._folderRepoManager.activePullRequest && await this.hasNewPullRequests();
				if (shouldRefreshForActivePr) {
					Logger.appendLine('Polling detected potential new PR activity while a PR is active. Refreshing state.', this.id);
				}

				if (!this._folderRepoManager.activePullRequest || shouldRefreshForActivePr) {
					const previousPrNumber = this._prNumber;
					const previousLastCommitSha = this._lastCommitSha;
					await this.updateState(true, false);
					hasDetectedChange =
						previousPrNumber !== this._prNumber ||
						previousLastCommitSha !== this._lastCommitSha;
				}
			}

			if (hasDetectedChange) {
				this._pollIntervalMs = ReviewManager.MIN_POLL_INTERVAL_MS;
				Logger.appendLine(`Polling detected change. Next poll in ${Math.round(this._pollIntervalMs / 1000)}s.`, this.id);
			} else {
				this._pollIntervalMs = Math.min(
					ReviewManager.MAX_POLL_INTERVAL_MS,
					this._pollIntervalMs * ReviewManager.POLL_BACKOFF_MULTIPLIER,
				);
				Logger.appendLine(`Polling found no change. Backing off to ${Math.round(this._pollIntervalMs / 1000)}s.`, this.id);
			}
		} catch (e) {
			Logger.warn(`Polling for state change failed: ${formatError(e)}`, this.id);
		} finally {
			if (!this.isDisposed) {
				this.pollForStateChange();
			}
		}
	}

	private async updateBaseBranchMetadata(oldHead: Branch, newHead: Branch) {
		if (!oldHead.commit || (oldHead.commit !== newHead.commit) || !newHead.name || !oldHead.name || (oldHead.name === newHead.name)) {
			return;
		}

		let githubRepository = this._folderRepoManager.gitHubRepositories.find(repo => repo.remote.remoteName === oldHead.upstream?.remote);
		if (githubRepository) {
			const metadata = await githubRepository.getMetadata();
			if (metadata.fork && oldHead.name === metadata.default_branch) {
				// For forks, we use the upstream repo if it's available. Otherwise, fallback to the fork.
				githubRepository = this._folderRepoManager.gitHubRepositories.find(repo => repo.remote.owner === metadata.parent?.owner?.login && repo.remote.repositoryName === metadata.parent?.name) ?? githubRepository;
			}
			return PullRequestGitHelper.associateBaseBranchWithBranch(this.repository, newHead.name, { owner: githubRepository.remote.owner, repo: githubRepository.remote.repositoryName, branch: oldHead.name });
		}
	}

	private registerQuickDiff() {
		if (vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean>(QUICK_DIFF)) {
			if (this._quickDiffProvider) {
				this._quickDiffProvider.dispose();
				this._quickDiffProvider = undefined;
			}
			const label = this._folderRepoManager.activePullRequest ? vscode.l10n.t('GitHub pull request #{0}', this._folderRepoManager.activePullRequest.number) : vscode.l10n.t('GitHub pull request');
			this._register(this._quickDiffProvider = vscode.window.registerQuickDiffProvider({ scheme: 'file' }, {
				provideOriginalResource: (uri: vscode.Uri) => {
					const changeNode = this.reviewModel.localFileChanges.find(changeNode => changeNode.changeModel.filePath.toString() === uri.toString());
					if (changeNode) {
						return changeNode.changeModel.parentFilePath;
					}
				}
			}, 'github-pr', label, this.repository.rootUri));
		}
	}


	get statusBarItem() {
		if (!this._statusBarItem) {
			this._statusBarItem = vscode.window.createStatusBarItem('github.pullrequest.status', vscode.StatusBarAlignment.Left);
			this._statusBarItem.name = vscode.l10n.t('GitHub Active Pull Request');
		}

		return this._statusBarItem;
	}

	/**
	 * Updates the status bar visibility based on whether this repository is selected.
	 * If there's an active PR (or switching to review mode) and the repository is selected, show the status bar.
	 * Otherwise, hide it.
	 */
	private updateStatusBarVisibility() {
		if (this._statusBarItem) {
			if (this._isRepositorySelected && (this._folderRepoManager.activePullRequest || this._switchingToReviewMode)) {
				this._statusBarItem.show();
			} else {
				this._statusBarItem.hide();
			}
		}
	}

	/**
	 * Shows the status bar item only if this repository is currently selected.
	 */
	private showStatusBarIfSelected() {
		if (this._isRepositorySelected) {
			this.statusBarItem.show();
		}
	}

	get repository(): Repository {
		return this._repository;
	}

	get reviewModel() {
		return this._reviewModel;
	}

	private get id(): string {
		return `${ReviewManager.ID}+${this._id}`;
	}

	public async updateState(silent: boolean = false, updateLayout: boolean = true) {
		if (this.switchingToReviewMode) {
			return;
		}
		if (!this._validateStatusInProgress) {
			Logger.appendLine('Validate state in progress', this.id);
			this._validateStatusInProgress = this.validateStatusAndSetContext(silent, updateLayout);
			return this._validateStatusInProgress;
		} else {
			Logger.appendLine('Queuing additional validate state', this.id);
			this._validateStatusInProgress = this._validateStatusInProgress.then(async _ => {
				return await this.validateStatusAndSetContext(silent, updateLayout);
			});

			return this._validateStatusInProgress;
		}
	}

	private async validateStatusAndSetContext(silent: boolean, updateLayout: boolean) {
		// Network errors can cause one of the GitHub API calls in validateState to never return.
		let timeout: NodeJS.Timeout | undefined;
		const timeoutPromise = new Promise<void>(resolve => {
			timeout = setTimeout(() => {
				if (timeout) {
					clearTimeout(timeout);
					timeout = undefined;
					Logger.error('Timeout occurred while validating state.', this.id);
					/* __GDPR__
						"pr.checkout" : {
							"version" : { "classification": "SystemMetaData", "purpose": "PerformanceAndHealth" }
						}
					*/
					this._telemetry.sendTelemetryErrorEvent('pr.validateStateTimeout', { version: this._context.extension.packageJSON.version });
				}
				resolve();
			}, 1000 * 60 * 2);
		});

		const validatePromise = new Promise<void>(resolve => {
			this.validateStateAndResetPromise(silent, updateLayout).then(() => {
				const done = () => {
					if (timeout) {
						clearTimeout(timeout);
						timeout = undefined;
					}
					resolve();
				};
				if (!this._stateValidated) {
					this._stateValidated = true;
					commands.setContext('github:stateValidated', true).then(done);
				} else {
					done();
				}
			});
		});

		return Promise.race([validatePromise, timeoutPromise]);
	}

	private async offerIgnoreBranch(currentBranchName): Promise<boolean> {
		const ignoreBranchStateKey = 'githubPullRequest.showOfferIgnoreBranch';
		const showOffer = this._context.workspaceState.get(ignoreBranchStateKey, true);
		if (!showOffer) {
			return false;
		}
		// Only show once per day.
		const lastOfferTimeKey = 'githubPullRequest.offerIgnoreBranchTime';
		const lastOfferTime = this._context.workspaceState.get<number>(lastOfferTimeKey, 0);
		const currentTime = new Date().getTime();
		if ((currentTime - lastOfferTime) < (1000 * 60 * 60 * 24)) { // 1 day
			return false;
		}
		const { base } = await this._folderRepoManager.getPullRequestDefaults(currentBranchName);
		if (base !== currentBranchName) {
			return false;
		}
		await this._context.workspaceState.update(lastOfferTimeKey, currentTime);
		const ignore = vscode.l10n.t('Ignore Pull Request');
		const dontShow = vscode.l10n.t('Don\'t Show Again');
		const offerResult = await vscode.window.showInformationMessage(
			vscode.l10n.t(`There\'s a pull request associated with the default branch '{0}'. Do you want to ignore this Pull Request?`, currentBranchName),
			ignore,
			dontShow);
		if (offerResult === ignore) {
			Logger.appendLine(`Branch ${currentBranchName} will now be ignored in ${IGNORE_PR_BRANCHES}.`, this.id);
			const settingNamespace = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE);
			const setting = settingNamespace.get<string[]>(IGNORE_PR_BRANCHES, []);
			setting.push(currentBranchName);
			await settingNamespace.update(IGNORE_PR_BRANCHES, setting);
			return true;
		} else if (offerResult === dontShow) {
			await this._context.workspaceState.update(ignoreBranchStateKey, false);
			return false;
		}
		return false;
	}

	private async getUpstreamUrlAndName(branch: Branch): Promise<{ remoteUrl: string | undefined, upstreamBranchName: string | undefined, remoteName: string | undefined }> {
		if (branch.upstream) {
			Logger.debug(`Upstream for branch ${branch.name} is ${branch.upstream.remote}/${branch.upstream.name}`, this.id);
			return { remoteName: branch.upstream.remote, upstreamBranchName: branch.upstream.name, remoteUrl: undefined };
		} else {
			try {
				const remoteUrl = await this.repository.getConfig(`branch.${branch.name}.remote`);
				const upstreamBranch = await this.repository.getConfig(`branch.${branch.name}.merge`);
				let upstreamBranchName: string | undefined;
				if (upstreamBranch) {
					upstreamBranchName = upstreamBranch.substring('refs/heads/'.length);
				}
				Logger.debug(`Upstream for branch ${branch.name} is ${upstreamBranchName} at ${remoteUrl}`, this.id);
				return { remoteUrl: remoteUrl, upstreamBranchName, remoteName: undefined };
			} catch (e) {
				Logger.appendLine(`Failed to get upstream for branch ${branch.name} from git config.`, this.id);
				return { remoteUrl: undefined, upstreamBranchName: undefined, remoteName: undefined };
			}
		}
	}

	/**
	 * Returns the GitHub repos relevant to the current branch: the head repo
	 * (matching the branch's remote) and its parent repos (for forks, the upstream).
	 */
	private async getRelevantGitHubRepos(): Promise<GitHubRepository[]> {
		const remoteName = this._repository.state.HEAD?.remote ?? this._repository.state.HEAD?.upstream?.remote;
		if (!remoteName) {
			return [];
		}
		const headRepo = this._folderRepoManager.gitHubRepositories.find(
			repo => repo.remote.remoteName === remoteName,
		);
		if (!headRepo) {
			return [];
		}
		try {
			const metadata = await headRepo.getMetadata();
			if (!metadata?.owner) {
				return [headRepo];
			}
			const parentRepos = this._folderRepoManager.gitHubRepositories.filter(repo => {
				if (metadata.fork) {
					return repo.remote.owner === metadata.parent?.owner?.login && repo.remote.repositoryName === metadata.parent?.name;
				} else {
					return repo.remote.owner === metadata.owner?.login && repo.remote.repositoryName === metadata.name;
				}
			});
			// Include both head and parent repos, deduplicated
			const result = new Set<GitHubRepository>(parentRepos);
			result.add(headRepo);
			return [...result];
		} catch (e) {
			Logger.warn(`Failed to get metadata for relevant repos: ${formatError(e)}`, this.id);
			return [headRepo];
		}
	}

	private async getMaxPullRequestNumbers(): Promise<Map<string, number>> {
		const result = new Map<string, number>();
		const repos = await this.getRelevantGitHubRepos();
		await Promise.all(repos.map(async repo => {
			const max = await repo.getMaxPullRequest();
			if (max !== undefined) {
				result.set(`${repo.remote.owner}/${repo.remote.repositoryName}`, max);
			}
		}));
		return result;
	}

	private async hasNewPullRequests(): Promise<boolean> {
		if (!this._cachedMaxPRNumbers) {
			this._cachedMaxPRNumbers = await this.getMaxPullRequestNumbers();
			return true;
		}
		const current = await this.getMaxPullRequestNumbers();
		// If we couldn't determine max PR for any repo, assume there may be new PRs,
		// but keep the last known good cache so transient failures do not discard it.
		if (current.size === 0) {
			return true;
		}
		let result = false;
		for (const [key, value] of current) {
			const cached = this._cachedMaxPRNumbers.get(key);
			if (cached === undefined || value > cached) {
				result = true;
				break;
			}
		}
		this._cachedMaxPRNumbers = current;
		return result;
	}

	private async checkGitHubForPrBranch(branch: Branch): Promise<(PullRequestMetadata & { model: PullRequestModel }) | undefined> {
		try {
			let branchToCheck: Branch;
			if (this._repository.state.HEAD && (branch.name === this._repository.state.HEAD.name)) {
				branchToCheck = this._repository.state.HEAD;
			} else {
				branchToCheck = branch;
			}
			const { remoteUrl: url, upstreamBranchName, remoteName } = await this.getUpstreamUrlAndName(branchToCheck);
			const metadataFromGithub = await this._folderRepoManager.getMatchingPullRequestMetadataFromGitHub(branchToCheck, remoteName, url, upstreamBranchName);
			if (metadataFromGithub) {
				Logger.appendLine(`Found matching pull request metadata on GitHub for current branch ${branch.name}. Repo: ${metadataFromGithub.owner}/${metadataFromGithub.repositoryName} PR: ${metadataFromGithub.prNumber}`, this.id);
				await PullRequestGitHelper.associateBranchWithPullRequest(
					this._repository,
					metadataFromGithub.model,
					branch.name!,
				);
				return metadataFromGithub;
			}
		} catch (e) {
			Logger.warn(`Failed to check GitHub for PR branch: ${e.message}`, this.id);
			return undefined;
		}
	}

	private async resolvePullRequest(metadata: PullRequestMetadata, useCache: boolean): Promise<(PullRequestModel & IResolvedPullRequestModel) | undefined> {
		try {
			this._prNumber = metadata.prNumber;

			const { owner, repositoryName } = metadata;
			Logger.appendLine('Resolving pull request', this.id);
			let pr = await this._folderRepoManager.resolvePullRequest(owner, repositoryName, metadata.prNumber, useCache);

			if (!pr || !pr.isResolved() || !(await pr.githubRepository.hasBranch(pr.base.ref))) {
				await this.clear(true);
				this._prNumber = undefined;
				Logger.appendLine('This PR is no longer valid', this.id);
				return;
			}
			return pr;
		} catch (e) {
			Logger.appendLine(`Pull request cannot be resolved: ${e.message}`, this.id);
		}
	}

	private async validateStateAndResetPromise(silent: boolean, updateLayout: boolean): Promise<void> {
		return this.validateState(silent, updateLayout).then(() => {
			this._validateStatusInProgress = undefined;
		});
	}

	private async validateState(silent: boolean, updateLayout: boolean) {
		Logger.appendLine('Validating state...', this.id);
		const oldLastCommitSha = this._lastCommitSha;
		this._lastCommitSha = undefined;
		if (!(await this._folderRepoManager.updateRepositories(false))) {
			return;
		}

		if (!this._repository.state.HEAD) {
			await this.clear(true);
			return;
		}

		const branch = this._repository.state.HEAD;
		const ignoreBranches = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<string[]>(IGNORE_PR_BRANCHES);
		const remoteName = branch.remote ?? branch.upstream?.remote;
		if (ignoreBranches?.find(value => value === branch.name) && ((remoteName === 'origin') || !(await this._folderRepoManager.gitHubRepositories.find(repo => repo.remote.remoteName === remoteName)?.getMetadata())?.fork)) {
			Logger.appendLine(`Branch ${branch.name} is ignored in ${IGNORE_PR_BRANCHES}.`, this.id);
			await this.clear(true);
			return;
		}

		// An explicit PR checkout is still in progress, so its destination branch is not known yet.
		if (this._switchedToPullRequest && !this._switchedToPullRequestBranch && this.switchingToReviewMode) {
			this._lastCommitSha = oldLastCommitSha;
			return;
		}
		let switchedToPullRequest: PullRequestModel | undefined;
		if (this._switchedToPullRequest && this._switchedToPullRequestBranch && this._switchedToPullRequestBranch === branch.name) {
			switchedToPullRequest = this._switchedToPullRequest;
		} else {
			this._switchedToPullRequest = undefined;
			this._switchedToPullRequestBranch = undefined;
		}

		let matchingPullRequestMetadata: PullRequestMetadata | undefined;
		if (switchedToPullRequest) {
			matchingPullRequestMetadata = {
				owner: switchedToPullRequest.remote.owner,
				repositoryName: switchedToPullRequest.remote.repositoryName,
				prNumber: switchedToPullRequest.number,
			};
		} else if (branch.name) {
			const metadata = await PullRequestGitHelper.getMatchingPullRequestMetadataForBranches(this.repository, [branch.name]);
			matchingPullRequestMetadata = metadata.get(branch.name);
		}
		if (!matchingPullRequestMetadata) {
			Logger.appendLine(`No matching pull request metadata found locally for current branch ${branch.name}`, this.id);
		}

		const activePullRequest = this._folderRepoManager.activePullRequest;
		const branchChanged = this._cachedBranchName !== branch.name;
		// Verify local metadata once per branch so stale associations can self-heal.
		const shouldVerifyLocalMetadata = !switchedToPullRequest
			&& !!matchingPullRequestMetadata
			&& !!branch.name
			&& !this._staleMetadataCheckedBranches.has(branch.name);
		// If an active PR loses its local metadata, retry GitHub before clearing the view.
		const shouldRecoverMissingMetadata = !matchingPullRequestMetadata
			&& !!activePullRequest
			&& !branchChanged;

		let shouldCheckGitHub = false;
		if (!switchedToPullRequest) {
			shouldCheckGitHub = branchChanged || shouldRecoverMissingMetadata || shouldVerifyLocalMetadata;
			if (!shouldCheckGitHub) {
				shouldCheckGitHub = await this.hasNewPullRequests();
			}
		}

		if (shouldCheckGitHub) {
			const metadataFromGithub = await this.checkGitHubForPrBranch(branch);
			if (metadataFromGithub) {
				matchingPullRequestMetadata = metadataFromGithub;
			}
			if (shouldVerifyLocalMetadata && branch.name) {
				this._staleMetadataCheckedBranches.add(branch.name);
			}
		} else if (switchedToPullRequest) {
			Logger.appendLine(`Skipping GitHub check for branch ${branch.name}: using explicitly selected pull request #${switchedToPullRequest.number}`, this.id);
		} else {
			Logger.appendLine(`Skipping GitHub check for branch ${branch.name}: no new PRs since last check`, this.id);
		}
		this._cachedBranchName = branch.name;

		if (!matchingPullRequestMetadata) {
			if (shouldRecoverMissingMetadata && activePullRequest) {
				Logger.appendLine(`Keeping active pull request #${activePullRequest.number} after its branch metadata could not be refreshed`, this.id);
				this._lastCommitSha = oldLastCommitSha;
				return;
			}
			Logger.appendLine(
				`No matching pull request metadata found on GitHub for current branch ${branch.name}`, this.id
			);
			await this.clear(true);
			return;
		}
		Logger.appendLine(`Found matching pull request metadata for current branch ${branch.name}. Repo: ${matchingPullRequestMetadata.owner}/${matchingPullRequestMetadata.repositoryName} PR: ${matchingPullRequestMetadata.prNumber}`, this.id);

		// we switch to another PR, let's clean up first.
		Logger.appendLine(
			`current branch ${this._repository.state.HEAD.name} is associated with pull request #${matchingPullRequestMetadata.prNumber}`, this.id
		);
		const previousPrNumber = this._prNumber;
		// Use the cache if we just checked out the same PR as a small performance optimization.
		const justCheckedOutSamePr = this.justSwitchedToReviewMode && (previousPrNumber === matchingPullRequestMetadata.prNumber);
		let pr = await this.resolvePullRequest(matchingPullRequestMetadata, justCheckedOutSamePr);
		if (!pr) {
			Logger.appendLine(`Unable to resolve PR #${matchingPullRequestMetadata.prNumber}`, this.id);
			return;
		}
		Logger.appendLine(`Resolved PR #${matchingPullRequestMetadata.prNumber}, state is ${pr.state}`, this.id);

		// Check if the PR is open, if not, check if there's another PR from the same branch on GitHub
		if (!switchedToPullRequest && pr.state !== GithubItemStateEnum.Open) {
			const metadataFromGithub = await this.checkGitHubForPrBranch(branch);
			if (metadataFromGithub && metadataFromGithub?.prNumber !== pr.number) {
				const prFromGitHub = await this.resolvePullRequest(metadataFromGithub, false);
				if (prFromGitHub) {
					pr = prFromGitHub;
				}
			}
		}

		const hasPushedChanges = branch.commit !== oldLastCommitSha && branch.ahead === 0 && branch.behind === 0;
		if (!this.justSwitchedToReviewMode && (previousPrNumber === pr.number) && !hasPushedChanges && (this._isShowingLastReviewChanges === pr.showChangesSinceReview)) {
			// No meaningful state change; keep the previous commit SHA so polling
			// doesn't treat this as a change on the next cycle.
			this._lastCommitSha = oldLastCommitSha;
			return;
		}
		this._isShowingLastReviewChanges = pr.showChangesSinceReview;
		if (previousPrNumber !== pr.number) {
			this.clear(false);
		}

		const useReviewConfiguration = getReviewMode();

		// If this is the PR the user explicitly switched to, always use review mode regardless of state
		const isSwitchedToPullRequest = this._switchedToPullRequest?.number === pr.number;
		const wouldLeaveReviewMode = !isSwitchedToPullRequest && (
			(pr.isClosed && !useReviewConfiguration.closed) ||
			(pr.isMerged && !useReviewConfiguration.merged)
		);

		if (wouldLeaveReviewMode) {
			if (this._reviewCommentController?.hasUnsavedCommentDrafts()) {
				// Leaving review mode would dispose the comment controller and drop the drafts. Stay until
				// they are submitted or discarded; the next full validation re-checks. Don't await the warning.
				this.warnAboutUnsavedCommentDrafts(pr);
				Logger.appendLine('Keeping review mode because of unsaved comment drafts', this.id);
			} else {
				Logger.appendLine(pr.isMerged ? 'This PR is merged' : 'This PR is closed', this.id);
				await this.clear(true);
				return;
			}
		}

		const neverIgnoreDefaultBranch = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean>(NEVER_IGNORE_DEFAULT_BRANCH, false);
		if (!neverIgnoreDefaultBranch) {
			// Do not await the result of offering to ignore the branch.
			this.offerIgnoreBranch(branch.name);
		}

		const previousActive = this._folderRepoManager.activePullRequest;
		this._folderRepoManager.activePullRequest = pr;
		this._lastCommitSha = pr.head.sha;

		if (this._isFirstLoad) {
			this._isFirstLoad = false;
			this._folderRepoManager.checkBranchUpToDate(pr, true);
		}

		Logger.appendLine('Fetching pull request data', this.id);
		if (!silent) {
			onceEvent(this._reviewModel.onDidChangeLocalFileChanges)(() => {
				if (pr) {
					this._upgradePullRequestEditors(pr);
				}
			});
		}
		// Don't await. Events will be fired as part of the initialization.
		this.initializePullRequestData(pr);
		await this.changesInPrDataProvider.addPrToView(
			this._folderRepoManager,
			pr,
			this._reviewModel,
			this.justSwitchedToReviewMode,
			this._changesSinceLastReviewProgress
		);

		Logger.appendLine(`Register comments provider`, this.id);
		await this.registerCommentController();

		this._activePrViewCoordinator.setPullRequest(pr, this._folderRepoManager, this, previousActive);
		this._localToDispose.push(
			pr.onDidChangeChangesSinceReview(() => this._changesSinceLastReviewProgress.run(async () => {
				this.changesInPrDataProvider.refresh();
				await this.updateComments();
				await this.reopenNewReviewDiffs();
				PullRequestModel.openChanges(this._folderRepoManager, pr);
			}))
		);
		Logger.appendLine(`Register in memory content provider`, this.id);
		if (previousPrNumber !== pr.number) {
			await this.registerGitHubInMemContentProvider();
		}

		this.statusBarItem.text = '$(git-pull-request) ' + vscode.l10n.t('Pull Request #{0}', pr.number);
		this.statusBarItem.command = {
			command: 'pr.openDescription',
			title: vscode.l10n.t('View Pull Request Description'),
			arguments: [pr],
		};
		Logger.appendLine(`Display pull request status bar indicator.`, this.id);
		this.showStatusBarIfSelected();

		this.layout(pr, updateLayout, this.justSwitchedToReviewMode ? false : silent);
		this.justSwitchedToReviewMode = false;
	}

	private layout(pr: PullRequestModel, updateLayout: boolean, silent: boolean) {
		const isFocusMode = this._context.workspaceState.get<boolean>(FOCUS_REVIEW_MODE);
		const shouldShow = isFocusMode ? this._showPullRequest.takeShouldShow() : false;

		Logger.appendLine(`Using focus mode = ${isFocusMode}.`, this.id);
		Logger.appendLine(`State validation silent = ${silent}.`, this.id);
		Logger.appendLine(`PR show should show = ${shouldShow}.`, this.id);

		if ((!silent || shouldShow) && isFocusMode) {
			this._doFocusShow(pr, updateLayout);
		} else if (isFocusMode) {
			const showPRChangedDisposable = this._showPullRequest.onChangedShowValue(shouldShow => {
				Logger.appendLine(`PR show value changed = ${shouldShow}.`, this.id);
				if (shouldShow && this._showPullRequest.takeShouldShow()) {
					this._doFocusShow(pr, updateLayout);
				}
				showPRChangedDisposable.dispose();
			});
			this._localToDispose.push(showPRChangedDisposable);
		}
	}

	private async reopenNewReviewDiffs() {
		let hasOpenDiff = false;
		await Promise.all(vscode.window.tabGroups.all.map(tabGroup => {
			return tabGroup.tabs.map(tab => {
				if (tab.input instanceof vscode.TabInputTextDiff) {
					if ((tab.input.original.scheme === Schemes.Review)) {

						for (const localChange of this._reviewModel.localFileChanges) {
							const fileName = fromReviewUri(tab.input.original.query);

							if (localChange.fileName === fileName.path) {
								hasOpenDiff = true;
								vscode.window.tabGroups.close(tab).then(_ => localChange.openDiff(this._folderRepoManager, { preview: tab.isPreview }));
								break;
							}
						}

					}
				}
				return Promise.resolve(undefined);
			});
		}).flat());

		if (!hasOpenDiff && this._reviewModel.localFileChanges.length) {
			this._reviewModel.localFileChanges[0].openDiff(this._folderRepoManager, { preview: true });
		}
	}

	private openDiff() {
		if (this._reviewModel.localFileChanges.length) {
			let fileChangeToShow: GitFileChangeNode[] = [];
			for (const fileChange of this._reviewModel.localFileChanges) {
				if (fileChange.status === GitChangeType.MODIFY) {
					if (KnownMediaExtensions.includes(nodePath.extname(fileChange.fileName))) {
						fileChangeToShow.push(fileChange);
					} else {
						fileChangeToShow.unshift(fileChange);
						break;
					}
				}
			}
			const change = fileChangeToShow.length ? fileChangeToShow[0] : this._reviewModel.localFileChanges[0];
			change.openDiff(this._folderRepoManager);
		}
	}

	private _openFirstDiff() {
		if (this._reviewModel.localFileChanges.length) {
			this.openDiff();
		} else {
			const localFileChangesDisposable = this._reviewModel.onDidChangeLocalFileChanges(() => {
				localFileChangesDisposable.dispose();
				this.openDiff();
			});
		}
	}


	private _doFocusShow(pr: PullRequestModel, updateLayout: boolean) {
		// Respect the setting 'comments.openView' when it's 'never'.
		const shouldShowCommentsView = vscode.workspace.getConfiguration(COMMENTS).get<'never' | string>(OPEN_VIEW);
		if ((shouldShowCommentsView !== 'never') && (pr.hasComments)) {
			commands.executeCommand('workbench.action.focusCommentsPanel');
		}
		this._activePrViewCoordinator.show(pr);
		if (updateLayout) {
			const focusedMode = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<'firstDiff' | 'overview' | 'multiDiff' | false>(FOCUSED_MODE);
			if (focusedMode && pr.fileChanges.size === 0) {
				// If there are no file changes, the only useful thing to show is the overview
				return this.openDescription();
			}

			if (focusedMode === 'firstDiff') {
				return this._openFirstDiff();
			} else if (focusedMode === 'overview') {
				return this.openDescription();
			} else if (focusedMode === 'multiDiff') {
				if (pr.fileChanges.size < 400) {
					return PullRequestModel.openChanges(this._folderRepoManager, pr);
				} else {
					return this._openFirstDiff();
				}
			}
		}
	}

	private async _closeOutdatedMultiDiffEditors(pullRequest: PullRequestModel): Promise<void> {
		// Close any multidiff editors for this PR that may be outdated
		const multiDiffLabel = vscode.l10n.t('Changes in Pull Request #{0}', pullRequest.number);

		const closePromises: Promise<boolean>[] = [];
		for (const tabGroup of vscode.window.tabGroups.all) {
			for (const tab of tabGroup.tabs) {
				// Check if this is a TabInputTextMultiDiff with matching label
				if (tab.input instanceof vscode.TabInputTextMultiDiff && tab.label.startsWith(multiDiffLabel)) {
					Logger.appendLine(`Closing outdated multidiff editor for PR #${pullRequest.number}`, this.id);
					closePromises.push(Promise.resolve(vscode.window.tabGroups.close(tab)));
				}
			}
		}
		await Promise.all(closePromises);
	}

	public async _upgradePullRequestEditors(pullRequest: PullRequestModel) {
		// Close any outdated multidiff editors first
		await this._closeOutdatedMultiDiffEditors(pullRequest);

		// Go through all open editors and find pr scheme editors that belong to the active pull request.
		// Close the editors, and reopen them from the pull request.
		const reopenFilenames: Set<[PRUriParams, PRUriParams]> = new Set();
		await Promise.all(vscode.window.tabGroups.all.map(tabGroup => {
			return tabGroup.tabs.map(tab => {
				if (tab.input instanceof vscode.TabInputTextDiff) {
					if ((tab.input.original.scheme === Schemes.Pr) && (tab.input.modified.scheme === Schemes.Pr)) {
						const originalParams = fromPRUri(tab.input.original);
						const modifiedParams = fromPRUri(tab.input.modified);
						if ((originalParams?.prNumber === pullRequest.number) && (modifiedParams?.prNumber === pullRequest.number)) {
							reopenFilenames.add([originalParams, modifiedParams]);
							return vscode.window.tabGroups.close(tab);
						}
					}
				}
				return Promise.resolve(undefined);
			});
		}).flat());
		const reopenPromises: Promise<void>[] = [];
		if (reopenFilenames.size) {
			for (const localChange of this.reviewModel.localFileChanges) {
				for (const prFileChange of reopenFilenames) {
					if (Array.isArray(prFileChange)) {
						const modifiedPrChange = prFileChange[1];
						if (localChange.fileName === modifiedPrChange.fileName) {
							reopenPromises.push(localChange.openDiff(this._folderRepoManager, { preview: false }));
							reopenFilenames.delete(prFileChange);
							break;
						}
					}
				}
			}
		}
		return Promise.all(reopenPromises);
	}

	async createSuggestionFromChange(editor: vscode.TextDocument, diffLines: vscode.LineChange[]) {
		const change = this._reviewModel.localFileChanges.find(change => change.changeModel.filePath.toString() === editor.uri.toString());

		if (!change) {
			return;
		}
		const suggestions: (SuggestionInformation & { diffLine: vscode.LineChange })[] = [];
		for (const line of diffLines) {
			const content = editor.getText(new vscode.Range(line.modifiedStartLineNumber - 1, 0, line.modifiedEndLineNumber - 1, editor.lineAt(line.modifiedEndLineNumber - 1).range.end.character));
			const originalEndLineNumber = line.originalEndLineNumber < line.originalStartLineNumber ? line.originalStartLineNumber : line.originalEndLineNumber;
			suggestions.push({
				suggestionContent: content,
				originalLineLength: originalEndLineNumber - line.originalStartLineNumber + 1,
				originalStartLine: line.originalStartLineNumber,
				diffLine: line
			});
		}
		await Promise.all(suggestions.map(async (suggestion) => {
			try {
				await this._reviewCommentController?.createSuggestionsFromChanges(editor.uri, suggestion);
				await vscode.commands.executeCommand('git.revertSelectedRanges', suggestion.diffLine);
			} catch (e) {
				vscode.window.showErrorMessage(vscode.l10n.t('The change is outside the commenting range.'), { modal: true });
			}
		}));
	}

	private trimContextFromHunk(hunk: DiffHunk) {
		let oldLineNumber = hunk.oldLineNumber;
		let oldLength = hunk.oldLength;

		let i = 0;
		for (; i < hunk.diffLines.length; i++) {
			const line = hunk.diffLines[i];
			if (line.type === DiffChangeType.Control) {
				continue;
			}
			if (line.type === DiffChangeType.Context) {
				oldLineNumber++;
				oldLength--;
			} else {
				break;
			}
		}
		let j = hunk.diffLines.length - 1;
		for (; j >= 0; j--) {
			if (hunk.diffLines[j].type === DiffChangeType.Context) {
				oldLength--;
			} else {
				break;
			}
		}

		let slice = hunk.diffLines.slice(i, j + 1);

		if (slice.every(line => line.type === DiffChangeType.Add)) {
			// we have only inserted lines, so we need to include a context line so that
			// there's a line to anchor the suggestion to
			if (i > 1) {
				// include from the beginning of the hunk
				i--;
				oldLineNumber--;
				oldLength++;
			} else if (j < hunk.diffLines.length - 1) {
				// include from the end of the hunk
				j++;
				oldLength++;
			} else {
				// include entire context
				i = 1;
				j = hunk.diffLines.length - 1;
			}
			slice = hunk.diffLines.slice(i, j + 1);
		}

		hunk.diffLines = slice;
		hunk.oldLength = oldLength;
		hunk.oldLineNumber = oldLineNumber;
	}

	private convertDiffHunkToSuggestion(hunk: DiffHunk): SuggestionInformation {
		this.trimContextFromHunk(hunk);
		return {
			suggestionContent: hunk.diffLines.filter(line => (line.type === DiffChangeType.Add) || (line.type == DiffChangeType.Context)).map(line => line.text).join('\n'),
			originalLineLength: hunk.oldLength,
			originalStartLine: hunk.oldLineNumber,
		};
	}

	async createSuggestionsFromChanges(resources: vscode.Uri[]) {
		const resourceStrings = resources.map(resource => resource.toString());
		let hasError: boolean = false;
		let diffCount: number = 0;
		const convertedFiles: vscode.Uri[] = [];

		const convertOneSmallHunk = async (changeFile: Change, hunk: DiffHunk) => {
			try {
				await this._reviewCommentController?.createSuggestionsFromChanges(changeFile.uri, this.convertDiffHunkToSuggestion(hunk));
				convertedFiles.push(changeFile.uri);
			} catch (e) {
				hasError = true;
			}
		};

		const getDiffFromChange = async (changeFile: Change) => {
			if (!resourceStrings.includes(changeFile.uri.toString()) || (changeFile.status !== Status.MODIFIED)) {
				return;
			}
			return parsePatch(await this._folderRepoManager.repository.diffWithHEAD(changeFile.uri.fsPath)).map(hunk => splitIntoSmallerHunks(hunk)).flat();
		};

		const convertAllChangesInFile = async (changeFile: Change, parallel: boolean) => {
			const diff = await getDiffFromChange(changeFile);
			if (diff) {
				diffCount += diff.length;
				if (parallel) {
					await Promise.allSettled(diff.map(async hunk => {
						return convertOneSmallHunk(changeFile, hunk);
					}));
				} else {
					for (const hunk of diff) {
						await convertOneSmallHunk(changeFile, hunk);
					}
				}
			}
		};

		await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Converting changes to suggestions' }, async () => {
			// We need to create one suggestion first. This let's us ensure that only one review will be created.
			let i = 0;
			for (; (convertedFiles.length === 0) && (i < this._folderRepoManager.repository.state.workingTreeChanges.length); i++) {
				const changeFile = this._folderRepoManager.repository.state.workingTreeChanges[i];
				await convertAllChangesInFile(changeFile, false);
			}

			// If we have already created a suggestion, we can create the rest in parallel
			const promises: Promise<void>[] = [];
			for (; i < this._folderRepoManager.repository.state.workingTreeChanges.length; i++) {
				const changeFile = this._folderRepoManager.repository.state.workingTreeChanges[i];
				promises.push(convertAllChangesInFile(changeFile, true));
			}

			await Promise.all(promises);
		});
		if (!hasError) {
			const checkoutAllFilesResponse = vscode.l10n.t('Reset all changes');
			vscode.window.showInformationMessage(vscode.l10n.t('All changes have been converted to suggestions.'), { modal: true, detail: vscode.l10n.t('Do you want to reset your local changes?') }, checkoutAllFilesResponse).then((response) => {
				if (response === checkoutAllFilesResponse) {
					return Promise.all(convertedFiles.map(changeFile => this._folderRepoManager.repository.checkout(changeFile.fsPath)));
				}
			});
		} else if (convertedFiles.length) {
			vscode.window.showWarningMessage(vscode.l10n.t('Not all changes could be converted to suggestions.'), { detail: vscode.l10n.t('{0} of {1} changes converted. Some of the changes may be outside of commenting ranges.\nYour changes are still available locally.', convertedFiles.length, diffCount), modal: true });
		} else {
			vscode.window.showWarningMessage(vscode.l10n.t('No changes could be converted to suggestions.'), { detail: vscode.l10n.t('All of the changes are outside of commenting ranges.'), modal: true });
		}
	}

	public async updateComments(): Promise<void> {
		const branch = this._repository.state.HEAD;
		if (!branch?.name) {
			return;
		}

		const metadata = await PullRequestGitHelper.getMatchingPullRequestMetadataForBranches(this.repository, [branch.name]);
		const matchingPullRequestMetadata = metadata.get(branch.name);
		if (!matchingPullRequestMetadata) {
			return;
		}

		const remote = branch.upstream ? branch.upstream.remote : null;
		if (!remote) {
			return;
		}

		if (this._prNumber === undefined || !this._folderRepoManager.activePullRequest) {
			return;
		}

		const pr = await this._folderRepoManager.resolvePullRequest(
			matchingPullRequestMetadata.owner,
			matchingPullRequestMetadata.repositoryName,
			this._prNumber,
		);

		if (!pr || !pr.isResolved()) {
			Logger.warn('This PR is no longer valid', this.id);
			return;
		}

		await this._folderRepoManager.checkBranchUpToDate(pr, false);

		await this.initializePullRequestData(pr);
		await this._reviewCommentController?.update();

		return Promise.resolve(void 0);
	}

	private async getLocalChangeNodes(
		pr: PullRequestModel & IResolvedPullRequestModel,
		contentChanges: (InMemFileChange | SlimFileChange)[],
	): Promise<GitFileChangeNode[]> {
		const nodes: GitFileChangeNode[] = [];
		const mergeBase = pr.mergeBase || pr.base.sha;
		const headSha = pr.head.sha;

		for (let i = 0; i < contentChanges.length; i++) {
			const change = contentChanges[i];
			const filePath = nodePath.join(this._repository.rootUri.path, change.fileName).replace(/\\/g, '/');
			const uri = this._repository.rootUri.with({ path: filePath });

			const modifiedFileUri =
				change.status === GitChangeType.DELETE
					? toReviewUri(uri, undefined, undefined, '', false, { base: false }, this._repository.rootUri)
					: uri;

			const originalFileUri = toReviewUri(
				uri,
				change.status === GitChangeType.RENAME ? change.previousFileName : change.fileName,
				undefined,
				change.status === GitChangeType.ADD ? '' : mergeBase,
				false,
				{ base: true },
				this._repository.rootUri,
			);

			const changeModel = new GitFileChangeModel(this._folderRepoManager, pr, change, modifiedFileUri, originalFileUri, headSha, contentChanges.length < 20);
			const changedItem = new GitFileChangeNode(
				this.changesInPrDataProvider,
				this._folderRepoManager,
				pr,
				changeModel
			);
			nodes.push(changedItem);
		}

		return nodes;
	}

	private async initializePullRequestData(pr: PullRequestModel & IResolvedPullRequestModel): Promise<void> {
		try {
			const contentChanges = await pr.getFileChangesInfo(this._folderRepoManager.repository);
			this._reviewModel.localFileChanges = await this.getLocalChangeNodes(pr, contentChanges);
			await Promise.all([pr.initializeReviewThreadCacheAndReviewComments(), pr.initializePullRequestFileViewState()]);
			this._folderRepoManager.setFileViewedContext();
			const outdatedComments = pr.comments.filter(comment => comment.isOutdated || !comment.position);

			const commitsGroup = groupBy(outdatedComments, comment => comment.originalCommitId!);
			const obsoleteFileChanges: (GitFileChangeNode | RemoteFileChangeNode)[] = [];
			for (const commit in commitsGroup) {
				const commentsForCommit = commitsGroup[commit];
				const commentsForFile = groupBy(commentsForCommit, comment => comment.path!);

				for (const fileName in commentsForFile) {
					const oldComments = commentsForFile[fileName];
					const uri = vscode.Uri.file(nodePath.join(`commit~${commit.substr(0, 8)}`, fileName));
					const changeModel = new GitFileChangeModel(
						this._folderRepoManager,
						pr,
						{
							status: GitChangeType.MODIFY,
							fileName,
							blobUrl: undefined,

						}, toReviewUri(
							uri,
							fileName,
							undefined,
							oldComments[0].originalCommitId!,
							true,
							{ base: false },
							this._repository.rootUri,
						),
						toReviewUri(
							uri,
							fileName,
							undefined,
							oldComments[0].originalCommitId!,
							true,
							{ base: true },
							this._repository.rootUri,
						),
						commit);
					const obsoleteFileChange = new GitFileChangeNode(
						this.changesInPrDataProvider,
						this._folderRepoManager,
						pr,
						changeModel,
						false,
						oldComments
					);

					obsoleteFileChanges.push(obsoleteFileChange);
				}
			}
			this._reviewModel.obsoleteFileChanges = obsoleteFileChanges;

			return Promise.resolve(void 0);
		} catch (e) {
			Logger.error(`Failed to initialize PR data ${e}: ${e.message}`, this.id);
		}
	}

	private async registerGitHubInMemContentProvider() {
		try {
			this._inMemGitHubContentProvider?.dispose();
			this._inMemGitHubContentProvider = undefined;

			const pr = this._folderRepoManager.activePullRequest;
			if (!pr) {
				return;
			}
			const rawChanges = await pr.getFileChangesInfo(this._folderRepoManager.repository);
			const mergeBase = pr.mergeBase;
			if (!mergeBase) {
				return;
			}
			const changes = rawChanges.map(change => {
				if (change instanceof SlimFileChange) {
					return new RemoteFileChangeModel(this._folderRepoManager, change, pr);
				}
				return new InMemFileChangeModel(this._folderRepoManager,
					pr as (PullRequestModel & IResolvedPullRequestModel),
					change, true, mergeBase);
			});

			this._inMemGitHubContentProvider = getInMemPRFileSystemProvider()?.registerTextDocumentContentProvider(
				pr.number,
				async (uri: vscode.Uri): Promise<string | Uint8Array> => {
					const params = fromPRUri(uri);
					if (!params) {
						return '';
					}
					const fileChange = changes.find(
						contentChange => contentChange.fileName === params.fileName,
					);

					if (!fileChange) {
						Logger.error(`Cannot find content for document ${uri.toString()}`, 'PR');
						return '';
					}

					return provideDocumentContentForChangeModel(this._folderRepoManager, pr, params, fileChange);
				},
			);
		} catch (e) {
			Logger.error(`Failed to register in mem content provider: ${e}`, this.id);
		}
	}

	private async registerCommentController() {
		if (this._folderRepoManager.activePullRequest?.reviewThreadsCacheReady && this._reviewModel.hasLocalFileChanges) {
			await this.doRegisterCommentController();
		} else {
			const changedLocalFilesChangesDisposable: vscode.Disposable | undefined =
				this._reviewModel.onDidChangeLocalFileChanges(async () => {
					if (this._folderRepoManager.activePullRequest?.reviewThreadsCache && this._reviewModel.hasLocalFileChanges) {
						if (changedLocalFilesChangesDisposable) {
							changedLocalFilesChangesDisposable.dispose();
						}
						await this.doRegisterCommentController();
					}
				});
		}
	}

	private async doRegisterCommentController() {
		if (!this._reviewCommentController) {
			this._reviewCommentController = new ReviewCommentController(
				this,
				this._folderRepoManager,
				this._repository,
				this._reviewModel,
				this._gitApi,
				this._telemetry
			);

			await this._reviewCommentController.initialize();
		}
	}

	public async switch(pr: PullRequestModel): Promise<void> {
		Logger.appendLine(`Switch to Pull Request #${pr.number} - start`, this.id);
		this.statusBarItem.text = vscode.l10n.t('{0} Switching to Review Mode', '$(sync~spin)');
		this.statusBarItem.command = undefined;
		this.showStatusBarIfSelected();
		this.switchingToReviewMode = true;
		this._switchedToPullRequest = pr;
		this._switchedToPullRequestBranch = undefined;

		try {
			await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification }, async (progress) => {
				const didLocalCheckout = await this._folderRepoManager.checkoutExistingPullRequestBranch(pr, progress);

				if (!didLocalCheckout) {
					await this._folderRepoManager.fetchAndCheckout(pr, progress);
				}
			});
			const updateBaseSetting = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<PullPRBranchVariants>(PULL_PR_BRANCH_BEFORE_CHECKOUT, 'pull');
			if (updateBaseSetting === 'pullAndMergeBase' || updateBaseSetting === 'pullAndUpdateBase') {
				await this._folderRepoManager.tryMergeBaseIntoHead(pr, updateBaseSetting === 'pullAndUpdateBase');
			}

		} catch (e) {
			Logger.error(`Checkout failed #${JSON.stringify(e)}`, this.id);
			this.switchingToReviewMode = false;

			if (e.message === 'User aborted') {
				// The user cancelled the action
			} else if (e.gitErrorCode && (
				e.gitErrorCode === GitErrorCodes.LocalChangesOverwritten ||
				e.gitErrorCode === GitErrorCodes.DirtyWorkTree
			)) {
				// for known git errors, we should provide actions for users to continue.
				vscode.window.showErrorMessage(vscode.l10n.t(
					'Your local changes would be overwritten by checkout, please commit your changes or stash them before you switch branches'
				));
			} else if ((e.stderr as string)?.startsWith('fatal: couldn\'t find remote ref') && e.gitCommand === 'fetch') {
				// The pull request was checked out, but the upstream branch was deleted
				vscode.window.showInformationMessage('The remote branch for this pull request has been deleted. The file contents may not match the remote.');
			} else {
				vscode.window.showErrorMessage(`Error switching to pull request: ${formatError(e)}`);
			}
			// todo, we should try to recover, for example, git checkout succeeds but set config fails.
			if (this._folderRepoManager.activePullRequest?.number === pr.number) {
				this.setStatusForPr(this._folderRepoManager.activePullRequest);
			} else {
				this.statusBarItem.hide();
			}
			return;
		}

		try {
			this.statusBarItem.text = '$(sync~spin) ' + vscode.l10n.t('Fetching additional data: {0}', `pr/${pr.number}`);
			this.statusBarItem.command = undefined;
			this.showStatusBarIfSelected();

			await this._folderRepoManager.fulfillPullRequestMissingInfo(pr);
			this._upgradePullRequestEditors(pr);

			/* __GDPR__
				"pr.checkout" : {}
			*/
			this._telemetry.sendTelemetryEvent('pr.checkout');
			Logger.appendLine(`Switch to Pull Request #${pr.number} - done`, this.id);
		} finally {
			this.setStatusForPr(pr);
			await this._repository.status();
		}
	}

	private setStatusForPr(pr: PullRequestModel) {
		this._switchedToPullRequestBranch = this._repository.state.HEAD?.name;
		this.switchingToReviewMode = false;
		this.justSwitchedToReviewMode = true;
		this.statusBarItem.text = vscode.l10n.t('Pull Request #{0}', pr.number);
		this.statusBarItem.command = undefined;
		this.showStatusBarIfSelected();
	}

	public async createPullRequest(compareBranch?: string): Promise<void> {
		// Check if user wants to create PR in browser
		const createInBrowser = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean>(CREATE_IN_BROWSER, false);

		if (createInBrowser) {
			// Open browser to create PR instead of showing the create view
			await this.openCreatePullRequestInBrowser(compareBranch);
			return;
		}

		const postCreate = async (createdPR: PullRequestModel | undefined) => {
			if (!createdPR) {
				return;
			}

			const postCreate = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<'none' | 'openOverview' | 'checkoutDefaultBranch' | 'checkoutDefaultBranchAndShow' | 'checkoutDefaultBranchAndCopy'>(POST_CREATE, 'openOverview');
			if (postCreate === 'openOverview') {
				const descriptionNode = this.changesInPrDataProvider.getDescriptionNode(this._folderRepoManager);
				await openDescription(
					this._telemetry,
					createdPR,
					descriptionNode,
					this._folderRepoManager,
					true
				);
			} else if (postCreate.startsWith('checkoutDefaultBranch')) {
				const defaultBranch = await this._folderRepoManager.getPullRequestRepositoryDefaultBranch(createdPR);
				if (defaultBranch) {
					if (postCreate === 'checkoutDefaultBranch') {
						await this._folderRepoManager.checkoutDefaultBranch(defaultBranch, undefined);
					} if (postCreate === 'checkoutDefaultBranchAndShow') {
						await commands.executeCommand('pr:github.focus');
						await this._folderRepoManager.checkoutDefaultBranch(defaultBranch, undefined);
						await this._pullRequestsTree.expandPullRequest(createdPR);
					} else if (postCreate === 'checkoutDefaultBranchAndCopy') {
						await Promise.all([
							this._folderRepoManager.checkoutDefaultBranch(defaultBranch, undefined),
							vscode.env.clipboard.writeText(createdPR.html_url)
						]);
					}
				}
			}
			await this.updateState(false, false);
		};

		return this._createPullRequestHelper.create(this._telemetry, this._context.extensionUri, this._folderRepoManager, compareBranch, postCreate);
	}

	private async openCreatePullRequestInBrowser(compareBranch?: string): Promise<void> {
		try {
			// Without signing in, the GitHub repositories of the remotes aren't known yet.
			await this._folderRepoManager.loginAndUpdate();
			const repository = this._folderRepoManager.repository;
			let branch = compareBranch
				? await repository.getBranch(compareBranch)
				: repository.state.HEAD;

			if (!branch?.name) {
				vscode.window.showErrorMessage(vscode.l10n.t('Unable to determine the current branch.'));
				return;
			}
			const branchName = branch.name;

			// A remote of "." means the branch tracks another local branch, which isn't on GitHub.
			let upstream = branch.upstream && branch.upstream.remote !== '.' ? branch.upstream : undefined;
			if (upstream) {
				// Fetch the upstream to get an accurate ahead count.
				await repository.fetch(upstream.remote, upstream.name);
				branch = await repository.getBranch(branchName);
				upstream = branch.upstream ?? upstream;
			}

			const pullRequestDefaults = await this._folderRepoManager.getPullRequestDefaults(branch);
			const compareOrigin = await this._folderRepoManager.getOrigin(branch);
			if (upstream && compareOrigin.remote.remoteName !== upstream.remote) {
				// The upstream isn't on GitHub (ex. a GitLab remote), so the branch still needs to be published to GitHub.
				upstream = undefined;
			}
			// Like the create view, compare with the branch that the branch was created from when the `createDefaultBaseBranch` setting allows it.
			const createdFrom = await detectCreatedFromBase(this._folderRepoManager, branchName, compareOrigin.remote.owner, compareOrigin.remote.repositoryName);
			const base = createdFrom
				? { owner: createdFrom.owner, repo: createdFrom.repositoryName, branch: createdFrom.branch }
				: { owner: pullRequestDefaults.owner, repo: pullRequestDefaults.repo, branch: pullRequestDefaults.base };
			// Repositories on other servers, such as GitHub Enterprise, can have the same owner and name.
			const baseRepo = this._folderRepoManager.findRepo(repo =>
				compareIgnoreCase(repo.remote.owner, base.owner) === 0 &&
				compareIgnoreCase(repo.remote.repositoryName, base.repo) === 0 &&
				isOnSameServer(repo.remote, compareOrigin.remote)
			);
			let headOwner = compareOrigin.remote.owner;
			let headRepositoryName = compareOrigin.remote.repositoryName;
			let headBranch: string;

			if (upstream) {
				// Push the commits that GitHub doesn't have yet, or the comparison is missing them.
				let pushed = false;
				const commitCount = await getUnpushedCommitCount(this._folderRepoManager, branchName, branch, upstream);
				if (commitCount > 0) {
					const pushChoice = await promptToPushCommits(commitCount, branchName);
					if (!pushChoice) {
						return;
					}
					if (pushChoice === 'push') {
						const pushResult = await pushCommits(this._folderRepoManager, upstream.remote, branchName);
						if (!pushResult) {
							return;
						}
						if (pushResult.headRemote) {
							// The commits went to another repository than the one the branch tracks, such as a fork.
							headOwner = pushResult.headRemote.owner;
							headRepositoryName = pushResult.headRemote.repositoryName;
						}
						pushed = true;
					}
				}
				// Commits are pushed to the remote branch with the name of the local branch, which can differ from the
				// branch it tracks (ex. a branch created with `git switch -c feature origin/main` and then published).
				headBranch = upstream.name === branchName || pushed || await this.hasRemoteBranch(upstream.remote, branchName)
					? branchName
					: upstream.name;
			} else {
				// The branch is published to the repository that the remote pushes to, which can be a fork of the one it fetches from.
				const pushRemote = await this._folderRepoManager.getPushRemote(compareOrigin.remote) ?? compareOrigin.remote;
				headOwner = pushRemote.owner;
				headRepositoryName = pushRemote.repositoryName;
				if (!(await promptToPublishBranch(headOwner, headRepositoryName, branchName))) {
					return;
				}
				// Publish to the remote itself rather than one found by owner and name, which can be on another server.
				const publishedTo = await this._folderRepoManager.publishBranch(pushRemote, branchName);
				if (!publishedTo) {
					return;
				}
				headOwner = publishedTo.owner;
				headRepositoryName = publishedTo.repositoryName;
				headBranch = branchName;
			}

			const url = getCreatePullRequestInBrowserUrl(
				(baseRepo ?? compareOrigin).remote.normalizedHost,
				base,
				{ owner: headOwner, repo: headRepositoryName, branch: headBranch }
			);

			await vscode.env.openExternal(vscode.Uri.parse(url));
		} catch (error) {
			Logger.error(`Failed to open create pull request in browser: ${error}`, 'ReviewManager');
			vscode.window.showErrorMessage(vscode.l10n.t('Failed to open create pull request in browser: {0}', formatError(error)));
		}
	}

	private async hasRemoteBranch(remoteName: string, branchName: string): Promise<boolean> {
		try {
			await this._folderRepoManager.repository.getBranch(`refs/remotes/${remoteName}/${branchName}`);
			return true;
		} catch {
			return false;
		}
	}

	public async openDescription(): Promise<void> {
		const pullRequest = this._folderRepoManager.activePullRequest;
		if (!pullRequest) {
			return;
		}

		const descriptionNode = this.changesInPrDataProvider.getDescriptionNode(this._folderRepoManager);
		await openDescription(
			this._telemetry,
			pullRequest,
			descriptionNode,
			this._folderRepoManager,
			true
		);
	}

	get isCreatingPullRequest() {
		return this._createPullRequestHelper?.isCreatingPullRequest ?? false;
	}

	private async updateFocusedViewMode(): Promise<void> {
		const focusedSetting = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get(FOCUSED_MODE);
		if (focusedSetting) {
			vscode.commands.executeCommand('setContext', FOCUS_REVIEW_MODE, true);
			await this._context.workspaceState.update(FOCUS_REVIEW_MODE, true);
		} else {
			vscode.commands.executeCommand('setContext', FOCUS_REVIEW_MODE, false);
			this._context.workspaceState.update(FOCUS_REVIEW_MODE, false);
		}
	}

	async clearForAuthChange(): Promise<void> {
		this._lastCommitSha = undefined;
		this._cachedMaxPRNumbers = undefined;
		this._cachedBranchName = undefined;
		this._staleMetadataCheckedBranches.clear();
		await this.clear(true);
	}

	/**
	 * Non-modal notice that review mode was kept so unsaved file comments are not dropped.
	 * Does not await the user's choice, so validateState can finish.
	 */
	private warnAboutUnsavedCommentDrafts(pr: PullRequestModel): void {
		const exitReviewMode = vscode.l10n.t('Exit Review Mode');
		const message = pr.isMerged
			? vscode.l10n.t('This pull request has been merged. Exit review mode and discard unsaved comments?')
			: vscode.l10n.t('This pull request has been closed. Exit review mode and discard unsaved comments?');
		void vscode.window.showWarningMessage(message, exitReviewMode).then(choice => {
			if (choice !== exitReviewMode || this._prNumber !== pr.number) {
				return;
			}
			void this.clear(true);
		});
	}

	private async clear(quitReviewMode: boolean) {
		if (quitReviewMode) {
			const activePullRequest = this._folderRepoManager.activePullRequest;
			if (activePullRequest) {
				this._activePrViewCoordinator.removePullRequest(activePullRequest);
			}

			if (this.changesInPrDataProvider) {
				await this.changesInPrDataProvider.removePrFromView(this._folderRepoManager);
			}

			this._prNumber = undefined;
			this._folderRepoManager.activePullRequest = undefined;
			this._switchedToPullRequest = undefined;
			this._switchedToPullRequestBranch = undefined;

			if (this._statusBarItem) {
				this._statusBarItem.hide();
			}

			this._reviewModel.clear();

			disposeAll(this._localToDispose);
			// Ensure file explorer decorations are removed. When switching to a different PR branch,
			// comments are recalculated when getting the data and the change decoration fired then,
			// so comments only needs to be emptied in this case.
			activePullRequest?.clear();
			this._folderRepoManager.setFileViewedContext();
		}

		this._reviewCommentController?.dispose();
		this._reviewCommentController = undefined;
		this._inMemGitHubContentProvider?.dispose();
		this._inMemGitHubContentProvider = undefined;
	}

	async provideTextDocumentContent(uri: vscode.Uri): Promise<string | undefined> {
		const { path, commit, base } = fromReviewUri(uri.query);
		let changedItems = gitFileChangeNodeFilter(this._reviewModel.localFileChanges)
			.filter(change => change.fileName === path)
			.filter(
				fileChange =>
					fileChange.sha === commit ||
					`${fileChange.sha}^` === commit,
			);

		if (changedItems.length) {
			const changedItem = changedItems[0];
			const diffChangeTypeFilter = commit === changedItem.sha ? DiffChangeType.Delete : DiffChangeType.Add;
			const ret = (await changedItem.changeModel.diffHunks()).map(diffHunk =>
				diffHunk.diffLines
					.filter(diffLine => diffLine.type !== diffChangeTypeFilter)
					.map(diffLine => diffLine.text),
			);
			return ret.reduce((prev, curr) => prev.concat(...curr), []).join('\n');
		}

		changedItems = gitFileChangeNodeFilter(this._reviewModel.obsoleteFileChanges)
			.filter(change => change.fileName === path)
			.filter(
				fileChange =>
					fileChange.sha === commit ||
					`${fileChange.sha}^` === commit,
			);

		if (changedItems.length) {
			// it's from obsolete file changes, which means the content is in complete.
			const changedItem = changedItems[0];
			const diffChangeTypeFilter = commit === changedItem.sha ? DiffChangeType.Delete : DiffChangeType.Add;
			const ret: string[] = [];
			const commentGroups = groupBy(changedItem.comments, comment => String(comment.originalPosition));

			for (const comment_position in commentGroups) {
				if (!commentGroups[comment_position][0].diffHunks) {
					continue;
				}

				const lines = commentGroups[comment_position][0]
					.diffHunks!.map(diffHunk =>
						diffHunk.diffLines
							.filter(diffLine => diffLine.type !== diffChangeTypeFilter)
							.map(diffLine => diffLine.text),
					)
					.reduce((prev, curr) => prev.concat(...curr), []);
				ret.push(...lines);
			}

			return ret.join('\n');
		} else if (base && commit && this._folderRepoManager.activePullRequest) {
			// We can't get the content from git. Try to get it from github.
			const content = await this._folderRepoManager.activePullRequest.githubRepository.getFile(path, commit);
			return content.toString();
		}
	}

	override dispose() {
		super.dispose();
		this.clear(true);
	}

	static getReviewManagerForRepository(
		reviewManagers: ReviewManager[],
		githubRepository: GitHubRepository,
		repository?: Repository
	): ReviewManager | undefined {
		return reviewManagers.find(reviewManager =>
			reviewManager._folderRepoManager.gitHubRepositories.some(repo => {
				// If we don't have a Repository, then just get the first GH repo that fits
				// Otherwise, try to pick the review manager with the same repository.
				return repo.equals(githubRepository) && (!repository || (reviewManager._folderRepoManager.repository === repository));
			})
		);
	}

	static getReviewManagerForFolderManager(
		reviewManagers: ReviewManager[],
		folderManager: FolderRepositoryManager,
	): ReviewManager | undefined {
		return reviewManagers.find(reviewManager => reviewManager._folderRepoManager === folderManager);
	}
}

export class ShowPullRequest {
	private _shouldShow: boolean = false;
	private _onChangedShowValue: vscode.EventEmitter<boolean> = new vscode.EventEmitter();
	public readonly onChangedShowValue: vscode.Event<boolean> = this._onChangedShowValue.event;
	constructor() { }
	takeShouldShow(): boolean {
		const shouldShow = this._shouldShow;
		this._shouldShow = false;
		return shouldShow;
	}
	set shouldShow(shouldShow: boolean) {
		const oldShowValue = this._shouldShow;
		this._shouldShow = shouldShow;
		if (oldShowValue !== this._shouldShow) {
			this._onChangedShowValue.fire(this._shouldShow);
		}
	}
}
