/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as path from 'path';
import { createSandbox, SinonSandbox, SinonSpy, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { GitHubServerType } from '../../common/authentication';
import { ViewedState } from '../../common/comment';
import { GitChangeType, SlimFileChange } from '../../common/file';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { MARK_AS_VIEWED_ON_OPEN } from '../../common/settingKeys';
import { toPRUri, toReviewUri } from '../../common/uri';
import { CredentialStore } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { IResolvedPullRequestModel, PullRequestModel } from '../../github/pullRequestModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { GitFileChangeModel } from '../../view/fileChangeModel';
import { markFileViewedOnOpen } from '../../view/markViewedOnOpen';
import { GitFileChangeNode } from '../../view/treeNodes/fileChangeNode';
import { BaseTreeNode } from '../../view/treeNodes/treeNode';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';

const telemetry = new MockTelemetry();
const remote = new GitHubRemote('test', 'github/test', new Protocol('https://github.com/github/test.git'), GitHubServerType.GitHubDotCom);
const upstreamRemote = new GitHubRemote('upstream', 'upstream/test', new Protocol('https://github.com/upstream/test.git'), GitHubServerType.GitHubDotCom);

describe('Mark files as viewed on open', function () {
	let sinon: SinonSandbox;
	let context: MockExtensionContext;
	let credentials: CredentialStore;
	let repo: MockGitHubRepository;
	let pullRequest: PullRequestModel & IResolvedPullRequestModel;
	let manager: FolderRepositoryManager & { setFileViewedContext: SinonSpy };
	let reposManager: RepositoriesManager;
	let mutate: SinonStub;
	let enabled: boolean;

	beforeEach(function () {
		sinon = createSandbox();
		MockCommandRegistry.install(sinon);
		context = new MockExtensionContext();
		credentials = new CredentialStore(telemetry, context);
		repo = new MockGitHubRepository(remote, credentials, telemetry, sinon);
		mutate = sinon.stub(repo, 'mutate').resolves({ data: {} });

		pullRequest = new PullRequestModel(credentials, telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(794).build(), repo)) as PullRequestModel & IResolvedPullRequestModel;
		pullRequest.fileChanges.set('src/a.ts', new SlimFileChange('base', 'blob', GitChangeType.MODIFY, 'src/a.ts', undefined));
		sinon.stub(repo, 'getExistingPullRequestModel').callsFake(number => number === pullRequest.number ? pullRequest : undefined);

		manager = {
			gitHubRepositories: [repo],
			activePullRequest: pullRequest,
			repository: { state: { HEAD: { commit: pullRequest.head.sha } } },
			gitRelativeRootPath: (filePath: string) => path.posix.relative('/repo', filePath),
			setFileViewedContext: sinon.spy(),
		} as unknown as FolderRepositoryManager & { setFileViewedContext: SinonSpy };
		reposManager = { getManagerForFile: () => manager } as unknown as RepositoriesManager;

		enabled = true;
		sinon.stub(vscode.workspace, 'getConfiguration').returns({
			get: sinon.stub().callsFake((key: string, fallback?: unknown) => key === MARK_AS_VIEWED_ON_OPEN ? enabled : fallback),
			has: sinon.stub().returns(false),
			inspect: sinon.stub().returns(undefined),
			update: sinon.stub().rejects(new Error('Tests must not write settings')),
		});
	});

	afterEach(function () {
		repo.dispose();
		context.dispose();
		credentials.dispose();
		sinon.restore();
	});

	function prUri(fileName: string, isBase = false): vscode.Uri {
		return toPRUri(vscode.Uri.file(`/repo/${fileName}`), pullRequest, 'base', pullRequest.head.sha, fileName, isBase, GitChangeType.MODIFY);
	}

	function createFileNode(fileName: string): GitFileChangeNode {
		const parent = { refresh: sinon.stub(), reveal: sinon.stub().resolves(), children: undefined } as unknown as BaseTreeNode;
		const uri = vscode.Uri.file(`/repo/${fileName}`);
		const model = new GitFileChangeModel(manager, pullRequest, { status: GitChangeType.MODIFY, fileName, blobUrl: undefined }, uri, uri, pullRequest.head.sha);
		return new GitFileChangeNode(parent, manager, pullRequest, model);
	}

	it('marks a file of the pull request as viewed and updates its checkbox in the tree', async function () {
		const node = createFileNode('src/a.ts');
		const events: unknown[] = [];
		pullRequest.onDidChangeFileViewedState(e => events.push(e));

		const marked = await markFileViewedOnOpen(prUri('src/a.ts'), reposManager);

		assert.deepStrictEqual({
			marked,
			mutations: mutate.callCount,
			events,
			viewedState: pullRequest.fileChangeViewedState['src/a.ts'],
			checkbox: node.checkboxState?.state,
			nodeViewed: node.changeModel.viewed,
		}, {
			marked: true,
			mutations: 1,
			events: [{ changed: [{ fileName: 'src/a.ts', viewed: ViewedState.VIEWED }] }],
			viewedState: ViewedState.VIEWED,
			checkbox: vscode.TreeItemCheckboxState.Checked,
			nodeViewed: ViewedState.VIEWED,
		});
	});

	it('marks a workspace file as viewed when its pull request is checked out', async function () {
		const marked = await markFileViewedOnOpen(vscode.Uri.file('/repo/src/a.ts'), reposManager);

		assert.deepStrictEqual({
			marked,
			mutations: mutate.callCount,
			viewedState: pullRequest.fileChangeViewedState['src/a.ts'],
			viewedContextUpdated: manager.setFileViewedContext.called,
		}, {
			marked: true,
			mutations: 1,
			viewedState: ViewedState.VIEWED,
			viewedContextUpdated: true,
		});
	});

	it('leaves files alone that are viewed already, not changed in the pull request, or the base of a diff', async function () {
		pullRequest.fileChanges.set('src/viewed.ts', new SlimFileChange('base', 'blob', GitChangeType.MODIFY, 'src/viewed.ts', undefined));
		await pullRequest.markFiles(['src/viewed.ts'], true, 'viewed');
		mutate.resetHistory();

		const marked = [
			await markFileViewedOnOpen(prUri('src/viewed.ts'), reposManager),
			await markFileViewedOnOpen(prUri('src/unchanged.ts'), reposManager),
			await markFileViewedOnOpen(vscode.Uri.file('/repo/src/unchanged.ts'), reposManager),
			await markFileViewedOnOpen(vscode.Uri.file('/elsewhere/src/a.ts'), reposManager),
			await markFileViewedOnOpen(prUri('src/a.ts', true), reposManager),
		];

		assert.deepStrictEqual({ marked, mutations: mutate.callCount }, { marked: [false, false, false, false, false], mutations: 0 });
	});

	it('marks the file in the pull request of the remote that the document belongs to', async function () {
		const upstreamRepo = new MockGitHubRepository(upstreamRemote, credentials, telemetry, sinon);
		const upstreamMutate = sinon.stub(upstreamRepo, 'mutate').resolves({ data: {} });
		const upstreamPullRequest = new PullRequestModel(credentials, telemetry, upstreamRepo, upstreamRemote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(794).build(), upstreamRepo));
		upstreamPullRequest.fileChanges.set('src/a.ts', new SlimFileChange('base', 'blob', GitChangeType.MODIFY, 'src/a.ts', undefined));
		sinon.stub(upstreamRepo, 'getExistingPullRequestModel').callsFake(number => number === upstreamPullRequest.number ? upstreamPullRequest : undefined);
		manager.gitHubRepositories.push(upstreamRepo);

		try {
			const uri = toPRUri(vscode.Uri.file('/repo/src/a.ts'), upstreamPullRequest, 'base', upstreamPullRequest.head!.sha, 'src/a.ts', false, GitChangeType.MODIFY);
			const marked = await markFileViewedOnOpen(uri, reposManager);

			assert.deepStrictEqual({
				marked,
				upstreamMutations: upstreamMutate.callCount,
				upstreamViewedState: upstreamPullRequest.fileChangeViewedState['src/a.ts'],
				originMutations: mutate.callCount,
				originViewedState: pullRequest.fileChangeViewedState['src/a.ts'],
			}, {
				marked: true,
				upstreamMutations: 1,
				upstreamViewedState: ViewedState.VIEWED,
				originMutations: 0,
				originViewedState: undefined,
			});
		} finally {
			upstreamRepo.dispose();
		}
	});

	it('marks the file in the pull request of the repository that the document is in, when another repository has a remote of the same name', async function () {
		const otherRemote = new GitHubRemote(remote.remoteName, 'other/test', new Protocol('https://github.com/other/test.git'), GitHubServerType.GitHubDotCom);
		const otherRepo = new MockGitHubRepository(otherRemote, credentials, telemetry, sinon);
		const otherMutate = sinon.stub(otherRepo, 'mutate').resolves({ data: {} });
		const otherPullRequest = new PullRequestModel(credentials, telemetry, otherRepo, otherRemote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(794).head(head => head.sha('1111111111111111111111111111111111111111')).build(), otherRepo));
		otherPullRequest.fileChanges.set('src/a.ts', new SlimFileChange('base', 'blob', GitChangeType.MODIFY, 'src/a.ts', undefined));
		sinon.stub(otherRepo, 'getExistingPullRequestModel').callsFake(number => number === otherPullRequest.number ? otherPullRequest : undefined);
		const otherManager = {
			gitHubRepositories: [otherRepo],
			activePullRequest: undefined,
			gitRelativeRootPath: (filePath: string) => path.posix.relative('/other', filePath),
			setFileViewedContext: sinon.spy(),
		} as unknown as FolderRepositoryManager;
		// Like RepositoriesManager.getManagerForFile, which returns the first repository with the remote of a pr: URI, and otherwise the repository whose folder holds the path.
		reposManager = {
			folderManagers: [manager, otherManager],
			getManagerForFile: (uri: vscode.Uri) => uri.scheme === 'pr' || uri.path.startsWith('/repo/') ? manager : uri.path.startsWith('/other/') ? otherManager : undefined,
		} as unknown as RepositoriesManager;

		try {
			const uri = toPRUri(vscode.Uri.file('/other/src/a.ts'), otherPullRequest, 'base', otherPullRequest.head!.sha, 'src/a.ts', false, GitChangeType.MODIFY);
			const marked = await markFileViewedOnOpen(uri, reposManager);

			assert.deepStrictEqual({
				marked,
				otherMutations: otherMutate.callCount,
				otherViewedState: otherPullRequest.fileChangeViewedState['src/a.ts'],
				firstRepositoryMutations: mutate.callCount,
				firstRepositoryViewedState: pullRequest.fileChangeViewedState['src/a.ts'],
			}, {
				marked: true,
				otherMutations: 1,
				otherViewedState: ViewedState.VIEWED,
				firstRepositoryMutations: 0,
				firstRepositoryViewedState: undefined,
			});
		} finally {
			otherRepo.dispose();
		}
	});

	it('marks a workspace file of a remote repository as viewed when its pull request is checked out', async function () {
		const uri = vscode.Uri.from({ scheme: 'vscode-vfs', authority: 'github', path: '/repo/src/a.ts' });

		const marked = await markFileViewedOnOpen(uri, reposManager);

		assert.deepStrictEqual({ marked, mutations: mutate.callCount, viewedState: pullRequest.fileChangeViewedState['src/a.ts'] }, { marked: true, mutations: 1, viewedState: ViewedState.VIEWED });
	});

	it('leaves a file alone when its tab shows an older head commit of the pull request', async function () {
		const staleUri = toPRUri(vscode.Uri.file('/repo/src/a.ts'), pullRequest, 'base', 'stale-head-sha', 'src/a.ts', false, GitChangeType.MODIFY);

		const marked = await markFileViewedOnOpen(staleUri, reposManager);

		assert.deepStrictEqual({ marked, mutations: mutate.callCount, viewedState: pullRequest.fileChangeViewedState['src/a.ts'] }, { marked: false, mutations: 0, viewedState: undefined });
	});

	it('leaves a file alone when its tab shows an older head commit, even when another repository has a pull request at that commit', async function () {
		const staleHead = '1111111111111111111111111111111111111111';
		const otherRemote = new GitHubRemote(remote.remoteName, 'other/test', new Protocol('https://github.com/other/test.git'), GitHubServerType.GitHubDotCom);
		const otherRepo = new MockGitHubRepository(otherRemote, credentials, telemetry, sinon);
		const otherMutate = sinon.stub(otherRepo, 'mutate').resolves({ data: {} });
		const otherPullRequest = new PullRequestModel(credentials, telemetry, otherRepo, otherRemote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(794).head(head => head.sha(staleHead)).build(), otherRepo));
		otherPullRequest.fileChanges.set('src/a.ts', new SlimFileChange('base', 'blob', GitChangeType.MODIFY, 'src/a.ts', undefined));
		sinon.stub(otherRepo, 'getExistingPullRequestModel').callsFake(number => number === otherPullRequest.number ? otherPullRequest : undefined);
		const otherManager = {
			gitHubRepositories: [otherRepo],
			activePullRequest: undefined,
			gitRelativeRootPath: (filePath: string) => path.posix.relative('/other', filePath),
			setFileViewedContext: sinon.spy(),
		} as unknown as FolderRepositoryManager;
		reposManager = {
			folderManagers: [manager, otherManager],
			getManagerForFile: (uri: vscode.Uri) => uri.scheme === 'pr' || uri.path.startsWith('/repo/') ? manager : uri.path.startsWith('/other/') ? otherManager : undefined,
		} as unknown as RepositoriesManager;

		try {
			const staleUri = toPRUri(vscode.Uri.file('/repo/src/a.ts'), pullRequest, 'base', staleHead, 'src/a.ts', false, GitChangeType.MODIFY);
			const marked = await markFileViewedOnOpen(staleUri, reposManager);

			assert.deepStrictEqual({
				marked,
				mutations: mutate.callCount,
				otherMutations: otherMutate.callCount,
				otherViewedState: otherPullRequest.fileChangeViewedState['src/a.ts'],
			}, {
				marked: false,
				mutations: 0,
				otherMutations: 0,
				otherViewedState: undefined,
			});
		} finally {
			otherRepo.dispose();
		}
	});

	it('leaves workspace files alone while the checked out branch is not at the head commit of the pull request', async function () {
		pullRequest.fileChanges.set('src/b.ts', new SlimFileChange('base', 'blob', GitChangeType.MODIFY, 'src/b.ts', undefined));
		pullRequest.fileChanges.set('src/deleted.ts', new SlimFileChange('base', 'blob', GitChangeType.DELETE, 'src/deleted.ts', undefined));
		(manager.repository.state.HEAD as { commit: string }).commit = '2222222222222222222222222222222222222222';

		const marked = [
			await markFileViewedOnOpen(vscode.Uri.file('/repo/src/a.ts'), reposManager),
			await markFileViewedOnOpen(vscode.Uri.from({ scheme: 'vscode-vfs', authority: 'github', path: '/repo/src/b.ts' }), reposManager),
			await markFileViewedOnOpen(toReviewUri(vscode.Uri.file('/repo/src/deleted.ts'), undefined, undefined, '', false, { base: false }, vscode.Uri.file('/repo')), reposManager),
		];

		assert.deepStrictEqual({ marked, mutations: mutate.callCount, viewedState: pullRequest.fileChangeViewedState }, { marked: [false, false, false], mutations: 0, viewedState: {} });
	});

	it('marks a file deleted in the checked out pull request, but not the base or an outdated version of a file', async function () {
		pullRequest.fileChanges.set('src/deleted.ts', new SlimFileChange('base', 'blob', GitChangeType.DELETE, 'src/deleted.ts', undefined));
		const rootUri = vscode.Uri.file('/repo');
		const fileUri = vscode.Uri.file('/repo/src/a.ts');
		const outdatedUri = vscode.Uri.file('/repo/commit~abcdef12/src/a.ts');

		const marked = {
			base: await markFileViewedOnOpen(toReviewUri(fileUri, 'src/a.ts', undefined, 'merge-base', false, { base: true }, rootUri), reposManager),
			outdated: await markFileViewedOnOpen(toReviewUri(outdatedUri, 'src/a.ts', undefined, 'abcdef12', true, { base: false }, rootUri), reposManager),
			deleted: await markFileViewedOnOpen(toReviewUri(vscode.Uri.file('/repo/src/deleted.ts'), undefined, undefined, '', false, { base: false }, rootUri), reposManager),
		};

		assert.deepStrictEqual({
			marked,
			mutations: mutate.callCount,
			deletedViewedState: pullRequest.fileChangeViewedState['src/deleted.ts'],
			otherViewedState: pullRequest.fileChangeViewedState['src/a.ts'],
		}, {
			marked: { base: false, outdated: false, deleted: true },
			mutations: 1,
			deletedViewedState: ViewedState.VIEWED,
			otherViewedState: undefined,
		});
	});

	it('does nothing while the setting is off', async function () {
		enabled = false;

		const marked = await markFileViewedOnOpen(prUri('src/a.ts'), reposManager);

		assert.deepStrictEqual({ marked, mutations: mutate.callCount, viewedState: pullRequest.fileChangeViewedState['src/a.ts'] }, { marked: false, mutations: 0, viewedState: undefined });
	});
});
