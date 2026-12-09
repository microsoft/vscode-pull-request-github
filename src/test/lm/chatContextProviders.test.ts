/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { Octokit } from '@octokit/rest';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { GitApiImpl } from '../../api/api1';
import { AuthProvider, GitHubServerType } from '../../common/authentication';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { CredentialStore, GitHub } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { FolderRepositoryManagerResolver } from '../../github/folderRepositoryManagerResolver';
import { LoggingApolloClient, LoggingOctokit, RateLogger } from '../../github/loggingOctokit';
import { PullRequestModel } from '../../github/pullRequestModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { IssueItem, StateManager } from '../../issues/stateManager';
import { IssueContextProvider } from '../../lm/issueContextProvider';
import { PullRequestContextProvider } from '../../lm/pullRequestContextProvider';
import { CreatePullRequestHelper } from '../../view/createPullRequestHelper';
import { PrsTreeModel } from '../../view/prsTreeModel';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';
import { MockThemeWatcher } from '../mocks/mockThemeWatcher';

describe('Chat context providers', function () {
	let sandbox: SinonSandbox;
	let context: MockExtensionContext;
	let telemetry: MockTelemetry;
	let credentialStore: CredentialStore;
	let reposManager: RepositoriesManager;
	let resolver: FolderRepositoryManagerResolver;
	let token: vscode.CancellationToken;

	beforeEach(function () {
		sandbox = createSandbox();
		context = new MockExtensionContext();
		telemetry = new MockTelemetry();
		credentialStore = new CredentialStore(telemetry, context);
		reposManager = new RepositoriesManager(credentialStore, telemetry);
		resolver = new FolderRepositoryManagerResolver(context, reposManager, telemetry);
		const cancellation = new vscode.CancellationTokenSource();
		token = cancellation.token;
		context.subscriptions.push(credentialStore, reposManager, resolver, cancellation);
	});

	afterEach(function () {
		context.dispose();
		sandbox.restore();
	});

	function githubRemote(owner: string, repo: string, host = 'github.com'): GitHubRemote {
		const url = `https://${host}/${owner}/${repo}`;
		return new GitHubRemote('origin', url, new Protocol(url), host === 'github.com' ? GitHubServerType.GitHubDotCom : GitHubServerType.Enterprise);
	}

	function createPullRequest(owner: string, repo: string, number: number, title: string, host?: string): PullRequestModel {
		const remote = githubRemote(owner, repo, host);
		const githubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sandbox);
		const item = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(number).title(title).build(), githubRepository);
		const pullRequest = new PullRequestModel(credentialStore, telemetry, githubRepository, remote, item);
		context.subscriptions.push(githubRepository, pullRequest);
		return pullRequest;
	}

	function createIssue(owner: string, repo: string, number: number, title: string): IssueItem {
		const remote = githubRemote(owner, repo);
		const githubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sandbox);
		const issue = new IssueItem(telemetry, githubRepository, remote, {
			...convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(number).title(title).build(), githubRepository),
			url: `https://github.com/${owner}/${repo}/issues/${number}`,
		});
		context.subscriptions.push(githubRepository, issue);
		return issue;
	}

	function addFolderManager(path: string, owner: string, repo: string, host?: string): FolderRepositoryManager {
		const repository = new MockRepository();
		repository.rootUri = vscode.Uri.file(path);
		const git = new GitApiImpl(reposManager);
		const helper = new CreatePullRequestHelper();
		const folderManager = new FolderRepositoryManager(reposManager.folderManagers.length, context, repository, telemetry, git, credentialStore, helper, new MockThemeWatcher());
		const githubRepository = new MockGitHubRepository(githubRemote(owner, repo, host), credentialStore, telemetry, sandbox);
		sandbox.stub(folderManager, 'gitHubRepositories').get(() => [githubRepository]);
		context.subscriptions.push(git, helper, folderManager, githubRepository);
		reposManager.insertFolderManager(folderManager);
		return folderManager;
	}

	function stubSearch(items: { number: number, title: string, repository_url: string }[]): SinonStub {
		const hub: GitHub = {
			serverUri: vscode.Uri.parse('https://github.com'),
			octokit: new LoggingOctokit(new Octokit(), new RateLogger(telemetry, false)),
			graphql: {} as LoggingApolloClient,
		};
		sandbox.stub(credentialStore, 'getHub').withArgs(AuthProvider.github).returns(hub);
		return sandbox.stub(hub.octokit, 'call').resolves({ data: { items } });
	}

	describe('PullRequestContextProvider', function () {
		function createProvider(prsTreeModel = new PrsTreeModel(telemetry, reposManager, context)): PullRequestContextProvider {
			const provider = new PullRequestContextProvider(prsTreeModel, reposManager, resolver, credentialStore, context);
			context.subscriptions.push(prsTreeModel, provider);
			return provider;
		}

		it('offers the pull requests involving the user when no folder is open, and fetches the one attached', async function () {
			// Such as a chat without a folder in the agents window.
			sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
			const search = stubSearch([{ number: 1000, title: 'Fix the thing', repository_url: 'https://api.github.com/repos/aaa/bbb' }]);
			const pullRequest = createPullRequest('aaa', 'bbb', 1000, 'Fix the thing');
			sandbox.stub(pullRequest, 'getReviewThreads').resolves([]);
			sandbox.stub(pullRequest, 'getRawFileChangesInfo').resolves([]);
			const resolvePullRequest = sandbox.stub(FolderRepositoryManager.prototype, 'resolvePullRequest').resolves(pullRequest);
			const provider = createProvider();

			const items = await provider.provideAttachChatContext(token);

			assert.deepStrictEqual(items.map(item => item.label), ['aaa/bbb#1000 Fix the thing']);
			assert.match(search.firstCall.args[1].q, /\bis:pr involves:@me\b/);

			const resolved = await provider.resolveAttachChatContext(items[0], token);

			sandbox.assert.calledOnce(resolvePullRequest);
			sandbox.assert.calledWithExactly(resolvePullRequest, 'aaa', 'bbb', 1000);
			assert.strictEqual(JSON.parse(resolved.value!).prNumber, 1000);
			// Opening the attachment needs the pull request.
			assert.strictEqual(items[0].pr, pullRequest);
		});

		it('offers only the pull requests of the folders shown in an agent-managed workspace', async function () {
			sandbox.stub(vscode.workspace, 'isAgentManaged').value(true);
			const workspaceFolders = sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
			// A repository that was opened for another session stays open after its folder is no longer shown.
			const otherSession = addFolderManager('/other-session', 'ccc', 'ddd');
			const shown = addFolderManager('/shown', 'aaa', 'bbb');
			workspaceFolders.value([{ uri: vscode.Uri.file('/shown'), name: 'shown', index: 0 }]);
			const pullRequests = new Map([
				[otherSession, createPullRequest('ccc', 'ddd', 1, 'Other session')],
				[shown, createPullRequest('aaa', 'bbb', 1000, 'Shown')],
			]);
			const prsTreeModel = new PrsTreeModel(telemetry, reposManager, context);
			sandbox.stub(prsTreeModel, 'getAllPullRequests').callsFake(async folderManager => ({ items: [pullRequests.get(folderManager)!], hasMorePages: false, hasUnsearchedRepositories: false, totalCount: 1 }));

			const items = await createProvider(prsTreeModel).provideAttachChatContext(token);

			assert.deepStrictEqual(items.map(item => item.label), ['#1000 Shown']);
		});

		it('offers the pull requests of the other folders when those of one fail to load', async function () {
			const failing = addFolderManager('/failing', 'ccc', 'ddd');
			const loading = addFolderManager('/loading', 'aaa', 'bbb');
			const pullRequest = createPullRequest('aaa', 'bbb', 1000, 'Loaded');
			const prsTreeModel = new PrsTreeModel(telemetry, reposManager, context);
			const getAllPullRequests = sandbox.stub(prsTreeModel, 'getAllPullRequests');
			getAllPullRequests.withArgs(failing, false).rejects(new Error('SAML enforcement'));
			getAllPullRequests.withArgs(loading, false).resolves({ items: [pullRequest], hasMorePages: false, hasUnsearchedRepositories: false, totalCount: 1 });

			const items = await createProvider(prsTreeModel).provideAttachChatContext(token);

			assert.deepStrictEqual(items.map(item => item.label), ['#1000 Loaded']);
		});

		it('offers pull requests with the same number from repositories with the same name on different servers', async function () {
			const dotCom = addFolderManager('/dotcom', 'aaa', 'bbb');
			const enterprise = addFolderManager('/enterprise', 'aaa', 'bbb', 'ghe.example.com');
			const pullRequests = new Map([
				[dotCom, createPullRequest('aaa', 'bbb', 1000, 'On GitHub.com')],
				[enterprise, createPullRequest('aaa', 'bbb', 1000, 'On GitHub Enterprise', 'ghe.example.com')],
			]);
			const prsTreeModel = new PrsTreeModel(telemetry, reposManager, context);
			sandbox.stub(prsTreeModel, 'getAllPullRequests').callsFake(async folderManager => ({ items: [pullRequests.get(folderManager)!], hasMorePages: false, hasUnsearchedRepositories: false, totalCount: 1 }));

			const items = await createProvider(prsTreeModel).provideAttachChatContext(token);

			assert.deepStrictEqual(items.map(item => item.label).sort(), ['#1000 On GitHub Enterprise', '#1000 On GitHub.com']);
		});

		it('fetches a pull request found on GitHub.com from GitHub.com, even with an open Enterprise repository of the same name', async function () {
			// A folderless session in the agents window, with a repository still open from another session.
			sandbox.stub(vscode.workspace, 'isAgentManaged').value(true);
			sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
			addFolderManager('/other-session', 'aaa', 'bbb', 'ghe.example.com');
			stubSearch([{ number: 1000, title: 'Fix the thing', repository_url: 'https://api.github.com/repos/aaa/bbb' }]);
			const pullRequest = createPullRequest('aaa', 'bbb', 1000, 'Fix the thing');
			sandbox.stub(pullRequest, 'getReviewThreads').resolves([]);
			sandbox.stub(pullRequest, 'getRawFileChangesInfo').resolves([]);
			const resolvePullRequest = sandbox.stub(FolderRepositoryManager.prototype, 'resolvePullRequest').resolves(pullRequest);
			const provider = createProvider();
			const [item] = await provider.provideAttachChatContext(token);

			await provider.resolveAttachChatContext(item, token);

			sandbox.assert.calledOnce(resolvePullRequest);
			assert.strictEqual(resolvePullRequest.firstCall.thisValue, resolver.getRemoteOnlyManager());
		});

		it('adds no attachment for a pull request that cannot be loaded, and tells the user', async function () {
			sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
			stubSearch([{ number: 1000, title: 'Fix the thing', repository_url: 'https://api.github.com/repos/aaa/bbb' }]);
			sandbox.stub(FolderRepositoryManager.prototype, 'resolvePullRequest').resolves(undefined);
			const showErrorMessage = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
			const provider = createProvider();
			const [item] = await provider.provideAttachChatContext(token);

			await assert.rejects(provider.resolveAttachChatContext(item, token), /Could not load pull request aaa\/bbb#1000/);

			sandbox.assert.calledOnce(showErrorMessage);
		});
	});

	describe('IssueContextProvider', function () {
		function createProvider(stateManager = new StateManager(new GitApiImpl(reposManager), reposManager, context)): IssueContextProvider {
			return new IssueContextProvider(stateManager, reposManager, resolver, credentialStore, context);
		}

		it('offers the issues involving the user when no folder is open, and fetches the one attached', async function () {
			sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
			const search = stubSearch([{ number: 7, title: 'It is broken', repository_url: 'https://api.github.com/repos/aaa/bbb' }]);
			const issue = createIssue('aaa', 'bbb', 7, 'It is broken');
			sandbox.stub(issue, 'getIssueTimelineEvents').resolves([]);
			const resolveIssue = sandbox.stub(FolderRepositoryManager.prototype, 'resolveIssue').resolves(issue);
			const provider = createProvider();

			const items = await provider.provideAttachChatContext(token);

			assert.deepStrictEqual(items.map(item => item.label), ['aaa/bbb#7 It is broken']);
			assert.match(search.firstCall.args[1].q, /\bis:issue involves:@me\b/);

			const resolved = await provider.resolveAttachChatContext(items[0], token);

			sandbox.assert.calledOnce(resolveIssue);
			sandbox.assert.calledWithExactly(resolveIssue, 'aaa', 'bbb', 7);
			assert.ok(resolved);
			assert.strictEqual(JSON.parse(resolved.value!).issueNumber, 7);
			assert.strictEqual(items[0].issue, issue);
		});

		it('adds no attachment for an issue that cannot be loaded, and tells the user', async function () {
			sandbox.stub(vscode.workspace, 'workspaceFolders').value(undefined);
			stubSearch([{ number: 7, title: 'It is broken', repository_url: 'https://api.github.com/repos/aaa/bbb' }]);
			sandbox.stub(FolderRepositoryManager.prototype, 'resolveIssue').resolves(undefined);
			const showErrorMessage = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
			const provider = createProvider();
			const [item] = await provider.provideAttachChatContext(token);

			await assert.rejects(Promise.resolve(provider.resolveAttachChatContext(item, token)), /Could not load issue aaa\/bbb#7/);

			sandbox.assert.calledOnce(showErrorMessage);
		});

		it('offers issues with the same number from different repositories', async function () {
			const first = addFolderManager('/first', 'aaa', 'bbb');
			const second = addFolderManager('/second', 'ccc', 'ddd');
			const issues = new Map([
				[first.repository.rootUri.path, createIssue('aaa', 'bbb', 7, 'First')],
				[second.repository.rootUri.path, createIssue('ccc', 'ddd', 7, 'Second')],
			]);
			const stateManager = new StateManager(new GitApiImpl(reposManager), reposManager, context);
			sandbox.stub(stateManager, 'getIssueCollection').callsFake(uri => new Map([['My Issues', Promise.resolve({ groupBy: [], issues: [issues.get(uri.path)!] })]]));

			const items = await createProvider(stateManager).provideAttachChatContext(token);

			assert.deepStrictEqual(items.map(item => item.label), ['#7 First', '#7 Second']);
		});
	});
});
