/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonSandbox, SinonStub, SinonStubbedInstance } from 'sinon';
import * as vscode from 'vscode';
import { GitChangeType } from '../../../common/file';
import { GitHubRef } from '../../../common/githubRef';
import { STRUCTURAL_DIFF_ENABLED } from '../../../common/settingKeys';
import { FolderRepositoryManager } from '../../../github/folderRepositoryManager';
import { PullRequestModel } from '../../../github/pullRequestModel';
import { GitFileChangeModel } from '../../../view/fileChangeModel';
import { GitFileChangeNode } from '../../../view/treeNodes/fileChangeNode';
import { getStructuralChangeNodes } from '../../../view/treeNodes/structuralChangeNode';
import { BaseTreeNode } from '../../../view/treeNodes/treeNode';
import { MockRepository } from '../../mocks/mockRepository';

describe('Structural change nodes', function () {
	let sinon: SinonSandbox;
	let parent: BaseTreeNode & { refresh: SinonStub };

	beforeEach(function () {
		sinon = createSandbox();
		parent = { refresh: sinon.stub(), reveal: sinon.stub().resolves(), children: undefined } as unknown as BaseTreeNode & { refresh: SinonStub };
	});

	afterEach(function () {
		sinon.restore();
	});

	it('compares a file that opens without a diff, such as an added file, with its original document', async function () {
		const original = vscode.Uri.parse('review:/repo/src/a.ts');
		const modified = vscode.Uri.file('/repo/src/a.ts');
		const selectionRange = new vscode.Range(0, 16, 0, 19);
		const result: vscode.StructuralDiffResult = {
			root: {
				id: 'root', originalChanges: [], modifiedChanges: [], children: [{
					id: 'run', originalChanges: [], modifiedChanges: [],
					modifiedItem: { name: 'run', detail: '(): void', kind: vscode.SymbolKind.Function, range: new vscode.Range(0, 0, 2, 1), selectionRange },
				}],
			},
			isIncomplete: false,
			context: { changes: [{ originalRange: new vscode.Range(0, 0, 0, 0), modifiedRange: new vscode.Range(0, 0, 2, 1) }] },
		};
		const executeCommand = sinon.stub(vscode.commands, 'executeCommand').resolves(result);
		const open: vscode.Command = { command: 'vscode.open', title: 'Open File', arguments: [modified, { viewColumn: vscode.ViewColumn.Active }] };

		const nodes = await getStructuralChangeNodes(parent, open, original);

		assert.deepStrictEqual({
			request: executeCommand.firstCall.args,
			nodes: nodes.map(node => ({ label: node.label, description: node.description, tooltip: node.tooltip, command: node.command })),
		}, {
			request: ['vscode.executeStructuralDiffProvider', original, modified],
			nodes: [{
				label: 'run', description: '(): void', tooltip: 'Added',
				command: { command: 'vscode.open', title: 'Open File', arguments: [modified, { viewColumn: vscode.ViewColumn.Active, selection: selectionRange }] },
			}],
		});
	});

	it('keeps a file expandable when its children are requested while structural diffs are off', async function () {
		let enabled = false;
		sinon.stub(vscode.workspace, 'getConfiguration').returns({
			get: sinon.stub().callsFake((key: string, fallback?: unknown) => key === STRUCTURAL_DIFF_ENABLED ? enabled : fallback),
			has: sinon.stub().returns(false),
			inspect: sinon.stub().returns(undefined),
			update: sinon.stub().rejects(new Error('Tests must not write settings')),
		});
		const manager = sinon.createStubInstance(FolderRepositoryManager) as FolderRepositoryManager & SinonStubbedInstance<FolderRepositoryManager>;
		sinon.stub(manager, 'repository').get(() => new MockRepository());
		const pullRequest = sinon.createStubInstance(PullRequestModel) as PullRequestModel & SinonStubbedInstance<PullRequestModel>;
		pullRequest.head = new GitHubRef('main', 'owner:main', 'head', 'https://github.com/owner/repo.git', 'owner', 'repo', false);
		sinon.stub(pullRequest, 'fileChangeViewedState').get(() => ({}));
		sinon.stub(pullRequest, 'reviewThreadsCache').get(() => []);
		pullRequest.onDidChangeReviewThreads = sinon.stub<Parameters<PullRequestModel['onDidChangeReviewThreads']>, vscode.Disposable>().returns(new vscode.Disposable(() => { }));
		pullRequest.onDidChangeFileViewedState = sinon.stub<Parameters<PullRequestModel['onDidChangeFileViewedState']>, vscode.Disposable>().returns(new vscode.Disposable(() => { }));
		const uri = vscode.Uri.joinPath(manager.repository.rootUri, 'src/a.ts');
		const model = new GitFileChangeModel(manager, pullRequest, { status: GitChangeType.MODIFY, fileName: 'src/a.ts', blobUrl: undefined }, uri, uri, 'head');
		pullRequest.isResolved.returns(true);
		assert.ok(pullRequest.isResolved());
		const file = new GitFileChangeNode(parent, manager, pullRequest, model);

		try {
			const children = await file.getChildren();
			enabled = true;

			assert.deepStrictEqual(
				{ children, refreshed: parent.refresh.called, collapsibleState: file.getTreeItem().collapsibleState },
				{ children: [], refreshed: false, collapsibleState: vscode.TreeItemCollapsibleState.Collapsed },
			);
		} finally {
			file.dispose();
		}
	});
});
