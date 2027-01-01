/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as vscode from 'vscode';
import { asPromise } from '../../../common/utils';
import { ProgressHelper } from '../../../view/progress';
import { ReviewModel } from '../../../view/reviewModel';
import { GitFileChangeNode } from '../../../view/treeNodes/fileChangeNode';
import { BaseTreeNode, TreeNode } from '../../../view/treeNodes/treeNode';
import { RepositoryChangesNode } from '../../../view/treeNodes/repositoryChangesNode';

function disposable(): vscode.Disposable {
	return { dispose: () => { } };
}

describe('RepositoryChangesNode', function () {
	let node: RepositoryChangesNode;
	let reviewModel: ReviewModel;
	let progress: ProgressHelper;
	let threads: vscode.EventEmitter<void>;
	let refreshed: (TreeNode | undefined)[];

	// Let all pending promise continuations run without depending on a timeout.
	function byNextTurn<T>(request: Promise<T>) {
		return Promise.race([request, new Promise<'pending'>(resolve => setImmediate(() => resolve('pending')))]);
	}

	beforeEach(function () {
		reviewModel = new ReviewModel();
		progress = new ProgressHelper();
		threads = new vscode.EventEmitter<void>();
		refreshed = [];
		const parent: BaseTreeNode = {
			reveal: async () => { },
			refresh: element => { refreshed.push(element); },
			children: undefined,
			view: {
				visible: true,
				onDidChangeVisibility: () => disposable(),
			} as unknown as vscode.TreeView<TreeNode>,
		};
		const pullRequestModel = {
			title: 'Pull request title',
			number: 1,
			author: { avatarUrl: '' },
			remote: { owner: 'owner', repositoryName: 'repository' },
			item: { isRemoteHeadDeleted: false },
			hasChangesSinceLastReview: false,
			showChangesSinceReview: false,
			onDidChange: () => disposable(),
			onDidChangeReviewThreads: threads.event,
			onDidChangeFileViewedState: () => disposable(),
			equals: () => true,
		};
		const folderRepositoryManager = {
			repository: {},
			context: {},
			activePullRequest: pullRequestModel,
			isPullRequestAssociatedWithOpenRepository: () => true,
		};
		node = new RepositoryChangesNode(parent, pullRequestModel as any, folderRepositoryManager as any, reviewModel, progress);
	});

	afterEach(function () {
		node.dispose();
		threads.dispose();
	});

	it('parents the category nodes to the repository changes node', async function () {
		const [filesNode, commitsNode] = await node.getChildren();
		assert.strictEqual(filesNode.getParent(), node);
		assert.strictEqual(commitsNode.getParent(), node);
	});

	it('waits for files and refreshes the active category when the list arrives', async function () {
		const [files] = await node.getChildren();
		const pending = files.getChildren();
		assert.strictEqual(await byNextTurn(pending), 'pending');

		reviewModel.localFileChanges = [];
		assert.deepStrictEqual(await byNextTurn(pending), []);
		assert.deepStrictEqual(refreshed, [files]);
		assert.strictEqual((await files.getChildren())[0].label, vscode.l10n.t('No changed files'));
	});

	it('ends all file requests and stops refreshing both categories on removal', async function () {
		const [files] = await node.getChildren();
		const pending = Promise.all([files.getChildren(), files.getChildren()]);
		node.dispose();
		reviewModel.clear();

		assert.deepStrictEqual(await byNextTurn(pending), [[], []]);
		assert.deepStrictEqual(await byNextTurn(files.getChildren()), []);
		reviewModel.localFileChanges = [];
		threads.fire();
		assert.deepStrictEqual(refreshed, []);
		assert.deepStrictEqual(await files.getChildren(), []);
		assert.deepStrictEqual(await node.cachedChildren(), []);
	});

	it('does not return previously loaded files after removal', async function () {
		const [files] = await node.getChildren();
		const file = { changeModel: { fileName: 'sample.ts' } } as GitFileChangeNode;
		reviewModel.localFileChanges = [file];
		assert.strictEqual((await files.getChildren())[0], file);

		node.dispose();
		assert.deepStrictEqual(await files.getChildren(), []);
		assert.deepStrictEqual(await files.cachedChildren(), []);
		assert.strictEqual(reviewModel.localFileChanges[0], file);
	});

	it('ends pending repository requests without creating categories after removal', async function () {
		const finish = new vscode.EventEmitter<void>();
		const running = progress.run(() => asPromise(finish.event));
		try {
			const pending = node.getChildren();
			assert.strictEqual(await byNextTurn(pending), 'pending');
			node.dispose();

			assert.deepStrictEqual(await byNextTurn(pending), []);
			assert.deepStrictEqual(await byNextTurn(node.getChildren()), []);
			assert.strictEqual(await byNextTurn(progress.progress), 'pending');
		} finally {
			finish.fire();
			finish.dispose();
			await running;
		}
		assert.strictEqual(node.children, undefined);
	});

	it('loads categories when the shared progress task fails', async function () {
		const finish = new vscode.EventEmitter<void>();
		const running = progress.run(async () => {
			await asPromise(finish.event);
			throw new Error('Update failed');
		});
		const pending = node.getChildren();
		assert.strictEqual(await byNextTurn(pending), 'pending');
		finish.fire();
		finish.dispose();

		await assert.rejects(running, /Update failed/);
		assert.strictEqual(await byNextTurn(pending.then(children => children.length)), 2);
	});
});
