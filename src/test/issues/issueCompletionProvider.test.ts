/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as vscode from 'vscode';
import { IssueCompletionProvider } from '../../issues/issueCompletionProvider';
import { StateManager } from '../../issues/stateManager';
import { IssueModel } from '../../github/issueModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { MockExtensionContext } from '../mocks/mockExtensionContext';

describe('IssueCompletionProvider', function () {
	// The first completion request in the test run can take more than the default 2 seconds
	this.timeout(10000);

	function createIssue(owner: string, repositoryName: string, number: number): IssueModel {
		return {
			number,
			title: `Issue ${number}`,
			body: '',
			html_url: `https://github.com/${owner}/${repositoryName}/issues/${number}`,
			remote: { owner, repositoryName },
			milestone: undefined,
			item: {},
		} as unknown as IssueModel;
	}

	async function getCompletionLabels(line: string): Promise<string[]> {
		const issues = [createIssue('microsoft', 'vscode', 1), createIssue('octocat', 'hello-world', 2)];
		const stateManager = {
			getIssueCollection: () => new Map([['query', Promise.resolve({ groupBy: [], issues })]]),
		} as unknown as StateManager;
		const repositoriesManager = {
			getManagerForFile: () => undefined,
		} as unknown as RepositoriesManager;
		const provider = new IssueCompletionProvider(stateManager, repositoriesManager, new MockExtensionContext());
		const document = await vscode.workspace.openTextDocument({ content: line, language: 'plaintext' });
		const cts = new vscode.CancellationTokenSource();
		try {
			const items = await provider.provideCompletionItems(
				document,
				new vscode.Position(0, line.length),
				cts.token,
				{ triggerKind: vscode.CompletionTriggerKind.TriggerCharacter, triggerCharacter: '#' },
			);
			return items.map(item => typeof item.label === 'string' ? item.label : item.label.label);
		} finally {
			cts.dispose();
		}
	}

	it('filters to the repository written directly before the #', async function () {
		assert.deepStrictEqual(await getCompletionLabels('See octocat/hello-world#'), ['2: Issue 2']);
	});

	it('does not filter by a path that appears earlier on the line', async function () {
		assert.deepStrictEqual(await getCompletionLabels('Fix crash in src/extension.ts, closes #'), ['1: Issue 1', '2: Issue 2']);
	});
});
