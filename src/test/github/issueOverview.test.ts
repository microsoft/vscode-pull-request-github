/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { GitApiImpl } from '../../api/api1';
import { GitHubServerType } from '../../common/authentication';
import Logger from '../../common/logger';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { fromOpenIssueWebviewUri } from '../../common/uri';
import { IRequestMessage } from '../../common/webview';
import { EXTENSION_ID } from '../../constants';
import { CredentialStore } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { FolderRepositoryManagerResolver } from '../../github/folderRepositoryManagerResolver';
import { GithubItemStateEnum, SubIssueReference } from '../../github/interface';
import { IssueModel } from '../../github/issueModel';
import { IssueOverviewPanel, panelKey } from '../../github/issueOverview';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { UnresolvedIdentity } from '../../github/views';
import { CreatePullRequestHelper } from '../../view/createPullRequestHelper';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';
import { MockThemeWatcher } from '../mocks/mockThemeWatcher';

class TestIssueOverviewPanel extends IssueOverviewPanel {
	public static override registerRepositoriesManager(context: vscode.ExtensionContext, repositoriesManager: RepositoriesManager): void {
		super.registerRepositoriesManager(context, repositoriesManager);
	}

	constructor(telemetry: MockTelemetry, manager: FolderRepositoryManager) {
		super(telemetry, manager.context.extensionUri, vscode.ViewColumn.One, '#1000', manager);
	}

	public setItem(item: IssueModel): void {
		this._item = item;
		this._identity = { owner: item.remote.owner, repo: item.remote.repositoryName, number: item.number };
		TestIssueOverviewPanel._panels.set(panelKey(item.remote.owner, item.remote.repositoryName, item.number), this);
	}

	public get folderRepositoryManager(): FolderRepositoryManager {
		return this._folderRepositoryManager;
	}

	public override resolveModel(identity: UnresolvedIdentity): Promise<IssueModel | undefined> {
		return super.resolveModel(identity);
	}

	public override updateItem(issueModel: IssueModel): Promise<void> {
		return super.updateItem(issueModel);
	}

	public override _postMessage(message: { command: string; isCurrentlyCheckedOut?: boolean }): Promise<void> {
		return super._postMessage(message);
	}

	public override _onDidReceiveMessage(message: IRequestMessage<unknown>) {
		return super._onDidReceiveMessage(message);
	}

	public override _replyMessage(message: IRequestMessage<unknown>, response: unknown): Promise<void> {
		return super._replyMessage(message, response);
	}

	public override _throwError(message: IRequestMessage<unknown> | undefined, error: string): Promise<void> {
		return super._throwError(message, error);
	}
}

const PARENT_ROUTE = 'GET /repos/{owner}/{repo}/issues/{issue_number}/parent';

