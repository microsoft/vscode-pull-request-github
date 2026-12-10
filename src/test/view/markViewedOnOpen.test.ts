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
import { toPRUri } from '../../common/uri';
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

	it('does nothing while the setting is off', async function () {
		enabled = false;

		const marked = await markFileViewedOnOpen(prUri('src/a.ts'), reposManager);

		assert.deepStrictEqual({ marked, mutations: mutate.callCount, viewedState: pullRequest.fileChangeViewedState['src/a.ts'] }, { marked: false, mutations: 0, viewedState: undefined });
	});
});
