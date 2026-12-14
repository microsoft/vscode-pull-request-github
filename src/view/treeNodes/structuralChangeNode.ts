/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { TreeNode, TreeNodeParent } from './treeNode';
import Logger from '../../common/logger';
import { SCM, STRUCTURAL_DIFF_ENABLED } from '../../common/settingKeys';
import { formatError } from '../../common/utils';

/**
 * Whether files show the declarations that changed in them, such as classes and functions.
 *
 * @param resource The root of the repository of the files, since folders can configure the setting differently.
 */
export function isStructuralDiffEnabled(resource: vscode.Uri): boolean {
	return vscode.workspace.getConfiguration(SCM, resource).get<boolean>(STRUCTURAL_DIFF_ENABLED, false);
}

/**
 * A declaration that changed in a file, or a row that explains why the declarations are missing or incomplete.
 */
export class StructuralChangeNode extends TreeNode implements vscode.TreeItem {
	public override _children: StructuralChangeNode[] = [];
	public collapsibleState = vscode.TreeItemCollapsibleState.None;
	public tooltip?: string;
	public command?: vscode.Command;

	constructor(parent: TreeNodeParent, label: string, public readonly iconPath: vscode.ThemeIcon) {
		super(parent);
		this.label = label;
	}

	getTreeItem(): vscode.TreeItem {
		return this;
	}

	override async getChildren(): Promise<TreeNode[]> {
		return this._children;
	}
}

/**
 * Creates nodes for the declarations that changed in a file. The command that opens the file determines the documents
 * that are compared: those of a `vscode.diff` command, or `original` and the document of a `vscode.open` command, which
 * opens an added file, for example. Selecting a declaration runs that command with the cursor at the first change in it.
 */
export async function getStructuralChangeNodes(parent: TreeNodeParent, open: vscode.Command | undefined, original: vscode.Uri): Promise<StructuralChangeNode[]> {
	const target = getTarget(open, original);
	if (!target) {
		return [];
	}
	let result: vscode.StructuralDiffResult | undefined;
	try {
		result = await vscode.commands.executeCommand<vscode.StructuralDiffResult | undefined>('vscode.executeStructuralDiffProvider', target.original, target.modified);
	} catch (e) {
		Logger.error(`Unable to load the structural changes of ${target.modified.toString()}: ${formatError(e)}`, 'StructuralChanges');
		return [new StructuralChangeNode(parent, vscode.l10n.t('Unable to load structural changes'), new vscode.ThemeIcon('warning'))];
	}
	if (!result) {
		return [];
	}
	const changes = result.context.changes;
	const toNodes = (nodes: readonly vscode.StructuralDiffNode[], nodeParent: TreeNodeParent) => nodes.map(node => {
		const item = (node.modifiedItem ?? node.originalItem)!;
		const change = describeChange(node);
		// Tree views color symbol icons that have no color of their own.
		const element = new StructuralChangeNode(nodeParent, item.name, new vscode.ThemeIcon(`symbol-${vscode.SymbolKind[item.kind].replace(/(?<=[a-z])(?=[A-Z])/g, '-').toLowerCase()}`));
		element.description = item.detail;
		element.tooltip = change;
		element.accessibilityInformation = { label: [item.name, change, item.detail].filter(value => !!value).join(', ') };
		element.command = target.openAt(node.modifiedItem ? firstChangeAt(node, node.modifiedItem, changes) : deletedAt(node.originalItem!.range.start, changes));
		element._children = toNodes(node.children ?? [], element);
		element.collapsibleState = element._children.length ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None;
		return element;
	});
	const nodes = toNodes(result.root.children ?? [], parent);
	if (result.isIncomplete) {
		nodes.push(new StructuralChangeNode(parent, vscode.l10n.t('Partial structural changes'), new vscode.ThemeIcon('warning')));
	}
	return nodes;
}

/**
 * The documents that a command opening a file shows, and how to show them with a range of the modified document
 * selected, or `undefined` when the command doesn't name the documents it opens.
 */