describe('IssueOverview remote-only manager upgrades', function () {
	let sandbox: SinonSandbox;
	let context: MockExtensionContext;
	let repositoriesManager: RepositoriesManager;
	let localManager: FolderRepositoryManager;
	let temporaryManager: FolderRepositoryManager;
	let panel: TestIssueOverviewPanel;
	let issue: IssueModel;
	let discovered: boolean;
	let postMessage: SinonStub;
	let repo: MockGitHubRepository;

	beforeEach(function () {
		sandbox = createSandbox();
		context = new MockExtensionContext();
		context.extensionUri = vscode.extensions.getExtension(EXTENSION_ID)!.extensionUri;
		const telemetry = new MockTelemetry();
		const credentialStore = new CredentialStore(telemetry, context);
		repositoriesManager = new RepositoriesManager(credentialStore, telemetry);
		const git = new GitApiImpl(repositoriesManager);
		const helper = new CreatePullRequestHelper();
		localManager = new FolderRepositoryManager(0, context, new MockRepository(), telemetry, git,
			credentialStore, helper, new MockThemeWatcher());
		const url = 'https://github.com/aaa/bbb';
		const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
		repo = new MockGitHubRepository(remote, credentialStore, telemetry, sandbox);
		discovered = false;
		sandbox.stub(localManager, 'gitHubRepositories').get(() => discovered ? [repo] : []);
		repositoriesManager.insertFolderManager(localManager);
		TestIssueOverviewPanel.registerRepositoriesManager(context, repositoriesManager);
		const resolver = new FolderRepositoryManagerResolver(context, repositoriesManager, telemetry);
		temporaryManager = resolver.getRemoteOnlyManager();
		issue = new IssueModel(telemetry, repo, remote, {
			...convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo),
			url: 'https://github.com/aaa/bbb/issues/1000',
		});
		panel = new TestIssueOverviewPanel(telemetry, temporaryManager);
		panel.setItem(issue);
		postMessage = sandbox.stub(panel, '_postMessage').resolves();
		context.subscriptions.push(credentialStore, repositoriesManager, git, helper, repo, resolver, issue, panel);
	});

	afterEach(function () {
		IssueOverviewPanel.clearAll();
		context.dispose();
		sandbox.restore();
	});

	it('uses the temporary manager while the repository is undiscovered', async function () {
		const resolveIssue = sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);

		assert.strictEqual(await panel.resolveModel({ owner: 'aaa', repo: 'bbb', number: 1000 }), issue);

		assert.strictEqual(panel.folderRepositoryManager, temporaryManager);
		sandbox.assert.calledWithExactly(resolveIssue, 'aaa', 'bbb', 1000);
	});

	it('upgrades during issue resolution without needing an active-issue event', async function () {
		const localResolve = sandbox.stub(localManager, 'resolveIssue').resolves(issue);
		const temporaryResolve = sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		discovered = true;

		assert.strictEqual(await panel.resolveModel({ owner: 'aaa', repo: 'bbb', number: 1000 }), issue);

		assert.strictEqual(panel.folderRepositoryManager, localManager);
		sandbox.assert.calledWithExactly(localResolve, 'aaa', 'bbb', 1000);
		sandbox.assert.notCalled(temporaryResolve);
	});

	it('upgrades without subscribing to active-issue changes on the local manager', function () {
		const subscribe = sandbox.spy(localManager, 'onDidChangeActiveIssue');
		discovered = true;

		assert.strictEqual(panel.folderRepositoryManager, localManager);
		localManager.activeIssue = issue;

		sandbox.assert.notCalled(subscribe);
		sandbox.assert.notCalled(postMessage);
	});

	it('does not send checkout-status messages when either manager changes its active issue', function () {
		temporaryManager.activeIssue = issue;
		localManager.activeIssue = issue;
		sandbox.assert.notCalled(postMessage);
		discovered = true;
		assert.strictEqual(panel.folderRepositoryManager, localManager);

		temporaryManager.activeIssue = undefined;
		localManager.activeIssue = undefined;

		sandbox.assert.notCalled(postMessage);
	});

	it('selects existing projects after upgrading permissions', async function () {
		const repo = issue.githubRepository;
		const project = { id: 'project', title: 'Roadmap' };
		const refreshed = new IssueModel(new MockTelemetry(), repo, issue.remote, {
			...issue.item,
			projectItems: [{ id: 'item', project }],
		});
		context.subscriptions.push(refreshed);
		const available = sandbox.stub(repo, 'canGetProjectsNow').resolves(true);
		available.onFirstCall().resolves(false);
		sandbox.stub(repo, 'ensureAdditionalScopes').resolves(repo);
		const resolve = sandbox.stub(panel, 'resolveModel').resolves(refreshed);
		sandbox.stub(temporaryManager, 'getAllProjects').resolves([project]);
		sandbox.stub(temporaryManager, 'getOrgProjects').resolves({});
		const quickPick = vscode.window.createQuickPick();
		context.subscriptions.push(quickPick);
		sandbox.stub(vscode.window, 'createQuickPick').returns(quickPick);
		const reply = sandbox.stub(panel, '_replyMessage').resolves();
		const message = { req: '1', command: 'pr.change-projects', args: undefined };

		const result = panel._onDidReceiveMessage(message);
		await new Promise<void>(resolve => setImmediate(resolve));

		sandbox.assert.calledOnce(resolve);
		assert.deepStrictEqual(quickPick.selectedItems.map(item => item.label), [project.title]);
		quickPick.hide();
		await result;
		assert(reply.calledOnceWithExactly(message, { projectItems: refreshed.item.projectItems }));
	});

	it('replies without opening the picker when the permissions upgrade is canceled', async function () {
		const repo = issue.githubRepository;
		sandbox.stub(repo, 'canGetProjectsNow').resolves(false);
		sandbox.stub(repo, 'ensureAdditionalScopes').resolves(repo);
		const reply = sandbox.stub(panel, '_replyMessage').resolves();
		const picker = sandbox.stub(vscode.window, 'createQuickPick');
		const message = { req: '1', command: 'pr.change-projects', args: undefined };

		await panel._onDidReceiveMessage(message);

		assert(reply.calledOnceWithExactly(message, { projectItems: issue.item.projectItems }));
		sandbox.assert.notCalled(picker);
	});

	it('replies if the project picker is canceled while projects are loading', async function () {
		sandbox.stub(issue.githubRepository, 'canGetProjectsNow').resolves(true);
		let rejectProjects: (error: Error) => void;
		sandbox.stub(temporaryManager, 'getAllProjects').returns(new Promise((_resolve, reject) => rejectProjects = reject));
		const warning = sandbox.stub(Logger, 'warn');
		const quickPick = vscode.window.createQuickPick();
		context.subscriptions.push(quickPick);
		sandbox.stub(vscode.window, 'createQuickPick').returns(quickPick);
		const reply = sandbox.stub(panel, '_replyMessage').resolves();
		const message = { req: '1', command: 'pr.change-projects', args: undefined };

		const result = panel._onDidReceiveMessage(message);
		await new Promise<void>(resolve => setImmediate(resolve));
		quickPick.hide();
		await result;
		rejectProjects!(new Error('Late loading error'));
		await new Promise<void>(resolve => setImmediate(resolve));

		assert(reply.calledOnceWithExactly(message, { projectItems: issue.item.projectItems }));
		assert.ok(warning.calledWithMatch(/Late loading error/));
	});

	it('updates projects when the picker is accepted', async function () {
		const project = { id: 'project', title: 'Roadmap' };
		const projectItems = [{ id: 'item', project }];
		sandbox.stub(issue.githubRepository, 'canGetProjectsNow').resolves(true);
		sandbox.stub(temporaryManager, 'getAllProjects').resolves([project]);
		sandbox.stub(temporaryManager, 'getOrgProjects').resolves({});
		const update = sandbox.stub(issue, 'updateProjects').resolves(projectItems);
		const quickPick = vscode.window.createQuickPick();
		const accept = new vscode.EventEmitter<void>();
		context.subscriptions.push(quickPick, accept);
		sandbox.stub(vscode.window, 'createQuickPick').returns(quickPick);
		sandbox.stub(quickPick, 'show');
		sandbox.stub(quickPick, 'onDidAccept').value(accept.event);
		const reply = sandbox.stub(panel, '_replyMessage').resolves();
		const message = { req: '1', command: 'pr.change-projects', args: undefined };

		const result = panel._onDidReceiveMessage(message);
		await new Promise<void>(resolve => setImmediate(resolve));
		quickPick.selectedItems = quickPick.items;
		accept.fire();
		await result;

		assert(update.calledOnceWithExactly([project]));
		assert(reply.calledOnceWithExactly(message, { projectItems }));
	});

	it('reports a project picker loading failure to the webview', async function () {
		sandbox.stub(issue.githubRepository, 'canGetProjectsNow').resolves(true);
		sandbox.stub(temporaryManager, 'getAllProjects').rejects(new Error('Projects unavailable'));
		const showError = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
		const reply = sandbox.stub(panel, '_throwError').resolves();
		const message = { req: '1', command: 'pr.change-projects', args: undefined };

		await panel._onDidReceiveMessage(message);

		sandbox.assert.calledOnce(showError);
		assert.strictEqual(reply.firstCall.args[0], message);
		assert.match(reply.firstCall.args[1], /Projects unavailable/);
	});

	it('retains its local manager without looking it up again', function () {
		discovered = true;
		assert.strictEqual(panel.folderRepositoryManager, localManager);
		const lookup = sandbox.spy(repositoriesManager, 'getManagerForRepository');
		discovered = false;

		assert.strictEqual(panel.folderRepositoryManager, localManager);
		sandbox.assert.notCalled(lookup);
	});

	it('does not upgrade or attach listeners after disposal', function () {
		panel.dispose();
		discovered = true;
		const lookup = sandbox.spy(repositoriesManager, 'getManagerForRepository');

		assert.strictEqual(panel.folderRepositoryManager, temporaryManager);
		localManager.activeIssue = issue;

		sandbox.assert.notCalled(lookup);
		sandbox.assert.notCalled(postMessage);
	});

	it('includes sub-issues with in-editor links in pr.initialize', async function () {
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		sandbox.stub(temporaryManager, 'getPullRequestRepositoryAccessAndMergeMethods').resolves({
			hasWritePermission: false,
			mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
			viewerCanAutoMerge: false,
		});
		sandbox.stub(temporaryManager, 'getAssignableUsers').resolves({});
		sandbox.stub(temporaryManager, 'getCurrentUser').resolves(issue.author);
		sandbox.stub(issue, 'getIssueTimelineEvents').resolves([]);
		sandbox.stub(issue, 'canEdit').resolves(false);
		sandbox.stub(issue, 'getSubIssues').resolves([
			{ id: 1, number: 7, title: 'child', state: GithubItemStateEnum.Open, url: 'https://github.com/aaa/bbb/issues/7', owner: 'aaa', repo: 'bbb', assignees: [] },
		]);

		await panel.updateItem(issue);

		const initialize = postMessage.args.find(([message]) => message.command === 'pr.initialize');
		assert(initialize);
		assert.strictEqual(initialize[0].pullrequest.subIssues.length, 1);
		const subIssueUrl: string = initialize[0].pullrequest.subIssues[0].url;
		assert.strictEqual(typeof subIssueUrl, 'string');
		assert.notStrictEqual(subIssueUrl, 'https://github.com/aaa/bbb/issues/7');
		assert.strictEqual(fromOpenIssueWebviewUri(vscode.Uri.parse(subIssueUrl))?.issueNumber, 7);
	});

	it('keeps html_url for sub-issues and parent issue on GitHub Enterprise', async function () {
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		stubInitializeDependencies();
		sandbox.stub(repo, 'areQueriesLimited').get(() => true);
		sandbox.stub(issue.githubRepository.remote, 'isEnterprise').get(() => true);
		// The mock hub is github.com, so the Enterprise guard in `hub` would reject it without these.
		sandbox.stub(repo, 'authMatchesServer').get(() => true);
		sandbox.stub(issue.githubRepository.remote, 'matchesServerUri').returns(true);
		const listSubIssues = expectListSubIssues();
		const request = expectParentIssue();

		await panel.updateItem(issue);

		const initialize = postMessage.args.find(([message]) => message.command === 'pr.initialize');
		assert(initialize);
		assert.strictEqual(initialize[0].pullrequest.subIssues.length, 1);
		assert.strictEqual(initialize[0].pullrequest.subIssues[0].url, 'https://github.com/aaa/bbb/issues/7');
		assert.strictEqual(initialize[0].pullrequest.parentIssue.url, 'https://github.com/aaa/bbb/issues/42');
		assert.strictEqual(initialize[0].pullrequest.parentIssue.number, 42);
		assert.strictEqual(listSubIssues.callCount, 1);
		assert.strictEqual(request.callCount, 1);
	});

	it('loads the parent once across refreshes on the limited schema', async function () {
		sandbox.stub(repo, 'areQueriesLimited').get(() => true);
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		stubInitializeDependencies();
		expectListSubIssues();
		const request = expectParentIssue();

		await panel.updateItem(issue);
		await panel.updateItem(issue);

		const initializes = postMessage.args.filter(([message]) => message.command === 'pr.initialize');
		assert.strictEqual(initializes.length, 2);
		for (const [message] of initializes) {
			assert.strictEqual(message.pullrequest.parentIssue?.number, 42);
		}
		assert.strictEqual(request.callCount, 1);
	});

	it('reloads the parent when the refresh button is pressed', async function () {
		sandbox.stub(repo, 'areQueriesLimited').get(() => true);
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		stubInitializeDependencies();
		expectListSubIssues();
		const request = expectParentIssue();
		sandbox.stub(panel, 'refreshPanel').callsFake(() => panel.updateItem(issue));
		sandbox.stub(panel, '_replyMessage').resolves();

		await panel.updateItem(issue);
		await panel._onDidReceiveMessage({ req: 'refresh-1', command: 'pr.refresh', args: undefined });

		assert.strictEqual(request.callCount, 2);
	});

	it('loads the parent through REST when the repository turns out limited during the first load', async function () {
		let limited = false;
		sandbox.stub(repo, 'areQueriesLimited').get(() => limited);
		let resolve!: (model: IssueModel) => void;
		sandbox.stub(temporaryManager, 'resolveIssue').returns(new Promise<IssueModel>(r => resolve = r));
		stubInitializeDependencies();
		issue.item.subIssuesTotal = 0;
		const request = expectParentIssue();

		const update = panel.updateItem(issue);
		limited = true;
		resolve(issue);
		await update;

		const initialize = postMessage.args.find(([message]) => message.command === 'pr.initialize');
		assert(initialize);
		assert.strictEqual(initialize[0].pullrequest.parentIssue?.number, 42);
		assert.strictEqual(request.callCount, 1);
	});

	it('includes the parent issue with an in-editor link in pr.initialize', async function () {
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		sandbox.stub(temporaryManager, 'getPullRequestRepositoryAccessAndMergeMethods').resolves({
			hasWritePermission: false,
			mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
			viewerCanAutoMerge: false,
		});
		sandbox.stub(temporaryManager, 'getAssignableUsers').resolves({});
		sandbox.stub(temporaryManager, 'getCurrentUser').resolves(issue.author);
		sandbox.stub(issue, 'getIssueTimelineEvents').resolves([]);
		sandbox.stub(issue, 'canEdit').resolves(false);
		sandbox.stub(issue, 'getSubIssues').resolves([]);
		const getParentIssue = sandbox.spy(issue, 'getParentIssue');
		issue.item.parentIssue = { id: 5, number: 42, title: 'parent', state: GithubItemStateEnum.Open, url: 'https://github.com/aaa/bbb/issues/42', owner: 'aaa', repo: 'bbb', assignees: [] };

		await panel.updateItem(issue);

		sandbox.assert.notCalled(getParentIssue);
		const initialize = postMessage.args.find(([message]) => message.command === 'pr.initialize');
		assert(initialize);
		const parentIssue = initialize[0].pullrequest.parentIssue;
		assert.ok(parentIssue, 'parentIssue should be present');
		assert.strictEqual(fromOpenIssueWebviewUri(vscode.Uri.parse(parentIssue.url))?.issueNumber, 42);
	});

	it('ignores an older update that finishes after a newer one', async function () {
		sandbox.stub(repo, 'areQueriesLimited').get(() => true);
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		stubInitializeDependencies();
		sandbox.stub(issue, 'getSubIssues').resolves([]);
		const getParentIssue = sandbox.stub(issue, 'getParentIssue');
		let resolveOlder!: (parent: SubIssueReference | undefined) => void;
		let resolveNewer!: (parent: SubIssueReference | undefined) => void;
		getParentIssue.onFirstCall().returns(new Promise(r => resolveOlder = r));
		getParentIssue.onSecondCall().returns(new Promise(r => resolveNewer = r));
		const parent = (number: number): SubIssueReference => ({ id: number, number, title: 'parent', state: GithubItemStateEnum.Open, url: `https://github.com/aaa/bbb/issues/${number}`, owner: 'aaa', repo: 'bbb', assignees: [] });

		const older = panel.updateItem(issue);
		const newer = panel.updateItem(issue);
		assert.strictEqual(getParentIssue.callCount, 2);

		resolveNewer(parent(43));
		await newer;
		resolveOlder(parent(42));
		await older;

		const initializes = postMessage.args.filter(([message]) => message.command === 'pr.initialize');
		assert.strictEqual(initializes.length, 1);
		assert.strictEqual(initializes[0][0].pullrequest.parentIssue?.number, 43);
	});

	it('publishes an older update when the newer one fails', async function () {
		stubInitializeDependencies();
		issue.item.subIssuesTotal = 0;
		const showError = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
		let resolveOlder!: (model: IssueModel) => void;
		let rejectNewer!: (error: Error) => void;
		const resolveIssue = sandbox.stub(temporaryManager, 'resolveIssue');
		resolveIssue.onFirstCall().returns(new Promise<IssueModel>(r => resolveOlder = r));
		resolveIssue.onSecondCall().returns(new Promise<IssueModel>((_, reject) => rejectNewer = reject));

		const older = panel.updateItem(issue);
		const newer = panel.updateItem(issue);
		rejectNewer(new Error('Not Found'));
		await newer;
		resolveOlder(issue);
		await older;

		const initializes = postMessage.args.filter(([message]) => message.command === 'pr.initialize');
		assert.strictEqual(initializes.length, 1);
		assert.strictEqual(initializes[0][0].pullrequest.number, 1000);
		sandbox.assert.calledOnce(showError);
	});

	/** The stubs that updateItem needs besides the issue and its sub-issues. */
	function stubInitializeDependencies() {
		sandbox.stub(temporaryManager, 'getPullRequestRepositoryAccessAndMergeMethods').resolves({
			hasWritePermission: false,
			mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
			viewerCanAutoMerge: false,
		});
		sandbox.stub(temporaryManager, 'getAssignableUsers').resolves({});
		sandbox.stub(temporaryManager, 'getCurrentUser').resolves(issue.author);
		sandbox.stub(issue, 'getIssueTimelineEvents').resolves([]);
		sandbox.stub(issue, 'canEdit').resolves(false);
	}

	/** Expects the REST request that lists one sub-issue of the fixture issue, and returns the stub that receives it. */
	function expectListSubIssues(): SinonStub {
		repo.queryProvider.expectOctokitRequest(
			['issues', 'listSubIssues'],
			[{ owner: 'aaa', repo: 'bbb', issue_number: issue.number, per_page: 100, page: 1 }],
			[{ id: 1, number: 7, title: 'child', state: 'open', html_url: 'https://github.com/aaa/bbb/issues/7', repository_url: 'https://api.github.com/repos/aaa/bbb', assignees: null }],
		);
		return repo.queryProvider.octokit.issues.listSubIssues as unknown as SinonStub;
	}

	/** Expects the REST request for the parent of the fixture issue, and returns the stub that receives it. */
	function expectParentIssue(): SinonStub {
		repo.queryProvider.expectOctokitRequest(
			['request'],
			[PARENT_ROUTE, { owner: 'aaa', repo: 'bbb', issue_number: issue.number }],
			{ id: 5, number: 42, title: 'parent', state: 'open', html_url: 'https://github.com/aaa/bbb/issues/42', repository_url: 'https://api.github.com/repos/aaa/bbb', assignees: null },
		);
		return repo.queryProvider.octokit.request as unknown as SinonStub;
	}

	it('skips listing sub-issues when the issue query reports none', async function () {
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		stubInitializeDependencies();
		issue.item.subIssuesTotal = 0;
		const listSubIssues = expectListSubIssues();

		await panel.updateItem(issue);

		assert.strictEqual(listSubIssues.callCount, 0);
		const initialize = postMessage.args.find(([message]) => message.command === 'pr.initialize');
		assert(initialize);
		assert.deepStrictEqual(initialize[0].pullrequest.subIssues, []);
	});

	it('does not request the parent on GitHub.com when the issue has none', async function () {
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		stubInitializeDependencies();
		issue.item.subIssuesTotal = 0;
		const getParentIssue = sandbox.spy(issue, 'getParentIssue');

		await panel.updateItem(issue);

		sandbox.assert.notCalled(getParentIssue);
		const initialize = postMessage.args.find(([message]) => message.command === 'pr.initialize');
		assert(initialize);
		assert.strictEqual(initialize[0].pullrequest.parentIssue, undefined);
	});

	it('lists sub-issues when the issue query reports some', async function () {
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		stubInitializeDependencies();
		issue.item.subIssuesTotal = 2;
		const listSubIssues = expectListSubIssues();

		await panel.updateItem(issue);

		assert.strictEqual(listSubIssues.callCount, 1);
		const initialize = postMessage.args.find(([message]) => message.command === 'pr.initialize');
		assert(initialize);
		assert.strictEqual(initialize[0].pullrequest.subIssues.length, 1);
	});

	it('lists sub-issues when the issue query does not report a total', async function () {
		sandbox.stub(temporaryManager, 'resolveIssue').resolves(issue);
		stubInitializeDependencies();
		issue.item.subIssuesTotal = undefined;
		const listSubIssues = expectListSubIssues();

		await panel.updateItem(issue);

		assert.strictEqual(listSubIssues.callCount, 1);
		const initialize = postMessage.args.find(([message]) => message.command === 'pr.initialize');
		assert(initialize);
		assert.strictEqual(initialize[0].pullrequest.subIssues.length, 1);
	});

	it('waits for the issue before deciding whether to list sub-issues', async function () {
		let resolve!: (model: IssueModel) => void;
		sandbox.stub(temporaryManager, 'resolveIssue').returns(new Promise<IssueModel>(r => resolve = r));
		stubInitializeDependencies();
		issue.item.subIssuesTotal = 0;
		const getSubIssues = sandbox.spy(issue, 'getSubIssues');

		const update = panel.updateItem(issue);
		resolve(issue);
		await update;

		sandbox.assert.notCalled(getSubIssues);
	});

	it('lists sub-issues and loads the parent in parallel with the issue on the limited schema', async function () {
		sandbox.stub(repo, 'areQueriesLimited').get(() => true);
		let resolve!: (model: IssueModel) => void;
		sandbox.stub(temporaryManager, 'resolveIssue').returns(new Promise<IssueModel>(r => resolve = r));
		stubInitializeDependencies();
		const getSubIssues = sandbox.stub(issue, 'getSubIssues').resolves([]);
		const getParentIssue = sandbox.stub(issue, 'getParentIssue').resolves(undefined);

		const update = panel.updateItem(issue);
		await new Promise<void>(r => setImmediate(r));
		sandbox.assert.calledOnce(getSubIssues);
		sandbox.assert.calledOnce(getParentIssue);

		resolve(issue);
		await update;
	});
});
