/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as vscode from 'vscode';
import { SinonSandbox, SinonStub, createSandbox, match as sinonMatch } from 'sinon';
import { Octokit } from '@octokit/rest';
import { ApolloClient, ApolloLink, InMemoryCache } from 'apollo-boost';

import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { MockTelemetry } from '../mocks/mockTelemetry';
import { MockRepository } from '../mocks/mockRepository';
import { PullRequestOverviewPanel } from '../../github/pullRequestOverview';
import { IssueOverviewPanel, panelKey } from '../../github/issueOverview';
import { IssueModel } from '../../github/issueModel';
import { getMathResourceRoots, getMathStyleUris, MARKDOWN_MATH_EXTENSION_ID } from '../../github/markdownMath';
import { PullRequestModel } from '../../github/pullRequestModel';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { Protocol } from '../../common/protocol';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { RepositoryBuilder } from '../builders/rest/repoBuilder';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { Repository } from '../../api/api';
import { GitApiImpl, RefType } from '../../api/api1';
import { RemoteOnlyRepository } from '../../api/remoteOnlyRepository';
import { FolderRepositoryManagerResolver } from '../../github/folderRepositoryManagerResolver';
import { openDescription } from '../../commands';
import { EXTENSION_ID } from '../../constants';
import { CredentialStore, GitHub } from '../../github/credentials';
import { AuthProvider, GitHubServerType } from '../../common/authentication';
import { GitHubRemote } from '../../common/remote';
import { CheckState, GithubItemStateEnum, IAccount, IProjectItem, MergeMethod, MergeQueueState, PullRequestChecks, PullRequestMergeability, PullRequestReviewRequirement, PullRequestStack, StackablePullRequest, StackAutoMerge } from '../../github/interface';
import { GitHubRepository } from '../../github/githubRepository';
import { CreatePullRequestHelper } from '../../view/createPullRequestHelper';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { MockThemeWatcher } from '../mocks/mockThemeWatcher';
import { GitHubRef } from '../../common/githubRef';
import { EventType, ReviewEvent, TimelineEvent } from '../../common/timelineEvent';
import { PullRequestReviewCommon, ReviewContext } from '../../github/pullRequestReviewCommon';
import { COPILOT_REVIEWER_ACCOUNT } from '../../common/copilot';
import * as emoji from '../../common/emoji';
import Logger from '../../common/logger';
import { CreateRecommendedStackArgs, DeleteCommentReply, Issue, IssuePreview, OpenCheckDetailsArgs, OverviewItemPreview, PullRequest, PullRequestPreview, UpdateStackAutoMergeArgs } from '../../github/views';
import * as stackGit from '../../github/updateStackBranches';
import { lockedStacks } from '../../github/pullRequestStackUpdate';
import { IRequestMessage } from '../../common/webview';
import { getGitHubCommitFileSystemProvider } from '../../view/githubFileContentProvider';
import { LoggingApolloClient, LoggingOctokit, RateLogger } from '../../github/loggingOctokit';
import { UserBuilder } from '../builders/rest/userBuilder';

const EXTENSION_URI = vscode.extensions.getExtension(EXTENSION_ID)!.extensionUri;

/** A message that the webview sends to the panel. */
interface WebviewRequest {
	command: string;
	req?: string;
	args?: unknown;
}

/** A message that the panel posts to the webview: a notification, or the reply or error for a request. */
interface PanelMessage {
	seq?: string;
	err?: string;
	res?: { command?: string; pullrequest?: Partial<PullRequest> };
}

/**
 * The data of the last stack update posted through a stubbed `_postMessage`.
 * For a pull request that is not in a stack, what it can be stacked with is posted after it.
 */
function lastStackUpdate(postMessage: SinonStub): Partial<PullRequest> {
	const update = postMessage.args.map(([message]): Partial<PullRequest> | undefined => message?.pullrequest).reverse()
		.find(pullrequest => !!pullrequest && 'stack' in pullrequest);
	assert(update, 'a stack update was posted');
	return update;
}

class TestPullRequestOverviewPanel extends PullRequestOverviewPanel {
	constructor(telemetry: MockTelemetry, folderRepositoryManager: FolderRepositoryManager) {
		super(telemetry, EXTENSION_URI, vscode.ViewColumn.One, '#1000', folderRepositoryManager);
	}

	public override processLinksInBodyHtml(bodyHTML: string | undefined): Promise<string | undefined> {
		return super.processLinksInBodyHtml(bodyHTML);
	}

	public override _postMessage(message: { command: string; isCurrentlyCheckedOut?: boolean; pullrequest?: Partial<PullRequest> }): Promise<void> {
		return super._postMessage(message);
	}

	public setItem(item: PullRequestModel): void {
		this._item = item;
		this._identity = { owner: item.remote.owner, repo: item.remote.repositoryName, number: item.number };
		TestPullRequestOverviewPanel._panels.set(panelKey(item.remote.owner, item.remote.repositoryName, item.number), this);
		this.registerPrListeners();
	}