function getTarget(open: vscode.Command | undefined, original: vscode.Uri): { original: vscode.Uri; modified: vscode.Uri; openAt(selection: vscode.Range): vscode.Command } | undefined {
	const args = open?.arguments ?? [];
	if (open?.command === 'vscode.diff' && args[0] instanceof vscode.Uri && args[1] instanceof vscode.Uri) {
		const [diffOriginal, modified, title, options] = args as [vscode.Uri, vscode.Uri, string | undefined, vscode.TextDocumentShowOptions | undefined];
		return { original: diffOriginal, modified, openAt: selection => ({ ...open, arguments: [diffOriginal, modified, title, { ...options, selection }] }) };
	}
	if (open?.command === 'vscode.open' && args[0] instanceof vscode.Uri) {
		const [modified, options] = args as [vscode.Uri, vscode.TextDocumentShowOptions | undefined];
		return { original, modified, openAt: selection => ({ ...open, arguments: [modified, { ...options, selection }] }) };
	}
	return undefined;
}

/**
 * Describes how a declaration changed, like the Source Control view does.
 */
function describeChange(node: vscode.StructuralDiffNode): string | undefined {
	const { originalItem, modifiedItem } = node;
	if (!originalItem) {
		return vscode.l10n.t('Added');
	}
	if (!modifiedItem) {
		return vscode.l10n.t('Deleted');
	}
	if (originalItem.name !== modifiedItem.name) {
		return vscode.l10n.t('Renamed from {0} to {1}', originalItem.name, modifiedItem.name);
	}
	const classifications = [...node.originalChanges, ...node.modifiedChanges].map(coverage => coverage.classification);
	const header = classifications.includes(vscode.StructuralDiffClassification.Header);
	const implementation = classifications.includes(vscode.StructuralDiffClassification.Implementation);
	if (header && implementation) {
		return vscode.l10n.t('Declaration and implementation changed');
	}
	if (header || implementation) {
		return header ? vscode.l10n.t('Declaration changed') : vscode.l10n.t('Implementation changed');
	}
	return classifications.length ? vscode.l10n.t('Changed') : undefined;
}

/**
 * Where selecting a declaration that is in the modified document puts the cursor: at the start of the first change in
 * the declaration or in the declarations in it, so that the diff shows that change. A declaration without classified
 * changes, which a partial result can have, selects its name instead.
 */
function firstChangeAt(node: vscode.StructuralDiffNode, item: vscode.StructuralDiffItem, changes: readonly vscode.DiffTextChange[]): vscode.Range {
	const indices = changeIndices(node);
	if (!indices.length) {
		return item.selectionRange ?? item.range;
	}
	// Text changes are ordered by position, and the first one can begin before the declaration.
	const start = changes[Math.min(...indices)].modifiedRange.start;
	const position = start.isBefore(item.range.start) ? item.range.start : start;
	return new vscode.Range(position, position);
}

/**
 * The indices of the text changes in a declaration and in the declarations in it.
 */
function changeIndices(node: vscode.StructuralDiffNode): number[] {
	return [...node.originalChanges, ...node.modifiedChanges].map(coverage => coverage.textChangeIndex).concat((node.children ?? []).flatMap(changeIndices));
}

/**
 * Where a deleted declaration was in the modified document. The commands that open a file can only select text in the
 * modified document, so this is the start of the change that deleted the declaration.
 */
function deletedAt(start: vscode.Position, changes: readonly vscode.DiffTextChange[]): vscode.Range {
	let lineDelta = 0;
	for (const change of changes) {
		// Diff ranges exclude their end, unlike Range.contains.
		if (!start.isBefore(change.originalRange.start) && start.isBefore(change.originalRange.end)) {
			return new vscode.Range(change.modifiedRange.start, change.modifiedRange.start);
		}
		if (change.originalRange.start.isAfter(start)) {
			break;
		}
		lineDelta += (change.modifiedRange.end.line - change.modifiedRange.start.line) - (change.originalRange.end.line - change.originalRange.start.line);
	}
	const position = new vscode.Position(Math.max(0, start.line + lineDelta), 0);
	return new vscode.Range(position, position);
}
