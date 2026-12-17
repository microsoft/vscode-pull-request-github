/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonSandbox, SinonStub, SinonStubbedInstance } from 'sinon';
import * as vscode from 'vscode';
import { ViewedState } from '../../../common/comment';
import { GitChangeType } from '../../../common/file';
import { GitHubRef } from '../../../common/githubRef';
import { FILE_LIST_LAYOUT } from '../../../common/settingKeys';
import { FolderRepositoryManager } from '../../../github/folderRepositoryManager';
import { IResolvedPullRequestModel, PullRequestModel } from '../../../github/pullRequestModel';
import { GitFileChangeModel } from '../../../view/fileChangeModel';
import { ReviewModel } from '../../../view/reviewModel';
import { GitFileChangeNode } from '../../../view/treeNodes/fileChangeNode';
import { FilesCategoryNode } from '../../../view/treeNodes/filesCategoryNode';
import { BaseTreeNode, TreeNode } from '../../../view/treeNodes/treeNode';
import { TreeUtils } from '../../../view/treeNodes/treeUtils';
import { MockRepository } from '../../mocks/mockRepository';
import { mockTreeViewWorkbench } from '../../mocks/mockTreeViewWorkbench';

describe('FilesCategoryNode', function () {
	let sinon: SinonSandbox;
	let manager: FolderRepositoryManager & SinonStubbedInstance<FolderRepositoryManager>;
	let pullRequest: PullRequestModel & SinonStubbedInstance<PullRequestModel>;
	let parent: BaseTreeNode & { refresh: SinonStub };
	let reviewModel: ReviewModel;
	let nodes: TreeNode[];
	let layout: string;

	beforeEach(function () {
		sinon = createSandbox();
		mockTreeViewWorkbench(sinon);
		nodes = [];
		const configuration: vscode.WorkspaceConfiguration = {
			get: sinon.stub().callsFake((key: string, fallback?: unknown) => key === FILE_LIST_LAYOUT ? layout : fallback),
			has: sinon.stub().returns(false),
			inspect: sinon.stub().returns(undefined),
			update: sinon.stub().rejects(new Error('Tests must not write settings')),
		};
		sinon.stub(vscode.workspace, 'getConfiguration').returns(configuration);
		manager = sinon.createStubInstance(FolderRepositoryManager) as typeof manager;
		sinon.stub(manager, 'repository').get(() => new MockRepository());
		pullRequest = sinon.createStubInstance(PullRequestModel) as typeof pullRequest;
		pullRequest.head = new GitHubRef('main', 'owner:main', 'head', 'https://github.com/owner/repo.git', 'owner', 'repo', false);
		// A checkbox change only reaches the pull request's viewed state once GitHub confirms it.
		sinon.stub(pullRequest, 'fileChangeViewedState').get(() => ({ 'src/a.ts': ViewedState.UNVIEWED, 'src/b.ts': ViewedState.UNVIEWED }));
		sinon.stub(pullRequest, 'reviewThreadsCache').get(() => []);
		pullRequest.markFiles.resolves();
		pullRequest.onDidChange = sinon.stub<Parameters<PullRequestModel['onDidChange']>, vscode.Disposable>().returns(new vscode.Disposable(() => { }));
		pullRequest.onDidChangeReviewThreads = sinon.stub<Parameters<PullRequestModel['onDidChangeReviewThreads']>, vscode.Disposable>().returns(new vscode.Disposable(() => { }));
		pullRequest.onDidChangeFileViewedState = sinon.stub<Parameters<PullRequestModel['onDidChangeFileViewedState']>, vscode.Disposable>().returns(new vscode.Disposable(() => { }));
		parent = {
			refresh: sinon.stub(),
			reveal: sinon.stub().resolves(),
			children: undefined,
			view: vscode.window.createTreeView<TreeNode>('test', {
				treeDataProvider: {
					getTreeItem: node => node.getTreeItem(),
					getChildren: () => [],
				},
			}),
		};
		reviewModel = new ReviewModel();
	});

	afterEach(function () {
		nodes.forEach(node => node.dispose());
		parent.view.dispose();
		sinon.restore();
	});

	function createFilesNode(): { filesNode: FilesCategoryNode; files: GitFileChangeNode[] } {
		const filesNode = new FilesCategoryNode(parent, reviewModel, pullRequest);
		const files = ['src/a.ts', 'src/b.ts'].map(fileName => {
			const uri = vscode.Uri.joinPath(manager.repository.rootUri, fileName);
			const model = new GitFileChangeModel(manager, pullRequest, {
				status: GitChangeType.MODIFY,
				fileName,
				blobUrl: undefined,
			}, uri, uri, 'head');
			return new GitFileChangeNode(filesNode, manager, pullRequest as PullRequestModel & IResolvedPullRequestModel, model);
		});
		reviewModel.localFileChanges = files;
		nodes.push(filesNode, ...files);
		return { filesNode, files };
	}

	it('has no viewed count when the pull request has no changed files', function () {
		const filesNode = new FilesCategoryNode(parent, reviewModel, pullRequest);
		nodes.push(filesNode);
		reviewModel.localFileChanges = [];
		assert.strictEqual(filesNode.getTreeItem().description, undefined);
	});

	for (const testLayout of ['tree', 'flat']) {
		it(`updates the viewed count when a file is checked in the ${testLayout} layout`, async function () {
			layout = testLayout;
			const { filesNode, files } = createFilesNode();
			await filesNode.getChildren();
			assert.strictEqual(filesNode.getTreeItem().description, '0 / 2 viewed');
			parent.refresh.resetHistory();

			TreeUtils.processCheckboxUpdates({ items: [[files[0], vscode.TreeItemCheckboxState.Checked]] }, []);

			assert.ok(parent.refresh.getCalls().some(call => call.args[0] === filesNode));
			assert.strictEqual(filesNode.getTreeItem().description, '1 / 2 viewed');
		});
	}
});
