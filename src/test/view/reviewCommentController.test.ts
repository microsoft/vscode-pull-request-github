/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { SinonSandbox, SinonStub, createSandbox } from 'sinon';
import { CredentialStore } from '../../github/credentials';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { mockTreeViewWorkbench } from '../mocks/mockTreeViewWorkbench';
import { MockTelemetry } from '../mocks/mockTelemetry';
import { ReviewCommentController } from '../../view/reviewCommentController';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { MockRepository } from '../mocks/mockRepository';
import { GitFileChangeNode } from '../../view/treeNodes/fileChangeNode';
import { PullRequestsTreeDataProvider } from '../../view/prsTreeDataProvider';
import { GitChangeType } from '../../common/file';
import { toReviewUri } from '../../common/uri';
import * as vscode from 'vscode';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { IResolvedPullRequestModel, PullRequestModel } from '../../github/pullRequestModel';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { GHPRComment, GHPRCommentThread, TemporaryComment } from '../../github/prComment';
import { DiffHunk, DiffLine, parseDiffHunk } from '../../common/diffHunk';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { GitApiImpl } from '../../api/api1';
import { DiffSide, IComment, SubjectType } from '../../common/comment';
import { ReviewManager, ShowPullRequest } from '../../view/reviewManager';
import { PullRequestChangesTreeDataProvider } from '../../view/prChangesTreeDataProvider';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { ReviewModel } from '../../view/reviewModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { GitFileChangeModel } from '../../view/fileChangeModel';
import { WebviewViewCoordinator } from '../../view/webviewViewCoordinator';
import { GitHubServerType } from '../../common/authentication';
import { CreatePullRequestHelper } from '../../view/createPullRequestHelper';
import { mergeQuerySchemaWithShared } from '../../github/common';
import { AccountType } from '../../github/interface';
import { MockThemeWatcher } from '../mocks/mockThemeWatcher';
import { asPromise } from '../../common/utils';
import { PrsTreeModel } from '../../view/prsTreeModel';
import { PullRequestCommentController } from '../../view/pullRequestCommentController';
const schema = mergeQuerySchemaWithShared(require('../../github/queries.gql'), require('../../github/queriesShared.gql')) as any;

const protocol = new Protocol('https://github.com/github/test.git');
const remote = new GitHubRemote('test', 'github/test', protocol, GitHubServerType.GitHubDotCom);

class TestReviewCommentController extends ReviewCommentController {
	public workspaceFileChangeCommentThreads() {
		return this._workspaceFileChangeCommentThreads;
	}
	public obsoleteFileChangeCommentThreads() {
		return this._obsoleteFileChangeCommentThreads;
	}
	public reviewSchemeFileChangeCommentThreads() {
		return this._reviewSchemeFileChangeCommentThreads;
	}
	public seedWorkspaceThreads(path: string, threads: GHPRCommentThread[]) {
		this._workspaceFileChangeCommentThreads[path] = threads;
	}
	public seedObsoleteThreads(path: string, threads: GHPRCommentThread[]) {
		this._obsoleteFileChangeCommentThreads[path] = threads;
	}
	public callFindMatchingThread(thread: import('../../common/comment').IReviewThread) {
		return (this as any)._findMatchingThread(thread);
	}
}

