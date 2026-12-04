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
import { IRequestMessage } from '../../common/webview';
import { EXTENSION_ID } from '../../constants';
import { CredentialStore } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { FolderRepositoryManagerResolver } from '../../github/folderRepositoryManagerResolver';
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

	public callGetInitializeContext(currentUser: Parameters<IssueOverviewPanel['getInitializeContext']>[0], issue: IssueModel) {
		return super.getInitializeContext(currentUser, issue, [], { hasWritePermission: false, mergeMethodsAvailability: { merge: false, squash: false, rebase: false } } as any, false, []);
	}
}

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
		const repo = new MockGitHubRepository(remote, credentialStore, telemetry, sandbox);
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

	it('initializes issue context with isAuthor=false when currentUser is undefined (#8187)', async function () {
		const result = await panel.callGetInitializeContext(undefined, issue);
		assert.strictEqual(result.isAuthor, false);
	});
});
