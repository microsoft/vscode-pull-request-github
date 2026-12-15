/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { SinonFakeTimers, SinonSandbox, SinonStub, createSandbox } from 'sinon';
import * as vscode from 'vscode';
import type { Branch } from '../../api/api';
import { GitApiImpl, RefType } from '../../api/api1';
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
	let setTimeoutSpy: sinon.SinonSpy;

	beforeEach(function () {
		sinon = createSandbox();
		clock = sinon.useFakeTimers();
		MockCommandRegistry.install(sinon);
		setTimeoutSpy = sinon.spy(global, 'setTimeout');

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

	function latestScheduledDelay(): number {
		const delays = setTimeoutSpy.getCalls()
			.map(call => call.args[1])
			.filter((delay): delay is number => typeof delay === 'number');
		assert.ok(delays.length > 0, 'expected at least one scheduled timer');
		return delays[delays.length - 1];
	}

	it('backs off polling interval when no change is detected', async function () {
		sinon.stub(reviewManager, 'updateState').resolves();

		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS);
		clock.tick(POLL_MIN_INTERVAL_MS);
		await flushMicrotasks();

		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER);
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
		sinon.stub(reviewManager, 'updateState').callsFake(async () => {
			pollCount++;
			if (pollCount === 2) {
				internal._prNumber = (internal._prNumber ?? 0) + 1;
			}
		});

		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS);
		clock.tick(POLL_MIN_INTERVAL_MS);
		await flushMicrotasks();
		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER);

		clock.tick(POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER);
		await flushMicrotasks();
		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS);
	});

	it('applies normal backoff on focus-triggered refresh when no change is detected', async function () {
		const MAX_FOCUS_JITTER_MS = 60_000;
		sinon.stub(reviewManager, 'updateState').resolves();

		clock.tick(POLL_MIN_INTERVAL_MS);
		await flushMicrotasks();
		assert.strictEqual(latestScheduledDelay(), Math.min(POLL_MAX_INTERVAL_MS, POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER));

		isWindowFocused = false;
		const callsBeforeSkip = setTimeoutSpy.callCount;
		clock.tick(POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER);
		await flushMicrotasks();
		assert.strictEqual(setTimeoutSpy.callCount, callsBeforeSkip, 'no timer should be scheduled while unfocused after skip');

		isWindowFocused = true;
		onDidChangeWindowStateCallback!({ focused: true } as vscode.WindowState);
		await flushMicrotasks();

		// Focus schedules a jittered poll; advance past the max jitter to run it.
		clock.tick(MAX_FOCUS_JITTER_MS);
		await flushMicrotasks();

		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS * POLL_BACKOFF_MULTIPLIER * POLL_BACKOFF_MULTIPLIER);
	});

	it('window focus triggers a one-off poll when there is no scheduled poll', async function () {
		assert.ok(onDidChangeWindowStateCallback, 'window state listener should be registered');

		sinon.stub(reviewManager, 'updateState').resolves();

		isWindowFocused = false;
		const callsBeforeSkip = setTimeoutSpy.callCount;
		clock.tick(POLL_MIN_INTERVAL_MS);
		await flushMicrotasks();
		assert.strictEqual(setTimeoutSpy.callCount, callsBeforeSkip, 'timer should not be rescheduled while unfocused');

		onDidChangeWindowStateCallback!({ focused: true } as vscode.WindowState);
		await flushMicrotasks();

		assert.ok(setTimeoutSpy.callCount > callsBeforeSkip, 'focus should cause one-off refresh and schedule next poll');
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
	});

	describe('creating a pull request in the browser', function () {
		let githubRepositories: MockGitHubRepository[];
		let openExternal: SinonStub;
		let showErrorMessage: SinonStub;
		let showInformationMessage: SinonStub;
		let loginAndUpdate: SinonStub;
		let publishBranch: SinonStub;
		let settings: { [key: string]: unknown };

		beforeEach(function () {
			githubRepositories = [];
			settings = { createInBrowser: true };
			const configuration = vscode.workspace.getConfiguration('githubPullRequests');
			sinon.stub(vscode.workspace, 'getConfiguration').callThrough().withArgs('githubPullRequests').returns({
				...configuration,
				get: <T>(key: string, defaultValue?: T) => key in settings ? settings[key] as T : configuration.get(key, defaultValue),
			} as vscode.WorkspaceConfiguration);
			openExternal = sinon.stub(vscode.env, 'openExternal').resolves(true);
			showErrorMessage = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
			showInformationMessage = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
			loginAndUpdate = sinon.stub(manager, 'loginAndUpdate').resolves();
			publishBranch = sinon.stub(manager, 'publishBranch').callsFake(async remote => remote as GitHubRemote);
		});

		afterEach(function () {
			githubRepositories.forEach(repo => repo.dispose());
		});

		async function createInBrowser(
			remotes: { [name: string]: string | { url: string; pushUrl?: string; serverType?: GitHubServerType; notGitHub?: boolean } },
			defaults: { owner: string; repo: string; base: string },
			branch: string,
			upstream: string | undefined,
			options: { ahead?: number; publishedAsBranchName?: boolean; signedOut?: boolean } = {},
		) {
			const commit = '1111111111111111111111111111111111111111';
			await repository.removeRemote('origin');
			githubRepositories = [];
			for (const [name, value] of Object.entries(remotes)) {
				const { url, pushUrl, serverType, notGitHub } = typeof value === 'string' ? { url: value } : value;
				await repository.addRemote(name, url, pushUrl);
				if (notGitHub) {
					continue;
				}
				const remote = new GitHubRemote(name, url, new Protocol(url), serverType ?? GitHubServerType.GitHubDotCom);
				githubRepositories.push(new MockGitHubRepository(remote, manager.credentialStore, new MockTelemetry(), sinon));
			}
			if (options.signedOut) {
				// The repositories are only known after signing in.
				manager['_githubRepositories'] = [];
				loginAndUpdate.callsFake(async () => { manager['_githubRepositories'] = githubRepositories; });
			} else {
				manager['_githubRepositories'] = githubRepositories;
			}
			sinon.stub(manager, 'getPullRequestDefaults').resolves(defaults);
			await repository.createBranch(branch, true, commit);
			if (upstream) {
				await repository.setBranchUpstream(branch, upstream);
				Object.assign(await repository.getBranch(branch), { ahead: options.ahead ?? 0 });
				const [, remoteName, upstreamName] = /^refs\/remotes\/([^\/]+)\/(.+)$/.exec(upstream)!;
				repository.expectFetch(remoteName, upstreamName);
				if (upstreamName !== branch) {
					repository.expectFetch(remoteName, branch);
				}
				if (options.publishedAsBranchName) {
					await repository.createBranch(`refs/remotes/${remoteName}/${branch}`, false, commit);
				}
			}

			await reviewManager.createPullRequest();

			return {
				opened: openExternal.args.map(args => (args[0] as vscode.Uri).toString(true)),
				errors: showErrorMessage.args.map(args => args[0]),
				published: publishBranch.args.map(([remote, name]) => `${(remote as GitHubRemote).remoteName}:${name}`),
			};
		}

		it('compares a branch of the same repository', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
			), {
				opened: ['https://github.com/octocat/reponame/compare/main...feature'],
				errors: [],
				published: [],
			});
		});

		it('qualifies a fork branch with its owner', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ upstream: 'https://github.com/upstream/project', origin: 'https://github.com/me/project' },
				{ owner: 'upstream', repo: 'project', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
			), {
				opened: ['https://github.com/upstream/project/compare/main...me:feature'],
				errors: [],
				published: [],
			});
		});

		it('qualifies a branch of a renamed fork with its owner and repository', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ upstream: 'https://github.com/upstream/project', origin: 'https://github.com/me/project-fork' },
				{ owner: 'upstream', repo: 'project', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
			), {
				opened: ['https://github.com/upstream/project/compare/main...me:project-fork:feature'],
				errors: [],
				published: [],
			});
		});

		it('compares the remote branch that the local branch tracks', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'release/1.0' },
				'local-feature',
				'refs/remotes/origin/user/feature',
			), {
				opened: ['https://github.com/octocat/reponame/compare/release/1.0...user/feature'],
				errors: [],
				published: [],
			});
		});

		it('compares the branch published with the same name when the branch tracks another branch', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				'refs/remotes/origin/main',
				{ publishedAsBranchName: true },
			), {
				opened: ['https://github.com/octocat/reponame/compare/main...feature'],
				errors: [],
				published: [],
			});
		});

		it('compares with the branch that the branch was created from', async function () {
			sinon.stub(repository, 'getBranchBase').resolves({ name: 'develop', remote: 'origin', type: RefType.Head });
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
			), {
				opened: ['https://github.com/octocat/reponame/compare/develop...feature'],
				errors: [],
				published: [],
			});
		});

		it('compares with the default branch when the setting asks for the repository default', async function () {
			settings['createDefaultBaseBranch'] = 'repositoryDefault';
			sinon.stub(repository, 'getBranchBase').resolves({ name: 'develop', remote: 'origin', type: RefType.Head });
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
			), {
				opened: ['https://github.com/octocat/reponame/compare/main...feature'],
				errors: [],
				published: [],
			});
		});

		it('compares on the server of the branch when another server has a repository with the same name', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ github: 'https://github.com/octocat/project', origin: { url: 'https://ghe.example.com/octocat/project', serverType: GitHubServerType.Enterprise } },
				{ owner: 'octocat', repo: 'project', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
			), {
				opened: ['https://ghe.example.com/octocat/project/compare/main...feature'],
				errors: [],
				published: [],
			});
		});

		it('signs in before looking up the repositories', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
				{ signedOut: true },
			), {
				opened: ['https://github.com/octocat/reponame/compare/main...feature'],
				errors: [],
				published: [],
			});
		});

		it('publishes a branch that has no remote branch before comparing it', async function () {
			showInformationMessage.resolves('Publish Branch' as never);
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				undefined,
			), {
				opened: ['https://github.com/octocat/reponame/compare/main...feature'],
				errors: [],
				published: ['origin:feature'],
			});
		});

		it('publishes a branch to the repository that the remote pushes to', async function () {
			showInformationMessage.resolves('Publish Branch' as never);
			assert.deepStrictEqual(await createInBrowser(
				{ origin: { url: 'https://github.com/upstream/project', pushUrl: 'https://github.com/me/project' } },
				{ owner: 'upstream', repo: 'project', base: 'main' },
				'feature',
				undefined,
			), {
				opened: ['https://github.com/upstream/project/compare/main...me:feature'],
				errors: [],
				published: ['origin:feature'],
			});
		});

		it('publishes a branch to the remote of its server when another server has a repository with the same name', async function () {
			showInformationMessage.resolves('Publish Branch' as never);
			assert.deepStrictEqual(await createInBrowser(
				{ github: 'https://github.com/octocat/project', origin: { url: 'https://ghe.example.com/octocat/project', serverType: GitHubServerType.Enterprise } },
				{ owner: 'octocat', repo: 'project', base: 'main' },
				'feature',
				undefined,
			), {
				opened: ['https://ghe.example.com/octocat/project/compare/main...feature'],
				errors: [],
				published: ['origin:feature'],
			});
		});

		it('publishes a branch that tracks a remote that is not on GitHub before comparing it', async function () {
			showInformationMessage.resolves('Publish Branch' as never);
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame', gitlab: { url: 'https://gitlab.com/octocat/reponame', notGitHub: true } },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				'refs/remotes/gitlab/feature',
			), {
				opened: ['https://github.com/octocat/reponame/compare/main...feature'],
				errors: [],
				published: ['origin:feature'],
			});
		});

		it('opens nothing when publishing the branch is cancelled', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				undefined,
			), {
				opened: [],
				errors: [],
				published: [],
			});
		});

		it('pushes unpushed commits before comparing the branch', async function () {
			showInformationMessage.resolves('Push Commits' as never);
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
				{ ahead: 1 },
			), {
				opened: ['https://github.com/octocat/reponame/compare/main...feature'],
				errors: [],
				published: ['origin:feature'],
			});
		});

		it('opens nothing when pushing unpushed commits is cancelled', async function () {
			assert.deepStrictEqual(await createInBrowser(
				{ origin: 'https://github.com/octocat/reponame' },
				{ owner: 'octocat', repo: 'reponame', base: 'main' },
				'feature',
				'refs/remotes/origin/feature',
				{ ahead: 1 },
			), {
				opened: [],
				errors: [],
				published: [],
			});
		});
	});

	it('caps backoff at the maximum interval', async function () {
		sinon.stub(reviewManager, 'updateState').resolves();

		clock.tick(POLL_MIN_INTERVAL_MS);
		await flushMicrotasks();
		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS * 2);

		clock.tick(POLL_MIN_INTERVAL_MS * 2);
		await flushMicrotasks();
		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS * 4);

		clock.tick(POLL_MIN_INTERVAL_MS * 4);
		await flushMicrotasks();
		assert.strictEqual(latestScheduledDelay(), POLL_MIN_INTERVAL_MS * 6);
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