	public get folderRepositoryManager(): FolderRepositoryManager {
		return this._folderRepositoryManager;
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

describe('PullRequestOverview', function () {
	let sinon: SinonSandbox;
	let pullRequestManager: FolderRepositoryManager;
	let context: MockExtensionContext;
	let remote: GitHubRemote;
	let repo: MockGitHubRepository;
	let telemetry: MockTelemetry;
	let credentialStore: CredentialStore;
	let mockThemeWatcher: MockThemeWatcher;
	let repositoriesManager: RepositoriesManager;
	let panelServices: ReturnType<typeof stubPanelServices> | undefined;

	beforeEach(async function () {
		sinon = createSandbox();
		panelServices = undefined;
		MockCommandRegistry.install(sinon);
		context = new MockExtensionContext();

		const repository = new MockRepository();
		telemetry = new MockTelemetry();
		credentialStore = new CredentialStore(telemetry, context);
		mockThemeWatcher = new MockThemeWatcher();
		const createPrHelper = new CreatePullRequestHelper();
		repositoriesManager = new RepositoriesManager(credentialStore, telemetry);
		pullRequestManager = new FolderRepositoryManager(0, context, repository, telemetry, new GitApiImpl(repositoriesManager), credentialStore, createPrHelper, mockThemeWatcher);

		const url = 'https://github.com/aaa/bbb';
		remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
		repo = new MockGitHubRepository(remote, pullRequestManager.credentialStore, telemetry, sinon);
	});

	afterEach(function () {
		// Dispose all open panels
		for (const panel of (PullRequestOverviewPanel as any)._panels.values()) {
			panel.dispose();
		}
		IssueOverviewPanel.clearAll();

		pullRequestManager.dispose();
		repositoriesManager.dispose();
		repo.dispose();
		credentialStore.dispose();
		context.dispose();
		try {
			if (panelServices) {
				sinon.assert.notCalled(panelServices.query);
			}
		} finally {
			sinon.restore();
		}
	});

	function previewLoadingTests<TItem extends IssueModel, TPreview extends OverviewItemPreview>(fixture: () => {
		model: TItem;
		preview: TPreview;
		getPreview: SinonStub<[number, boolean?], Promise<TPreview>>;
		getRepository: SinonStub<Parameters<FolderRepositoryManager['createGitHubRepositoryFromOwnerName']>, ReturnType<FolderRepositoryManager['createGitHubRepositoryFromOwnerName']>>;
		getRepositoryAccess: SinonStub<Parameters<FolderRepositoryManager['getPullRequestRepositoryAccessAndMergeMethods']>, ReturnType<FolderRepositoryManager['getPullRequestRepositoryAccessAndMergeMethods']>>;
		getAssignableUsers: SinonStub<Parameters<FolderRepositoryManager['getAssignableUsers']>, ReturnType<FolderRepositoryManager['getAssignableUsers']>>;
		openPanel: (model?: TItem | Promise<TItem>) => Promise<void>;
		messages: { command: string; pullrequest?: Partial<Issue> }[];
		webviewPanel: vscode.WebviewPanel;
	}) {
		it('shows the title and description while the full model is still pending', async function () {
			const { model, preview, openPanel, messages, getAssignableUsers } = fixture();
			let resolveModel!: (model: TItem) => void;
			const opening = openPanel(new Promise<TItem>(resolve => resolveModel = resolve));
			try {
				await new Promise(resolve => setImmediate(resolve));
				assert.deepStrictEqual(messages.find(message => message.command === 'pr.preview')?.pullrequest, { ...preview, isDescriptionCollapsed: false });
				assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
				sinon.assert.notCalled(getAssignableUsers);
			} finally {
				resolveModel(model);
				await opening;
			}
			assert.ok(messages.some(message => message.command === 'pr.initialize'));
		});

		it('does not fetch a preview for an already available model', async function () {
			const { openPanel, getPreview, getRepository } = fixture();
			await openPanel();
			sinon.assert.notCalled(getRepository);
			sinon.assert.notCalled(getPreview);
		});

		for (const previewHasStarted of [false, true]) {
			it(`shows a preview during slow initialization when the model resolves ${previewHasStarted ? 'after' : 'before'} the preview query starts`, async function () {
				const { model, preview, getPreview, getRepositoryAccess, openPanel, messages } = fixture();
				let resolveModel: ((model: TItem) => void) | undefined;
				let resolvePreview!: (preview: TPreview) => void;
				let resolveAccess!: (access: Awaited<ReturnType<FolderRepositoryManager['getPullRequestRepositoryAccessAndMergeMethods']>>) => void;
				getRepositoryAccess.returns(new Promise(resolve => resolveAccess = resolve));
				getPreview.returns(new Promise(resolve => resolvePreview = resolve));
				const pendingModel = previewHasStarted
					? new Promise<TItem>(resolve => resolveModel = resolve)
					: Promise.resolve(model);
				const opening = openPanel(pendingModel);
				try {
					if (previewHasStarted) {
						await new Promise(resolve => setImmediate(resolve));
						sinon.assert.calledOnce(getPreview);
						resolveModel!(model);
					}
					await new Promise(resolve => setImmediate(resolve));
					sinon.assert.calledOnce(getRepositoryAccess);
					assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);

					resolvePreview(preview);
					await new Promise(resolve => setImmediate(resolve));
					assert.deepStrictEqual(messages.filter(message => message.command === 'pr.preview').pop()?.pullrequest, { ...preview, isDescriptionCollapsed: false });
					assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
				} finally {
					resolveModel?.(model);
					resolvePreview(preview);
					resolveAccess({
						hasWritePermission: true,
						mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
						viewerCanAutoMerge: false,
					});
					await opening;
				}
				assert.ok(messages.some(message => message.command === 'pr.initialize'));
			});
		}

		it('ignores a preview from an older lookup while a newer lookup is pending', async function () {
			const { model, preview, getPreview, openPanel, messages } = fixture();
			let resolvePreview!: (value: TPreview) => void;
			let resolveFirst!: (value: TItem) => void;
			let resolveSecond!: (value: TItem) => void;
			getPreview.onFirstCall().returns(new Promise(resolve => resolvePreview = resolve));
			const first = openPanel(new Promise<TItem>(resolve => resolveFirst = resolve));
			await new Promise(resolve => setImmediate(resolve));
			const second = openPanel(new Promise<TItem>(resolve => resolveSecond = resolve));
			try {
				await new Promise(resolve => setImmediate(resolve));
				messages.length = 0;
				resolvePreview(preview);
				await new Promise(resolve => setImmediate(resolve));
				assert.strictEqual(messages.some(message => message.command === 'pr.preview'), false);
			} finally {
				resolveFirst(model);
				resolveSecond(model);
				await Promise.all([first, second]);
			}
		});

		it('does not let a late preview replace the complete model', async function () {
			const { model, preview, getPreview, openPanel, messages } = fixture();
			let resolvePreview!: (value: TPreview) => void;
			let resolveModel!: (value: TItem) => void;
			getPreview.returns(new Promise(resolve => resolvePreview = resolve));
			const opening = openPanel(new Promise<TItem>(resolve => resolveModel = resolve));
			await new Promise(resolve => setImmediate(resolve));
			resolveModel(model);
			await opening;
			const previews = messages.filter(message => message.command === 'pr.preview');
			resolvePreview(preview);
			await new Promise(resolve => setImmediate(resolve));

			assert.deepStrictEqual(messages.filter(message => message.command === 'pr.preview'), previews);
			assert.ok(messages.some(message => message.command === 'pr.initialize'));
		});

		it('ignores a preview that finishes after the panel is closed', async function () {
			const { model, preview, getPreview, openPanel, messages, webviewPanel } = fixture();
			let resolvePreview!: (value: TPreview) => void;
			let resolveModel!: (value: TItem) => void;
			getPreview.returns(new Promise(resolve => resolvePreview = resolve));
			const opening = openPanel(new Promise<TItem>(resolve => resolveModel = resolve));
			await new Promise(resolve => setImmediate(resolve));
			webviewPanel.dispose();
			resolvePreview(preview);
			resolveModel(model);
			await opening;

			assert.strictEqual(messages.some(message => message.command === 'pr.preview'), false);
		});

		it('logs a preview failure without preventing full initialization', async function () {
			const { model, preview, getPreview, openPanel, messages } = fixture();
			let resolveModel!: (value: TItem) => void;
			getPreview.rejects(new Error('Preview unavailable'));
			const logError = sinon.spy(Logger, 'error');
			const opening = openPanel(new Promise<TItem>(resolve => resolveModel = resolve));
			try {
				await new Promise(resolve => setImmediate(resolve));
				sinon.assert.calledWith(logError,
					`Unable to load ${preview.isIssue ? 'Issue' : 'PR'} overview preview: Preview unavailable`,
					preview.isIssue ? IssueOverviewPanel.ID : PullRequestOverviewPanel.ID);
			} finally {
				resolveModel(model);
				await opening;
			}
			assert.ok(messages.some(message => message.command === 'pr.initialize'));
		});

		it('loads the webview before a supplied model resolves', async function () {
			const { model, openPanel, messages, webviewPanel, getAssignableUsers } = fixture();
			let resolveModel!: (model: TItem) => void;
			const opening = openPanel(new Promise<TItem>(resolve => resolveModel = resolve));
			try {
				assert.ok(webviewPanel.webview.html.includes('webview-pr-description.js'));
				assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
				sinon.assert.notCalled(getAssignableUsers);
			} finally {
				resolveModel(model);
				await opening;
			}
			assert.strictEqual(messages.find(message => message.command === 'pr.initialize')?.pullrequest?.title, model.title);
		});

		it('typesets math in the description with the Markdown Math styles', async function () {
			if (!vscode.extensions.getExtension(MARKDOWN_MATH_EXTENSION_ID)) {
				this.skip();
			}
			const { model, openPanel, messages, webviewPanel } = fixture();
			model.bodyHTML = '<p dir="auto">Area <math-renderer class="js-inline-math" style="display: inline-block" data-run-id="1">$\\pi r^2$</math-renderer></p>';
			await openPanel();

			const bodyHTML = messages.find(message => message.command === 'pr.initialize')?.pullrequest?.bodyHTML;
			assert.match(bodyHTML ?? '', /^<p dir="auto">Area <span class="katex">[\s\S]*<\/span><\/p>$/);
			for (const style of getMathStyleUris()) {
				assert.ok(webviewPanel.webview.html.includes(webviewPanel.webview.asWebviewUri(style).toString()));
			}
			assert.ok(webviewPanel.webview.html.includes(`font-src ${webviewPanel.webview.cspSource};`));
			assert.deepStrictEqual(webviewPanel.webview.options.localResourceRoots?.map(root => root.toString()), [
				vscode.Uri.joinPath(EXTENSION_URI, 'dist').toString(),
				...getMathResourceRoots().map(root => root.toString()),
			]);
		});

		it('does not initialize a closed panel when its model resolves', async function () {
			const { model, openPanel, messages, webviewPanel, getAssignableUsers } = fixture();
			let resolveModel!: (model: TItem) => void;
			const opening = openPanel(new Promise<TItem>(resolve => resolveModel = resolve));
			webviewPanel.dispose();
			resolveModel(model);
			await opening;

			assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
			sinon.assert.notCalled(getAssignableUsers);
		});

		it('does not overwrite a newer model when an older lookup finishes', async function () {
			const { model, openPanel, messages, getAssignableUsers } = fixture();
			let resolveModel!: (model: TItem) => void;
			const opening = openPanel(new Promise<TItem>(resolve => resolveModel = resolve));
			await openPanel();
			messages.length = 0;
			resolveModel(model);
			await opening;

			assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
			sinon.assert.calledOnce(getAssignableUsers);
		});

		it('skips an older repository lookup while a newer model lookup is still pending', async function () {
			const { model, getRepository, getPreview, openPanel } = fixture();
			let resolveRepository!: (repository: MockGitHubRepository) => void;
			let resolveFirst!: (model: TItem) => void;
			let resolveSecond!: (model: TItem) => void;
			getRepository.onFirstCall().returns(new Promise(resolve => resolveRepository = resolve));
			const first = openPanel(new Promise<TItem>(resolve => resolveFirst = resolve));
			const second = openPanel(new Promise<TItem>(resolve => resolveSecond = resolve));
			try {
				await new Promise(resolve => setImmediate(resolve));
				sinon.assert.calledOnce(getPreview);
				resolveRepository(repo);
				await new Promise(resolve => setImmediate(resolve));
				sinon.assert.calledOnce(getPreview);
			} finally {
				resolveRepository(repo);
				resolveFirst(model);
				resolveSecond(model);
				await Promise.all([first, second]);
			}
		});

		for (const state of ['initialized', 'disposed']) {
			it(`skips the preview query when repository lookup finishes after the load is ${state}`, async function () {
				const { model, getRepository, getPreview, openPanel, webviewPanel } = fixture();
				let resolveRepository!: (repository: MockGitHubRepository) => void;
				let resolveModel!: (model: TItem) => void;
				getRepository.onFirstCall().returns(new Promise(resolve => resolveRepository = resolve));
				const opening = openPanel(new Promise<TItem>(resolve => resolveModel = resolve));
				try {
					sinon.assert.calledOnce(getRepository);
					if (state === 'disposed') {
						webviewPanel.dispose();
					}
					resolveModel(model);
					await opening;
				} finally {
					resolveRepository(repo);
					resolveModel(model);
					await opening;
				}
				await new Promise(resolve => setImmediate(resolve));
				sinon.assert.notCalled(getPreview);
			});
		}
	}

	describe('checkout status', function () {
		describe('remote-only manager upgrades', function () {
			let panel: TestPullRequestOverviewPanel;
			let model: PullRequestModel;
			let temporaryManager: FolderRepositoryManager;
			let discovered: boolean;
			let postMessage: SinonStub;

			beforeEach(function () {
				discovered = false;
				sinon.stub(pullRequestManager, 'gitHubRepositories').get(() => discovered ? [repo] : []);
				repositoriesManager.insertFolderManager(pullRequestManager);
				PullRequestOverviewPanel.registerGlobalCommands(context, telemetry, repositoriesManager);
				const resolver = new FolderRepositoryManagerResolver(context, repositoriesManager, telemetry);
				context.subscriptions.push(resolver);
				temporaryManager = resolver.getRemoteOnlyManager();
				model = new PullRequestModel(credentialStore, telemetry, repo, remote,
					convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
				panel = new TestPullRequestOverviewPanel(telemetry, temporaryManager);
				panel.setItem(model);
				context.subscriptions.push(panel);
				postMessage = sinon.stub(panel, '_postMessage').resolves();
			});

			it('keeps the temporary manager when the repository has not been discovered', async function () {
				const openChanges = sinon.stub(PullRequestModel, 'openChanges').resolves();
				const reply = sinon.stub(panel, '_replyMessage').resolves();
				const message = { req: 'changes', command: 'pr.open-changes', args: undefined };

				await panel._onDidReceiveMessage(message);

				assert.strictEqual(panel.folderRepositoryManager, temporaryManager);
				assert.ok(panel.folderRepositoryManager.repository instanceof RemoteOnlyRepository);
				sinon.assert.calledWithExactly(openChanges, temporaryManager, model, false);
				sinon.assert.calledWithExactly(reply, message, {});
			});

			it('upgrades on an operation after discovery without needing a checkout event', async function () {
				const openChanges = sinon.stub(PullRequestModel, 'openChanges').resolves();
				sinon.stub(panel, '_replyMessage').resolves();
				discovered = true;

				await panel._onDidReceiveMessage({ req: 'changes', command: 'pr.open-changes', args: { openToTheSide: true } });

				assert.strictEqual(panel.folderRepositoryManager, pullRequestManager);
				sinon.assert.calledWithExactly(openChanges, pullRequestManager, model, true);
			});

			it('checks out main and cleans up through the upgraded local manager', async function () {
				await pullRequestManager.repository.createBranch('pr-branch', true);
				await pullRequestManager.repository.createBranch('main', false);
				await pullRequestManager.repository.setBranchUpstream('main', 'refs/remotes/origin/main');
				pullRequestManager.activePullRequest = model;
				assert.strictEqual(panel.folderRepositoryManager, temporaryManager);
				discovered = true;
				const checkout = sinon.spy(pullRequestManager, 'checkoutDefaultBranch');
				const cleanup = sinon.stub(pullRequestManager, 'cleanupAfterPullRequest').resolves();
				const reply = sinon.stub(panel, '_replyMessage').resolves();
				const message = { req: 'exit', command: 'pr.checkout-default-branch', args: 'main' };

				await panel._onDidReceiveMessage(message);

				assert.strictEqual(pullRequestManager.repository.state.HEAD?.name, 'main');
				assert.strictEqual(panel.folderRepositoryManager, pullRequestManager);
				sinon.assert.calledWithExactly(checkout, 'main', model);
				sinon.assert.calledWithExactly(cleanup, 'pr-branch', model);
				sinon.assert.calledWithExactly(reply, message, {});
			});

			it('checks out a restored remote-only model through the upgraded local manager', async function () {
				const services = panelServices ??= stubPanelServices();
				services.models.set(model.number, model);
				stubModelServices(model);
				const restoredRemote = new GitHubRemote(remote.repositoryName, remote.url, new Protocol(remote.url), GitHubServerType.GitHubDotCom);
				const restoredRepository = new MockGitHubRepository(restoredRemote, credentialStore, telemetry, sinon);
				context.subscriptions.push(restoredRepository);
				const restoredModel = new PullRequestModel(credentialStore, telemetry, restoredRepository, restoredRemote,
					convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(model.number).build(), restoredRepository));
				panel.setItem(restoredModel);
				discovered = true;
				const pick = sinon.stub(vscode.commands, 'executeCommand').callThrough().withArgs('pr.pick').callsFake(async (_command: string, pullRequest: PullRequestModel) => {
					// Review managers only match models from their own repositories.
					if (pullRequest === model) {
						pullRequestManager.activePullRequest = model;
					}
				});
				const reply = sinon.stub(panel, '_replyMessage').resolves();
				const message = { req: 'checkout', command: 'pr.checkout', args: undefined };

				await panel._onDidReceiveMessage(message);

				sinon.assert.calledWithExactly(services.resolvePullRequest, remote.owner, remote.repositoryName, model.number, true, 'overview');
				sinon.assert.calledOnce(pick);
				sinon.assert.calledWithExactly(pick, 'pr.pick', model);
				sinon.assert.calledWithMatch(postMessage, { command: 'pr.initialize', pullrequest: sinonMatch({ isCurrentlyCheckedOut: false }) });
				sinon.assert.calledWithMatch(postMessage, { command: 'pr.update-checkout-status', isCurrentlyCheckedOut: true });
				sinon.assert.calledWithExactly(reply, message, { isCurrentlyCheckedOut: true });

				const openChanges = sinon.stub(PullRequestModel, 'openChanges').resolves();
				await panel._onDidReceiveMessage({ req: 'changes', command: 'pr.open-changes', args: undefined });
				sinon.assert.calledWithExactly(openChanges, pullRequestManager, model, false);
			});

			it('updates checkout status and moves listeners when the local repository becomes active', function () {
				discovered = true;
				pullRequestManager.activePullRequest = model;

				assert.strictEqual(panel.folderRepositoryManager, pullRequestManager);
				sinon.assert.calledOnce(postMessage);
				sinon.assert.calledWithMatch(postMessage, { command: 'pr.update-checkout-status', isCurrentlyCheckedOut: true });
				postMessage.resetHistory();
				temporaryManager.activePullRequest = model;
				sinon.assert.notCalled(postMessage);
				pullRequestManager.activePullRequest = undefined;
				sinon.assert.calledOnce(postMessage);
				sinon.assert.calledWithMatch(postMessage, { command: 'pr.update-checkout-status', isCurrentlyCheckedOut: false });
			});

			it('retains the upgraded local manager without looking it up again', function () {
				discovered = true;
				assert.strictEqual(panel.folderRepositoryManager, pullRequestManager);
				const lookup = sinon.spy(repositoriesManager, 'getManagerForRepository');
				discovered = false;

				assert.strictEqual(panel.folderRepositoryManager, pullRequestManager);
				sinon.assert.notCalled(lookup);
			});

			it('upgrades safely on the first access after the panel identity is set', function () {
				panel.dispose();
				discovered = true;
				panel = new TestPullRequestOverviewPanel(telemetry, temporaryManager);
				context.subscriptions.push(panel);
				assert.strictEqual(panel.folderRepositoryManager, temporaryManager);
				panel.setItem(model);
				postMessage = sinon.stub(panel, '_postMessage').resolves();

				assert.strictEqual(panel.folderRepositoryManager, pullRequestManager);
				pullRequestManager.activePullRequest = model;
				sinon.assert.calledOnce(postMessage);
			});
		});

		describe('repository ownership', function () {
			let panel: TestPullRequestOverviewPanel;
			let model: PullRequestModel;
			let postMessage: SinonStub;

			beforeEach(async function () {
				await pullRequestManager.repository.addRemote('origin', remote.url);
				repositoriesManager.insertFolderManager(pullRequestManager);
				sinon.stub(pullRequestManager, 'gitHubRepositories').get(() => [repo]);
				const resolver = new FolderRepositoryManagerResolver(context, repositoriesManager, telemetry);
				context.subscriptions.push(resolver);
				const manager = resolver.getManagerForRepository(remote.owner, remote.repositoryName);
				assert.strictEqual(manager, pullRequestManager);
				PullRequestOverviewPanel.registerGlobalCommands(context, telemetry, repositoriesManager);
				model = new PullRequestModel(credentialStore, telemetry, repo, remote,
					convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
				panel = new TestPullRequestOverviewPanel(telemetry, manager);
				panel.setItem(model);
				context.subscriptions.push(panel);
				postMessage = sinon.stub(panel, '_postMessage').resolves();
			});

			it('checks out the default branch through the selected local manager', async function () {
				await pullRequestManager.repository.createBranch('pr-branch', true);
				await pullRequestManager.repository.createBranch('main', false);
				await pullRequestManager.repository.setBranchUpstream('main', 'refs/remotes/origin/main');
				pullRequestManager.activePullRequest = model;
				const checkout = sinon.spy(pullRequestManager, 'checkoutDefaultBranch');
				const cleanup = sinon.stub(pullRequestManager, 'cleanupAfterPullRequest').resolves();
				const reply = sinon.stub(panel, '_replyMessage').resolves();
				const message = { req: 'exit', command: 'pr.checkout-default-branch', args: 'main' };

				await panel._onDidReceiveMessage(message);

				assert.strictEqual(pullRequestManager.repository.state.HEAD?.name, 'main');
				sinon.assert.calledWithExactly(checkout, 'main', model);
				sinon.assert.calledWithExactly(cleanup, 'pr-branch', model);
				sinon.assert.calledWithExactly(reply, message, {});
			});

			it('does not change ownership when the same PR becomes active in another local repository', function () {
				const otherRepository = new MockRepository();
				otherRepository.rootUri = vscode.Uri.file('/other');
				const otherManager = new FolderRepositoryManager(2, context, otherRepository, telemetry,
					new GitApiImpl(repositoriesManager), credentialStore, new CreatePullRequestHelper(), mockThemeWatcher);
				repositoriesManager.insertFolderManager(otherManager);

				otherManager.activePullRequest = model;

				assert.strictEqual(panel.folderRepositoryManager, pullRequestManager);
				sinon.assert.calledWithMatch(postMessage, { command: 'pr.update-checkout-status', isCurrentlyCheckedOut: false });
				postMessage.resetHistory();
				pullRequestManager.activePullRequest = model;
				sinon.assert.calledOnce(postMessage);
				sinon.assert.calledWithMatch(postMessage, { command: 'pr.update-checkout-status', isCurrentlyCheckedOut: true });
			});

			it('reports checkout in the local repository when the checkout command completes', async function () {
				const executeCommand = sinon.stub(vscode.commands, 'executeCommand').callThrough();
				executeCommand.withArgs('pr.pick', model).callsFake(async () => {
					pullRequestManager.activePullRequest = model;
				});
				const reply = sinon.stub(panel, '_replyMessage').resolves();
				const message = { req: 'checkout', command: 'pr.checkout', args: undefined };

				await panel._onDidReceiveMessage(message);
				await new Promise(resolve => setImmediate(resolve));

				sinon.assert.calledWithExactly(reply, message, { isCurrentlyCheckedOut: true });
				assert.strictEqual(panel.folderRepositoryManager, pullRequestManager);
			});

			it('retains its original manager when an existing panel is reopened with a different manager', async function () {
				panel.dispose();
				const opened = await createPanel();
				const remoteRepository = new RemoteOnlyRepository();
				const otherManager = new FolderRepositoryManager(1, context, remoteRepository, telemetry,
					new GitApiImpl(repositoriesManager), credentialStore, new CreatePullRequestHelper(), mockThemeWatcher);
				context.subscriptions.push(remoteRepository, otherManager);
				opened.currentUser.resetHistory();
				const identity = { owner: remote.owner, repo: remote.repositoryName, number: opened.model.number };

				await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, otherManager, identity, opened.model);

				assert.strictEqual(PullRequestOverviewPanel.findPanel(identity.owner, identity.repo, identity.number), opened.panel);
				sinon.assert.calledOnce(opened.currentUser);
			});
		});

		for (const initiallyCheckedOut of [false, true]) {
			it(`initializes with the latest checkout state when ${initiallyCheckedOut ? 'leaving' : 'entering'} review mode during loading`, async function () {
				const model = new PullRequestModel(credentialStore, telemetry, repo, remote,
					convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
				const identity = { owner: remote.owner, repo: remote.repositoryName, number: model.number };
				pullRequestManager.activePullRequest = initiallyCheckedOut ? model : undefined;
				sinon.stub(pullRequestManager, 'getCurrentUser').resolves(model.author);
				sinon.stub(model, 'getStack').resolves(undefined);
				sinon.stub(model, 'getTimelineEvents').resolves([]);
				sinon.stub(model, 'getReviewRequests').resolves([]);
				sinon.stub(model, 'validateDraftMode').resolves(false);
				sinon.stub(model, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);
				const panel = new TestPullRequestOverviewPanel(telemetry, pullRequestManager);
				context.subscriptions.push(panel);
				const postMessage = sinon.spy(panel, '_postMessage');
				let releaseBody: (bodyHTML: string | undefined) => void;
				const blockedBody = new Promise<string | undefined>(resolve => releaseBody = resolve);
				let bodyProcessingStarted: () => void;
				const bodyStarted = new Promise<void>(resolve => bodyProcessingStarted = resolve);
				sinon.stub(panel, 'processLinksInBodyHtml').callsFake(() => {
					bodyProcessingStarted();
					return blockedBody;
				});

				const opening = panel.updateWithIdentity(identity, model);
				await bodyStarted;
				pullRequestManager.activePullRequest = initiallyCheckedOut ? undefined : model;
				releaseBody!(model.bodyHTML);
				await opening;

				const calls = postMessage.getCalls();
				const checkoutUpdate = calls.find(call => call.args[0].command === 'pr.update-checkout-status');
				assert(checkoutUpdate);
				assert.strictEqual(checkoutUpdate.args[0].isCurrentlyCheckedOut, !initiallyCheckedOut);
				const initialize = calls.find(call => call.args[0].command === 'pr.initialize');
				assert(initialize);
				assert.strictEqual(initialize.args[0].pullrequest?.isCurrentlyCheckedOut, !initiallyCheckedOut);
				assert(calls.indexOf(checkoutUpdate) < calls.indexOf(initialize));
			});
		}
	});

	describe('createOrShow', function () {
		it('creates a new panel', async function () {
			assert.strictEqual(PullRequestOverviewPanel.findPanel('aaa', 'bbb', 1000), undefined);
			const createWebviewPanel = sinon.spy(vscode.window, 'createWebviewPanel');

			repo.addGraphQLPullRequest(builder => {
				builder.pullRequest(response => {
					response.repository(r => {
						r.pullRequest(pr => pr.number(1000));
					});
				});
			});

			const prItem = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo);
			const prModel = new PullRequestModel(credentialStore, telemetry, repo, remote, prItem);
			const identity = { owner: prModel.remote.owner, repo: prModel.remote.repositoryName, number: prModel.number };

			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, prModel);

			assert(
				createWebviewPanel.calledWith(sinonMatch.string, '#1000', vscode.ViewColumn.One, {
					enableScripts: true,
					retainContextWhenHidden: true,
					localResourceRoots: [vscode.Uri.joinPath(EXTENSION_URI, 'dist'), ...getMathResourceRoots()],
					enableFindWidget: true
				}),
			);
			assert.notStrictEqual(PullRequestOverviewPanel.findPanel('aaa', 'bbb', 1000), undefined);
		});

		it('uses a serializer-provided panel when no panel is cached', async function () {
			const prItem = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo);
			const prModel = new PullRequestModel(credentialStore, telemetry, repo, remote, prItem);
			const identity = { owner: prModel.remote.owner, repo: prModel.remote.repositoryName, number: prModel.number };
			const restoredWebviewPanel = vscode.window.createWebviewPanel(PullRequestOverviewPanel.viewType, '#1000', vscode.ViewColumn.One, {});

			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, prModel, false, true, restoredWebviewPanel);

			const restoredPanel = PullRequestOverviewPanel.findPanel(identity.owner, identity.repo, identity.number);
			assert.strictEqual((restoredPanel as any)._panel, restoredWebviewPanel);
			restoredWebviewPanel.dispose();
		});

		it('clears all open pull request panels', function () {
			const dispose = sinon.spy();
			(PullRequestOverviewPanel as any)._panels.set(panelKey('aaa', 'bbb', 1000), { dispose });

			PullRequestOverviewPanel.clearAll();

			assert.strictEqual(dispose.calledOnce, true);
			assert.strictEqual(PullRequestOverviewPanel.findPanel('aaa', 'bbb', 1000), undefined);
		});

		it('builds the active PR URL before the PR has loaded', async function () {
			repo.addGraphQLPullRequest(builder => {
				builder.pullRequest(response => {
					response.repository(r => {
						r.pullRequest(pr => pr.number(1000));
					});
				});
			});

			const prItem = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo);
			const prModel = new PullRequestModel(credentialStore, telemetry, repo, remote, prItem);
			const identity = { owner: prModel.remote.owner, repo: prModel.remote.repositoryName, number: prModel.number };

			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, prModel);
			const panel = PullRequestOverviewPanel.findPanel(identity.owner, identity.repo, identity.number)!;
			sinon.stub(PullRequestOverviewPanel, 'getActivePanel').returns(panel);
			(pullRequestManager as any)._githubRepositories = [repo];
			(panel as any)._item = undefined;

			assert.strictEqual(PullRequestOverviewPanel.getCurrentPullRequestUrl()?.toString(), 'https://github.com/aaa/bbb/pull/1000');
		});

		it('reveals an existing panel for the same PR', async function () {
			const createWebviewPanel = sinon.spy(vscode.window, 'createWebviewPanel');

			repo.addGraphQLPullRequest(builder => {
				builder.pullRequest(response => {
					response.repository(r => {
						r.pullRequest(pr => pr.number(1000));
					});
				});
			});
			repo.addGraphQLPullRequest(builder => {
				builder.pullRequest(response => {
					response.repository(r => {
						r.pullRequest(pr => pr.number(2000));
					});
				});
			});

			const prItem0 = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo);
			const prModel0 = new PullRequestModel(credentialStore, telemetry, repo, remote, prItem0);
			const identity0 = { owner: prModel0.remote.owner, repo: prModel0.remote.repositoryName, number: prModel0.number };
			const resolveStub = sinon.stub(pullRequestManager, 'resolvePullRequest').resolves(prModel0);
			sinon.stub(prModel0, 'getReviewRequests').resolves([]);
			sinon.stub(prModel0, 'getTimelineEvents').resolves([]);
			sinon.stub(prModel0, 'validateDraftMode').resolves(true);
			sinon.stub(prModel0, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);
			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity0, prModel0);

			const panel0 = PullRequestOverviewPanel.findPanel(identity0.owner, identity0.repo, identity0.number);
			assert.notStrictEqual(panel0, undefined);
			assert.strictEqual(createWebviewPanel.callCount, 1);
			assert.strictEqual(panel0!.getCurrentTitle(), '#1000 New feature');

			// Opening the same PR again should reuse the existing panel
			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity0, prModel0);

			assert.strictEqual(panel0, PullRequestOverviewPanel.findPanel(identity0.owner, identity0.repo, identity0.number));
			assert.strictEqual(createWebviewPanel.callCount, 1);

			const restoredWebviewPanel = vscode.window.createWebviewPanel(PullRequestOverviewPanel.viewType, '#1000', vscode.ViewColumn.One, {});
			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity0, prModel0, false, true, restoredWebviewPanel);

			const restoredPanel = PullRequestOverviewPanel.findPanel(identity0.owner, identity0.repo, identity0.number);
			assert.notStrictEqual(restoredPanel, panel0);
			assert.strictEqual((restoredPanel as any)._panel, restoredWebviewPanel);
			restoredWebviewPanel.dispose();
		});

		it('coalesces an update requested during initialization', async function () {
			const firstItem = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).title('Initial title').build(), repo);
			const firstModel = new PullRequestModel(credentialStore, telemetry, repo, remote, firstItem);
			const updatedItem = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).title('Updated title').build(), repo);
			const updatedModel = new PullRequestModel(credentialStore, telemetry, repo, remote, updatedItem);
			const identity = { owner: firstModel.remote.owner, repo: firstModel.remote.repositoryName, number: firstModel.number };
			let releaseInitialization: (defaultBranch: string) => void;
			const blockedInitialization = new Promise<string>(resolve => releaseInitialization = resolve);
			sinon.stub(pullRequestManager, 'getPullRequestRepositoryDefaultBranch')
				.onFirstCall().returns(blockedInitialization)
				.onSecondCall().resolves('main');
			for (const model of [firstModel, updatedModel]) {
				sinon.stub(model, 'getReviewRequests').resolves([]);
				sinon.stub(model, 'getTimelineEvents').resolves([]);
				sinon.stub(model, 'validateDraftMode').resolves(false);
				sinon.stub(model, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);
			}

			const initialOpen = PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, firstModel);
			await new Promise(resolve => setImmediate(resolve));
			const updatedOpen = PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, updatedModel);
			releaseInitialization!('main');
			await Promise.all([initialOpen, updatedOpen]);

			const panel = PullRequestOverviewPanel.findPanel(identity.owner, identity.repo, identity.number);
			assert.strictEqual(panel?.getCurrentTitle(), '#1000 Updated title');
			assert.strictEqual(panel?.getCurrentItem(), updatedModel);
		});

		it('does not post a stale timeline after a newer update', async function () {
			const firstItem = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).title('Initial title').build(), repo);
			const firstModel = new PullRequestModel(credentialStore, telemetry, repo, remote, firstItem);
			const updatedItem = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).title('Updated title').build(), repo);
			const updatedModel = new PullRequestModel(credentialStore, telemetry, repo, remote, updatedItem);
			const identity = { owner: firstModel.remote.owner, repo: firstModel.remote.repositoryName, number: firstModel.number };
			const staleEvents: TimelineEvent[] = [];
			let resolveTimeline: (events: TimelineEvent[]) => void;
			const timelinePromise = new Promise<TimelineEvent[]>(resolve => resolveTimeline = resolve);
			sinon.stub(firstModel, 'getReviewRequests').resolves([]);
			sinon.stub(firstModel, 'getTimelineEvents').returns(timelinePromise);
			sinon.stub(firstModel, 'validateDraftMode').resolves(false);
			sinon.stub(firstModel, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);
			sinon.stub(updatedModel, 'getReviewRequests').resolves([]);
			sinon.stub(updatedModel, 'getTimelineEvents').resolves([]);
			sinon.stub(updatedModel, 'validateDraftMode').resolves(false);
			sinon.stub(updatedModel, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);

			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, firstModel);
			const panel = PullRequestOverviewPanel.findPanel(identity.owner, identity.repo, identity.number)!;
			let releaseTimelineProcessing: () => void;
			const timelineProcessingBlocked = new Promise<void>(resolve => releaseTimelineProcessing = resolve);
			sinon.stub(panel as any, 'processTimelineEvents').callsFake(async (events: TimelineEvent[]) => {
				if (events === staleEvents) {
					await timelineProcessingBlocked;
				}
				return events;
			});
			const postMessage = sinon.spy(panel as any, '_postMessage');

			resolveTimeline!(staleEvents);
			await new Promise(resolve => setImmediate(resolve));
			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, updatedModel);
			releaseTimelineProcessing!();
			await new Promise(resolve => setImmediate(resolve));

			const postedStaleTimeline = postMessage.getCalls().some(call =>
				call.args[0]?.command === 'pr.update' && call.args[0].pullrequest?.events === staleEvents
			);
			assert.strictEqual(postedStaleTimeline, false);
		});

		it('creates separate panels for different PRs', async function () {
			const createWebviewPanel = sinon.spy(vscode.window, 'createWebviewPanel');

			repo.addGraphQLPullRequest(builder => {
				builder.pullRequest(response => {
					response.repository(r => {
						r.pullRequest(pr => pr.number(1000));
					});
				});
			});
			repo.addGraphQLPullRequest(builder => {
				builder.pullRequest(response => {
					response.repository(r => {
						r.pullRequest(pr => pr.number(2000));
					});
				});
			});

			const prItem0 = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo);
			const prModel0 = new PullRequestModel(credentialStore, telemetry, repo, remote, prItem0);
			const identity0 = { owner: prModel0.remote.owner, repo: prModel0.remote.repositoryName, number: prModel0.number };
			const resolveStub = sinon.stub(pullRequestManager, 'resolvePullRequest').resolves(prModel0);
			sinon.stub(prModel0, 'getReviewRequests').resolves([]);
			sinon.stub(prModel0, 'getTimelineEvents').resolves([]);
			sinon.stub(prModel0, 'validateDraftMode').resolves(true);
			sinon.stub(prModel0, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);
			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity0, prModel0);

			const panel0 = PullRequestOverviewPanel.findPanel(identity0.owner, identity0.repo, identity0.number);
			assert.notStrictEqual(panel0, undefined);
			assert.strictEqual(createWebviewPanel.callCount, 1);

			const prItem1 = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(2000).build(), repo);
			const prModel1 = new PullRequestModel(credentialStore, telemetry, repo, remote, prItem1);
			const identity1 = { owner: prModel1.remote.owner, repo: prModel1.remote.repositoryName, number: prModel1.number };
			resolveStub.resolves(prModel1);
			sinon.stub(prModel1, 'getReviewRequests').resolves([]);
			sinon.stub(prModel1, 'getTimelineEvents').resolves([]);
			sinon.stub(prModel1, 'validateDraftMode').resolves(true);
			sinon.stub(prModel1, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);
			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity1, prModel1);

			const panel1 = PullRequestOverviewPanel.findPanel(identity1.owner, identity1.repo, identity1.number);
			assert.notStrictEqual(panel1, undefined);
			assert.notStrictEqual(panel0, panel1);
			assert.strictEqual(createWebviewPanel.callCount, 2);
			assert.strictEqual(panel0!.getCurrentTitle(), '#1000 New feature');
			assert.strictEqual(panel1!.getCurrentTitle(), '#2000 New feature');
		});
	});

	describe('deferred assignable users', function () {
		let prModel: PullRequestModel;
		let webviewPanel: vscode.WebviewPanel;
		let messages: { command: string; pullrequest?: Partial<PullRequest> }[];
		let onDidReceiveMessage: vscode.EventEmitter<{ command: string; args?: { url: string } }>;
		let onDidChangeViewState: vscode.EventEmitter<vscode.WebviewPanelOnDidChangeViewStateEvent>;
		let pollInterval: number;
		let resolveUsers: (users: { [key: string]: IAccount[] }) => void;
		let rejectUsers: (error: Error) => void;
		let usersPromise: Promise<{ [key: string]: IAccount[] }>;
		let getAssignableUsers: SinonStub<Parameters<FolderRepositoryManager['getAssignableUsers']>, ReturnType<FolderRepositoryManager['getAssignableUsers']>>;
		let getReviewRequests: SinonStub<[], ReturnType<PullRequestModel['getReviewRequests']>>;
		let getPreview: SinonStub<Parameters<GitHubRepository['getPullRequestPreview']>, Promise<PullRequestPreview>>;
		let getRepository: SinonStub<Parameters<FolderRepositoryManager['createGitHubRepositoryFromOwnerName']>, ReturnType<FolderRepositoryManager['createGitHubRepositoryFromOwnerName']>>;
		let getRepositoryAccess: SinonStub<Parameters<FolderRepositoryManager['getPullRequestRepositoryAccessAndMergeMethods']>, ReturnType<FolderRepositoryManager['getPullRequestRepositoryAccessAndMergeMethods']>>;
		let getMergeQueueMethod: SinonStub;
		let getMergeability: SinonStub<[], ReturnType<PullRequestModel['getMergeability']>>;
		const preview: PullRequestPreview = {
			number: 1000, title: 'Preview title', titleHTML: 'Preview title',
			body: 'Preview description', bodyHTML: '<p>Preview description</p>', url: 'https://github.com/aaa/bbb/pull/1000',
			author: COPILOT_REVIEWER_ACCOUNT, createdAt: '2026-10-01T10:00:00Z',
			state: GithubItemStateEnum.Open, isDraft: false, base: 'aaa/bbb:main', head: 'aaa/bbb:feature',
		};

		beforeEach(function () {
			const prItem = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo);
			prModel = new PullRequestModel(credentialStore, telemetry, repo, remote, prItem);
			getRepository = sinon.stub(pullRequestManager, 'createGitHubRepositoryFromOwnerName').resolves(repo);
			getPreview = sinon.stub(repo, 'getPullRequestPreview').resolves(preview);
			getRepositoryAccess = sinon.stub(pullRequestManager, 'getPullRequestRepositoryAccessAndMergeMethods').resolves({
				hasWritePermission: true,
				mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
				viewerCanAutoMerge: false,
			});
			sinon.stub(pullRequestManager, 'getCurrentUser').resolves(prModel.author);
			sinon.stub(prModel, 'canEdit').resolves(true);
			getReviewRequests = sinon.stub(prModel, 'getReviewRequests').resolves([]);
			sinon.stub(prModel, 'getTimelineEvents').resolves([]);
			sinon.stub(prModel, 'validateDraftMode').resolves(false);
			sinon.stub(prModel, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);
			getMergeability = sinon.stub(prModel, 'getMergeability').resolves({ mergeability: PullRequestMergeability.Mergeable });
			sinon.stub(pullRequestManager, 'getBranchNameForPullRequest').resolves(undefined);
			getMergeQueueMethod = sinon.stub(pullRequestManager, 'mergeQueueMethodForBranch').resolves(undefined);
			sinon.stub(pullRequestManager, 'isHeadUpToDateWithBase').resolves(true);
			sinon.stub(pullRequestManager, 'getPreferredEmail').resolves(undefined);
			sinon.stub(pullRequestManager, 'checkBranchUpToDate').resolves();
			usersPromise = new Promise((resolve, reject) => {
				resolveUsers = resolve;
				rejectUsers = reject;
			});
			getAssignableUsers = sinon.stub(pullRequestManager, 'getAssignableUsers').returns(usersPromise);

			messages = [];
			webviewPanel = vscode.window.createWebviewPanel(PullRequestOverviewPanel.viewType, '#1000', vscode.ViewColumn.One, {});
			onDidReceiveMessage = new vscode.EventEmitter();
			onDidChangeViewState = new vscode.EventEmitter();
			pollInterval = 1000 * (vscode.workspace.getConfiguration().get<number>('githubPullRequests.webviewRefreshInterval') || 60);
			context.subscriptions.push(webviewPanel, onDidReceiveMessage, onDidChangeViewState);
			sinon.stub(webviewPanel.webview, 'onDidReceiveMessage').callsFake(onDidReceiveMessage.event);
			sinon.stub(webviewPanel, 'onDidChangeViewState').callsFake(onDidChangeViewState.event);
			sinon.stub(webviewPanel.webview, 'postMessage').callsFake(async message => {
				messages.push(message.res);
				return true;
			});
		});

		async function openPanel(model: PullRequestModel | Promise<PullRequestModel> = prModel): Promise<void> {
			const identity = { owner: remote.owner, repo: remote.repositoryName, number: prModel.number };
			const opening = PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, model, false, true, webviewPanel);
			onDidReceiveMessage.fire({ command: 'ready' });
			await opening;
			await new Promise(resolve => setImmediate(resolve));
		}

		afterEach(async function () {
			resolveUsers({});
			await new Promise(resolve => setImmediate(resolve));
		});

		previewLoadingTests(() => ({ model: prModel, preview, getPreview, getRepository, getRepositoryAccess, getAssignableUsers, openPanel, messages, webviewPanel }));

		describe('branch labels', function () {
			const initialized = () => messages.find(message => message.command === 'pr.initialize')?.pullrequest;
			const branchLabels = () => [initialized()?.base, initialized()?.head];

			beforeEach(function () {
				sinon.stub(pullRequestManager, 'gitHubRepositories').get(() => [repo]);
				repositoriesManager.insertFolderManager(pullRequestManager);
				PullRequestOverviewPanel.registerGlobalCommands(context, telemetry, repositoriesManager);
			});

			function insertOtherFolder(gitHubRepositories: GitHubRepository[]): void {
				const otherRepository = new MockRepository();
				otherRepository.rootUri = vscode.Uri.file('/other');
				const otherManager = new FolderRepositoryManager(1, context, otherRepository, telemetry, new GitApiImpl(repositoriesManager), credentialStore, new CreatePullRequestHelper(), mockThemeWatcher);
				context.subscriptions.push(otherManager);
				sinon.stub(otherManager, 'gitHubRepositories').get(() => gitHubRepositories);
				repositoriesManager.insertFolderManager(otherManager);
			}

			it('shows only the branch names in a single-repo workspace', async function () {
				await openPanel(Promise.resolve(prModel));

				assert.deepStrictEqual(branchLabels(), ['new-feature', 'new-feature']);
				assert.strictEqual(initialized()?.qualifiedHead, 'octocat/bbb:new-feature', 'the merge commit title keeps the owner and repository');
				sinon.assert.calledWithExactly(getPreview, 1000, false);
			});

			it('shows the repository name in a multi-repo workspace', async function () {
				insertOtherFolder([repo]);

				await openPanel(Promise.resolve(prModel));

				assert.deepStrictEqual(branchLabels(), ['bbb:new-feature', 'bbb:new-feature']);
				sinon.assert.calledWithExactly(getPreview, 1000, true);
			});

			it('does not count a workspace folder without a GitHub repository', async function () {
				insertOtherFolder([]);

				await openPanel();

				assert.deepStrictEqual(branchLabels(), ['new-feature', 'new-feature']);
			});

			it('shows the owners when the pull request is from a fork', async function () {
				prModel.update(convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000)
					.head(h => h.ref('feature').repo((r: RepositoryBuilder) => r.owner(o => o.login('contributor'))))
					.build(), repo));

				await openPanel();

				assert.deepStrictEqual(branchLabels(), ['octocat:new-feature', 'contributor:feature']);
				assert.strictEqual(initialized()?.qualifiedHead, 'contributor/bbb:feature');
			});
		});

		describe('whether the pull request is from another repository', function () {
			const isCrossRepository = () => messages.find(message => message.command === 'pr.initialize')?.pullrequest?.isCrossRepository;

			it('is not for a branch in the same repository', async function () {
				await openPanel();

				assert.strictEqual(isCrossRepository(), false);
			});

			it('is for a fork', async function () {
				prModel.update(convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000)
					.head(h => h.repo((r: RepositoryBuilder) => r.clone_url('https://github.com/contributor/reponame.git')))
					.build(), repo));

				await openPanel();

				assert.strictEqual(isCrossRepository(), true);
			});
		});

		it('loads the stack while the rest of the page loads, and shows it after the page', async function () {
			const getStack = sinon.stub(prModel, 'getStack').resolves(undefined);
			let releaseAccess!: () => void;
			const accessRequested = new Promise<void>(requested => {
				getRepositoryAccess.callsFake(() => {
					requested();
					return new Promise(resolve => {
						releaseAccess = () => resolve({
							hasWritePermission: true,
							mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
							viewerCanAutoMerge: false,
						});
					});
				});
			});

			const opening = openPanel();
			await accessRequested;

			assert(getStack.calledOnce, 'the stack loads while the page does');
			assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
			releaseAccess();
			await opening;

			const initialize = messages.findIndex(message => message.command === 'pr.initialize');
			const shown = messages.findIndex(message => !!message.pullrequest?.stackLoaded);
			assert.notStrictEqual(initialize, -1);
			assert(shown > initialize, 'the stack is shown after the page');
			assert(getStack.calledOnce, 'the stack is not loaded again');
		});

		describe('stack loaded with the pull request', function () {
			function entry(position: number, number: number, mergeable = PullRequestMergeability.Unknown): PullRequestStack['pullRequests'][number] {
				return {
					position, number, title: `Change ${number}`, url: `https://github.com/aaa/bbb/pull/${number}`, head: `D${position}`,
					state: GithubItemStateEnum.Open, isDraft: false, mergeable,
				};
			}
			/** What GitHub returns with the pull request: the stack, without the merge status of its pull requests. */
			const summary: PullRequestStack = { position: 2, size: 2, base: 'main', pullRequests: [entry(1, 999), entry(2, 1000)] };
			const loaded: PullRequestStack = {
				...summary, needsUpdate: true,
				pullRequests: [entry(1, 999, PullRequestMergeability.Mergeable), entry(2, 1000, PullRequestMergeability.Conflict)],
			};
			const stackOf = (message: { pullrequest?: Partial<PullRequest> } | undefined) => message?.pullrequest?.stack?.pullRequests.map(pr => [pr.number, pr.mergeable]);

			beforeEach(function () {
				sinon.stub(vscode.env, 'asExternalUri').callsFake(async uri => uri);
				prModel.update({ ...prModel.item, stack: summary });
			});

			it('shows it with the page, until the merge status of its pull requests is loaded', async function () {
				sinon.stub(prModel, 'getStack').resolves(loaded);

				await openPanel();

				const initialize = messages.find(message => message.command === 'pr.initialize');
				assert.strictEqual(initialize?.pullrequest?.stackLoaded, false);
				assert.deepStrictEqual(stackOf(initialize), [[999, PullRequestMergeability.Unknown], [1000, PullRequestMergeability.Unknown]]);
				assert(initialize?.pullrequest?.stack?.pullRequests.every(pr => pr.url.includes('/open-pull-request-webview')));
				assert.deepStrictEqual(stackOf(messages.find(message => message.pullrequest?.stackLoaded)),
					[[999, PullRequestMergeability.Mergeable], [1000, PullRequestMergeability.Conflict]]);
			});

			it('keeps showing the loaded stack when the pull request is loaded again with the same stack', async function () {
				sinon.stub(prModel, 'getStack').resolves(loaded);
				await openPanel();
				messages.length = 0;

				await openPanel();

				assert.deepStrictEqual(stackOf(messages.find(message => message.command === 'pr.initialize')),
					[[999, PullRequestMergeability.Mergeable], [1000, PullRequestMergeability.Conflict]]);

				prModel.update({ ...prModel.item, stack: { ...summary, size: 3, pullRequests: [...summary.pullRequests, entry(3, 1001)] } });
				messages.length = 0;
				await openPanel();

				assert.deepStrictEqual(stackOf(messages.find(message => message.command === 'pr.initialize')),
					[[999, PullRequestMergeability.Unknown], [1000, PullRequestMergeability.Unknown], [1001, PullRequestMergeability.Unknown]],
					'a stack that changed is shown as it was loaded with the pull request');
			});

			it('shows that the pull request is not in a stack with the page', async function () {
				prModel.update({ ...prModel.item, stack: null });
				sinon.stub(prModel, 'getStack').resolves(undefined);

				await openPanel();

				const initialize = messages.find(message => message.command === 'pr.initialize');
				assert.strictEqual(initialize?.pullrequest?.stack, null);
				assert.strictEqual(initialize?.pullrequest?.stackLoaded, false);
			});
		});

		it('sends whether auto-merge can be enabled with the mergeability that is loaded after the page', async function () {
			getMergeability.resolves({ mergeability: PullRequestMergeability.NotMergeable, allowAutoMerge: true });

			await openPanel();

			assert.strictEqual(messages.find(message => message.command === 'pr.initialize')?.pullrequest?.allowAutoMerge, false);
			const deferred = messages.find(message => message.pullrequest?.status);
			assert.strictEqual(deferred?.pullrequest?.mergeable, PullRequestMergeability.NotMergeable);
			assert.strictEqual(deferred?.pullrequest?.allowAutoMerge, true);
		});

		it('does not replace the auto-merge permission from a newer comparison with the one that was loaded with the page', async function () {
			let releaseReviewRequests!: (value: Awaited<ReturnType<PullRequestModel['getReviewRequests']>>) => void;
			getReviewRequests.returns(new Promise(resolve => { releaseReviewRequests = resolve; }));
			getMergeability.resolves({ mergeability: PullRequestMergeability.NotMergeable, allowAutoMerge: false });
			await openPanel();

			// The base moves while the rest of the page loads, so a newer comparison publishes the branch status.
			prModel.item.allowAutoMerge = true;
			const base = prModel.item.base;
			assert(base);
			prModel.update({ ...prModel.item, base: { ...base, sha: 'updated-base' } });
			await new Promise(resolve => setImmediate(resolve));
			releaseReviewRequests([]);
			await new Promise(resolve => setImmediate(resolve));

			const deferred = messages.find(message => message.pullrequest?.status);
			assert(deferred?.pullrequest);
			assert.strictEqual('mergeable' in deferred.pullrequest, false);
			assert.strictEqual('allowAutoMerge' in deferred.pullrequest, false);
			const permissions = messages.filter(message => message.pullrequest && 'allowAutoMerge' in message.pullrequest);
			assert.strictEqual(permissions[permissions.length - 1].pullrequest?.allowAutoMerge, true);
		});

		it('keeps the stack queue method when deferred PR data arrives after the stack', async function () {
			sinon.stub(vscode.env, 'asExternalUri').callsFake(async uri => uri);
			sinon.stub(prModel, 'getStack').resolves({
				position: 1, size: 1, base: 'stack-target', mergeQueueMethod: 'squash',
				pullRequests: [{
					position: 1, number: prModel.number, title: prModel.title, head: 'feature',
					url: prModel.html_url, state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable,
				}],
			});
			getMergeQueueMethod.resolves('merge');
			let releaseReviewRequests!: (value: Awaited<ReturnType<PullRequestModel['getReviewRequests']>>) => void;
			getReviewRequests.returns(new Promise(resolve => { releaseReviewRequests = resolve; }));

			await openPanel();
			assert.strictEqual(messages.find(message => message.pullrequest?.stackLoaded)?.pullrequest?.mergeQueueMethod, 'squash');

			releaseReviewRequests([]);
			await new Promise(resolve => setImmediate(resolve));

			const deferred = messages.find(message => message.pullrequest?.status);
			assert(deferred);
			assert.strictEqual('mergeQueueMethod' in deferred.pullrequest!, false);
		});

		it('resets stack-loaded state when another full overview update starts', async function () {
			const getStack = sinon.stub(prModel, 'getStack').resolves(undefined);
			await openPanel();
			const panel = PullRequestOverviewPanel.findPanel(remote.owner, remote.repositoryName, prModel.number)!;
			assert.strictEqual((panel as any)._stackLoaded, true);
			let releaseStack!: (stack: PullRequestStack | undefined) => void;
			getStack.returns(new Promise(resolve => { releaseStack = resolve; }));
			getMergeQueueMethod.resolves('merge');
			messages.length = 0;

			await openPanel();

			assert.strictEqual((panel as any)._stackLoaded, false);
			assert.strictEqual(messages.find(message => message.pullrequest?.status)?.pullrequest?.mergeQueueMethod, 'merge');
			releaseStack(undefined);
			await new Promise(resolve => setImmediate(resolve));
			assert.strictEqual((panel as any)._stackLoaded, true);
		});

		it('serializes initial stack loads across full overview updates and ignores the obsolete result', async function () {
			let releaseStack!: (stack: PullRequestStack | undefined) => void;
			const getStack = sinon.stub(prModel, 'getStack').resolves(undefined);
			getStack.onFirstCall().returns(new Promise(resolve => { releaseStack = resolve; }));
			await openPanel();
			const panel = PullRequestOverviewPanel.findPanel(remote.owner, remote.repositoryName, prModel.number)!;

			await openPanel();

			// The newer update loads its stack while the older one is still loading, and shows it once that finishes.
			assert(getStack.calledTwice);
			assert.strictEqual(messages.some(message => message.pullrequest?.stackLoaded), false);
			releaseStack({ position: 1, size: 1, base: 'main', pullRequests: [] });
			await (panel as any)._stackRefreshPromise;

			assert(getStack.calledTwice);
			const loaded = messages.filter(message => message.pullrequest?.stackLoaded);
			assert.strictEqual(loaded.length, 1);
			assert.strictEqual(loaded[0].pullrequest?.stack, null);
			assert.strictEqual((panel as any)._stackLoaded, true);
		});

		it('refreshes a cached open PR that merged before the overview opened', async function () {
			const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const mergedAt = new Date(Date.now() - 60_000);
			sinon.stub(prModel, 'getLastUpdateTime').callsFake(async since =>
				new Date(Math.max(since.getTime(), mergedAt.getTime())));
			sinon.stub(pullRequestManager, 'resolvePullRequest').callsFake(async () => {
				prModel.update({ ...prModel.item, state: 'MERGED', merged: true, updatedAt: mergedAt.toISOString() });
				return prModel;
			});
			await openPanel();
			assert.strictEqual(messages.find(message => message.command === 'pr.initialize')?.pullrequest?.state, GithubItemStateEnum.Open);

			clock.tick(pollInterval);
			await new Promise(resolve => setImmediate(resolve));

			assert.strictEqual(messages.filter(message => message.command === 'pr.initialize').pop()?.pullrequest?.state, GithubItemStateEnum.Merged);
		});

		it('refreshes a model updated in place while hidden before the first poll', async function () {
			sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			let visible = true;
			sinon.stub(webviewPanel, 'visible').get(() => visible);
			const mergedAt = new Date(Date.now() - 60_000);
			sinon.stub(prModel, 'getLastUpdateTime').callsFake(async since =>
				new Date(Math.max(since.getTime(), mergedAt.getTime())));
			sinon.stub(pullRequestManager, 'resolvePullRequest').resolves(prModel);
			await openPanel();
			assert.strictEqual(messages.find(message => message.command === 'pr.initialize')?.pullrequest?.state, GithubItemStateEnum.Open);

			visible = false;
			prModel.update({ ...prModel.item, state: 'MERGED', merged: true, updatedAt: mergedAt.toISOString() });
			await new Promise(resolve => setImmediate(resolve));
			assert.strictEqual(messages.filter(message => message.command === 'pr.initialize').pop()?.pullrequest?.state, GithubItemStateEnum.Open);

			visible = true;
			onDidChangeViewState.fire({ webviewPanel });
			await new Promise(resolve => setImmediate(resolve));

			assert.strictEqual(messages.filter(message => message.command === 'pr.initialize').pop()?.pullrequest?.state, GithubItemStateEnum.Merged);
		});

		for (const hideDuringPoll of [false, true]) {
			it(`refreshes a merged PR on reveal when hidden ${hideDuringPoll ? 'during' : 'before'} the update poll`, async function () {
				const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
				let visible = true;
				sinon.stub(webviewPanel, 'visible').get(() => visible);
				const mergedAt = new Date(Date.now() + 1000);
				let finishPoll!: () => void;
				const pendingPoll = new Promise<void>(resolve => finishPoll = resolve);
				const getLastUpdateTime = sinon.stub(prModel, 'getLastUpdateTime').callsFake(async since => {
					await pendingPoll;
					return new Date(Math.max(since.getTime(), mergedAt.getTime()));
				});
				sinon.stub(pullRequestManager, 'resolvePullRequest').callsFake(async () => {
					prModel.update({ ...prModel.item, state: 'MERGED', merged: true, updatedAt: mergedAt.toISOString() });
					return prModel;
				});
				await openPanel();
				if (hideDuringPoll) {
					clock.tick(pollInterval);
					sinon.assert.calledOnce(getLastUpdateTime);
				}
				visible = false;
				finishPoll();
				if (!hideDuringPoll) {
					clock.tick(pollInterval);
				}
				await new Promise(resolve => setImmediate(resolve));
				assert.strictEqual(messages.filter(message => message.command === 'pr.initialize').pop()?.pullrequest?.state, GithubItemStateEnum.Open);

				visible = true;
				onDidChangeViewState.fire({ webviewPanel });
				await new Promise(resolve => setImmediate(resolve));

				assert.strictEqual(messages.filter(message => message.command === 'pr.initialize').pop()?.pullrequest?.state, GithubItemStateEnum.Merged);
			});
		}

		it('does not reload an unchanged PR when polling', async function () {
			const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			sinon.stub(prModel, 'getLastUpdateTime').callsFake(async since => since);
			const resolvePullRequest = sinon.stub(pullRequestManager, 'resolvePullRequest').resolves(prModel);
			await openPanel();
			messages.length = 0;

			clock.tick(pollInterval);
			await new Promise(resolve => setImmediate(resolve));

			sinon.assert.notCalled(resolvePullRequest);
			assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
		});

		it('skips polling a pending model and resumes once the PR is available', async function () {
			const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const getLastUpdateTime = sinon.stub(prModel, 'getLastUpdateTime').resolves(new Date(0));
			let resolveModel: (model: PullRequestModel) => void;
			const opening = openPanel(new Promise<PullRequestModel>(resolve => resolveModel = resolve));
			try {
				onDidChangeViewState.fire({ webviewPanel });
				clock.tick(pollInterval);
				await new Promise(resolve => setImmediate(resolve));
				sinon.assert.notCalled(getLastUpdateTime);
				assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
			} finally {
				resolveModel!(prModel);
				await opening;
			}
			clock.tick(pollInterval);
			await new Promise(resolve => setImmediate(resolve));
			sinon.assert.calledOnce(getLastUpdateTime);
		});

		it('logs poll failures and continues polling on the next interval', async function () {
			const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			const getLastUpdateTime = sinon.stub(prModel, 'getLastUpdateTime');
			getLastUpdateTime.onFirstCall().rejects(new Error('Temporary polling failure'));
			getLastUpdateTime.onSecondCall().resolves(new Date(0));
			const logError = sinon.spy(Logger, 'error');
			await openPanel();

			clock.tick(pollInterval);
			await new Promise(resolve => setImmediate(resolve));
			assert.ok(logError.getCalls().some(call => call.args[0] === 'Failed to poll overview updates: Temporary polling failure'));
			clock.tick(pollInterval);
			await new Promise(resolve => setImmediate(resolve));
			sinon.assert.calledTwice(getLastUpdateTime);
		});

		it('does not refresh or restart polling after an in-flight poll is disposed', async function () {
			const clock = sinon.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
			let resolvePoll: (date: Date) => void;
			const getLastUpdateTime = sinon.stub(prModel, 'getLastUpdateTime').returns(new Promise(resolve => resolvePoll = resolve));
			await openPanel();
			const panel = PullRequestOverviewPanel.findPanel(remote.owner, remote.repositoryName, prModel.number)!;
			const refresh = sinon.stub(panel, 'refreshPanel').resolves();

			clock.tick(pollInterval);
			webviewPanel.dispose();
			resolvePoll!(new Date(Date.now() + 1000));
			await new Promise(resolve => setImmediate(resolve));
			clock.tick(pollInterval);
			await new Promise(resolve => setImmediate(resolve));

			sinon.assert.notCalled(refresh);
			sinon.assert.calledOnce(getLastUpdateTime);
		});

		it('opens a preview link with the default browser before the full PR resolves', async function () {
			const openExternal = sinon.stub(vscode.env, 'openExternal').resolves(true);
			let resolveModel: (model: PullRequestModel) => void;
			const opening = openPanel(new Promise<PullRequestModel>(resolve => resolveModel = resolve));
			try {
				await new Promise(resolve => setImmediate(resolve));
				onDidReceiveMessage.fire({ command: 'pr.openOnGitHub', args: { url: preview.url } });
				await new Promise(resolve => setImmediate(resolve));

				sinon.assert.calledOnce(openExternal);
				assert.strictEqual(openExternal.firstCall.args[0].toString(), preview.url);
				assert.deepStrictEqual(openExternal.firstCall.args[1], { allowContributedOpeners: 'default' });
				assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
			} finally {
				resolveModel!(prModel);
				await opening;
			}
		});

		it('initializes the PR and loads checks before cold assignable users finish', async function () {
			const opening = openPanel();
			await new Promise(resolve => setImmediate(resolve));
			try {
				const initial = messages.find(message => message.command === 'pr.initialize')?.pullrequest;
				assert.ok(initial, 'PR initialization must not wait for assignable users');
				assert.strictEqual(initial.title, prModel.title);
				assert.strictEqual(initial.body, prModel.body);
				assert.strictEqual(initial.canAssignCopilot, false);
				assert.strictEqual(initial.canRequestCopilotReview, false);
				assert.ok(messages.some(message => message.command === 'pr.update' && message.pullrequest?.status?.state === CheckState.Success));
			} finally {
				resolveUsers({ [remote.remoteName]: [COPILOT_REVIEWER_ACCOUNT] });
				await opening;
				await new Promise(resolve => setImmediate(resolve));
			}

			assert.ok(messages.some(message => message.command === 'pr.update'
				&& message.pullrequest?.canAssignCopilot === true
				&& message.pullrequest.canRequestCopilotReview === true));
		});

		it('keeps Copilot actions unavailable when no assignable Copilot account exists', async function () {
			resolveUsers({ [remote.remoteName]: [prModel.author] });
			await openPanel();

			assert.ok(messages.some(message => message.command === 'pr.update'
				&& message.pullrequest?.canAssignCopilot === false
				&& message.pullrequest.canRequestCopilotReview === false));
		});

		it('does not offer another Copilot review when one is already requested', async function () {
			getReviewRequests.resolves([COPILOT_REVIEWER_ACCOUNT]);
			resolveUsers({ [remote.remoteName]: [COPILOT_REVIEWER_ACCOUNT] });
			await openPanel();

			assert.ok(messages.some(message => message.command === 'pr.update'
				&& message.pullrequest?.canAssignCopilot === true
				&& message.pullrequest.canRequestCopilotReview === false));
		});

		it('logs assignable-user failures without preventing PR initialization', async function () {
			const logError = sinon.spy(Logger, 'error');
			await openPanel();
			rejectUsers(new Error('Assignable users unavailable'));
			await new Promise(resolve => setImmediate(resolve));

			assert.ok(messages.some(message => message.command === 'pr.initialize'));
			sinon.assert.calledWith(logError, 'Failed to update deferred assignable users: Assignable users unavailable', PullRequestOverviewPanel.ID);
			assert.strictEqual(messages.some(message => message.pullrequest?.canAssignCopilot === true), false);
		});

		it('ignores assignable users from an older update', async function () {
			await openPanel();
			getAssignableUsers.resolves({});
			await openPanel();
			messages.length = 0;

			resolveUsers({ [remote.remoteName]: [COPILOT_REVIEWER_ACCOUNT] });
			await new Promise(resolve => setImmediate(resolve));

			assert.deepStrictEqual(messages, []);
		});

		it('ignores assignable users after the panel is disposed', async function () {
			await openPanel();
			webviewPanel.dispose();
			messages.length = 0;

			resolveUsers({ [remote.remoteName]: [COPILOT_REVIEWER_ACCOUNT] });
			await new Promise(resolve => setImmediate(resolve));

			assert.deepStrictEqual(messages, []);
		});
	});

	describe('issue preview loading', function () {
		let issueModel: IssueModel;
		let webviewPanel: vscode.WebviewPanel;
		let messages: { command: string; pullrequest?: Partial<Issue> }[];
		let onDidReceiveMessage: vscode.EventEmitter<WebviewRequest>;
		let getPreview: SinonStub<[number], Promise<IssuePreview>>;
		let getRepository: SinonStub<Parameters<FolderRepositoryManager['createGitHubRepositoryFromOwnerName']>, ReturnType<FolderRepositoryManager['createGitHubRepositoryFromOwnerName']>>;
		let getRepositoryAccess: SinonStub<Parameters<FolderRepositoryManager['getPullRequestRepositoryAccessAndMergeMethods']>, ReturnType<FolderRepositoryManager['getPullRequestRepositoryAccessAndMergeMethods']>>;
		let getAssignableUsers: SinonStub<Parameters<FolderRepositoryManager['getAssignableUsers']>, ReturnType<FolderRepositoryManager['getAssignableUsers']>>;
		let showError: SinonStub<Parameters<typeof vscode.window.showErrorMessage>, ReturnType<typeof vscode.window.showErrorMessage>>;
		let loadEmojis: SinonStub<Parameters<typeof emoji.ensureEmojis>, ReturnType<typeof emoji.ensureEmojis>>;
		const preview: IssuePreview = {
			number: 1000, title: 'Preview title', titleHTML: 'Preview title',
			body: 'Preview description', bodyHTML: '<p>Preview description</p>', url: 'https://github.com/aaa/bbb/issues/1000',
			author: COPILOT_REVIEWER_ACCOUNT, createdAt: '2026-10-01T10:00:00Z',
			state: GithubItemStateEnum.Open, isIssue: true,
		};

		beforeEach(function () {
			context.extensionUri = EXTENSION_URI;
			loadEmojis = sinon.stub(emoji, 'ensureEmojis').resolves({});
			showError = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
			const item = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo);
			issueModel = new IssueModel(telemetry, repo, remote, { ...item, url: 'https://github.com/aaa/bbb/issues/1000' });
			context.subscriptions.push(issueModel);
			getRepository = sinon.stub(pullRequestManager, 'createGitHubRepositoryFromOwnerName').resolves(repo);
			getPreview = sinon.stub(repo, 'getIssuePreview').resolves(preview);
			sinon.stub(pullRequestManager, 'resolveIssue').resolves(issueModel);
			sinon.stub(issueModel, 'getIssueTimelineEvents').resolves([]);
			sinon.stub(issueModel, 'canEdit').resolves(true);
			sinon.stub(pullRequestManager, 'getCurrentUser').resolves(issueModel.author);
			getAssignableUsers = sinon.stub(pullRequestManager, 'getAssignableUsers').resolves({});
			getRepositoryAccess = sinon.stub(pullRequestManager, 'getPullRequestRepositoryAccessAndMergeMethods').resolves({
				hasWritePermission: true,
				mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
				viewerCanAutoMerge: false,
			});

			messages = [];
			webviewPanel = vscode.window.createWebviewPanel(IssueOverviewPanel.viewType, '#1000', vscode.ViewColumn.One, {});
			onDidReceiveMessage = new vscode.EventEmitter();
			context.subscriptions.push(webviewPanel, onDidReceiveMessage);
			sinon.stub(webviewPanel.webview, 'onDidReceiveMessage').callsFake(onDidReceiveMessage.event);
			sinon.stub(webviewPanel.webview, 'postMessage').callsFake(async message => {
				messages.push(message.res);
				return true;
			});
		});

		afterEach(function () {
			sinon.assert.notCalled(showError);
		});

		async function openPanel(model: IssueModel | Promise<IssueModel> = issueModel): Promise<void> {
			const identity = { owner: remote.owner, repo: remote.repositoryName, number: issueModel.number };
			const opening = IssueOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, model, false, true, webviewPanel);
			onDidReceiveMessage.fire({ command: 'ready' });
			await opening;
			await new Promise(resolve => setImmediate(resolve));
		}

		for (const bodyHTML of ['<p>Rendered issue description</p>', undefined]) {
			it(`shows a model-backed preview when opening an issue through the description command ${bodyHTML === undefined ? 'without' : 'with'} body HTML`, async function () {
				issueModel.bodyHTML = bodyHTML;
				let resolveUsers!: (users: { [key: string]: IAccount[] }) => void;
				getAssignableUsers.returns(new Promise(resolve => resolveUsers = resolve));
				const createPanel = sinon.stub(vscode.window, 'createWebviewPanel').returns(webviewPanel);
				const opening = openDescription(telemetry, issueModel, undefined, pullRequestManager, false);
				onDidReceiveMessage.fire({ command: 'ready' });
				try {
					await new Promise(resolve => setImmediate(resolve));
					assert.deepStrictEqual(messages.find(message => message.command === 'pr.preview')?.pullrequest, {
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
						isDescriptionCollapsed: false,
					});
					assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
					sinon.assert.calledOnce(createPanel);
					sinon.assert.notCalled(getRepository);
					sinon.assert.notCalled(getPreview);
				} finally {
					resolveUsers({});
					await opening;
				}
				assert.ok(messages.some(message => message.command === 'pr.initialize'));
			});
		}

		it('shows the model-backed preview before emoji resources finish loading', async function () {
			let resolveEmojis!: (emojis: Record<string, string>) => void;
			loadEmojis.returns(new Promise(resolve => resolveEmojis = resolve));
			const opening = openPanel();
			try {
				await new Promise(resolve => setImmediate(resolve));
				sinon.assert.calledOnce(loadEmojis);
				const modelPreview = messages.find(message => message.command === 'pr.preview')?.pullrequest;
				assert.strictEqual(modelPreview?.title, issueModel.title);
				assert.strictEqual(modelPreview?.body, issueModel.body);
				assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
			} finally {
				resolveEmojis({});
				await opening;
			}
			assert.ok(messages.some(message => message.command === 'pr.initialize'));
		});

		it('keeps the complete issue visible while refreshing an existing panel', async function () {
			await openPanel();
			messages.length = 0;
			let resolveUsers!: (users: { [key: string]: IAccount[] }) => void;
			getAssignableUsers.returns(new Promise(resolve => resolveUsers = resolve));
			const refreshing = openPanel();
			try {
				await new Promise(resolve => setImmediate(resolve));
				assert.strictEqual(messages.some(message => message.command === 'pr.preview' || message.command === 'pr.clear'), false);
				assert.strictEqual(messages.some(message => message.command === 'pr.initialize'), false);
			} finally {
				resolveUsers({});
				await refreshing;
			}
			assert.ok(messages.some(message => message.command === 'pr.initialize'));
			sinon.assert.notCalled(getPreview);
		});

		it('remembers whether descriptions are collapsed separately for issues and pull requests', async function () {
			const pullRequestPanel = new TestPullRequestOverviewPanel(telemetry, pullRequestManager);
			context.subscriptions.push(pullRequestPanel);
			sinon.stub(pullRequestPanel, '_replyMessage').resolves();
			await pullRequestPanel._onDidReceiveMessage({ req: 'collapse-pull-request', command: 'pr.set-description-collapsed', args: true });
			const initialized = () => messages.filter(message => message.command === 'pr.initialize').pop()?.pullrequest;

			await openPanel();
			assert.strictEqual(initialized()?.isDescriptionCollapsed, false, 'collapsing a pull request description does not collapse issues');

			onDidReceiveMessage.fire({ command: 'pr.set-description-collapsed', req: 'collapse-issue', args: true });
			await new Promise(resolve => setImmediate(resolve));
			await openPanel();
			assert.strictEqual(initialized()?.isDescriptionCollapsed, true);
		});

		previewLoadingTests(() => ({ model: issueModel, preview, getPreview, getRepository, getRepositoryAccess, getAssignableUsers, openPanel, messages, webviewPanel }));
	});

	describe('mergePullRequest', function () {
		it('prompts to delete the local branch when GitHub deletes branches after merge', async function () {
			repo.buildMetadata(repository => repository.delete_branch_on_merge!(true));
			const { panel, model: prModel, branch } = await createPanel();
			sinon.stub(prModel, 'merge').resolves({ merged: true, message: '', timeline: [] });
			branch.resolves({
				branch: 'new-feature',
				createdForPullRequest: false,
			});
			const showQuickPick = sinon.stub(vscode.window, 'showQuickPick').resolves(undefined);
			const replyMessage = sinon.stub(panel as any, '_replyMessage');

			await (panel as any).mergePullRequest({
				command: 'pr.merge',
				args: { title: '', description: '', method: 'squash' },
			});

			assert.strictEqual(showQuickPick.calledOnce, true);
			const actions = showQuickPick.firstCall.args[0] as readonly (vscode.QuickPickItem & { type: string })[];
			assert.deepStrictEqual(actions.map(action => action.type), ['local']);
			assert.strictEqual(replyMessage.firstCall.args[1].state, GithubItemStateEnum.Merged);
			sinon.assert.callOrder(replyMessage, showQuickPick);
		});
	});

	describe('refreshing a closed panel', function () {
		it('does not report an error when merging closes the panel while the pull request is reloaded', async function () {
			const { model, resolvePullRequest, showError, webviewPanel } = await createPanel();
			let reloadPullRequest!: (model: PullRequestModel) => void;
			resolvePullRequest.resetHistory();
			resolvePullRequest.callsFake(() => new Promise(resolve => reloadPullRequest = resolve));

			// Merging the pull request refreshes the panel.
			model.update({ ...model.item, state: 'MERGED', merged: true });
			sinon.assert.calledOnce(resolvePullRequest);
			// Checking out the default branch after the merge closes the panel before the refresh finishes.
			webviewPanel.dispose();
			reloadPullRequest(model);
			await new Promise(resolve => setImmediate(resolve));

			sinon.assert.notCalled(showError);
		});

		it('does nothing when the panel is refreshed after it is closed', async function () {
			const { panel, resolvePullRequest, showError, webviewPanel } = await createPanel();
			resolvePullRequest.resetHistory();
			webviewPanel.dispose();

			await panel.refreshPanel();

			sinon.assert.notCalled(resolvePullRequest);
			sinon.assert.notCalled(showError);
		});

		it('does not apply an update that was queued before the panel closed', async function () {
			const { panel, model, defaultBranch, showError, webviewPanel } = await createPanel();
			let finishUpdate!: (defaultBranch: string) => void;
			defaultBranch.returns(new Promise<string>(resolve => finishUpdate = resolve));
			defaultBranch.resetHistory();
			const refreshing = panel.refreshPanel();
			await new Promise(resolve => setImmediate(resolve));
			sinon.assert.calledOnce(defaultBranch);

			const identity = { owner: remote.owner, repo: remote.repositoryName, number: model.number };
			const reopening = PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager, identity, model, false, true, webviewPanel);
			webviewPanel.dispose();
			finishUpdate('main');
			await Promise.all([refreshing, reopening]);

			sinon.assert.calledOnce(defaultBranch);
			sinon.assert.notCalled(showError);
		});
	});

	describe('mergeStack', function () {
		const stack: PullRequestStack = {
			position: 2,
			size: 2,
			base: 'production',
			pullRequests: [
				{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
				{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
			],
		};

		function createMergeContext(mergeQueueMethod?: MergeMethod) {
			const item = new PullRequestModel(credentialStore, telemetry, repo, remote,
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
			sinon.stub(item, 'getStack').resolves({ ...stack, mergeQueueMethod });
			return {
				item,
				folderRepositoryManager: pullRequestManager,
				existingReviewers: [],
				postMessage: sinon.stub().resolves(),
				replyMessage: sinon.spy(),
				throwError: sinon.spy(),
				getTimeline: sinon.stub().resolves([]),
			} satisfies ReviewContext;
		}

		it('uses the stack target branch merge queue and reports enqueue without marking the PR merged', async function () {
			const ctx = createMergeContext('squash');
			sinon.stub(repo, 'getPullRequest').resolves(ctx.item);
			const merge = sinon.stub(ctx.item, 'mergeStack').resolves('enqueued');
			const information = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
			const message = { req: '1', command: 'pr.merge-stack', args: { method: 'squash' as const } };

			await PullRequestReviewCommon.mergeStack(ctx, message);

			assert(merge.calledOnceWithExactly(pullRequestManager.repository, { ...stack, mergeQueueMethod: 'squash' }, 'squash', 'merge_queue', 1000));
			sinon.assert.calledWithExactly(ctx.replyMessage, message, { status: 'enqueued', state: undefined });
			assert(information.calledOnce);
			assert(ctx.throwError.notCalled);
		});

		it('merges up to the pull request that the user confirmed and marks this one merged', async function () {
			const ctx = createMergeContext();
			sinon.stub(repo, 'getPullRequest').resolves(ctx.item);
			const merge = sinon.stub(ctx.item, 'mergeStack').resolves('merged');
			const message = { req: '4', command: 'pr.merge-stack', args: { method: 'rebase' as const, upTo: 1001 } };

			await PullRequestReviewCommon.mergeStack(ctx, message);

			assert(merge.calledOnceWithExactly(pullRequestManager.repository, { ...stack, mergeQueueMethod: undefined }, 'rebase', 'direct_merge', 1001));
			sinon.assert.calledWithExactly(ctx.replyMessage, message, { status: 'merged', state: GithubItemStateEnum.Merged });
			assert(ctx.throwError.notCalled);
		});

		it('reports a rejected merge rather than sending a successful response', async function () {
			const ctx = createMergeContext();
			sinon.stub(ctx.item, 'mergeStack').rejects(new Error('Required checks failed'));
			const showError = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
			const message = { req: '2', command: 'pr.merge-stack', args: { method: 'merge' as const } };

			await PullRequestReviewCommon.mergeStack(ctx, message);

			assert(showError.calledOnce);
			assert(ctx.replyMessage.notCalled);
			sinon.assert.calledWithExactly(ctx.throwError, message, 'Required checks failed');
		});
	});

	function stubPanelServices() {
		const models = new Map<number, PullRequestModel>();
		const access = sinon.stub(pullRequestManager, 'getPullRequestRepositoryAccessAndMergeMethods').resolves({
			hasWritePermission: true,
			mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
			viewerCanAutoMerge: false,
		});
		const defaultBranch = sinon.stub(pullRequestManager, 'getPullRequestRepositoryDefaultBranch').resolves('main');
		const currentUser = sinon.stub(pullRequestManager, 'getCurrentUser').callsFake(async () => {
			const model = models.values().next().value;
			assert(model);
			return model.author;
		});
		const assignableUsers = sinon.stub(pullRequestManager, 'getAssignableUsers').resolves({});
		const branch = sinon.stub(pullRequestManager, 'getBranchNameForPullRequest').resolves(undefined);
		const queueMethod = sinon.stub(pullRequestManager, 'mergeQueueMethodForBranch').resolves(undefined);
		sinon.stub(pullRequestManager, 'isHeadUpToDateWithBase').resolves(true);
		sinon.stub(pullRequestManager, 'getPreferredEmail').resolves(undefined);
		sinon.stub(pullRequestManager, 'checkBranchUpToDate').resolves();
		const resolvePullRequest = sinon.stub(pullRequestManager, 'resolvePullRequest').callsFake(async (_owner, _repo, number) => models.get(number));
		const externalUri = sinon.stub(vscode.env, 'asExternalUri').callsFake(async uri => uri);
		const showError = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
		const stackablePullRequests = sinon.stub(repo, 'getStackablePullRequests').resolves({});
		const query = sinon.spy(repo, 'query');
		return { models, access, defaultBranch, currentUser, assignableUsers, branch, queueMethod, resolvePullRequest, externalUri, showError, stackablePullRequests, query };
	}

	/** A pull request whose branches are both in the test repository, so it can be stacked. */
	function stackablePullRequest(number: number, base: string, head: string) {
		const rest = new PullRequestBuilder().number(number).base(ref => ref.ref(base)).head(ref => ref.ref(head)).build();
		for (const ref of [rest.base, rest.head]) {
			ref.repo.owner.login = remote.owner;
			ref.repo.name = remote.repositoryName;
			ref.repo.clone_url = `https://github.com/${remote.owner}/${remote.repositoryName}.git`;
		}
		return convertRESTPullRequestToRawPullRequest(rest, repo);
	}

	function stubModelServices(model: PullRequestModel) {
		sinon.stub(model, 'canEdit').resolves(true);
		sinon.stub(model, 'getReviewRequests').resolves([]);
		const timeline = sinon.stub(model, 'getTimelineEvents').resolves([]);
		sinon.stub(model, 'validateDraftMode').resolves(false);
		const statusChecks = sinon.stub(model, 'getStatusChecks').resolves([{ state: CheckState.Success, statuses: [] }, null]);
		sinon.stub(model, 'getMergeability').resolves({ mergeability: PullRequestMergeability.Mergeable });
		sinon.stub(model, 'getCoAuthors').resolves([]);
		sinon.stub(model, 'getLastUpdateTime').resolves(new Date(0));
		const stack = sinon.stub(model, 'getStack').resolves(undefined);
		const stackAutoMerge = sinon.stub(model, 'getStackAutoMerge').resolves(undefined);
		return { stack, stackAutoMerge, timeline, statusChecks };
	}

	async function createPanel(number = 1000, branches?: { base: string; head: string }) {
		const prItem = branches
			? stackablePullRequest(number, branches.base, branches.head)
			: convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(number).build(), repo);
		const model = new PullRequestModel(credentialStore, telemetry, repo, remote, prItem);
		const services = panelServices ??= stubPanelServices();
		services.models.set(number, model);
		const { stack: stackQuery, stackAutoMerge } = stubModelServices(model);
		const received = new vscode.EventEmitter<WebviewRequest>();
		const posted = new vscode.EventEmitter<PanelMessage>();
		const webviewPanel = vscode.window.createWebviewPanel(PullRequestOverviewPanel.viewType, `#${number}`, vscode.ViewColumn.One, {});
		context.subscriptions.push(received, posted, webviewPanel);
		sinon.stub(webviewPanel.webview, 'onDidReceiveMessage').callsFake(received.event);
		const pendingUpdates = new Set(['status', 'events', 'canAssignCopilot']);
		let finishInitialization!: () => void;
		const initialized = new Promise<void>(resolve => { finishInitialization = resolve; });
		const webviewPostMessage = sinon.stub(webviewPanel.webview, 'postMessage').callsFake(async (message: PanelMessage) => {
			const response = message.res;
			if (response?.command === 'pr.initialize' && response.pullrequest?.stackLoaded === false) {
				pendingUpdates.add('stackLoaded');
			} else if (response?.command === 'pr.update' && response.pullrequest) {
				for (const key of pendingUpdates) {
					if (key in response.pullrequest) {
						pendingUpdates.delete(key);
					}
				}
				if (pendingUpdates.size === 0) {
					finishInitialization();
				}
			}
			posted.fire(message);
			return true;
		});
		const identity = { owner: remote.owner, repo: remote.repositoryName, number: model.number };
		const opening = PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager,
			identity, model, false, true, webviewPanel);
		received.fire({ command: 'ready' });
		await opening;
		await initialized;
		assert(services.query.notCalled);
		const panel = PullRequestOverviewPanel.findPanel(identity.owner, identity.repo, identity.number)!;
		stackQuery.resetHistory();
		stackQuery.resolves({
			position: 2, size: 2, base: 'main',
			pullRequests: [
				{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Merged, isDraft: false, mergeable: PullRequestMergeability.Unknown },
				{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
			],
		});
		return { ...services, panel, model, stackQuery, stackAutoMerge, webviewPanel, webviewPostMessage, received, onDidPost: posted.event };
	}

	describe('stack panel fixture', function () {
		it('posts replies without depending on the renderer sending a ready message', async function () {
			const { panel, webviewPostMessage } = await createPanel();
			webviewPostMessage.resetHistory();
			const message = { req: 'fixture', command: 'pr.update-stack' };
			const response = { updatedPullRequests: [] };

			await (panel as any)._replyMessage(message, response);

			assert(webviewPostMessage.calledOnce);
			assert.deepStrictEqual(webviewPostMessage.firstCall.args[0], { seq: message.req, res: response });
		});
	});

	describe('loading errors', function () {
		it('names the request that failed, and loads when opened again', async function () {
			const services = panelServices = stubPanelServices();
			// The current user is fetched from GitHub, where the first request times out.
			services.currentUser.restore();
			const hub: GitHub = {
				serverUri: vscode.Uri.parse('https://github.com'),
				octokit: new LoggingOctokit(new Octokit(), new RateLogger(telemetry, false)),
				graphql: new LoggingApolloClient(new ApolloClient({ cache: new InMemoryCache(), link: ApolloLink.empty() }), new RateLogger(telemetry, false)),
			};
			sinon.stub(credentialStore, 'getHub').withArgs(AuthProvider.github).returns(hub);
			const getAuthenticatedUser = sinon.stub(hub.octokit, 'call');
			getAuthenticatedUser.onFirstCall().rejects(new Error('Connect Timeout Error'));
			getAuthenticatedUser.onSecondCall().resolves({ data: new UserBuilder().build() });
			const model = new PullRequestModel(credentialStore, telemetry, repo, remote,
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
			stubModelServices(model);

			await PullRequestOverviewPanel.createOrShow(telemetry, EXTENSION_URI, pullRequestManager,
				{ owner: remote.owner, repo: remote.repositoryName, number: model.number }, model);

			assert.deepStrictEqual(services.showError.args, [['Error loading pull request #1000: Getting the current user failed: Connect Timeout Error']]);

			await createPanel(1000);

			sinon.assert.calledOnce(services.showError);
			sinon.assert.calledTwice(getAuthenticatedUser);
		});
	});

	describe('collapsed descriptions', function () {
		const initialized = (webviewPostMessage: SinonStub) => webviewPostMessage.args.map(([message]: [PanelMessage]) => message.res)
			.find(response => response?.command === 'pr.initialize')?.pullrequest;

		it('opens the next pull request with its description collapsed once one is collapsed', async function () {
			const first = await createPanel(1000);
			assert.strictEqual(initialized(first.webviewPostMessage)?.isDescriptionCollapsed, false);
			const replied = new Promise<void>(resolve => first.onDidPost(message => {
				if (message.seq === 'collapse') {
					resolve();
				}
			}));

			first.received.fire({ command: 'pr.set-description-collapsed', req: 'collapse', args: true });
			await replied;

			const second = await createPanel(1001);
			assert.strictEqual(initialized(second.webviewPostMessage)?.isDescriptionCollapsed, true);
		});
	});

	describe('loadStack', function () {
		it('marks the stack loaded before posting linked stack details', async function () {
			const { panel, model, stackQuery, externalUri } = await createPanel();
			externalUri.callsFake(async uri => uri.with({ scheme: 'test-external' }));
			externalUri.resetHistory();
			const postMessage = sinon.stub(panel as any, '_postMessage').callsFake(async (message: { pullrequest?: { stackLoaded?: boolean } }) => {
				if (message.pullrequest?.stackLoaded) {
					assert.strictEqual((panel as any)._stackLoaded, true);
				}
			});

			await (panel as any).loadStack(model, (panel as any)._updateSequence);

			assert(stackQuery.calledOnce);
			const update = postMessage.getCalls().find(call => call.args[0].pullrequest?.stackLoaded);
			assert(update);
			assert.strictEqual(update.args[0].pullrequest.stack.pullRequests.length, 2);
			assert(externalUri.calledTwice);
			assert(update.args[0].pullrequest.stack.pullRequests.every(entry => entry.url.includes('/open-pull-request-webview')));
			assert(update.args[0].pullrequest.stack.pullRequests.every(entry => entry.url.startsWith('test-external:')));
			assert.deepStrictEqual(update.args[0].pullrequest.stack.pullRequests.map(entry => JSON.parse(vscode.Uri.parse(entry.url).query)), [
				{ owner: remote.owner, repo: remote.repositoryName, pullRequestNumber: 999 },
				{ owner: remote.owner, repo: remote.repositoryName, pullRequestNumber: 1000 },
			]);
			assert.strictEqual(update.args[0].pullrequest.canUpdateStack, false);
		});

		it('ignores results from a stale overview update', async function () {
			const { panel, model } = await createPanel();
			const postMessage = sinon.stub(panel as any, '_postMessage').resolves();

			await (panel as any).loadStack(model, (panel as any)._updateSequence - 1);

			assert(postMessage.notCalled);
		});
	});

	describe('stack auto-merge', function () {
		const notEnabled: StackAutoMerge = { viewerCanEnable: true, viewerCanDisable: false };
		const enabled: StackAutoMerge = { enabledThrough: 1000, mergeMethod: 'squash', viewerCanEnable: false, viewerCanDisable: true };
		let requests = 0;

		async function openPanel() {
			const result = await createPanel();
			/** Sends a request from the webview, and resolves with the panel's reply. */
			const request = (args: UpdateStackAutoMergeArgs) => new Promise<PanelMessage>(resolve => {
				const req = `stack-automerge-${++requests}`;
				const listener = result.onDidPost(message => {
					if (message.seq === req) {
						listener.dispose();
						resolve(message);
					}
				});
				result.received.fire({ command: 'pr.update-stack-automerge', req, args });
			});
			return { ...result, request };
		}

		it('is posted with the stack once the pull request is found to be in one', async function () {
			const { model, stackAutoMerge, onDidPost } = await openPanel();
			stackAutoMerge.resolves(notEnabled);
			const update = new Promise<Partial<PullRequest>>(resolve => {
				const listener = onDidPost(message => {
					if (message.res?.command === 'pr.update' && message.res.pullrequest?.stackLoaded) {
						listener.dispose();
						resolve(message.res.pullrequest);
					}
				});
			});

			repo.notifyStackChanged([model.number]);

			assert.deepStrictEqual((await update).stackAutoMerge, notEnabled);
		});

		it('is enabled through this pull request', async function () {
			const { model, stackAutoMerge, request } = await openPanel();
			stackAutoMerge.onFirstCall().resolves(notEnabled);
			stackAutoMerge.onSecondCall().resolves(enabled);
			const enable = sinon.stub(model, 'enableAutoMerge').resolves();

			const reply = await request({ autoMerge: true, autoMergeMethod: 'squash', expectedEnabledThrough: undefined });

			assert(enable.calledOnceWithExactly('squash', true));
			assert.deepStrictEqual(reply.res, enabled);
		});

		it('is disabled only while it is the request that was shown, since disabling it affects every pull request it covers', async function () {
			const { model, stackAutoMerge, showError, request } = await openPanel();
			const enabledAbove: StackAutoMerge = { ...enabled, enabledThrough: 1001 };
			stackAutoMerge.resolves(enabledAbove);
			const disable = sinon.stub(model, 'disableAutoMerge').resolves();

			const stale = await request({ autoMerge: false, autoMergeMethod: 'squash', expectedEnabledThrough: 1000 });

			assert(disable.notCalled);
			assert.deepStrictEqual(stale.res, enabledAbove);
			assert.match(showError.lastCall.args[0], /Auto-merge for the stack was changed on GitHub/);

			await request({ autoMerge: false, autoMergeMethod: 'squash', expectedEnabledThrough: 1001 });

			assert(disable.calledOnceWithExactly(true));
		});

		it('reports a change that fails and replies with auto-merge as it is', async function () {
			const { model, stackAutoMerge, showError, request } = await openPanel();
			stackAutoMerge.resolves(notEnabled);
			sinon.stub(model, 'enableAutoMerge').rejects(new Error('Checks are already passing'));

			const reply = await request({ autoMerge: true, autoMergeMethod: 'merge', expectedEnabledThrough: undefined });

			assert.deepStrictEqual(reply.res, notEnabled);
			assert.match(showError.lastCall.args[0], /Unable to update auto-merge for the stack: Checks are already passing/);
		});
	});

	describe('branch status changes', function () {
		async function openPanel() {
			const result = await createPanel();
			result.model.item.viewerCanUpdate = true;
			const upToDate = pullRequestManager.isHeadUpToDateWithBase as sinon.SinonStub;
			upToDate.resetHistory();
			const postMessage = sinon.stub(result.panel as any, '_postMessage').resolves();
			sinon.stub(result.panel, 'refreshPanel').resolves();
			const branchStatusUpdates = () => postMessage.getCalls()
				.map(call => call.args[0])
				.filter(message => message.command === 'pr.update' && 'mergeable' in message.pullrequest)
				.map(message => message.pullrequest);
			const lastBranchStatusUpdate = () => {
				const updates = branchStatusUpdates();
				return updates[updates.length - 1];
			};
			return { ...result, upToDate, branchStatusUpdates, lastBranchStatusUpdate };
		}

		it('offers to update the branch when the base branch moves ahead after loading', async function () {
			const { panel, model, upToDate, lastBranchStatusUpdate } = await openPanel();
			upToDate.resolves(false);
			const base = model.item.base;
			assert(base);

			model.update({ ...model.item, base: { ...base, sha: 'updated-base' } });
			await (panel as any).refreshBranchStatus(true);

			assert(upToDate.called);
			const update = lastBranchStatusUpdate();
			assert.strictEqual(update?.canUpdateBranch, true);
			assert.strictEqual(update?.mergeable, PullRequestMergeability.Mergeable);
		});

		it('publishes a mergeability change that GitHub reports after loading', async function () {
			const { model, upToDate, lastBranchStatusUpdate } = await openPanel();
			upToDate.resolves(false);

			model.update({ ...model.item, mergeable: PullRequestMergeability.Behind });
			await new Promise(resolve => setTimeout(resolve, 0));

			assert(upToDate.calledOnce);
			const update = lastBranchStatusUpdate();
			assert.strictEqual(update?.mergeable, PullRequestMergeability.Behind);
			assert.strictEqual(update?.canUpdateBranch, true);
		});

		it('publishes whether auto-merge can be enabled with a mergeability change', async function () {
			const { model, lastBranchStatusUpdate } = await openPanel();

			model.update({ ...model.item, mergeable: PullRequestMergeability.NotMergeable, allowAutoMerge: true });
			await new Promise(resolve => setTimeout(resolve, 0));

			const update = lastBranchStatusUpdate();
			assert.strictEqual(update?.mergeable, PullRequestMergeability.NotMergeable);
			assert.strictEqual(update?.allowAutoMerge, true);
		});

		it('ignores an older comparison that finishes after a newer one', async function () {
			const { panel, upToDate, branchStatusUpdates } = await openPanel();
			let releaseOlder!: (value: boolean) => void;
			upToDate.onFirstCall().returns(new Promise<boolean>(resolve => { releaseOlder = resolve; }));
			upToDate.onSecondCall().resolves(false);

			const older = (panel as any).refreshBranchStatus(true);
			await (panel as any).refreshBranchStatus(true);
			releaseOlder(true);
			await older;

			const updates = branchStatusUpdates();
			assert.strictEqual(updates.length, 1);
			assert.strictEqual(updates[0].canUpdateBranch, true);
		});
	});

	describe('stack change events', function () {
		async function openStackPanel() {
			const result = await createPanel();
			const postMessage = sinon.stub(result.panel as any, '_postMessage').resolves();
			const fullRefresh = sinon.stub(result.panel, 'refreshPanel').resolves();
			const stack = await result.stackQuery();
			assert(stack);
			await (result.panel as any).refreshStack();
			result.stackQuery.resetHistory();
			postMessage.resetHistory();
			return { ...result, stack, postMessage, fullRefresh };
		}

		it('updates the membership and badge data when a new PR is added', async function () {
			const { panel, stackQuery, stack, postMessage, fullRefresh } = await openStackPanel();
			stackQuery.resolves({
				...stack, size: 3,
				pullRequests: [...stack.pullRequests, { ...stack.pullRequests[1], position: 3, number: 1001, head: 'D3' }],
			});
			repo.notifyStackChanged([999, 1000, 1001]);
			await (panel as any)._stackRefreshPromise;
			assert(stackQuery.calledOnce);
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.stack.position, 2);
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.stack.size, 3);
			assert.deepStrictEqual(postMessage.lastCall.args[0].pullrequest.stack.pullRequests.map(pr => pr.number), [999, 1000, 1001]);
			assert(fullRefresh.notCalled);
		});

		it('detects a new stack for a previously unstacked PR', async function () {
			const { panel, stackQuery, stack, postMessage } = await openStackPanel();
			stackQuery.resolves(undefined);
			await (panel as any).refreshStack();
			postMessage.resetHistory();
			stackQuery.resolves(stack);
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.stack.size, 2);
		});

		it('updates sibling draft status when the repository observes a model change', async function () {
			const { panel, stackQuery, stack, postMessage, fullRefresh } = await openStackPanel();
			const sibling = repo.createOrUpdatePullRequestModel({
				...convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(999).build(), repo), isDraft: true,
			});
			stackQuery.resolves({
				...stack, pullRequests: [{ ...stack.pullRequests[0], state: GithubItemStateEnum.Open, isDraft: false }, stack.pullRequests[1]],
			});
			sibling.update({ ...sibling.item, isDraft: false });
			await (panel as any)._stackRefreshPromise;
			assert(stackQuery.calledOnce);
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.stack.pullRequests[0].isDraft, false);
			assert(fullRefresh.notCalled);
		});

		for (const change of ['head', 'mergeability', 'merge queue']) {
			it(`refreshes stack data when a sibling's ${change} changes`, async function () {
				const { panel, stackQuery, fullRefresh } = await openStackPanel();
				const sibling = repo.createOrUpdatePullRequestModel(
					convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(999).build(), repo));
				if (change === 'head') {
					const head = sibling.item.head;
					assert(head);
					sibling.update({ ...sibling.item, head: { ...head, sha: 'updated-head' } });
				} else if (change === 'mergeability') {
					sibling.update({ ...sibling.item, mergeable: PullRequestMergeability.NotMergeable });
				} else {
					sibling.update({
						...sibling.item,
						mergeQueueEntry: { position: 1, state: MergeQueueState.Queued, url: 'https://github.com/aaa/bbb/queue' },
					});
				}
				await (panel as any)._stackRefreshPromise;
				assert(stackQuery.calledOnce);
				assert(fullRefresh.notCalled);
			});
		}

		it('updates sibling state without refreshing the entire displayed PR', async function () {
			const { panel, stackQuery, stack, postMessage, fullRefresh } = await openStackPanel();
			const sibling = repo.createOrUpdatePullRequestModel(
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(999).build(), repo));
			stackQuery.resolves({
				...stack, pullRequests: [{ ...stack.pullRequests[0], state: GithubItemStateEnum.Closed }, stack.pullRequests[1]],
			});
			sibling.update({ ...sibling.item, state: 'closed' });
			await (panel as any)._stackRefreshPromise;
			assert(stackQuery.calledOnce);
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.stack.pullRequests[0].state, GithubItemStateEnum.Closed);
			assert(fullRefresh.notCalled);
		});

		it('clears stack data when the stack is dissolved', async function () {
			const { panel, stackQuery, postMessage } = await openStackPanel();
			stackQuery.resolves(undefined);
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			const message = JSON.parse(JSON.stringify(lastStackUpdate(postMessage)));
			assert.strictEqual(message.stack, null);
			assert.strictEqual((panel as any)._stackPullRequestNumbers.size, 0);
		});

		const queueMethods: (MergeMethod | undefined)[] = [undefined, 'merge'];
		for (const method of queueMethods) {
			it(`restores the PR base queue setting after unstacking ${method ? 'when it has a queue' : 'when it has no queue'}`, async function () {
				const { panel, model, stackQuery, stack, postMessage, queueMethod } = await openStackPanel();
				assert.notStrictEqual(model.base.ref, stack.base);
				stackQuery.resolves({ ...stack, mergeQueueMethod: 'squash' });
				queueMethod.resolves(method);
				repo.notifyStackChanged([999, 1000]);
				await (panel as any)._stackRefreshPromise;
				assert.strictEqual(postMessage.lastCall.args[0].pullrequest.mergeQueueMethod, 'squash');
				queueMethod.resetHistory();
				postMessage.resetHistory();
				stackQuery.resolves(undefined);

				repo.notifyStackChanged([999, 1000]);
				await (panel as any)._stackRefreshPromise;

				assert(queueMethod.calledOnceWithExactly(model.base.ref, remote.owner, remote.repositoryName));
				const update = JSON.parse(JSON.stringify(lastStackUpdate(postMessage)));
				assert.strictEqual(update.stack, null);
				assert('mergeQueueMethod' in update);
				assert.strictEqual(update.mergeQueueMethod, method ?? null);
			});
		}

		it('ignores changes to unrelated PRs and other repositories', async function () {
			const { panel, stackQuery } = await openStackPanel();
			const unrelated = repo.createOrUpdatePullRequestModel(
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(5000).build(), repo));
			const otherRemote = new GitHubRemote('other', 'https://github.com/other/repository',
				new Protocol('https://github.com/other/repository'), GitHubServerType.GitHubDotCom);
			const other = new MockGitHubRepository(otherRemote, credentialStore, telemetry, sinon);
			try {
				unrelated.update({ ...unrelated.item, isDraft: true });
				repo.notifyStackChanged([5000]);
				other.notifyStackChanged([999, 1000]);
				await (panel as any)._stackRefreshPromise;
				assert(stackQuery.notCalled);
			} finally {
				other.dispose();
			}
		});

		it('coalesces a burst of notifications into one stack load', async function () {
			const { panel, stackQuery } = await openStackPanel();
			repo.notifyStackChanged([999, 1000]);
			repo.notifyStackChanged([999, 1000]);
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert(stackQuery.calledOnce);
		});

		it('loads again when a change arrives during an in-flight refresh', async function () {
			const { panel, stackQuery, stack } = await openStackPanel();
			let release!: (value: PullRequestStack) => void;
			let started!: () => void;
			const loading = new Promise<void>(resolve => { started = resolve; });
			stackQuery.onFirstCall().callsFake(() => {
				started();
				return new Promise<PullRequestStack>(resolve => { release = resolve; });
			});
			repo.notifyStackChanged([999, 1000]);
			const refresh = (panel as any)._stackRefreshPromise;
			await loading;
			repo.notifyStackChanged([999, 1000]);
			repo.notifyStackChanged([999, 1000]);
			assert(stackQuery.calledOnce);
			release(stack);
			await refresh;
			assert(stackQuery.calledTwice);
		});

		it('serializes stack requests so newer data is published after the previous request completes', async function () {
			const { panel, stackQuery, stack, postMessage } = await openStackPanel();
			let release!: (value: PullRequestStack) => void;
			let started!: () => void;
			const loading = new Promise<void>(resolve => { started = resolve; });
			stackQuery.onFirstCall().callsFake(() => {
				started();
				return new Promise<PullRequestStack>(resolve => { release = resolve; });
			});
			stackQuery.onSecondCall().resolves({ ...stack, base: 'updated-base' });
			const refreshing = (panel as any).refreshStack();
			await loading;
			assert.strictEqual((panel as any).refreshStack(), refreshing);
			assert(stackQuery.calledOnce);
			release(stack);
			await refreshing;
			assert(stackQuery.calledTwice);
			assert(postMessage.calledTwice);
			assert.strictEqual(postMessage.firstCall.args[0].pullrequest.stack.base, stack.base);
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.stack.base, 'updated-base');
		});

		it('defers a hidden panel refresh until it becomes visible', async function () {
			const { panel, stackQuery } = await openStackPanel();
			const webviewPanel = (panel as any)._panel as vscode.WebviewPanel;
			let visible = false;
			sinon.stub(webviewPanel, 'visible').get(() => visible);
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert(stackQuery.notCalled);
			visible = true;
			(panel as any).onDidChangeViewState({ webviewPanel });
			await (panel as any)._stackRefreshPromise;
			assert(stackQuery.calledOnce);
		});

		it('ignores notifications and pending responses after disposal', async function () {
			const { panel, model, stackQuery, stack, postMessage } = await openStackPanel();
			let release!: (value: PullRequestStack) => void;
			stackQuery.returns(new Promise<PullRequestStack>(resolve => { release = resolve; }));
			const loading = (panel as any).loadStack(model, (panel as any)._updateSequence);
			panel.dispose();
			repo.notifyStackChanged([999, 1000]);
			release(stack);
			await loading;
			assert(stackQuery.calledOnce);
			assert(postMessage.notCalled);
		});

		it('surfaces refresh failures and clears the error after a later successful load', async function () {
			const { panel, stackQuery, postMessage } = await openStackPanel();
			stackQuery.onFirstCall().rejects(new Error('Stack is unavailable'));
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.stackLoadError, true);
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.canUpdateStack, false);
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.stackLoadError, false);
		});
	});

	describe('stack recommendation', function () {
		let requests = 0;

		function stackable(number: number, base: string, head: string): StackablePullRequest {
			return {
				number, title: `Change ${number}`, url: `https://github.com/aaa/bbb/pull/${number}`, base, head,
				isDraft: false, isQueued: false, mergeable: PullRequestMergeability.Mergeable,
			};
		}

		/** Opens #1000 (main <- D1), which #1001 (D1 <- D2) can be stacked on top of. */
		async function openRecommendationPanel() {
			const result = await createPanel(1000, { base: 'main', head: 'D1' });
			result.stackQuery.resolves(undefined);
			result.stackablePullRequests.callsFake(async (_base, head) => ({ above: head === 'D1' ? stackable(1001, 'D1', 'D2') : undefined }));
			sinon.stub(repo, 'getStackBranchStatus').callsFake(async comparisons => ({ behindBy: comparisons.map(() => 0) }));

			/** Resolves with the next message that the panel posts to the webview and that matches. */
			const nextMessage = (matches: (message: PanelMessage) => boolean) => new Promise<PanelMessage>(resolve => {
				const listener = result.onDidPost(message => {
					if (matches(message)) {
						listener.dispose();
						resolve(message);
					}
				});
			});
			/**
			 * Resolves with the stack data that the panel posts, up to what can be stacked, which is found after the stack is shown.
			 * The updates are combined, as the webview combines them.
			 */
			const nextStackUpdate = () => new Promise<Partial<PullRequest>>(resolve => {
				let combined: Partial<PullRequest> = {};
				const listener = result.onDidPost(message => {
					const update = message.res?.command === 'pr.update' ? message.res.pullrequest : undefined;
					if (update) {
						combined = { ...combined, ...update };
						if ('stackRecommendation' in update) {
							listener.dispose();
							resolve(combined);
						}
					}
				});
			});
			/** Reloads the stack, the way a change to the pull request's stack does. */
			const loadStack = () => {
				const update = nextStackUpdate();
				repo.notifyStackChanged([result.model.number]);
				return update;
			};
			/** Sends a request from the webview, and resolves with the panel's reply or error. */
			const request = (command: string, args?: unknown) => {
				const req = `${command}-${++requests}`;
				const reply = nextMessage(message => message.seq === req);
				result.received.fire({ command, req, args });
				return reply;
			};
			return { ...result, nextMessage, nextStackUpdate, loadStack, request };
		}

		it('recommends the pull requests that line up when this one is not in a stack', async function () {
			const { loadStack } = await openRecommendationPanel();

			const update = await loadStack();

			const recommendation = update.stackRecommendation;
			assert(recommendation);
			assert.strictEqual(recommendation.existingStackSize, undefined);
			assert.deepStrictEqual([recommendation.stack.position, recommendation.stack.size, recommendation.stack.base], [1, 2, 'main']);
			assert.deepStrictEqual(recommendation.stack.pullRequests.map(entry => entry.number), [1000, 1001]);
			assert(recommendation.stack.pullRequests.every(entry => entry.url.includes('/open-pull-request-webview')));
			assert.strictEqual(update.stack, null);
		});

		it('does not look for pull requests to stack with one that is already in a stack', async function () {
			const { loadStack, stackQuery, stackablePullRequests } = await openRecommendationPanel();
			stackQuery.resolves({
				position: 1, size: 1, base: 'main',
				pullRequests: [{ position: 1, number: 1000, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable }],
			});
			stackablePullRequests.resetHistory();

			const update = await loadStack();

			assert.strictEqual(update.stackRecommendation, null);
			assert(stackablePullRequests.notCalled);
		});

		it('does not recommend stacking without permission to stack', async function () {
			panelServices = stubPanelServices();
			panelServices.access.resolves({
				hasWritePermission: false,
				mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
				viewerCanAutoMerge: false,
			});
			const { loadStack, stackablePullRequests } = await openRecommendationPanel();
			stackablePullRequests.resetHistory();

			const update = await loadStack();

			assert.strictEqual(update.stackRecommendation, null);
			assert(stackablePullRequests.notCalled);
		});

		it('still loads the stack section when the recommendation cannot be found', async function () {
			const { loadStack, stackablePullRequests } = await openRecommendationPanel();
			stackablePullRequests.rejects(new Error('GraphQL unavailable'));

			const update = await loadStack();

			assert.strictEqual(update.stackRecommendation, null);
			assert.strictEqual(update.stackLoaded, true);
			assert.strictEqual(update.stackLoadError, false);
		});

		it('shows the stack before the pull requests it could be stacked with are found', async function () {
			const { loadStack, onDidPost, stackablePullRequests } = await openRecommendationPanel();
			const updates: Partial<PullRequest>[] = [];
			const listener = onDidPost(message => {
				if (message.res?.command === 'pr.update' && message.res.pullrequest) {
					updates.push(message.res.pullrequest);
				}
			});
			context.subscriptions.push(listener);
			let finishFinding!: () => void;
			const finding = new Promise<void>(started => {
				stackablePullRequests.callsFake(async (_base, head) => head !== 'D1' ? {} : new Promise(found => {
					finishFinding = () => found({ above: stackable(1001, 'D1', 'D2') });
					started();
				}));
			});

			const update = loadStack();
			await finding;

			const shown = updates.find(pullrequest => pullrequest.stackLoaded);
			assert(shown, 'the stack is shown while the search is still running');
			assert.strictEqual(shown.stack, null);
			assert.strictEqual(shown.stackLoadError, false);
			assert.strictEqual('stackRecommendation' in shown, false, 'the shown recommendation is kept until the search finishes');
			finishFinding();
			assert.deepStrictEqual((await update).stackRecommendation?.stack.pullRequests.map(entry => entry.number), [1000, 1001]);
		});

		it('refreshes the recommendation when a recommended pull request changes', async function () {
			const { loadStack, nextStackUpdate, stackQuery } = await openRecommendationPanel();
			await loadStack();
			stackQuery.resetHistory();

			const update = nextStackUpdate();
			repo.notifyStackChanged([1001]);
			await update;

			assert(stackQuery.calledOnce);
		});

		it('keeps showing the recommendation while the pull request is loaded again', async function () {
			const { panel, loadStack, nextMessage, nextStackUpdate } = await openRecommendationPanel();
			const { stackRecommendation } = await loadStack();
			assert(stackRecommendation);
			const initialize = nextMessage(message => message.res?.command === 'pr.initialize');
			const reloaded = nextStackUpdate();

			await panel.refreshPanel();

			assert.deepStrictEqual((await initialize).res?.pullrequest?.stackRecommendation, stackRecommendation, 'the page does not move');
			assert.deepStrictEqual((await reloaded).stackRecommendation, stackRecommendation);
		});

		it('stops recommending stacking when the pull request is loaded again in a stack', async function () {
			const { panel, model, loadStack, nextMessage } = await openRecommendationPanel();
			await loadStack();
			model.update({
				...model.item,
				stack: {
					position: 1, size: 1, base: 'main',
					pullRequests: [{ position: 1, number: 1000, title: 'Change 1000', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Unknown }],
				},
			});
			const initialize = nextMessage(message => message.res?.command === 'pr.initialize');

			await panel.refreshPanel();

			assert.strictEqual((await initialize).res?.pullrequest?.stackRecommendation, undefined);
		});

		it('stops recommending a dismissed stack until the panel is closed', async function () {
			const { loadStack, request, stackablePullRequests, stackQuery } = await openRecommendationPanel();
			await loadStack();

			const reply = await request('pr.dismiss-stack-recommendation');

			assert.strictEqual(reply.err, undefined);
			assert.deepStrictEqual(reply.res, {});
			stackQuery.resetHistory();
			repo.notifyStackChanged([1001]);
			await new Promise(resolve => setImmediate(resolve));
			assert(stackQuery.notCalled, 'changes to the pull requests that were recommended no longer matter');
			stackablePullRequests.resetHistory();
			const update = await loadStack();
			assert.strictEqual(update.stackRecommendation, null);
			assert(stackablePullRequests.notCalled);
		});

		it('does not show a recommendation that was dismissed while it was being found', async function () {
			const { loadStack, request, stackablePullRequests } = await openRecommendationPanel();
			let finishFinding: (() => void) | undefined;
			const finding = new Promise<void>(started => {
				stackablePullRequests.callsFake(async () => finishFinding ? {} : new Promise<Awaited<ReturnType<GitHubRepository['getStackablePullRequests']>>>(found => {
					finishFinding = () => found({ above: stackable(1001, 'D1', 'D2') });
					started();
				}));
			});

			const update = loadStack();
			await finding;
			await request('pr.dismiss-stack-recommendation');
			finishFinding!();

			assert.strictEqual((await update).stackRecommendation, null);
		});

		describe('creating the stack', function () {
			async function openCreatePanel() {
				const result = await openRecommendationPanel();
				await result.loadStack();
				const above = new PullRequestModel(credentialStore, telemetry, repo, remote, stackablePullRequest(1001, 'D1', 'D2'));
				sinon.stub(above, 'getStack').resolves(undefined);
				sinon.stub(repo, 'getPullRequest').callsFake(async number => number === 1000 ? result.model : number === 1001 ? above : undefined);
				const candidate = { parentPullRequestNumber: 1000, size: 1, url: result.model.html_url };
				const getStackCandidate = sinon.stub(repo, 'getStackCandidate').resolves(candidate);
				const addToStack = sinon.stub(repo, 'addPullRequestsToStack').resolves([1000, 1001]);
				const create = (pullRequests: number[]) =>
					result.request('pr.create-recommended-stack', { pullRequests } satisfies CreateRecommendedStackArgs);
				return { ...result, above, getStackCandidate, candidate, addToStack, create };
			}

			it('stacks the previewed pull requests after checking that they still line up', async function () {
				const { model, getStackCandidate, candidate, addToStack, create } = await openCreatePanel();

				const reply = await create([1000, 1001]);

				assert.strictEqual(reply.err, undefined);
				assert.deepStrictEqual(reply.res, {});
				assert(getStackCandidate.alwaysCalledWithExactly(model.head!.ref));
				assert(addToStack.calledOnceWithExactly(candidate, [1001]));
			});

			it('disables auto-merge on the pull requests being stacked once that is chosen', async function () {
				const { above, candidate, addToStack, create } = await openCreatePanel();
				above.item.autoMerge = true;
				const disable = sinon.stub(above, 'disableAutoMerge').resolves();
				const enable = sinon.stub(above, 'enableAutoMerge').resolves();
				const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves('Disable Auto-Merge' as never);

				const reply = await create([1000, 1001]);

				assert.strictEqual(reply.err, undefined);
				assert(confirm.calledOnce);
				assert.strictEqual(confirm.firstCall.args[1].modal, true);
				assert.match(confirm.firstCall.args[1].detail ?? '', /^Auto-merge is enabled for #1001\./);
				sinon.assert.callOrder(confirm, disable, addToStack);
				assert(addToStack.calledOnceWithExactly(candidate, [1001]));
				assert(enable.notCalled);
			});

			it('replaces auto-merge on the pull requests being stacked with auto-merge for the entire stack once that is chosen', async function () {
				const { above, addToStack, create } = await openCreatePanel();
				above.item.autoMerge = true;
				above.item.autoMergeMethod = 'squash';
				const disable = sinon.stub(above, 'disableAutoMerge').resolves();
				const enable = sinon.stub(above, 'enableAutoMerge').resolves();
				sinon.stub(vscode.window, 'showWarningMessage').resolves('Enable Auto-Merge for Stack' as never);

				const reply = await create([1000, 1001]);

				assert.strictEqual(reply.err, undefined);
				assert(enable.calledOnceWithExactly('squash', true));
				sinon.assert.callOrder(disable, addToStack, enable);
			});

			it('does not stack pull requests when the auto-merge choice is cancelled', async function () {
				const { above, addToStack, create } = await openCreatePanel();
				above.item.autoMerge = true;
				const disable = sinon.stub(above, 'disableAutoMerge').resolves();
				sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);

				const reply = await create([1000, 1001]);

				assert.strictEqual(reply.err, undefined);
				assert(disable.notCalled);
				assert(addToStack.notCalled);
			});

			it('stacks the pull requests that are still shown after the pull request is loaded again', async function () {
				const { panel, candidate, addToStack, create, nextMessage, stackablePullRequests } = await openCreatePanel();
				// The search for a new recommendation does not finish, so only the one that is shown can be stacked.
				stackablePullRequests.callsFake(() => new Promise(() => { }));
				const initialize = nextMessage(message => message.res?.command === 'pr.initialize');
				await panel.refreshPanel();
				await initialize;

				const reply = await create([1000, 1001]);

				assert.strictEqual(reply.err, undefined);
				assert(addToStack.calledOnceWithExactly(candidate, [1001]));
			});

			it('does not stack pull requests from a preview that is out of date', async function () {
				const { addToStack, create, nextStackUpdate, stackQuery } = await openCreatePanel();
				stackQuery.resetHistory();
				const refreshed = nextStackUpdate();

				const reply = await create([1000]);
				await refreshed;

				assert(/have changed/.test(reply.err ?? ''), reply.err);
				assert(addToStack.notCalled);
				assert(stackQuery.calledOnce, 'shows what can be stacked now');
			});

			it('does not create a new stack when the pull request below joined a stack', async function () {
				const { getStackCandidate, candidate, addToStack, create } = await openCreatePanel();
				getStackCandidate.resolves({ ...candidate, stackNumber: 12, size: 2 });

				const reply = await create([1000, 1001]);

				assert(/have changed/.test(reply.err ?? ''), reply.err);
				assert(addToStack.notCalled);
			});

			it('does not stack pull requests without permission', async function () {
				const { access, addToStack, create } = await openCreatePanel();
				access.resolves({ hasWritePermission: false, mergeMethodsAvailability: { merge: true, squash: true, rebase: true }, viewerCanAutoMerge: false });

				const reply = await create([1000, 1001]);

				assert(/permission/.test(reply.err ?? ''), reply.err);
				assert(addToStack.notCalled);
			});
		});
	});

	describe('updateStack', function () {
		function provideStackGit(repository: Repository): void {
			Object.assign(repository, {
				rebase: async () => undefined,
				rebaseAbort: async () => undefined,
				pushRefWithLease: async () => undefined,
				getRemoteRefs: async () => [],
				updateRef: async () => undefined,
				resetKeep: async () => undefined,
				createWorktree: async () => '',
				deleteWorktree: async () => undefined,
			});
		}

		/** Opens a panel for #1000, checked out, in a stack whose conflicts need a local rebase. */
		async function openStackPanel() {
			const result = await createPanel();
			pullRequestManager.activePullRequest = result.model;
			provideStackGit(pullRequestManager.repository);
			result.stackQuery.resolves({
				position: 2, size: 2, base: 'main', needsUpdate: true,
				pullRequests: [
					{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Conflict },
					{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
				],
			});
			return result;
		}

		it('offers to resolve conflicts with a checked-out stack PR in another folder', async function () {
			const { panel, model, stackQuery } = await openStackPanel();
			pullRequestManager.activePullRequest = undefined;
			const url = `https://github.com/${remote.owner}/${remote.repositoryName}.git`;
			model.head = new GitHubRef('D2', `${remote.owner}:D2`, 'a'.repeat(40), url, remote.owner, remote.repositoryName, false);
			const other = new FolderRepositoryManager(1, context, new MockRepository(), telemetry,
				new GitApiImpl(repositoriesManager), credentialStore, new CreatePullRequestHelper(), mockThemeWatcher);
			try {
				provideStackGit(other.repository);
				await other.repository.addRemote('origin', url);
				repositoriesManager.insertFolderManager(other);
				PullRequestOverviewPanel.registerGlobalCommands(context, telemetry, repositoriesManager);
				const postMessage = sinon.stub(panel as any, '_postMessage').resolves();
				(panel as any)._canUpdateStackAccess = true;
				const checkedOut = new PullRequestModel(credentialStore, telemetry, repo, remote,
					convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(999).build(), repo));
				other.activePullRequest = checkedOut;
				assert.strictEqual((panel as any).getCheckedOutPullRequestNumber(model), 999);
				assert.strictEqual((panel as any).getStackRepository(model)?.repository, other.repository);
				assert(postMessage.calledWithMatch({ command: 'pr.update-checkout-status', canUpdateStack: false }));
				stackQuery.resolves({
					position: 3, size: 3, base: 'main', needsUpdate: true,
					pullRequests: [
						{ position: 1, number: 998, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
						{ position: 2, number: 999, title: 'Middle', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
						{ position: 3, number: 1000, title: 'Top', url: '', head: 'D3', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Conflict },
					],
				});
				await (panel as any).refreshStack();
				assert(postMessage.calledWithMatch({ command: 'pr.update', pullrequest: { stackLoaded: true, canUpdateStack: true } }));
				other.activePullRequest = undefined;
				assert(postMessage.lastCall.calledWithMatch({ command: 'pr.update-checkout-status', canUpdateStack: false }));
				other.activePullRequest = checkedOut;
				assert(postMessage.lastCall.calledWithMatch({ command: 'pr.update-checkout-status', canUpdateStack: true }));
				const unrelated = new PullRequestModel(credentialStore, telemetry, repo, remote,
					convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(5000).build(), repo));
				other.activePullRequest = unrelated;
				assert(postMessage.lastCall.calledWithMatch({ command: 'pr.update-checkout-status', canUpdateStack: false }));
				other.activePullRequest = checkedOut;
				assert(postMessage.lastCall.calledWithMatch({ command: 'pr.update-checkout-status', canUpdateStack: true }));
				(panel as any)._canUpdateStackAccess = false;
				other.activePullRequest = undefined;
				other.activePullRequest = checkedOut;
				assert(postMessage.lastCall.calledWithMatch({ command: 'pr.update-checkout-status', canUpdateStack: false }));
			} finally {
				other.dispose();
			}
		});

		it('hides Update stack when the stack no longer needs updating', async function () {
			const { panel, model, stackQuery } = await openStackPanel();
			const url = `https://github.com/${remote.owner}/${remote.repositoryName}.git`;
			model.head = new GitHubRef('D2', `${remote.owner}:D2`, 'a'.repeat(40), url, remote.owner, remote.repositoryName, false);
			await pullRequestManager.repository.addRemote('origin', url);
			(panel as any)._canUpdateStackAccess = true;
			const postMessage = sinon.stub(panel as any, '_postMessage').resolves();
			stackQuery.resolves({
				position: 2, size: 2, base: 'main', needsUpdate: false,
				pullRequests: [
					{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
					{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
				],
			});
			await (panel as any).refreshStack();
			assert(postMessage.lastCall.calledWithMatch({ command: 'pr.update', pullrequest: { canUpdateStack: false } }));
			pullRequestManager.activePullRequest = undefined;
			pullRequestManager.activePullRequest = model;
			assert(postMessage.lastCall.calledWithMatch({ command: 'pr.update-checkout-status', canUpdateStack: false }));
		});

		it('recomputes Update stack eligibility from stack change notifications', async function () {
			const { panel, model, stackQuery } = await openStackPanel();
			const url = `https://github.com/${remote.owner}/${remote.repositoryName}.git`;
			model.head = new GitHubRef('D2', `${remote.owner}:D2`, 'a'.repeat(40), url, remote.owner, remote.repositoryName, false);
			await pullRequestManager.repository.addRemote('origin', url);
			const postMessage = sinon.stub(panel as any, '_postMessage').resolves();
			const stack = await stackQuery();
			assert(stack);

			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.canUpdateStack, true);

			stackQuery.resolves({ ...stack, needsUpdate: false });
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert.strictEqual(postMessage.lastCall.args[0].pullrequest.canUpdateStack, false);

			stackQuery.rejects(new Error('Stack lookup failed'));
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert(postMessage.lastCall.calledWithMatch({ pullrequest: { stackLoadError: true, canUpdateStack: false } }));

			stackQuery.resolves(stack);
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert(postMessage.lastCall.calledWithMatch({ pullrequest: { stackLoadError: false, canUpdateStack: true } }));

			stackQuery.resolves(undefined);
			repo.notifyStackChanged([999, 1000]);
			await (panel as any)._stackRefreshPromise;
			assert.strictEqual(lastStackUpdate(postMessage).stack, null);
			assert.strictEqual(lastStackUpdate(postMessage).canUpdateStack, false);
		});

		it('hides Update stack when a closed PR interrupts the open chain', async function () {
			const { panel, model, stackQuery } = await openStackPanel();
			const url = `https://github.com/${remote.owner}/${remote.repositoryName}.git`;
			model.head = new GitHubRef('D2', `${remote.owner}:D2`, 'a'.repeat(40), url, remote.owner, remote.repositoryName, false);
			await pullRequestManager.repository.addRemote('origin', url);
			(panel as any)._canUpdateStackAccess = true;
			const postMessage = sinon.stub(panel as any, '_postMessage').resolves();
			stackQuery.resolves({
				position: 2, size: 3, base: 'main', needsUpdate: true,
				pullRequests: [
					{ position: 1, number: 998, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
					{ position: 2, number: 999, title: 'Closed', url: '', head: 'D2', state: GithubItemStateEnum.Closed, isDraft: false, mergeable: PullRequestMergeability.Unknown },
					{ position: 3, number: 1000, title: 'Third', url: '', head: 'D3', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
				],
			});
			await (panel as any).refreshStack();
			assert(postMessage.lastCall.calledWithMatch({ command: 'pr.update', pullrequest: { canUpdateStack: false } }));
		});

		it('requires a checked-out PR in the stack even for direct webview requests', async function () {
			const { panel } = await openStackPanel();
			pullRequestManager.activePullRequest = undefined;
			const warning = sinon.stub(vscode.window, 'showWarningMessage');
			const throwError = sinon.stub(panel as any, '_throwError').resolves();
			await (panel as any).updateStack({ req: 'unchecked', command: 'pr.update-stack' });
			assert(warning.notCalled);
			assert.match(throwError.firstCall.args[1], /Check out a pull request in this stack/);
		});

		it('updates open panel checkout state when another stack PR becomes active', async function () {
			const { panel } = await openStackPanel();
			const sibling = new PullRequestModel(credentialStore, telemetry, repo, remote,
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(999).build(), repo));
			const postMessage = sinon.stub(panel as any, '_postMessage').resolves();
			pullRequestManager.activePullRequest = sibling;
			assert(postMessage.calledWithMatch({ command: 'pr.update-checkout-status', isCurrentlyCheckedOut: false, canUpdateStack: false }));
		});

		it('uses only a writable remote that pushes to the PR repository', async function () {
			const { panel, model } = await openStackPanel();
			const url = `https://github.com/${remote.owner}/${remote.repositoryName}.git`;
			model.head = new GitHubRef('D2', `${remote.owner}:D2`, 'a'.repeat(40), url, remote.owner, remote.repositoryName, false);
			await pullRequestManager.repository.addRemote('origin', url);
			assert.strictEqual((panel as any).getStackRepository(model)?.remote.name, 'origin');
			(pullRequestManager.repository.state.remotes[0] as { pushUrl: string }).pushUrl = 'https://github.com/someone-else/repository.git';
			assert.strictEqual((panel as any).getStackRepository(model), undefined);
		});

		it('hides Update stack when the built-in Git API lacks safe push operations', async function () {
			const { panel, model } = await openStackPanel();
			const url = `https://github.com/${remote.owner}/${remote.repositoryName}.git`;
			model.head = new GitHubRef('D2', `${remote.owner}:D2`, 'a'.repeat(40), url, remote.owner, remote.repositoryName, false);
			await pullRequestManager.repository.addRemote('origin', url);
			Reflect.deleteProperty(pullRequestManager.repository, 'pushRefWithLease');
			assert.strictEqual((panel as any).getStackRepository(model), undefined);
		});

		it('offers to update a stack with conflicts so they can be resolved while rebasing', async function () {
			const { panel, stackQuery } = await openStackPanel();
			stackQuery.resolves({
				position: 2, size: 2, base: 'main', needsUpdate: true,
				pullRequests: [
					{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Conflict },
					{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Unknown },
				],
			});
			const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			const throwError = sinon.stub(panel as any, '_throwError').resolves();
			const reply = sinon.stub(panel as any, '_replyMessage').resolves();
			await (panel as any).updateStack({ req: 'conflicts', command: 'pr.update-stack' });
			assert(throwError.notCalled);
			assert.deepStrictEqual(confirm.firstCall.args.slice(0, 2), [
				'Rebase and push 2 pull requests in this stack?',
				{ modal: true, detail: 'This rewrites the stack branches on GitHub.' },
			]);
			assert(reply.calledOnce);
		});

		it('reports a cancelled conflict resolution without an error and releases the stack lock', async function () {
			const { panel } = await openStackPanel();
			const cancellation = new vscode.CancellationTokenSource();
			sinon.stub(vscode.window, 'showWarningMessage').resolves('Update stack' as never);
			sinon.stub(vscode.window, 'withProgress').callsFake((_options, task) => task({ report: () => undefined }, cancellation.token));
			const info = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
			const ref = (name: string) => ({ ref: name, owner: remote.owner, sha: `${name}-sha`, repositoryCloneUrl: { repositoryName: remote.repositoryName } });
			const branch = { number: 999, base: 'main', head: 'D1', sha: 'D1-sha' };
			// The user cancelling the conflict guide surfaces from the stack Git operations as a cancellation.
			const repository = new MockRepository();
			provideStackGit(repository);
			repository.fetch = async () => { throw new stackGit.StackUpdateCancelledError(branch); };
			sinon.stub(panel as any, 'getStackRepository').returns({ manager: pullRequestManager, repository, remote: { name: 'origin' } });
			sinon.stub(repo, 'getPullRequest').callsFake(async (number: number) => ({
				state: GithubItemStateEnum.Open, mergeQueueEntry: undefined,
				head: ref(number === 999 ? 'D1' : 'D2'), base: ref(number === 999 ? 'main' : 'D1'),
			}) as unknown as PullRequestModel);
			const throwError = sinon.stub(panel as any, '_throwError').resolves();
			const reply = sinon.stub(panel as any, '_replyMessage').resolves();
			const message = { req: 'cancelled', command: 'pr.update-stack' };

			await (panel as any).updateStack(message);

			sinon.assert.calledWithExactly(reply, message, { updatedPullRequests: [] });
			assert(throwError.notCalled);
			assert.match(info.firstCall.args[0], /cancelled\. No branches were pushed/);
			assert.deepStrictEqual([...lockedStacks], []);
			cancellation.dispose();
		});

		it('confirms only open PRs when trailing stack members are closed', async function () {
			const { panel, stackQuery } = await openStackPanel();
			stackQuery.resolves({
				position: 2, size: 4, base: 'master',
				pullRequests: [
					{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
					{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Behind },
					{ position: 3, number: 1001, title: 'Third', url: '', head: 'D3', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
					{ position: 4, number: 1002, title: 'Fourth', url: '', head: 'D4', state: GithubItemStateEnum.Closed, isDraft: true, mergeable: PullRequestMergeability.Unknown },
				],
			});
			const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			const progress = sinon.stub(vscode.window, 'withProgress');
			const reply = sinon.stub(panel as any, '_replyMessage').resolves();
			await (panel as any).updateStack({ req: 'closed-top', command: 'pr.update-stack' });
			assert.match(confirm.firstCall.args[0], /3 pull requests/);
			assert(progress.notCalled);
			assert(reply.calledOnce);
		});

		it('rejects a closed PR in the middle of an otherwise open stack', async function () {
			const { panel, stackQuery } = await openStackPanel();
			stackQuery.resolves({
				position: 2, size: 3, base: 'master',
				pullRequests: [
					{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
					{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Closed, isDraft: false, mergeable: PullRequestMergeability.Unknown },
					{ position: 3, number: 1001, title: 'Third', url: '', head: 'D3', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
				],
			});
			const confirm = sinon.stub(vscode.window, 'showWarningMessage');
			const throwError = sinon.stub(panel as any, '_throwError').resolves();
			await (panel as any).updateStack({ req: 'closed-middle', command: 'pr.update-stack' });
			assert(confirm.notCalled);
			assert.match(throwError.firstCall.args[1], /requires an open chain/);
		});

		it('does not update branches when the user cancels the force-push confirmation', async function () {
			const { panel } = await openStackPanel();
			sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			const progress = sinon.stub(vscode.window, 'withProgress');
			const reply = sinon.stub(panel as any, '_replyMessage').resolves();
			const message = { req: '2', command: 'pr.update-stack' };
			await (panel as any).updateStack(message);
			assert(progress.notCalled);
			sinon.assert.calledWithExactly(reply, message, { updatedPullRequests: [] });
		});

		it('rejects overlapping updates without unlocking the first update', async function () {
			const { panel } = await openStackPanel();
			let finishConfirmation!: () => void;
			const confirmation = new Promise<void>(resolve => { finishConfirmation = resolve; });
			let startConfirmation!: () => void;
			const confirmationStarted = new Promise<void>(resolve => { startConfirmation = resolve; });
			const warning = sinon.stub(vscode.window, 'showWarningMessage').callsFake(async () => {
				startConfirmation();
				await confirmation;
				return undefined;
			});
			const throwError = sinon.stub(panel as any, '_throwError').resolves();
			const reply = sinon.stub(panel as any, '_replyMessage').resolves();
			const first = (panel as any).updateStack({ req: 'first', command: 'pr.update-stack' });
			await confirmationStarted;
			await (panel as any).updateStack({ req: 'second', command: 'pr.update-stack' });
			assert.match(throwError.firstCall.args[1], /already being updated/);
			await (panel as any).updateStack({ req: 'third', command: 'pr.update-stack' });
			assert.match(throwError.secondCall.args[1], /already being updated/);
			assert(warning.calledOnce);
			finishConfirmation();
			await first;
			assert(reply.calledOnce);
		});

		it('shows a progress notification and reports a missing writable remote', async function () {
			const { panel } = await openStackPanel();
			const cancellation = new vscode.CancellationTokenSource();
			sinon.stub(vscode.window, 'showWarningMessage').resolves('Update stack' as never);
			const progress = sinon.stub(vscode.window, 'withProgress').callsFake((_options, task) =>
				task({ report: () => undefined }, cancellation.token));
			const throwError = sinon.stub(panel as any, '_throwError').resolves();
			const changed = sinon.spy(repo, 'notifyStackChanged');
			await (panel as any).updateStack({ req: '3', command: 'pr.update-stack' });
			assert(progress.calledOnce);
			assert.strictEqual(progress.firstCall.args[0].location, vscode.ProgressLocation.Notification);
			assert(throwError.calledOnce);
			assert.match(throwError.firstCall.args[1], /writable Git remote/);
			assert(changed.calledOnceWithExactly([999, 1000]));
			sinon.assert.callOrder(progress, throwError, changed);
			await (panel as any)._stackRefreshPromise;
			cancellation.dispose();
		});

		describe('without conflicts', function () {
			const conflictFreeStack: PullRequestStack = {
				position: 2, size: 2, base: 'main', needsUpdate: true,
				pullRequests: [
					{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Behind },
					{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
				],
			};
			const before = [{ number: 999, ref: 'D1', sha: 'd1-old' }, { number: 1000, ref: 'D2', sha: 'd2-old' }];
			let cancellation: vscode.CancellationTokenSource;

			/** Opens #1000 without checking anything out, and confirms the update. */
			async function openConflictFreeStack() {
				const result = await openStackPanel();
				pullRequestManager.activePullRequest = undefined;
				result.stackQuery.resolves(conflictFreeStack);
				cancellation = new vscode.CancellationTokenSource();
				sinon.stub(vscode.window, 'showWarningMessage').resolves('Update stack' as never);
				sinon.stub(vscode.window, 'withProgress').callsFake((_options, task) => task({ report: () => undefined }, cancellation.token));
				return result;
			}

			afterEach(function () {
				cancellation?.dispose();
			});

			it('offers Update stack without a checkout, unless the stack has conflicts', async function () {
				const { panel, stackQuery } = await openStackPanel();
				pullRequestManager.activePullRequest = undefined;
				(panel as any)._canUpdateStackAccess = true;
				const postMessage = sinon.stub(panel as any, '_postMessage').resolves();

				stackQuery.resolves(conflictFreeStack);
				await (panel as any).refreshStack();
				assert.strictEqual(postMessage.lastCall.args[0].pullrequest.canUpdateStack, true);

				stackQuery.resolves({ ...conflictFreeStack, pullRequests: [{ ...conflictFreeStack.pullRequests[0], mergeable: PullRequestMergeability.Conflict }, conflictFreeStack.pullRequests[1]] });
				await (panel as any).refreshStack();
				assert.strictEqual(postMessage.lastCall.args[0].pullrequest.canUpdateStack, false);
			});

			it('rebases the stack on GitHub without needing a local repository', async function () {
				const { panel } = await openConflictFreeStack();
				const rebase = sinon.stub(repo, 'rebaseStack').resolves({ status: 'rebased', before });
				sinon.stub(panel as any, 'getStackRepository').returns(undefined);
				const info = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
				const changed = sinon.spy(repo, 'notifyStackChanged');
				const reply = sinon.stub(panel as any, '_replyMessage').resolves();
				const message = { req: 'github', command: 'pr.update-stack' };

				await (panel as any).updateStack(message);

				assert(rebase.calledOnceWithExactly(1000, [999, 1000]));
				sinon.assert.calledWithExactly(reply, message, { updatedPullRequests: [999, 1000] });
				assert.strictEqual(info.firstCall.args[0], 'Pull request stack updated.');
				assert(changed.calledOnceWithExactly([999, 1000]));
				assert.deepStrictEqual([...lockedStacks], []);
			});

			it('reports an already up-to-date stack when GitHub changed no pull request', async function () {
				const { panel } = await openConflictFreeStack();
				sinon.stub(repo, 'rebaseStack').resolves({ status: 'rebased', before, rebasedPullRequests: [] });
				sinon.stub(panel as any, 'getStackRepository').returns(undefined);
				const info = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
				const reply = sinon.stub(panel as any, '_replyMessage').resolves();
				const message = { req: 'current', command: 'pr.update-stack' };

				await (panel as any).updateStack(message);

				sinon.assert.calledWithExactly(reply, message, { updatedPullRequests: [] });
				assert.strictEqual(info.firstCall.args[0], 'Pull request stack is already up to date.');
			});

			it('brings local branches up to date and reports branches with other changes', async function () {
				const { panel } = await openConflictFreeStack();
				sinon.stub(repo, 'rebaseStack').resolves({ status: 'rebased', before });
				const repository = new MockRepository();
				provideStackGit(repository);
				sinon.stub(repository, 'getBranches').resolves([
					{ type: RefType.Head, name: 'D1', commit: 'd1-old' },
					{ type: RefType.Head, name: 'D2', commit: 'local-commit' },
				]);
				sinon.stub(repository, 'fetch').resolves();
				sinon.stub(repository, 'status').resolves();
				sinon.stub(repository, 'getBranch').callsFake(async name => ({ type: RefType.Head, name, commit: name.endsWith('D1') ? 'd1-new' : 'd2-new' }));
				const updateRef = sinon.stub().resolves();
				Object.assign(repository, { updateRef });
				sinon.stub(panel as any, 'getStackRepository').returns({ manager: pullRequestManager, repository, remote: { name: 'origin' } });
				const warning = vscode.window.showWarningMessage as SinonStub;
				const reply = sinon.stub(panel as any, '_replyMessage').resolves();

				await (panel as any).updateStack({ req: 'sync', command: 'pr.update-stack' });

				assert(reply.calledOnce);
				assert(updateRef.calledOnceWithExactly('refs/heads/D1', 'd1-new', 'd1-old'));
				assert.match(warning.lastCall.args[0], /These local branches have other changes and were not updated: D2$/);
			});

			it('reports a rebase that is still running on GitHub', async function () {
				const { panel } = await openConflictFreeStack();
				sinon.stub(repo, 'rebaseStack').resolves({ status: 'pending', before });
				const info = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
				const reply = sinon.stub(panel as any, '_replyMessage').resolves();
				const message = { req: 'pending', command: 'pr.update-stack' };

				await (panel as any).updateStack(message);

				sinon.assert.calledWithExactly(reply, message, { updatedPullRequests: [] });
				assert.match(info.firstCall.args[0], /GitHub is still updating the pull request stack/);
			});

			it('reports a failed GitHub rebase and releases the stack lock', async function () {
				const { panel } = await openConflictFreeStack();
				sinon.stub(repo, 'rebaseStack').rejects(new Error('Rebasing #999 caused a conflict'));
				const throwError = sinon.stub(panel as any, '_throwError').resolves();

				await (panel as any).updateStack({ req: 'failed', command: 'pr.update-stack' });

				assert.match(throwError.firstCall.args[1], /Rebasing #999 caused a conflict/);
				assert.deepStrictEqual([...lockedStacks], []);
			});
		});
	});

	describe('unstackAll', function () {
		it('rejects unstacking while another panel updates the stack', async function () {
			const { panel } = await createPanel();
			lockedStacks.add(`${remote.owner}/${remote.repositoryName}#999`);
			const unstack = sinon.stub(repo, 'unstackAll');
			const throwError = sinon.stub(panel as any, '_throwError').resolves();
			try {
				await (panel as any).unstackAll({ req: 'locked', command: 'pr.unstack-all' });
				assert(unstack.notCalled);
				assert.match(throwError.firstCall.args[1], /already being updated/);
				assert(lockedStacks.has(`${remote.owner}/${remote.repositoryName}#999`));
			} finally {
				lockedStacks.delete(`${remote.owner}/${remote.repositoryName}#999`);
			}
		});

		it('excludes updates and other unstack requests while unstacking another panel', async function () {
			const { panel } = await createPanel();
			const { panel: other, model, stackQuery } = await createPanel(999);
			stackQuery.resolves({
				position: 1, size: 2, base: 'main', needsUpdate: true,
				pullRequests: [
					{ position: 1, number: 999, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Behind },
					{ position: 2, number: 1000, title: 'Second', url: '', head: 'D2', state: GithubItemStateEnum.Open, isDraft: false, mergeable: PullRequestMergeability.Mergeable },
				],
			});
			pullRequestManager.activePullRequest = model;
			const key = `${remote.owner}/${remote.repositoryName}#999`;
			const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves('Unstack all' as never);
			sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
			sinon.stub(panel, 'refreshPanel').resolves();
			sinon.stub(other, 'refreshPanel').resolves();
			const errors = sinon.stub(other as any, '_throwError').resolves();
			let finish!: (remaining: number[]) => void;
			let started!: () => void;
			const unstackStarted = new Promise<void>(resolve => { started = resolve; });
			const unstack = sinon.stub(repo, 'unstackAll').callsFake(() => {
				assert(lockedStacks.has(key));
				started();
				return new Promise<number[]>(resolve => { finish = resolve; });
			});
			const pending = (panel as any).unstackAll({ req: 'first', command: 'pr.unstack-all' });
			try {
				await unstackStarted;
				await (other as any).updateStack({ req: 'update', command: 'pr.update-stack' });
				assert.match(errors.lastCall.args[1], /already being updated/);
				assert(lockedStacks.has(key));
				await (other as any).unstackAll({ req: 'unstack', command: 'pr.unstack-all' });
				assert.match(errors.lastCall.args[1], /already being updated/);
				assert(lockedStacks.has(key));
				assert(unstack.calledOnce);
				assert(confirm.calledOnce);
			} finally {
				finish([]);
				await pending;
			}
			assert.strictEqual(lockedStacks.has(key), false);
		});

		it('rechecks the lock after confirmation without releasing another action lock', async function () {
			const { panel } = await createPanel();
			const key = `${remote.owner}/${remote.repositoryName}#999`;
			const unstack = sinon.stub(repo, 'unstackAll');
			const errors = sinon.stub(panel as any, '_throwError').resolves();
			sinon.stub(vscode.window, 'showWarningMessage').callsFake(async (_message, _options, action) => {
				lockedStacks.add(key);
				return action;
			});
			try {
				await (panel as any).unstackAll({ req: 'confirmation-race', command: 'pr.unstack-all' });
				assert(unstack.notCalled);
				assert.match(errors.firstCall.args[1], /already being updated/);
				assert(lockedStacks.has(key));
			} finally {
				lockedStacks.delete(key);
			}
		});

		it('releases its stack lock when the unstack operation fails', async function () {
			const { panel } = await createPanel();
			const key = `${remote.owner}/${remote.repositoryName}#999`;
			sinon.stub(vscode.window, 'showWarningMessage').resolves('Unstack all' as never);
			sinon.stub(repo, 'unstackAll').callsFake(async () => {
				assert(lockedStacks.has(key));
				throw new Error('Stack is locked on GitHub');
			});
			const errors = sinon.stub(panel as any, '_throwError').resolves();

			await (panel as any).unstackAll({ req: 'failed', command: 'pr.unstack-all' });

			assert.match(errors.firstCall.args[1], /Stack is locked on GitHub/);
			assert.strictEqual(lockedStacks.has(key), false);
		});


		it('confirms unstacking all eligible PRs and reports remaining locked PRs', async function () {
			const { panel } = await createPanel();
			const confirm = sinon.stub(vscode.window, 'showWarningMessage').resolves('Unstack all' as never);
			const information = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
			const unstack = sinon.stub(repo, 'unstackAll').resolves([999]);
			const reply = sinon.stub(panel as any, '_replyMessage').resolves();
			const message = { req: '1', command: 'pr.unstack-all', args: undefined };

			await (panel as any).unstackAll(message);

			assert.strictEqual((confirm.firstCall.args[1] as vscode.MessageOptions).modal, true);
			assert.match((confirm.firstCall.args[1] as vscode.MessageOptions).detail!, /Eligible open, draft, and closed pull requests/);
			assert.match((confirm.firstCall.args[1] as vscode.MessageOptions).detail!, /Merged, queued, and currently merging pull requests will remain/);
			assert(unstack.calledOnceWithExactly(1000, [999, 1000]));
			sinon.assert.calledWithExactly(reply, message, { cancelled: false, remainingPullRequests: [999] });
			assert(information.calledOnce);
			assert.match(information.firstCall.args[0], /1 merged, queued, or currently merging pull requests remain/);
			sinon.assert.callOrder(unstack, reply);
		});

		it('keeps the confirmed membership when stack data changes while the modal is open', async function () {
			const { panel, stackQuery } = await createPanel();
			const stack = await stackQuery();
			assert(stack);
			sinon.stub(vscode.window, 'showWarningMessage').callsFake(async (_message, _options, action) => {
				stack.pullRequests[0].number = 998;
				return action;
			});
			sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
			const unstack = sinon.stub(repo, 'unstackAll').resolves([999]);
			sinon.stub(panel as any, '_replyMessage').resolves();
			sinon.stub(panel, 'refreshPanel').resolves();

			await (panel as any).unstackAll({ req: '6', command: 'pr.unstack-all', args: undefined });

			assert(unstack.calledOnceWithExactly(1000, [999, 1000]));
		});

		it('explains that currently merging PRs may remain when nothing is unstacked', async function () {
			const { panel } = await createPanel();
			sinon.stub(vscode.window, 'showWarningMessage').resolves('Unstack all' as never);
			const information = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
			sinon.stub(repo, 'unstackAll').resolves([999, 1000]);
			sinon.stub(panel as any, '_replyMessage').resolves();
			sinon.stub(panel, 'refreshPanel').resolves();

			await (panel as any).unstackAll({ req: '7', command: 'pr.unstack-all', args: undefined });

			assert.match(information.firstCall.args[0], /No pull requests were unstacked.*currently merging pull requests remain/);
		});

		it('does not call the Stacks API when confirmation is cancelled', async function () {
			const { panel } = await createPanel();
			sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			const unstack = sinon.stub(repo, 'unstackAll');
			const reply = sinon.stub(panel as any, '_replyMessage').resolves();
			const message = { req: '2', command: 'pr.unstack-all', args: undefined };

			await (panel as any).unstackAll(message);

			assert(unstack.notCalled);
			sinon.assert.calledWithExactly(reply, message, { cancelled: true });
			assert.strictEqual(lockedStacks.has(`${remote.owner}/${remote.repositoryName}#999`), false);
		});

		it('rejects unstacking without write permission', async function () {
			const { panel, access } = await createPanel();
			access.resolves({
				hasWritePermission: false,
				mergeMethodsAvailability: { merge: true, squash: true, rebase: true },
				viewerCanAutoMerge: false,
			});
			const unstack = sinon.stub(repo, 'unstackAll');
			const reply = sinon.stub(panel as any, '_throwError').resolves();
			const message = { req: '3', command: 'pr.unstack-all', args: undefined };

			await (panel as any).unstackAll(message);

			assert(unstack.notCalled);
			assert.match(reply.firstCall.args[1], /do not have permission/);
		});

		it('does not offer to unstack a stack containing only merged PRs', async function () {
			const { panel, stackQuery } = await createPanel();
			stackQuery.resolves({
				position: 1, size: 1, base: 'main',
				pullRequests: [{ position: 1, number: 1000, title: 'First', url: '', head: 'D1', state: GithubItemStateEnum.Merged, isDraft: false, mergeable: PullRequestMergeability.Unknown }],
			});
			const warning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			const unstack = sinon.stub(repo, 'unstackAll');
			const reply = sinon.stub(panel as any, '_throwError').resolves();

			await (panel as any).unstackAll({ req: '4', command: 'pr.unstack-all', args: undefined });

			assert(warning.notCalled);
			assert(unstack.notCalled);
			assert.match(reply.firstCall.args[1], /No unmerged pull requests/);
		});
	});

	describe('deleteBranch', function () {
		it('replies with the deletion state after deletion completes', async function () {
			const { panel } = await createPanel();
			const response = { command: 'pr.deleteBranch', branchTypes: ['local'] };
			sinon.stub(PullRequestReviewCommon, 'deleteBranch').resolves({ isReply: false, message: response });
			const replyMessage = sinon.stub(panel as any, '_replyMessage').resolves();
			const postMessage = sinon.stub(panel as any, '_postMessage').resolves();
			const refreshPanel = sinon.stub(panel as any, 'refreshPanel').resolves();
			const message = { req: '1', command: 'pr.deleteBranch', args: undefined };

			await (panel as any).deleteBranch(message);

			sinon.assert.calledOnce(replyMessage);
			sinon.assert.calledWithExactly(replyMessage, message, response);
			sinon.assert.calledOnce(refreshPanel);
			sinon.assert.notCalled(postMessage);
		});
	});

	describe('timeline refresh after changes', function () {
		const actor = { login: 'octocat', url: 'https://github.com/octocat' };
		const milestoned: TimelineEvent = { id: 'milestoned', event: EventType.Milestoned, actor, createdAt: '2026-10-28T10:00:00Z', milestoneTitle: 'October' };
		const renamed: TimelineEvent = { id: 'renamed', event: EventType.RenamedTitle, actor, createdAt: '2026-10-28T10:01:00Z', previousTitle: 'Old', currentTitle: 'New' };
		const olderTimeline = [milestoned];
		const newerTimeline = [milestoned, renamed];

		let panel: TestPullRequestOverviewPanel;
		let model: PullRequestModel;
		let getTimelineEvents: SinonStub<[], Promise<TimelineEvent[] | undefined>>;
		/** The replies and timeline updates sent to the webview, in order. */
		let sent: string[];
		/** The timelines sent to the webview, in replies or updates, in order. */
		let timelines: TimelineEvent[][];
		let onTimelineSent: (() => void)[];

		function createModel(): PullRequestModel {
			return new PullRequestModel(credentialStore, telemetry, repo, remote,
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
		}

		/** Holds back the next timeline query. Resolves, once it is requested, to the function that completes it. */
		function holdNextTimelineQuery(): Promise<(events: TimelineEvent[]) => void> {
			return new Promise(onRequested => {
				getTimelineEvents.onCall(getTimelineEvents.callCount).callsFake(() => new Promise<TimelineEvent[]>(resolve => onRequested(resolve)));
			});
		}

		/** Completes a held timeline query, and waits until a timeline is sent to the webview as a result. */
		async function completeTimelineQuery(complete: (events: TimelineEvent[]) => void, events: TimelineEvent[]): Promise<void> {
			const timelineSent = new Promise<void>(resolve => onTimelineSent.push(resolve));
			complete(events);
			await timelineSent;
		}

		function recordTimeline(events: TimelineEvent[]): void {
			timelines.push(events);
			onTimelineSent.shift()?.();
		}

		beforeEach(function () {
			model = createModel();
			const services = panelServices ??= stubPanelServices();
			services.models.set(model.number, model);
			getTimelineEvents = stubModelServices(model).timeline.resolves(olderTimeline);
			panel = new TestPullRequestOverviewPanel(telemetry, pullRequestManager);
			panel.setItem(model);
			context.subscriptions.push(panel);
			sent = [];
			timelines = [];
			onTimelineSent = [];
			sinon.stub(panel, '_replyMessage').callsFake(async (message, response) => {
				sent.push(`reply:${message.req}`);
				if (typeof response === 'object' && response !== null && 'events' in response && Array.isArray(response.events)) {
					recordTimeline(response.events);
				}
			});
			sinon.stub(panel, '_postMessage').callsFake(async message => {
				if ((message.command === 'pr.update' || message.command === 'pr.initialize') && message.pullrequest?.events) {
					sent.push(message.command === 'pr.update' ? 'timeline' : 'initialize');
					recordTimeline(message.pullrequest.events);
				}
			});
		});

		const changes: { command: string; args?: unknown; stub: () => void }[] = [
			{ command: 'pr.remove-label', args: 'bug', stub: () => sinon.stub(model, 'removeLabel').resolves() },
			{ command: 'pr.remove-milestone', stub: () => sinon.stub(model, 'updateMilestone').resolves() },
			{ command: 'pr.edit-title', args: { text: 'New' }, stub: () => sinon.stub(model, 'edit').resolves({ title: 'New', titleHTML: 'New', body: '', bodyHTML: '' }) },
			{ command: 'pr.re-request-review', args: 'reviewer-id', stub: () => sinon.stub(model, 'requestReview').resolves() },
			{ command: 'pr.update-automerge', args: { autoMerge: true, autoMergeMethod: 'squash' }, stub: () => sinon.stub(model, 'enableAutoMerge').resolves() },
			{ command: 'pr.enqueue', stub: () => sinon.stub(model, 'enqueuePullRequest').resolves(undefined) },
			{ command: 'pr.dequeue', stub: () => sinon.stub(model, 'dequeuePullRequest').resolves(true) },
		];

		for (const change of changes) {
			it(`posts the refreshed timeline after replying to ${change.command}`, async function () {
				change.stub();

				await panel._onDidReceiveMessage({ req: 'change', command: change.command, args: change.args });

				assert.deepStrictEqual(sent, ['reply:change', 'timeline']);
				assert.deepStrictEqual(timelines, [olderTimeline]);
			});
		}

		it('never goes back to an older timeline when refreshes finish out of order', async function () {
			sinon.stub(model, 'removeLabel').resolves();

			const firstQuery = holdNextTimelineQuery();
			const first = panel._onDidReceiveMessage({ req: 'first', command: 'pr.remove-label', args: 'bug' });
			const completeFirst = await firstQuery;
			const secondQuery = holdNextTimelineQuery();
			const second = panel._onDidReceiveMessage({ req: 'second', command: 'pr.remove-label', args: 'question' });
			const completeSecond = await secondQuery;
			await completeTimelineQuery(completeSecond, newerTimeline);
			await completeTimelineQuery(completeFirst, olderTimeline);
			await Promise.all([first, second]);

			assert.deepStrictEqual(timelines, [newerTimeline, newerTimeline]);
		});

		for (const loadFinishesFirst of [true, false]) {
			it(`never replaces a refreshed timeline with the one loaded with the panel when the load finishes ${loadFinishesFirst ? 'first' : 'last'}`, async function () {
				sinon.stub(model, 'removeLabel').resolves();
				const loadQuery = holdNextTimelineQuery();
				await panel.updateWithIdentity({ owner: remote.owner, repo: remote.repositoryName, number: model.number }, model);
				const completeLoad = await loadQuery;
				const refreshQuery = holdNextTimelineQuery();
				const change = panel._onDidReceiveMessage({ req: 'change', command: 'pr.remove-label', args: 'bug' });
				const completeRefresh = await refreshQuery;

				if (loadFinishesFirst) {
					await completeTimelineQuery(completeLoad, olderTimeline);
					await completeTimelineQuery(completeRefresh, newerTimeline);
				} else {
					await completeTimelineQuery(completeRefresh, newerTimeline);
					await completeTimelineQuery(completeLoad, olderTimeline);
				}
				await change;

				// The panel is initialized with the model's cached timeline, which is empty here.
				assert.deepStrictEqual(timelines, loadFinishesFirst ? [[], olderTimeline, newerTimeline] : [[], newerTimeline, newerTimeline]);
			});
		}

		for (const refreshFinishesFirst of [true, false]) {
			it(`never replaces the timeline of a submitted comment with an earlier refresh when the refresh finishes ${refreshFinishesFirst ? 'first' : 'last'}`, async function () {
				sinon.stub(model, 'removeLabel').resolves();
				const review: ReviewEvent = {
					id: 1, event: EventType.Reviewed, comments: [], submittedAt: '2026-10-28T10:02:00Z', body: 'Looks good',
					htmlUrl: '', user: model.author, authorAssociation: 'NONE', state: 'COMMENTED',
				};
				sinon.stub(model, 'submitReview').resolves(review);
				const refreshQuery = holdNextTimelineQuery();
				const change = panel._onDidReceiveMessage({ req: 'change', command: 'pr.remove-label', args: 'bug' });
				const completeRefresh = await refreshQuery;
				const submitQuery = holdNextTimelineQuery();
				const submit = panel._onDidReceiveMessage({ req: 'submit', command: 'pr.submit', args: { body: review.body } });
				const completeSubmit = await submitQuery;

				if (refreshFinishesFirst) {
					await completeTimelineQuery(completeRefresh, olderTimeline);
					await completeTimelineQuery(completeSubmit, newerTimeline);
				} else {
					await completeTimelineQuery(completeSubmit, newerTimeline);
					await completeTimelineQuery(completeRefresh, olderTimeline);
				}
				await Promise.all([change, submit]);

				assert.deepStrictEqual(timelines, refreshFinishesFirst ? [olderTimeline, newerTimeline] : [newerTimeline, newerTimeline]);
			});
		}

		it('initializes the panel with a refreshed timeline that is fresher than the cached one', async function () {
			sinon.stub(model, 'removeLabel').resolves();
			getTimelineEvents.resolves(newerTimeline);
			await panel._onDidReceiveMessage({ req: 'change', command: 'pr.remove-label', args: 'bug' });
			sinon.stub(model, 'timelineEvents').get(() => olderTimeline);
			// Keeps the timeline that the panel loads after initializing from being sent.
			holdNextTimelineQuery();

			await panel.updateWithIdentity({ owner: remote.owner, repo: remote.repositoryName, number: model.number }, model);

			assert.deepStrictEqual(sent, ['reply:change', 'timeline', 'initialize']);
			assert.deepStrictEqual(timelines, [newerTimeline, newerTimeline]);
		});

		it('does not post a refresh for a pull request that is no longer shown', async function () {
			sinon.stub(model, 'removeLabel').resolves();

			const query = holdNextTimelineQuery();
			const change = panel._onDidReceiveMessage({ req: 'change', command: 'pr.remove-label', args: 'bug' });
			const resolve = await query;
			panel.setItem(createModel());
			resolve([milestoned]);
			await change;

			assert.deepStrictEqual(sent, ['reply:change']);
		});

		it('does not replace the timeline with an empty refresh', async function () {
			sinon.stub(model, 'removeLabel').resolves();
			getTimelineEvents.resolves([]);

			await panel._onDidReceiveMessage({ req: 'change', command: 'pr.remove-label', args: 'bug' });

			sinon.assert.calledOnce(getTimelineEvents);
			assert.deepStrictEqual(sent, ['reply:change']);
		});
	});

	describe('approveWorkflowRuns', function () {
		let panel: TestPullRequestOverviewPanel;
		let services: ReturnType<typeof stubPanelServices>;
		let statusChecks: SinonStub<[], Promise<[PullRequestChecks | null, PullRequestReviewRequirement | null]>>;
		const refreshed: PullRequestChecks = { state: CheckState.Pending, statuses: [] };

		function approval(runId: number) {
			return [{ owner: remote.owner, repo: remote.repositoryName, run_id: runId }];
		}

		beforeEach(function () {
			const model = new PullRequestModel(credentialStore, telemetry, repo, remote,
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
			services = panelServices ??= stubPanelServices();
			services.models.set(model.number, model);
			statusChecks = stubModelServices(model).statusChecks;
			panel = new TestPullRequestOverviewPanel(telemetry, pullRequestManager);
			panel.setItem(model);
			context.subscriptions.push(panel);
		});

		it('approves every workflow run and replies with the refreshed checks', async function () {
			const approve = sinon.spy(repo, 'approveWorkflowRun');
			repo.queryProvider.expectOctokitRequest(['actions', 'approveWorkflowRun'], approval(11), {}, 201);
			repo.queryProvider.expectOctokitRequest(['actions', 'approveWorkflowRun'], approval(12), {}, 201);
			statusChecks.resolves([refreshed, null]);
			const reply = sinon.stub(panel, '_replyMessage').resolves();
			const message = { req: 'approve', command: 'pr.approve-workflow-runs', args: { workflowRunIds: [11, 12] } };

			await panel._onDidReceiveMessage(message);

			assert.deepStrictEqual(approve.args, [[11], [12]]);
			sinon.assert.notCalled(services.showError);
			assert(reply.calledOnceWithExactly(message, { status: refreshed, reviewRequirement: null }));
		});

		it('reports a workflow run that could not be approved and still refreshes the checks', async function () {
			repo.queryProvider.expectOctokitRequest(['actions', 'approveWorkflowRun'], approval(11), {}, 201);
			repo.queryProvider.expectOctokitError(['actions', 'approveWorkflowRun'], approval(12), new Error('Must have write access'));
			statusChecks.resolves([refreshed, null]);
			const reply = sinon.stub(panel, '_replyMessage').resolves();
			const message = { req: 'approve', command: 'pr.approve-workflow-runs', args: { workflowRunIds: [11, 12] } };

			await panel._onDidReceiveMessage(message);

			sinon.assert.calledOnce(services.showError);
			assert.match(services.showError.firstCall.args[0], /Must have write access/);
			assert(reply.calledOnceWithExactly(message, { status: refreshed, reviewRequirement: null }));
		});
	});

	describe('replies to the webview', function () {
		let panel: TestPullRequestOverviewPanel;
		let model: PullRequestModel;
		let services: ReturnType<typeof stubPanelServices>;
		let reply: SinonStub<[IRequestMessage<unknown>, unknown], Promise<void>>;
		let throwError: SinonStub<[IRequestMessage<unknown> | undefined, string], Promise<void>>;
		const comment = { id: 100 };

		function stubClipboard(writeText: (value: string) => Promise<void>) {
			const clipboard: vscode.Clipboard = { readText: async () => '', writeText };
			sinon.stub(vscode.env, 'clipboard').get(() => clipboard);
		}

		function confirmDeletion() {
			sinon.stub(vscode.window, 'showWarningMessage').callsFake(async (_message, _options, action) => action);
		}

		beforeEach(function () {
			model = new PullRequestModel(credentialStore, telemetry, repo, remote,
				convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
			services = panelServices ??= stubPanelServices();
			services.models.set(model.number, model);
			stubModelServices(model);
			panel = new TestPullRequestOverviewPanel(telemetry, pullRequestManager);
			panel.setItem(model);
			context.subscriptions.push(panel);
			reply = sinon.stub(panel, '_replyMessage').resolves();
			throwError = sinon.stub(panel, '_throwError').resolves();
			// Without a webview, posting waits for it to be ready forever.
			sinon.stub(panel, '_postMessage').resolves();
		});

		// The webview keeps a button disabled until its request is answered, so these must reply whatever happens.
		const replies: { description: string; command: string; args?: unknown; arrange?: () => void; reply: unknown }[] = [
			{
				description: 'that nothing was deleted when deleting the comment is cancelled',
				command: 'pr.delete-comment', args: comment,
				arrange: () => sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined),
				reply: { deleted: false } satisfies DeleteCommentReply,
			},
			{
				description: 'that the comment was deleted when deleting it is confirmed',
				command: 'pr.delete-comment', args: comment,
				arrange: () => {
					confirmDeletion();
					sinon.stub(model, 'deleteReviewComment').resolves();
				},
				reply: { deleted: true } satisfies DeleteCommentReply,
			},
			{ description: 'once the panel is refreshed', command: 'pr.refresh', arrange: () => sinon.stub(panel, 'refreshPanel').resolves(), reply: {} },
			{ description: 'once the link is copied', command: 'pr.copy-prlink', arrange: () => stubClipboard(async () => undefined), reply: {} },
			// Applying a patch reports its own failure, so the webview only needs to know that it is done.
			{ description: 'when the patch could not be applied', command: 'pr.apply-patch', args: { comment: { id: 100, body: 'No suggestion' } }, reply: {} },
			{
				description: 'once the session log is opened',
				command: 'pr.open-session-log', args: { link: { sessionIndex: 0 } },
				arrange: () => sinon.stub(vscode.commands, 'executeCommand').resolves(),
				reply: {},
			},
		];

		for (const expected of replies) {
			it(`replies to ${expected.command} ${expected.description}`, async function () {
				expected.arrange?.();
				const message = { req: 'replying', command: expected.command, args: expected.args };

				await panel._onDidReceiveMessage(message);

				assert(reply.calledOnceWithExactly(message, expected.reply), `replied ${JSON.stringify(reply.args)}`);
				sinon.assert.notCalled(throwError);
			});
		}

		it('replies without writing or applying the comment patch when fork trust is denied', async function () {
			model.head = new GitHubRef('feature', 'other:feature', 'sha', 'https://github.com/other/repo', 'other', 'repo', false);
			const trust = sinon.stub(vscode.workspace, 'requestResourceTrust').resolves(false);
			const write = sinon.stub().resolves();
			sinon.stub(vscode.workspace, 'fs').value({ ...vscode.workspace.fs, writeFile: write });
			const apply = sinon.stub(pullRequestManager.repository, 'apply').resolves();
			const message = { req: 'patch', command: 'pr.apply-patch', args: { comment: { id: 100, body: '```diff\n+change\n```' } } };

			await panel._onDidReceiveMessage(message);

			sinon.assert.calledOnce(trust);
			sinon.assert.notCalled(write);
			sinon.assert.notCalled(apply);
			assert(reply.calledOnceWithExactly(message, {}));
		});

		const failures: { command: string; args?: unknown; arrange: (error: Error) => void }[] = [
			{ command: 'pr.close', arrange: error => sinon.stub(model, 'close').rejects(error) },
			{ command: 'pr.re-request-review', args: 'reviewer-id', arrange: error => sinon.stub(model, 'requestReview').rejects(error) },
			{ command: 'pr.remove-label', args: 'bug', arrange: error => sinon.stub(model, 'removeLabel').rejects(error) },
			{ command: 'pr.remove-milestone', arrange: error => sinon.stub(model, 'updateMilestone').rejects(error) },
			{
				command: 'pr.remove-project', args: { id: 'project-item', project: { id: 'project', title: 'Roadmap' } } satisfies IProjectItem,
				arrange: error => sinon.stub(model, 'removeProjects').rejects(error),
			},
			{ command: 'pr.add-assignee-yourself', arrange: error => services.currentUser.callsFake(() => Promise.reject(error)) },
			{ command: 'pr.add-assignee-copilot', arrange: error => services.assignableUsers.callsFake(() => Promise.reject(error)) },
			{
				command: 'pr.delete-comment', args: comment,
				arrange: error => {
					confirmDeletion();
					sinon.stub(model, 'deleteReviewComment').rejects(error);
				},
			},
			{ command: 'pr.copy-prlink', arrange: error => stubClipboard(() => Promise.reject(error)) },
			{ command: 'pr.open-changes', arrange: error => sinon.stub(PullRequestModel, 'openChanges').rejects(error) },
			{
				command: 'pr.view-changes',
				arrange: error => {
					getGitHubCommitFileSystemProvider({ reposManager: repositoriesManager, gitAPI: new GitApiImpl(repositoriesManager), credentialStore });
					sinon.stub(PullRequestModel, 'openReadonlyChanges').rejects(error);
				},
			},
		];

		for (const failure of failures) {
			it(`replies to ${failure.command} with an error when it fails`, async function () {
				failure.arrange(new Error('Request failed'));
				const message = { req: 'failing', command: failure.command, args: failure.args };

				await panel._onDidReceiveMessage(message);

				sinon.assert.notCalled(reply);
				sinon.assert.calledOnce(throwError);
				assert.strictEqual(throwError.firstCall.args[0], message);
			});
		}

		it('opens check details in the browser even when they link to the pull request', async function () {
			const openExternal = sinon.stub(vscode.env, 'openExternal').resolves(true);
			const url = `https://github.com/${remote.owner}/${remote.repositoryName}/pull/1000`;
			const message = { req: 'details', command: 'pr.open-check-details', args: { url } satisfies OpenCheckDetailsArgs };

			await panel._onDidReceiveMessage(message);

			assert(openExternal.calledOnce);
			assert.strictEqual(openExternal.firstCall.args[0].toString(), url);
			// Skips the extension's own opener, which would show the pull request in this overview.
			assert.deepStrictEqual(openExternal.firstCall.args[1], { allowContributedOpeners: 'default' });
			assert(reply.calledOnceWithExactly(message, {}));
		});

		it('does not open check details that are not a web page', async function () {
			const openExternal = sinon.stub(vscode.env, 'openExternal').resolves(true);
			const message = { req: 'details', command: 'pr.open-check-details', args: { url: 'command:workbench.action.quit' } satisfies OpenCheckDetailsArgs };

			await panel._onDidReceiveMessage(message);

			sinon.assert.notCalled(openExternal);
			sinon.assert.notCalled(reply);
			sinon.assert.calledOnce(throwError);
		});
	});

	describe('viewChanges', function () {
		it('opens the changes with the overview tab title', async function () {
			const { panel, model } = await createPanel();
			getGitHubCommitFileSystemProvider({ reposManager: repositoriesManager, gitAPI: new GitApiImpl(repositoriesManager), credentialStore });
			const openReadonlyChanges = sinon.stub(PullRequestModel, 'openReadonlyChanges').resolves();
			const replyMessage = sinon.stub(panel as any, '_replyMessage').resolves();
			const message = { req: '1', command: 'pr.view-changes', args: undefined };

			await (panel as any).viewChanges(message);

			assert.strictEqual(panel.getCurrentTitle(), '#1000 New feature');
			assert(openReadonlyChanges.calledOnceWithExactly(pullRequestManager, model, '#1000 New feature'));
			assert(replyMessage.calledOnceWithExactly(message, {}));
		});
	});
});