describe('ReviewCommentController', function () {
	let sinon: SinonSandbox;
	let credentialStore: CredentialStore;
	let repository: MockRepository;
	let telemetry: MockTelemetry;
	let provider: PullRequestsTreeDataProvider;
	let manager: FolderRepositoryManager;
	let activePullRequest: PullRequestModel;
	let githubRepo: MockGitHubRepository;
	let reviewManager: ReviewManager;
	let reposManager: RepositoriesManager;
	let gitApiImpl: GitApiImpl;
	let mockThemeWatcher: MockThemeWatcher;
	let context: MockExtensionContext;

	beforeEach(async function () {
		sinon = createSandbox();
		MockCommandRegistry.install(sinon);
		mockTreeViewWorkbench(sinon);
		sinon.stub(ReviewManager.prototype, 'updateState').resolves();
		mockThemeWatcher = new MockThemeWatcher();

		telemetry = new MockTelemetry();
		context = new MockExtensionContext();
		credentialStore = new CredentialStore(telemetry, context);

		repository = new MockRepository();
		await repository.addRemote('origin', 'git@github.com:aaa/bbb');
		reposManager = new RepositoriesManager(credentialStore, telemetry);
		gitApiImpl = new GitApiImpl(reposManager);
		const prsTreeModel = new PrsTreeModel(telemetry, reposManager, context);
		provider = new PullRequestsTreeDataProvider(prsTreeModel, telemetry, context, reposManager);
		const activePrViewCoordinator = new WebviewViewCoordinator(context);
		const createPrHelper = new CreatePullRequestHelper();
		manager = new FolderRepositoryManager(0, context, repository, telemetry, gitApiImpl, credentialStore, createPrHelper, mockThemeWatcher);
		reposManager.insertFolderManager(manager);
		const tree = new PullRequestChangesTreeDataProvider(gitApiImpl, reposManager);
		reviewManager = new ReviewManager(0, context, repository, manager, telemetry, tree, provider, new ShowPullRequest(), activePrViewCoordinator, createPrHelper, gitApiImpl);
		context.subscriptions.push(provider, tree, activePrViewCoordinator, createPrHelper, prsTreeModel);
		sinon.stub(manager, 'createGitHubRepository').callsFake((r, cStore) => {
			const repo = new MockGitHubRepository(GitHubRemote.remoteAsGitHub(r, GitHubServerType.GitHubDotCom), cStore, telemetry, sinon);
			context.subscriptions.push(repo);
			return Promise.resolve(repo);
		});
		sinon.stub(credentialStore, 'isAuthenticated').returns(false);
		await manager.updateRepositories();

		const pr = new PullRequestBuilder().build();
		githubRepo = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);
		activePullRequest = new PullRequestModel(
			credentialStore,
			telemetry,
			githubRepo,
			remote,
			convertRESTPullRequestToRawPullRequest(pr, githubRepo),
		);
		context.subscriptions.push(activePullRequest, githubRepo);

		manager.activePullRequest = activePullRequest;
	});

	afterEach(async function () {
		const cleared = manager.activePullRequest ? asPromise(manager.onDidChangeActivePullRequest) : undefined;
		reviewManager.dispose();
		await cleared;
		context.dispose();
		reposManager.removeRepo(repository);
		reposManager.dispose();
		credentialStore.dispose();
		sinon.restore();
	});

	function createLocalFileChange(uri: vscode.Uri, fileName: string, rootUri: vscode.Uri): GitFileChangeNode {
		const gitFileChangeModel = new GitFileChangeModel(
			manager,
			activePullRequest,
			{
				status: GitChangeType.MODIFY,
				fileName,
				blobUrl: 'https://example.com',
				diffHunks:
					[
						{
							oldLineNumber: 22,
							oldLength: 5,
							newLineNumber: 22,
							newLength: 11,
							positionInHunk: 0,
							diffLines: [
								new DiffLine(3, -1, -1, 0, '@@ -22,5 +22,11 @@', true),
								new DiffLine(0, 22, 22, 1, "     'title': 'Papayas',", true),
								new DiffLine(0, 23, 23, 2, "     'title': 'Papayas',", true),
								new DiffLine(0, 24, 24, 3, "     'title': 'Papayas',", true),
								new DiffLine(1, -1, 25, 4, '+  {', true),
								new DiffLine(1, -1, 26, 5, '+  {', true),
								new DiffLine(1, -1, 27, 6, '+  {', true),
								new DiffLine(1, -1, 28, 7, '+  {', true),
								new DiffLine(1, -1, 29, 8, '+  {', true),
								new DiffLine(1, -1, 30, 9, '+  {', true),
								new DiffLine(0, 25, 31, 10, '+  {', true),
								new DiffLine(0, 26, 32, 11, '+  {', true),
							],
						},
					]
			},
			uri,
			toReviewUri(uri, fileName, undefined, '1', false, { base: true }, rootUri),
			'abcd'
		);

		return new GitFileChangeNode(
			provider,
			manager,
			activePullRequest as any as PullRequestModel & IResolvedPullRequestModel,
			gitFileChangeModel
		);
	}

	function createGHPRCommentThread(threadId: string, uri: vscode.Uri): GHPRCommentThread {
		return {
			gitHubThreadId: threadId,
			uri,
			range: new vscode.Range(new vscode.Position(21, 0), new vscode.Position(21, 0)),
			comments: [],
			collapsibleState: vscode.CommentThreadCollapsibleState.Expanded,
			label: 'Start discussion',
			state: { resolved: vscode.CommentThreadState.Unresolved, applicability: 0 },
			canReply: false,
			reveal: () => Promise.resolve(),
			hide: () => Promise.resolve(),
			dispose: () => { },
		};
	}

	it('uses unique comment controller IDs for pull requests in different repositories', function () {
		const reviewModel = new ReviewModel();
		const firstController = new TestReviewCommentController(reviewManager, manager, repository, reviewModel, gitApiImpl, telemetry);
		const otherRemote = new GitHubRemote('test', 'https://github.com/github/other.git', new Protocol('https://github.com/github/other.git'), GitHubServerType.GitHubDotCom);
		const otherGitHubRepo = new MockGitHubRepository(otherRemote, credentialStore, telemetry, sinon);
		const otherPullRequest = new PullRequestModel(
			credentialStore,
			telemetry,
			otherGitHubRepo,
			otherRemote,
			convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().build(), otherGitHubRepo),
		);
		manager.activePullRequest = otherPullRequest;
		const secondController = new TestReviewCommentController(reviewManager, manager, repository, reviewModel, gitApiImpl, telemetry);
		context.subscriptions.push(firstController, secondController, otherPullRequest, otherGitHubRepo);

		assert.strictEqual(firstController.commentController.id, `${ReviewCommentController.PREFIX}-${remote.owner}-${remote.repositoryName}-${activePullRequest.number}`);
		assert.strictEqual(secondController.commentController.id, `${ReviewCommentController.PREFIX}-${otherRemote.owner}-${otherRemote.repositoryName}-${otherPullRequest.number}`);
		assert.notStrictEqual(firstController.commentController.id, secondController.commentController.id);
	});

	it('keeps file comments available when local edits remove every commentable line', async function () {
		const fileName = 'data/products.json';
		const uri = vscode.Uri.joinPath(repository.rootUri, fileName);
		const change = createLocalFileChange(uri, fileName, repository.rootUri);
		const reviewModel = new ReviewModel();
		reviewModel.localFileChanges = [change];
		const controller = new TestReviewCommentController(reviewManager, manager, repository, reviewModel, gitApiImpl, telemetry);
		const cancellation = new vscode.CancellationTokenSource();
		context.subscriptions.push(controller, change, cancellation);
		sinon.stub(gitApiImpl, 'repositories').get(() => [repository]);
		const diffHunks = sinon.stub(change.changeModel, 'diffHunks').resolves([new DiffHunk(1, 0, 2, 1, 0)]);
		const localDiff = sinon.stub(repository, 'diffWith').resolves('@@ -2 +1,0 @@\n-deleted\n');

		const document = { uri, lineCount: 3 } as vscode.TextDocument;
		assert.deepStrictEqual(await controller.provideCommentingRanges(document, cancellation.token), {
			ranges: [], enableFileComments: true,
		});
		localDiff.resolves('');
		diffHunks.resolves([...parseDiffHunk('@@ -3 +2,0 @@\n-gone')]);
		assert.deepStrictEqual(await controller.provideCommentingRanges(document, cancellation.token), {
			ranges: [], enableFileComments: true,
		});
		const unrelated = { uri: vscode.Uri.joinPath(repository.rootUri, 'other.json'), lineCount: 3 } as vscode.TextDocument;
		assert.deepStrictEqual(await controller.provideCommentingRanges(unrelated, cancellation.token), {
			ranges: [], enableFileComments: false,
		});
	});

	it('initializes workspace thread data', async function () {
		const fileName = 'data/products.json';
		const uri = vscode.Uri.parse(`${repository.rootUri.toString()}/${fileName}`);
		const localFileChanges = [createLocalFileChange(uri, fileName, repository.rootUri)];
		const reviewModel = new ReviewModel();
		reviewModel.localFileChanges = localFileChanges;
		const reviewCommentController = new TestReviewCommentController(reviewManager, manager, repository, reviewModel, gitApiImpl, telemetry);
		context.subscriptions.push(reviewCommentController, ...localFileChanges);

		let completeDiff!: (diff: string) => void;
		const diff = new Promise<string>(resolve => completeDiff = resolve);
		let markDiffRequested!: () => void;
		const diffRequested = new Promise<void>(resolve => markDiffRequested = resolve);
		sinon.stub(repository, 'diffWithHEAD').callsFake(() => {
			markDiffRequested();
			return diff;
		});
		sinon.stub(activePullRequest, 'validateDraftMode').returns(Promise.resolve(false));
		sinon.stub(activePullRequest, 'reviewThreadsCache').get(() => [
			{
				id: '1',
				isResolved: false,
				viewerCanResolve: false,
				viewerCanUnresolve: false,
				path: fileName,
				diffSide: DiffSide.RIGHT,
				startLine: 372,
				endLine: 372,
				originalStartLine: 372,
				originalEndLine: 372,
				isOutdated: false,
				comments: [
					{
						id: 1,
						url: '',
						diffHunk: '',
						body: '',
						createdAt: '',
						htmlUrl: '',
						graphNodeId: '',
						isOutdated: false,
						user: {
							login: 'rmacfarlane',
							url: 'https://github.com/rmacfarlane',
							id: '123',
							accountType: AccountType.User
						}
					}
				],
				subjectType: SubjectType.LINE
			},
		]);

		sinon.stub(manager, 'getCurrentUser').returns(Promise.resolve({
			login: 'rmacfarlane',
			url: 'https://github.com/rmacfarlane',
			id: '123',
			accountType: AccountType.User
		}));

		sinon.stub(vscode.workspace, 'getWorkspaceFolder').returns({
			uri: repository.rootUri,
			name: '',
			index: 0,
		});

		let initialized = false;
		const initialization = reviewCommentController.initialize().then(() => initialized = true);
		try {
			await diffRequested;
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.strictEqual(initialized, false, 'Initialization must wait for comment threads to be created');
		} finally {
			completeDiff('');
			await initialization;
		}
		const workspaceFileChangeCommentThreads = reviewCommentController.workspaceFileChangeCommentThreads();
		assert.strictEqual(Object.keys(workspaceFileChangeCommentThreads).length, 1);
		assert.strictEqual(Object.keys(workspaceFileChangeCommentThreads)[0], fileName);
		assert.strictEqual(workspaceFileChangeCommentThreads[fileName].length, 1);
	});

	describe('createOrReplyComment', function () {
		it('creates a new comment on an empty thread in a local file', async function () {
			const fileName = 'data/products.json';
			const uri = vscode.Uri.parse(`${repository.rootUri.toString()}/${fileName}`);
			await activePullRequest.initializeReviewThreadCache();
			const localFileChanges = [createLocalFileChange(uri, fileName, repository.rootUri)];
			const reviewModel = new ReviewModel();
			reviewModel.localFileChanges = localFileChanges;
			const reviewCommentController = new TestReviewCommentController(
				reviewManager,
				manager,
				repository,
				reviewModel,
				gitApiImpl,
				telemetry
			);
			context.subscriptions.push(reviewCommentController, ...localFileChanges);
			const thread = createGHPRCommentThread('review-1.1', uri);

			sinon.stub(activePullRequest, 'validateDraftMode').returns(Promise.resolve(false));
			sinon.stub(activePullRequest, 'getReviewThreads').returns(Promise.resolve([]));
			sinon.stub(activePullRequest, 'getPendingReviewId').returns(Promise.resolve(undefined));

			sinon.stub(manager, 'getCurrentUser').returns(Promise.resolve({
				login: 'rmacfarlane',
				url: 'https://github.com/rmacfarlane',
				id: '123',
				accountType: AccountType.User
			}));

			sinon.stub(vscode.workspace, 'getWorkspaceFolder').returns({
				uri: repository.rootUri,
				name: '',
				index: 0,
			});

			sinon.stub(vscode.workspace, 'asRelativePath').callsFake((pathOrUri: string | vscode.Uri): string => {
				const path = pathOrUri.toString();
				return path.substring('/root/'.length);
			});

			sinon.stub(repository, 'diffWith').returns(Promise.resolve(''));

			await reviewCommentController.initialize();
			const workspaceFileChangeCommentThreads = reviewCommentController.workspaceFileChangeCommentThreads();
			assert.strictEqual(Object.keys(workspaceFileChangeCommentThreads).length, 0);

			githubRepo.queryProvider.expectGraphQLMutation(
				{
					mutation: schema.AddReviewThread,
					variables: {
						input: {
							path: fileName,
							body: 'hello world',
							pullRequestId: activePullRequest.graphNodeId,
							pullRequestReviewId: undefined,
							startLine: undefined,
							line: 22,
							side: 'RIGHT',
							subjectType: 'LINE'
						}
					}
				},
				{
					data: {
						addPullRequestReviewThread: {
							thread: {
								id: 1,
								isResolved: false,
								viewCanResolve: true,
								path: fileName,
								line: 22,
								startLine: null,
								originalStartLine: null,
								originalLine: 22,
								diffSide: 'RIGHT',
								isOutdated: false,
								subjectType: 'LINE',
								comments: {
									nodes: [
										{
											databaseId: 1,
											id: 1,
											body: 'hello world',
											commit: {},
											diffHunk: '',
											reactionGroups: [],
											author: {}
										}
									]
								}
							}
						}
					}
				}
			)

			const newReviewThreadPromise = asPromise(activePullRequest.onDidChangeReviewThreads);
			await reviewCommentController.createOrReplyComment(thread, 'hello world', false);
			await newReviewThreadPromise;
			assert.strictEqual(thread.comments.length, 1);
			assert.strictEqual(thread.comments[0].parent, thread);

			assert.strictEqual(Object.keys(workspaceFileChangeCommentThreads).length, 1);
			assert.strictEqual(Object.keys(workspaceFileChangeCommentThreads)[0], fileName);
			assert.strictEqual(workspaceFileChangeCommentThreads[fileName].length, 1);
		});
	});

	function testCommentAndResolve(createController: () => ReviewCommentController | PullRequestCommentController) {
		let controller: ReviewCommentController | PullRequestCommentController;
		let thread: GHPRCommentThread;
		let comment: IComment;
		let pendingReview: SinonStub;
		let submitReview: SinonStub;
		let resolveThread: SinonStub;
		let showError: SinonStub;

		function assertEditableReply(text: string) {
			const reply = thread.comments[1];
			assert.ok(reply instanceof TemporaryComment);
			const body = reply.body;
			assert.ok(body instanceof vscode.MarkdownString);
			assert.strictEqual(body.value, text);
			assert.strictEqual(reply.mode, vscode.CommentMode.Editing);
		}

		beforeEach(function () {
			controller = createController();
			context.subscriptions.push(controller);
			thread = createGHPRCommentThread('thread-1', vscode.Uri.joinPath(repository.rootUri, 'file.ts'));
			const user = { login: 'reviewer', url: 'https://github.com/reviewer', id: '123', accountType: AccountType.User };
			comment = {
				id: 1,
				graphNodeId: 'comment-1',
				body: 'Original comment',
				createdAt: '',
				htmlUrl: '',
				url: 'https://github.com/owner/repo/pull/1#discussion_r1',
				diffHunk: '',
				user,
			};
			thread.comments = [new GHPRComment(context, comment, thread)];
			sinon.stub(manager, 'getCurrentUser').resolves(user);
			pendingReview = sinon.stub(activePullRequest, 'getPendingReviewId').resolves(undefined);
			submitReview = sinon.stub(activePullRequest, 'submitReview').resolves(undefined);
			resolveThread = sinon.stub(activePullRequest, 'resolveReviewThread').resolves();
			showError = sinon.stub(vscode.window, 'showErrorMessage').resolves();
		});

		it('posts the reply and submits it before resolving without a pending review', async function () {
			const reply = sinon.stub(activePullRequest, 'createCommentReply').resolves(comment);

			await controller.resolveReviewThread(thread, 'Fixed this');

			sinon.assert.calledOnce(reply);
			sinon.assert.calledWithExactly(reply, 'Fixed this', 'comment-1', true);
			sinon.assert.callOrder(reply, submitReview, resolveThread);
			sinon.assert.calledOnce(resolveThread);
			sinon.assert.calledWithExactly(resolveThread, 'thread-1');
		});

		it('keeps the reply in an existing pending review before resolving', async function () {
			sinon.stub(activePullRequest, 'hasPendingReview').get(() => true);
			pendingReview.resolves('review-1');
			const reply = sinon.stub(activePullRequest, 'createCommentReply').resolves(comment);

			await controller.resolveReviewThread(thread, 'Fixed this');

			sinon.assert.calledOnce(reply);
			sinon.assert.calledWithExactly(reply, 'Fixed this', 'comment-1', false);
			sinon.assert.notCalled(submitReview);
			sinon.assert.callOrder(reply, resolveThread);
		});

		it('does not resolve when posting the reply fails and keeps it editable', async function () {
			sinon.stub(activePullRequest, 'createCommentReply').rejects(new Error('Reply failed'));

			await controller.resolveReviewThread(thread, 'Keep this reply');

			sinon.assert.notCalled(resolveThread);
			sinon.assert.notCalled(submitReview);
			assertEditableReply('Keep this reply');
		});

		it('does not resolve when the reply cannot be created because the pull request has no upstream branch', async function () {
			sinon.stub(activePullRequest, 'hasPendingReview').get(() => true);
			pendingReview.resolves('review-1');
			activePullRequest.head = null;
			const showWarning = sinon.stub(vscode.window, 'showWarningMessage').resolves();

			await controller.resolveReviewThread(thread, 'Keep this reply');

			sinon.assert.calledOnce(showWarning);
			sinon.assert.notCalled(showError);
			sinon.assert.notCalled(submitReview);
			sinon.assert.notCalled(resolveThread);
			assertEditableReply('Keep this reply');
		});

		it('does not resolve when submitting the review fails', async function () {
			sinon.stub(activePullRequest, 'createCommentReply').resolves(comment);
			submitReview.rejects(new Error('Submit failed'));

			await controller.resolveReviewThread(thread, 'Fixed this');

			sinon.assert.notCalled(resolveThread);
		});

		it('still resolves without creating a reply when no text is provided', async function () {
			const reply = sinon.stub(activePullRequest, 'createCommentReply');

			await controller.resolveReviewThread(thread);

			sinon.assert.notCalled(reply);
			sinon.assert.notCalled(pendingReview);
			sinon.assert.calledOnce(resolveThread);
			sinon.assert.calledWithExactly(resolveThread, 'thread-1');
		});
	}

	describe('comment and resolve in a checked out pull request', function () {
		testCommentAndResolve(() => new ReviewCommentController(reviewManager, manager, repository, new ReviewModel(), gitApiImpl, telemetry));
	});

	describe('comment and resolve in a browsed pull request', function () {
		testCommentAndResolve(() => {
			const commentController = vscode.comments.createCommentController('test-comment-and-resolve', 'Test');
			context.subscriptions.push(commentController);
			return new PullRequestCommentController(activePullRequest, manager, commentController, telemetry);
		});
	});

	describe('_findMatchingThread', function () {
		it('returns the moved thread when an existing workspace thread becomes outdated', function () {
			const fileName = 'data/products.json';
			const uri = vscode.Uri.parse(`${repository.rootUri.toString()}/${fileName}`);
			const reviewModel = new ReviewModel();
			const reviewCommentController = new TestReviewCommentController(
				reviewManager,
				manager,
				repository,
				reviewModel,
				gitApiImpl,
				telemetry,
			);
			context.subscriptions.push(reviewCommentController);

			const threadA = createGHPRCommentThread('thread-A', uri);
			const threadB = createGHPRCommentThread('thread-B', uri);
			const existingObsolete = createGHPRCommentThread('thread-C', uri);

			reviewCommentController.seedWorkspaceThreads(fileName, [threadA, threadB]);
			reviewCommentController.seedObsoleteThreads(fileName, [existingObsolete]);

			const reviewThread: import('../../common/comment').IReviewThread = {
				id: 'thread-B',
				isResolved: false,
				viewerCanResolve: false,
				viewerCanUnresolve: false,
				path: fileName,
				diffSide: DiffSide.RIGHT,
				startLine: 1,
				endLine: 1,
				originalStartLine: 1,
				originalEndLine: 1,
				isOutdated: true,
				comments: [],
				subjectType: SubjectType.LINE,
			};

			const result = reviewCommentController.callFindMatchingThread(reviewThread);

			// The matching thread should be the moved thread, not `undefined` or the wrong one.
			assert.strictEqual(result.threadMap, reviewCommentController.obsoleteFileChangeCommentThreads());
			assert.ok(result.index > -1, 'index should point to the moved thread');
			assert.strictEqual(result.threadMap[fileName][result.index], threadB);

			// Workspace map no longer contains the moved thread.
			const workspace = reviewCommentController.workspaceFileChangeCommentThreads();
			assert.strictEqual(workspace[fileName].length, 1);
			assert.strictEqual(workspace[fileName][0], threadA);

			// Obsolete map now contains the moved thread appended after the pre-existing one.
			const obsolete = reviewCommentController.obsoleteFileChangeCommentThreads();
			assert.strictEqual(obsolete[fileName].length, 2);
			assert.strictEqual(obsolete[fileName][0], existingObsolete);
			assert.strictEqual(obsolete[fileName][1], threadB);
		});
	});
});
