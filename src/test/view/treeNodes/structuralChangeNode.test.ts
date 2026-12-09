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
import { getStructuralChangeNodes, StructuralChangeNode } from '../../../view/treeNodes/structuralChangeNode';
import { BaseTreeNode } from '../../../view/treeNodes/treeNode';
import { MockRepository } from '../../mocks/mockRepository';

describe('Structural change nodes', function () {
	const original = vscode.Uri.parse('review:/repo/src/a.ts');
	const modified = vscode.Uri.file('/repo/src/a.ts');
	let sinon: SinonSandbox;
	let parent: BaseTreeNode & { refresh: SinonStub };

	beforeEach(function () {
		sinon = createSandbox();
		parent = { refresh: sinon.stub(), reveal: sinon.stub().resolves(), children: undefined } as unknown as BaseTreeNode & { refresh: SinonStub };
	});

	afterEach(function () {
		sinon.restore();
	});

	function item(name: string, line = 0, character = 0): vscode.StructuralDiffItem {
		return { name, kind: vscode.SymbolKind.Function, range: new vscode.Range(line, character, line + 2, 1) };
	}

	/**
	 * Creates the nodes of a file that opens in a diff whose structural changes are the given nodes.
	 */
	function getDiffNodes(children: vscode.StructuralDiffNode[], changes: vscode.DiffTextChange[] = []) {
		const result: vscode.StructuralDiffResult = { root: { id: 'root', originalChanges: [], modifiedChanges: [], children }, isIncomplete: false, context: { changes } };
		sinon.stub(vscode.commands, 'executeCommand').resolves(result);
		return getStructuralChangeNodes(parent, { command: 'vscode.diff', title: 'Open Diff', arguments: [original, modified, 'a.ts (Pull Request)'] }, original);
	}

	it('compares a file that opens without a diff, such as an added file, with its original document', async function () {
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

	it('shows no declarations for commands that do not name the documents they open', async function () {
		const executeCommand = sinon.stub(vscode.commands, 'executeCommand').resolves(undefined);

		const nodes = await Promise.all([
			{ command: 'vscode.diff', title: 'Open Diff' },
			{ command: 'vscode.diff', title: 'Open Diff', arguments: [original] },
			{ command: 'vscode.open', title: 'Open File', arguments: ['src/a.ts'] },
		].map(open => getStructuralChangeNodes(parent, open, original)));

		assert.deepStrictEqual({ nodes, requested: executeCommand.called }, { nodes: [[], [], []], requested: false });
	});

	it('describes renames and whether the declaration or the implementation of a declaration changed', async function () {
		const { Header, Implementation, Other } = vscode.StructuralDiffClassification;
		const coverage = (classification: vscode.StructuralDiffClassification): vscode.StructuralDiffCoverage => ({ textChangeIndex: 0, range: new vscode.Range(0, 0, 0, 1), classification });
		const changed = (originalName: string, modifiedName: string, originalChanges: vscode.StructuralDiffClassification[], modifiedChanges: vscode.StructuralDiffClassification[] = []): vscode.StructuralDiffNode => ({
			id: modifiedName,
			originalItem: item(originalName),
			modifiedItem: item(modifiedName),
			originalChanges: originalChanges.map(coverage),
			modifiedChanges: modifiedChanges.map(coverage),
		});

		const nodes = await getDiffNodes([
			changed('before', 'after', [Header], [Implementation]),
			changed('header', 'header', [Header]),
			changed('implementation', 'implementation', [], [Implementation]),
			changed('both', 'both', [Header], [Implementation]),
			changed('other', 'other', [Other]),
			changed('context', 'context', []),
		], [{ originalRange: new vscode.Range(0, 0, 0, 1), modifiedRange: new vscode.Range(0, 0, 0, 1) }]);

		assert.deepStrictEqual(nodes.map(node => [node.label, node.tooltip]), [
			['after', 'Renamed from before to after'],
			['header', 'Declaration changed'],
			['implementation', 'Implementation changed'],
			['both', 'Declaration and implementation changed'],
			['other', 'Changed'],
			['context', undefined],
		]);
	});

	it('selects a deleted declaration where it was deleted from the modified document', async function () {
		const deleted = (name: string, line: number, character = 4): vscode.StructuralDiffNode => ({ id: name, originalItem: item(name, line, character), originalChanges: [], modifiedChanges: [] });
		const change = (originalStart: number, originalEnd: number, modifiedStart: number, modifiedEnd: number): vscode.DiffTextChange => ({
			originalRange: new vscode.Range(originalStart, 0, originalEnd, 0),
			modifiedRange: new vscode.Range(modifiedStart, 0, modifiedEnd, 0),
		});

		const nodes = await getDiffNodes([
			// Starts where a change ends, after changes that add two lines and one line. Diff ranges exclude their end.
			deleted('afterChange', 6, 0),
			// Starts in text that the diff kept, after the same changes
			deleted('kept', 8),
			// Starts in the change that deletes it
			deleted('removed', 12),
		], [
			change(1, 2, 1, 4),
			change(5, 6, 7, 9),
			change(11, 15, 14, 14),
		]);

		assert.deepStrictEqual(nodes.map(node => [node.label, node.tooltip, node.command?.arguments?.[3]]), [
			['afterChange', 'Deleted', { selection: new vscode.Range(9, 0, 9, 0) }],
			['kept', 'Deleted', { selection: new vscode.Range(11, 0, 11, 0) }],
			['removed', 'Deleted', { selection: new vscode.Range(14, 0, 14, 0) }],
		]);
	});

	it('puts the cursor at the first change in a declaration or in the declarations in it', async function () {
		const lines = (start: number, end: number) => new vscode.Range(start, 0, end, 1);
		const coverage = (textChangeIndex: number, range: vscode.Range): vscode.StructuralDiffCoverage => ({ textChangeIndex, range, classification: vscode.StructuralDiffClassification.Implementation });
		const changed = (name: string, original: vscode.Range, modified: vscode.Range, changes: Pick<vscode.StructuralDiffNode, 'originalChanges' | 'modifiedChanges' | 'children'>): vscode.StructuralDiffNode => ({
			id: name,
			originalItem: { name, kind: vscode.SymbolKind.Function, range: original, selectionRange: new vscode.Range(original.start.line, 9, original.start.line, 9 + name.length) },
			modifiedItem: { name, kind: vscode.SymbolKind.Function, range: modified, selectionRange: new vscode.Range(modified.start.line, 9, modified.start.line, 9 + name.length) },
			...changes,
		});
		const flatten = (nodes: StructuralChangeNode[]): StructuralChangeNode[] => nodes.flatMap(node => [node, ...flatten(node._children)]);

		const nodes = await getDiffNodes([
			changed('body', lines(0, 2), lines(0, 2), { originalChanges: [], modifiedChanges: [coverage(0, new vscode.Range(1, 4, 1, 6))] }),
			// Its first change is in a nested declaration, before a change of its own
			changed('outer', lines(3, 7), lines(3, 7), {
				originalChanges: [],
				modifiedChanges: [coverage(2, new vscode.Range(6, 4, 6, 6))],
				children: [changed('inner', lines(4, 5), lines(4, 5), { originalChanges: [], modifiedChanges: [coverage(1, new vscode.Range(4, 8, 4, 10))] })],
			}),
			// Its first change begins before it
			changed('spanned', lines(8, 9), lines(8, 9), { originalChanges: [], modifiedChanges: [coverage(3, new vscode.Range(8, 0, 8, 10))] }),
			// Its first change deletes a line
			changed('shortened', lines(10, 12), lines(10, 11), { originalChanges: [coverage(4, new vscode.Range(11, 0, 12, 0))], modifiedChanges: [] }),
		], [
			{ originalRange: new vscode.Range(1, 4, 1, 5), modifiedRange: new vscode.Range(1, 4, 1, 6) },
			{ originalRange: new vscode.Range(4, 8, 4, 9), modifiedRange: new vscode.Range(4, 8, 4, 10) },
			{ originalRange: new vscode.Range(6, 4, 6, 5), modifiedRange: new vscode.Range(6, 4, 6, 6) },
			{ originalRange: new vscode.Range(7, 1, 8, 9), modifiedRange: new vscode.Range(7, 1, 8, 10) },
			{ originalRange: new vscode.Range(11, 0, 12, 0), modifiedRange: new vscode.Range(11, 0, 11, 0) },
		]);

		assert.deepStrictEqual(flatten(nodes).map(node => [node.label, node.command?.arguments?.[3]]), [
			['body', { selection: new vscode.Range(1, 4, 1, 4) }],
			['outer', { selection: new vscode.Range(4, 8, 4, 8) }],
			['inner', { selection: new vscode.Range(4, 8, 4, 8) }],
			['spanned', { selection: new vscode.Range(8, 0, 8, 0) }],
			['shortened', { selection: new vscode.Range(11, 0, 11, 0) }],
		]);
	});

	/**
	 * Creates the node of the modified file `src/a.ts`, which can show structural changes while `isEnabled` returns true.
	 */
	function createFileNode(isEnabled: () => boolean): GitFileChangeNode {
		sinon.stub(vscode.workspace, 'getConfiguration').returns({
			get: sinon.stub().callsFake((key: string, fallback?: unknown) => key === STRUCTURAL_DIFF_ENABLED ? isEnabled() : fallback),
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
		return new GitFileChangeNode(parent, manager, pullRequest, model);
	}

	it('keeps a file expandable when its children are requested while structural diffs are off', async function () {
		let enabled = false;
		const file = createFileNode(() => enabled);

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

	it('turns a file without structural changes into a leaf, refreshing it once', async function () {
		const file = createFileNode(() => true);
		const executeCommand = sinon.stub(vscode.commands, 'executeCommand').resolves(undefined);

		try {
			const treeItem = file.getTreeItem();
			const expandable = { collapsibleState: treeItem.collapsibleState, role: treeItem.accessibilityInformation?.role };
			const children = [await file.getChildren(), await file.getChildren()];
			const leaf = file.getTreeItem();

			assert.deepStrictEqual({
				expandable,
				children,
				requests: executeCommand.getCalls().map(call => call.args[0]),
				refreshes: parent.refresh.getCalls().map(call => call.args[0] === file),
				leaf: { collapsibleState: leaf.collapsibleState, role: leaf.accessibilityInformation?.role },
			}, {
				expandable: { collapsibleState: vscode.TreeItemCollapsibleState.Collapsed, role: 'treeitem' },
				children: [[], []],
				requests: ['vscode.executeStructuralDiffProvider', 'vscode.executeStructuralDiffProvider'],
				refreshes: [true],
				leaf: { collapsibleState: vscode.TreeItemCollapsibleState.None, role: 'link' },
			});
		} finally {
			file.dispose();
		}
	});
});
