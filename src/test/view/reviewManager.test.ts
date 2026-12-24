/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { SinonFakeTimers, SinonSandbox, SinonStub, createSandbox } from 'sinon';
import * as vscode from 'vscode';
import type { Branch } from '../../api/api';
import { GitApiImpl } from '../../api/api1';
import { GitHubServerType } from '../../common/authentication';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { ITelemetry } from '../../common/telemetry';
import { CredentialStore } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { PullRequestGitHelper, PullRequestMetadata } from '../../github/pullRequestGitHelper';
import { PullRequestModel } from '../../github/pullRequestModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { CreatePullRequestHelper } from '../../view/createPullRequestHelper';
import { PullRequestChangesTreeDataProvider } from '../../view/prChangesTreeDataProvider';
import { PullRequestsTreeDataProvider } from '../../view/prsTreeDataProvider';
import { ReviewManager, ShowPullRequest } from '../../view/reviewManager';
import { WebviewViewCoordinator } from '../../view/webviewViewCoordinator';
import { FOCUS_REVIEW_MODE } from '../../constants';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { RepositoryBuilder } from '../builders/rest/repoBuilder';
import { MockPrsTreeModel } from '../mocks/mockPRsTreeModel';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';
import { MockThemeWatcher } from '../mocks/mockThemeWatcher';
import { PrsTreeModel } from '../../view/prsTreeModel';

describe('ReviewManager polling', function () {
	const POLL_MIN_INTERVAL_MS = 1000 * 60 * 5;
	const POLL_MAX_INTERVAL_MS = 1000 * 60 * 30;
	const POLL_BACKOFF_MULTIPLIER = 2;
	const MAX_FOCUS_JITTER_MS = 60_000;

	let sinon: SinonSandbox;
	let clock: SinonFakeTimers;
	let repository: MockRepository;
	let telemetry: ITelemetry;
	let context: MockExtensionContext;
	let reposManager: RepositoriesManager;
	let gitApi: GitApiImpl;
	let manager: FolderRepositoryManager;
	let reviewManager: ReviewManager;
	let showPullRequest: ShowPullRequest;
	let onDidChangeWindowStateCallback: ((state: vscode.WindowState) => unknown) | undefined;
	let isWindowFocused: boolean;

	beforeEach(function () {
		sinon = createSandbox();
		clock = sinon.useFakeTimers();
		MockCommandRegistry.install(sinon);

		isWindowFocused = true;
		sinon.stub(vscode.window, 'state').get(() => ({ focused: isWindowFocused } as vscode.WindowState));
		sinon.stub(vscode.window, 'onDidChangeWindowState').callsFake(listener => {
			onDidChangeWindowStateCallback = listener;
			return new vscode.Disposable(() => { });
		});

		telemetry = new MockTelemetry();
		context = new MockExtensionContext();
		repository = new MockRepository();
		repository.addRemote('origin', 'git@github.com:aaa/bbb');

		const credentialStore = new CredentialStore(telemetry, context);
		reposManager = new RepositoriesManager(credentialStore, telemetry);
		gitApi = new GitApiImpl(reposManager);

		const mockPrsTreeModel = new MockPrsTreeModel() as unknown as PrsTreeModel;
		const prsTreeProvider = new PullRequestsTreeDataProvider(mockPrsTreeModel, telemetry, context, reposManager);
		const activePrViewCoordinator = new WebviewViewCoordinator(context);
		const createPrHelper = new CreatePullRequestHelper();
		const themeWatcher = new MockThemeWatcher();

		manager = new FolderRepositoryManager(0, context, repository, telemetry, gitApi, credentialStore, createPrHelper, themeWatcher);
		reposManager.insertFolderManager(manager);

		const changesTreeProvider = new PullRequestChangesTreeDataProvider(gitApi, reposManager);
		showPullRequest = new ShowPullRequest();
		reviewManager = new ReviewManager(
			0,
			context,
			repository,
			manager,
			telemetry,
			changesTreeProvider,
			prsTreeProvider,
			showPullRequest,
			activePrViewCoordinator,
			createPrHelper,
			gitApi,
		);
	});

	afterEach(function () {
		reviewManager.dispose();
		sinon.restore();
		clock.restore();
	});

	async function flushMicrotasks() {
		await Promise.resolve();
		await Promise.resolve();
	}

	async function assertNextPollIn(updateState: SinonStub, delay: number) {
		const previousCalls = updateState.callCount;
		clock.tick(delay - 1);
		await flushMicrotasks();
		assert.strictEqual(updateState.callCount, previousCalls, `unexpected poll before ${delay}ms`);
		clock.tick(1);
		await flushMicrotasks();
		assert.strictEqual(updateState.callCount, previousCalls + 1, `expected one poll at ${delay}ms`);
	}

	it('backs off polling interval when no change is detected', async function () {
		const updateState = sinon.stub(reviewManager, 'updateState').resolves();

		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS);
		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER);
	});

	it('clears account-specific review state on auth change', async function () {
		const internal = reviewManager as unknown as {
			_lastCommitSha?: string;
			_cachedMaxPRNumbers?: Map<string, number>;
			_cachedBranchName?: string;
			_staleMetadataCheckedBranches: Set<string>;
			clear(quitReviewMode: boolean): Promise<void>;
		};
		internal._lastCommitSha = 'commit';
		internal._cachedMaxPRNumbers = new Map([['owner/repo', 1]]);
		internal._cachedBranchName = 'branch';
		internal._staleMetadataCheckedBranches.add('branch');
		const clear = sinon.stub(internal, 'clear').resolves();

		await reviewManager.clearForAuthChange();

		assert.strictEqual(internal._lastCommitSha, undefined);
		assert.strictEqual(internal._cachedMaxPRNumbers, undefined);
		assert.strictEqual(internal._cachedBranchName, undefined);
		assert.strictEqual(internal._staleMetadataCheckedBranches.size, 0);
		assert.strictEqual(clear.calledOnceWithExactly(true), true);
	});

	it('resets polling interval to minimum when a change is detected', async function () {
		// doPoll detects a change by comparing ReviewManager's internal _prNumber /
		// _lastCommitSha before and after updateState, so the stub must mutate one of
		// those to emulate an observable change.
		const internal = reviewManager as unknown as { _prNumber?: number };
		let pollCount = 0;
		const updateState = sinon.stub(reviewManager, 'updateState').callsFake(async () => {
			pollCount++;
			if (pollCount === 2) {
				internal._prNumber = (internal._prNumber ?? 0) + 1;
			}
		});

		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS);
		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER);
		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS);
	});

	it('applies normal backoff on focus-triggered refresh when no change is detected', async function () {
		const updateState = sinon.stub(reviewManager, 'updateState').resolves();

		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS);

		isWindowFocused = false;
		clock.tick(POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER);
		await flushMicrotasks();
		assert.ok(updateState.calledOnce, 'polling should pause while unfocused');

		isWindowFocused = true;
		onDidChangeWindowStateCallback!(vscode.window.state);
		clock.tick(MAX_FOCUS_JITTER_MS);
		await flushMicrotasks();
		assert.ok(updateState.calledTwice, 'focus should trigger a refresh');

		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER ** 2);
	});

	it('window focus triggers a one-off poll when there is no scheduled poll', async function () {
		assert.ok(onDidChangeWindowStateCallback, 'window state listener should be registered');
		const updateState = sinon.stub(reviewManager, 'updateState').resolves();

		isWindowFocused = false;
		clock.tick(POLL_MIN_INTERVAL_MS);
		await flushMicrotasks();
		assert.ok(updateState.notCalled, 'should not poll while unfocused');

		isWindowFocused = true;
		onDidChangeWindowStateCallback(vscode.window.state);
		onDidChangeWindowStateCallback(vscode.window.state);
		clock.tick(MAX_FOCUS_JITTER_MS);
		await flushMicrotasks();
		assert.ok(updateState.calledOnce, 'repeated focus events should trigger only one poll');
	});

	it('polling refreshes state when active PR exists and new PR activity is detected', async function () {
		// Stub the getter rather than assigning through the setter, which has side effects.
		sinon.stub(manager, 'activePullRequest').get(() => ({ number: 123 } as unknown as PullRequestModel));
		const updateStateStub = sinon.stub(reviewManager, 'updateState').resolves();
		sinon.stub(reviewManager as unknown as { hasNewPullRequests: () => Promise<boolean> }, 'hasNewPullRequests').resolves(true);

		clock.tick(POLL_MIN_INTERVAL_MS);
		await flushMicrotasks();

		assert.strictEqual(updateStateStub.called, true, 'poll should refresh state when active PR may be stale');
	});

	it('checks fork trust when reopening a closed pull request branch outside review mode', async function () {
		const url = 'https://github.com/octocat/reponame';
		const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
		const github = new MockGitHubRepository(remote, manager.credentialStore, new MockTelemetry(), sinon);
		const item = new PullRequestBuilder().state('closed')
			.head(h => h.repo((r: RepositoryBuilder) => r.clone_url('https://github.com/fork/reponame'))).build();
		const pr = new PullRequestModel(manager.credentialStore, telemetry, github, remote, convertRESTPullRequestToRawPullRequest(item, github));
		await repository.createBranch('feature', true);
		await PullRequestGitHelper.associateBranchWithPullRequest(repository, pr, 'feature');
		const config = { ...vscode.workspace.getConfiguration('githubPullRequests') };
		const disabled = { closed: false, merged: false };
		sinon.stub(config, 'get').callThrough().withArgs('useReviewMode', disabled).returns(disabled);
		sinon.stub(vscode.workspace, 'getConfiguration').callThrough().withArgs('githubPullRequests').returns(config);
		sinon.stub(manager, 'updateRepositories').resolves(true);
		sinon.stub(manager, 'getMatchingPullRequestMetadataFromGitHub').resolves(null);
		sinon.stub(manager, 'resolvePullRequest').resolves(pr);
		sinon.stub(github, 'hasBranch').resolves('main');
		sinon.stub(vscode.commands, 'executeCommand').resolves();
		sinon.stub(vscode.workspace, 'isResourceTrusted').resolves(false);
		sinon.stub(vscode.workspace, 'requestResourceTrust').resolves(true);
		const warning = sinon.stub(vscode.window, 'showWarningMessage').resolvesArg(3);
		try {
			await reviewManager.updateState(true);
			assert.strictEqual(manager.activePullRequest, undefined);
			assert.ok(warning.calledOnce);
			assert.ok(warning.firstCall.args[0].includes('github.com/fork/reponame'));
		} finally {
			manager.dispose();
			pr.dispose();
			github.dispose();
		}
	});

	it('watches fork trust immediately after checkout while switch is still finishing', async function () {
		const url = 'https://github.com/octocat/reponame';
		const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
		const github = new MockGitHubRepository(remote, manager.credentialStore, new MockTelemetry(), sinon);
		const item = new PullRequestBuilder().number(42)
			.head(h => h.repo((r: RepositoryBuilder) => r.clone_url('https://github.com/fork/reponame'))).build();
		const pr = new PullRequestModel(manager.credentialStore, telemetry, github, remote, convertRESTPullRequestToRawPullRequest(item, github));
		const changes = new vscode.EventEmitter<void>();
		sinon.stub(vscode.workspace, 'onDidChangeWorkspaceTrustedFolders').value(changes.event);
		const trusted = sinon.stub(vscode.workspace, 'isResourceTrusted').resolves(true);
		const warning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
		const cancellation = new vscode.CancellationTokenSource();
		sinon.stub(vscode.window, 'withProgress').callsFake((_options, task) =>
			task({ report: () => undefined }, cancellation.token));
		await repository.createBranch('main', true);
		sinon.stub(repository, 'status').resolves();
		sinon.stub(manager, 'fetchAndCheckout').callsFake(async () => {
			await repository.createBranch('pr/fork/42', true);
		});
		let switchedToMain!: () => void;
		const recovered = new Promise<void>(resolve => switchedToMain = resolve);
		const checkout = repository.checkout.bind(repository);
		sinon.stub(repository, 'checkout').callsFake(async branch => {
			await checkout(branch);
			if (branch === 'main') {
				switchedToMain();
			}
		});
		let recoveredDuringSwitch = false;
		sinon.stub(manager, 'fulfillPullRequestMissingInfo').callsFake(async () => {
			trusted.resolves(false);
			changes.fire();
			await recovered;
			recoveredDuringSwitch = warning.calledOnce && repository.state.HEAD?.name === 'main';
		});
		try {
			await reviewManager.switch(pr);
			assert.strictEqual(recoveredDuringSwitch, true);
			assert.strictEqual(reviewManager.switchingToReviewMode, false);
			assert.strictEqual(repository.state.HEAD?.name, 'main');
		} finally {
			cancellation.dispose();
			changes.dispose();
			manager.dispose();
			pr.dispose();
			github.dispose();
		}
	});

	it('uses the explicitly checked out pull request for the checked out branch', async function () {
		await repository.createBranch('feature', true, 'head-sha');
		sinon.stub(manager, 'updateRepositories').resolves(true);
		const localMetadata = sinon.stub(repository, 'getConfigs').resolves([
			{ key: 'branch.feature.github-pr-owner-number', value: 'owner#repo#7492' },
		]);
		const requestedPullRequest = {
			number: 7231,
			remote: {
				owner: 'owner',
				repositoryName: 'repo',
			},
		} as PullRequestModel;
		const internal = reviewManager as unknown as {
			_switchedToPullRequest?: PullRequestModel;
			_switchedToPullRequestBranch?: string;
			validateState(silent: boolean, updateLayout: boolean): Promise<void>;
			resolvePullRequest(metadata: PullRequestMetadata, useCache: boolean): Promise<undefined>;
			checkGitHubForPrBranch(branch: Branch): Promise<unknown>;
		};
		internal._switchedToPullRequest = requestedPullRequest;
		internal._switchedToPullRequestBranch = 'feature';
		const resolvePullRequest = sinon.stub(internal, 'resolvePullRequest').resolves(undefined);
		const checkGitHubForPrBranch = sinon.stub(internal, 'checkGitHubForPrBranch').resolves(undefined);

		await internal.validateState(true, false);

		assert.strictEqual(localMetadata.called, false);
		assert.deepStrictEqual(resolvePullRequest.firstCall.args[0], {
			owner: 'owner',
			repositoryName: 'repo',
			prNumber: 7231,
		});
		assert.strictEqual(checkGitHubForPrBranch.called, false);
	});

	it('keeps an explicit pull request selected when validation overlaps its checkout', async function () {
		await repository.createBranch('feature', true, 'head-sha');
		let resolveUpdateRepositories!: (updated: boolean) => void;
		sinon.stub(manager, 'updateRepositories').returns(new Promise<boolean>(resolve => {
			resolveUpdateRepositories = resolve;
		}));
		const localMetadata = sinon.spy(repository, 'getConfigs');
		const requestedPullRequest = {
			number: 7231,
			remote: {
				owner: 'owner',
				repositoryName: 'repo',
			},
		} as PullRequestModel;
		const internal = reviewManager as unknown as {
			_switchedToPullRequest?: PullRequestModel;
			_switchedToPullRequestBranch?: string;
			validateState(silent: boolean, updateLayout: boolean): Promise<void>;
		};

		const validation = internal.validateState(true, false);
		await flushMicrotasks();
		reviewManager.switchingToReviewMode = true;
		internal._switchedToPullRequest = requestedPullRequest;
		internal._switchedToPullRequestBranch = undefined;
		resolveUpdateRepositories(true);
		await validation;

		assert.strictEqual(internal._switchedToPullRequest, requestedPullRequest);
		assert.strictEqual(internal._switchedToPullRequestBranch, undefined);
		assert.strictEqual(localMetadata.called, false);
	});

	it('rechecks GitHub when active pull request metadata was not persisted', async function () {
		await repository.createBranch('feature', true, 'head-sha');
		sinon.stub(manager, 'updateRepositories').resolves(true);
		sinon.stub(manager, 'activePullRequest').get(() => ({ number: 7231 } as PullRequestModel));
		const internal = reviewManager as unknown as {
			_cachedBranchName?: string;
			validateState(silent: boolean, updateLayout: boolean): Promise<void>;
			hasNewPullRequests(): Promise<boolean>;
			checkGitHubForPrBranch(branch: Branch): Promise<unknown>;
			resolvePullRequest(metadata: PullRequestMetadata, useCache: boolean): Promise<undefined>;
			clear(quitReviewMode: boolean): Promise<void>;
		};
		internal._cachedBranchName = 'feature';
		sinon.stub(internal, 'hasNewPullRequests').resolves(false);
		const pullRequestModel = {} as PullRequestModel;
		const checkGitHubForPrBranch = sinon.stub(internal, 'checkGitHubForPrBranch').resolves({
			owner: 'owner',
			repositoryName: 'repo',
			prNumber: 7231,
			model: pullRequestModel,
		});
		const resolvePullRequest = sinon.stub(internal, 'resolvePullRequest').resolves(undefined);
		const clear = sinon.stub(internal, 'clear').resolves();

		await internal.validateState(true, false);

		assert.strictEqual(checkGitHubForPrBranch.calledOnce, true);
		assert.deepStrictEqual(resolvePullRequest.firstCall.args[0], {
			owner: 'owner',
			repositoryName: 'repo',
			prNumber: 7231,
			model: pullRequestModel,
		});
		assert.strictEqual(clear.called, false);
	});

	it('keeps the active pull request when its metadata recheck fails', async function () {
		await repository.createBranch('feature', true, 'head-sha');
		sinon.stub(manager, 'updateRepositories').resolves(true);
		sinon.stub(manager, 'activePullRequest').get(() => ({ number: 7231 } as PullRequestModel));
		const internal = reviewManager as unknown as {
			_cachedBranchName?: string;
			validateState(silent: boolean, updateLayout: boolean): Promise<void>;
			hasNewPullRequests(): Promise<boolean>;
			checkGitHubForPrBranch(branch: Branch): Promise<unknown>;
			clear(quitReviewMode: boolean): Promise<void>;
		};
		internal._cachedBranchName = 'feature';
		sinon.stub(internal, 'hasNewPullRequests').resolves(false);
		const checkGitHubForPrBranch = sinon.stub(internal, 'checkGitHubForPrBranch').resolves(undefined);
		const clear = sinon.stub(internal, 'clear').resolves();

		await internal.validateState(true, false);

		assert.strictEqual(checkGitHubForPrBranch.calledOnce, true);
		assert.strictEqual(clear.called, false);
	});

	describe('checking GitHub for a branch tracking another branch', function () {
		let githubRepository: MockGitHubRepository;
		let closedPullRequest: PullRequestModel;
		let openPullRequest: PullRequestModel;
		let getPullRequestForBranch: SinonStub;

		beforeEach(async function () {
			sinon.stub(reviewManager, 'updateState').resolves();
			const url = 'https://github.com/octocat/reponame';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			githubRepository = new MockGitHubRepository(remote, manager.credentialStore, new MockTelemetry(), sinon);
			manager['_githubRepositories'] = [githubRepository];
			const createPullRequest = (number: number, state: 'open' | 'closed') => new PullRequestModel(
				manager.credentialStore,
				telemetry,
				githubRepository,
				remote,
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(number).state(state).head(head => head.ref('dev')).build(), githubRepository),
			);
			closedPullRequest = createPullRequest(1, 'closed');
			openPullRequest = createPullRequest(2, 'open');
			getPullRequestForBranch = sinon.stub(githubRepository, 'getPullRequestForBranch').resolves(closedPullRequest);
			// Like `git checkout -b my-feature origin/dev` or `git worktree add -b my-feature <path> origin/dev`, opened in VS Code
			await repository.createBranch('my-feature', true);
			await repository.setBranchUpstream('my-feature', 'refs/remotes/origin/dev');
		});

		afterEach(function () {
			closedPullRequest.dispose();
			openPullRequest.dispose();
			githubRepository.dispose();
		});

		it('does not associate a worktree branch with a pull request for the branch it tracks', async function () {
			repository.setWorktrees([
				{ name: 'root', path: '/root', ref: 'refs/heads/main', main: true, detached: false },
				{ name: 'my-feature', path: '/root.worktrees/my-feature', ref: 'refs/heads/my-feature', main: false, detached: false },
			]);

			assert.strictEqual(await reviewManager['checkGitHubForPrBranch'](await repository.getBranch('my-feature')), undefined);
			assert.strictEqual(getPullRequestForBranch.called, false);
			assert.deepStrictEqual(await repository.getConfigs(), []);
		});

		it('does not associate a branch with a closed pull request for the branch it tracks', async function () {
			assert.strictEqual(await reviewManager['checkGitHubForPrBranch'](await repository.getBranch('my-feature')), undefined);
			assert.ok(getPullRequestForBranch.calledOnceWithExactly('dev', 'octocat'));
			assert.deepStrictEqual(await repository.getConfigs(), []);
		});

		it('associates a branch with an open pull request for the branch it tracks', async function () {
			getPullRequestForBranch.resolves(openPullRequest);

			const metadata = await reviewManager['checkGitHubForPrBranch'](await repository.getBranch('my-feature'));

			assert.strictEqual(metadata?.model, openPullRequest);
			assert.deepStrictEqual(await repository.getConfigs(), [
				{ key: 'branch.my-feature.github-pr-owner-number', value: 'octocat#reponame#2' },
			]);
		});

		it('finds a closed pull request for a branch checked out for a pull request', async function () {
			// Like fork pull requests checked out as `pr/<author>/<number>`
			await PullRequestGitHelper.associateBranchWithPullRequest(repository, closedPullRequest, 'my-feature');

			const metadata = await reviewManager['checkGitHubForPrBranch'](await repository.getBranch('my-feature'));

			assert.strictEqual(metadata?.model, closedPullRequest);
			assert.ok(getPullRequestForBranch.calledOnceWithExactly('dev', 'octocat'));
		});

		it('does not look up a pull request when the tracked branch was deleted', async function () {
			// After `git fetch --prune`, the branch has no upstream but its config still has the name of the remote
			await repository.createBranch('deleted-upstream', true);
			await repository.setConfig('branch.deleted-upstream.remote', 'origin');
			await repository.setConfig('branch.deleted-upstream.merge', 'refs/heads/deleted-upstream');
			await PullRequestGitHelper.associateBranchWithPullRequest(repository, openPullRequest, 'deleted-upstream');
			const configs = await repository.getConfigs();
			const createGitHubRepository = sinon.stub(manager, 'createGitHubRepository').resolves(githubRepository);

			await reviewManager['checkGitHubForPrBranch'](await repository.getBranch('deleted-upstream'));

			assert.strictEqual(createGitHubRepository.called, false);
			assert.strictEqual(getPullRequestForBranch.called, false);
			assert.deepStrictEqual(await repository.getConfigs(), configs);
		});
	});

	it('caps backoff at the maximum interval', async function () {
		const updateState = sinon.stub(reviewManager, 'updateState').resolves();

		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS);
		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS * 2);
		await assertNextPollIn(updateState, POLL_MIN_INTERVAL_MS * 4);
		await assertNextPollIn(updateState, POLL_MAX_INTERVAL_MS);
	});

	it('shows a deferred pull request reveal only once', async function () {
		await context.workspaceState.update(FOCUS_REVIEW_MODE, true);
		const pullRequest = {} as PullRequestModel;
		const reviewManagerLayout = reviewManager as unknown as {
			layout(pr: PullRequestModel, updateLayout: boolean, silent: boolean): void;
			_doFocusShow(pr: PullRequestModel, updateLayout: boolean): void;
		};
		const focusShow = sinon.stub(reviewManagerLayout, '_doFocusShow');

		reviewManagerLayout.layout(pullRequest, true, true);
		showPullRequest.shouldShow = true;

		assert.strictEqual(focusShow.callCount, 1);
		assert.deepStrictEqual(focusShow.firstCall.args, [pullRequest, true]);

		reviewManagerLayout.layout(pullRequest, true, true);

		assert.strictEqual(focusShow.callCount, 1);
	});
});
