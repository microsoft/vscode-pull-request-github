/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as vscode from 'vscode';
import { getGitHubIssueOrPullRequestUriOpenerPriority, parseGitHubIssueOrPullRequestUri } from '../../common/externalUri';

describe('externalUri', () => {
	describe('parseGitHubIssueOrPullRequestUri', () => {
		it('parses a GitHub pull request URL', () => {
			const result = parseGitHubIssueOrPullRequestUri(vscode.Uri.parse('https://github.com/microsoft/vscode/pull/123'));

			assert.deepStrictEqual(result, {
				kind: 'pullRequest',
				owner: 'microsoft',
				repo: 'vscode',
				number: 123,
			});
		});

		it('parses pull request subpages, queries, and fragments', () => {
			const result = parseGitHubIssueOrPullRequestUri(vscode.Uri.parse('https://github.com/microsoft/vscode/pull/123/files?diff=split#discussion_r1'));

			assert.deepStrictEqual(result, {
				kind: 'pullRequest',
				owner: 'microsoft',
				repo: 'vscode',
				number: 123,
				commentAnchor: 'discussion_r1',
			});
		});

		it('parses a GitHub issue URL', () => {
			const result = parseGitHubIssueOrPullRequestUri(vscode.Uri.parse('https://github.com/microsoft/vscode/issues/456#issuecomment-1'));

			assert.deepStrictEqual(result, {
				kind: 'issue',
				owner: 'microsoft',
				repo: 'vscode',
				number: 456,
				commentAnchor: 'issuecomment-1',
			});
		});

		it('parses a link to a review', () => {
			const result = parseGitHubIssueOrPullRequestUri(vscode.Uri.parse('https://github.com/microsoft/vscode/pull/123#pullrequestreview-789'));

			assert.strictEqual(result?.commentAnchor, 'pullrequestreview-789');
		});

		for (const fragment of ['', 'diff-0123abcd', 'issuecomment-', 'issuecomment-0', 'issuecomment-1abc', 'discussion_r1-2', 'r1', 'event-1']) {
			it(`does not parse #${fragment} as a link to a comment`, () => {
				const result = parseGitHubIssueOrPullRequestUri(vscode.Uri.parse(`https://github.com/microsoft/vscode/pull/123#${fragment}`));

				assert.deepStrictEqual(result, {
					kind: 'pullRequest',
					owner: 'microsoft',
					repo: 'vscode',
					number: 123,
				});
			});
		}

		it('supports HTTP and case-insensitive GitHub hosts', () => {
			const result = parseGitHubIssueOrPullRequestUri(vscode.Uri.parse('http://GitHub.com/owner/repo_name/pull/1'));

			assert.deepStrictEqual(result, {
				kind: 'pullRequest',
				owner: 'owner',
				repo: 'repo_name',
				number: 1,
			});
		});

		for (const url of [
			'https://example.com/microsoft/vscode/pull/123',
			'https://github.com:443/microsoft/vscode/pull/123',
			'https://github.com/microsoft/vscode/issue/123',
			'https://github.com/microsoft/vscode/pulls/123',
			'https://github.com/microsoft/vscode/pull/0',
			'https://github.com/microsoft/vscode/pull/not-a-number',
			'https://github.com/microsoft/vscode/pull/999999999999999999999',
			'https://github.com/microsoft/vscode/pull/123.diff',
			'https://github.com/microsoft/vscode/pull',
		]) {
			it(`does not parse ${url}`, () => {
				assert.strictEqual(parseGitHubIssueOrPullRequestUri(vscode.Uri.parse(url)), undefined);
			});
		}
	});

	describe('getGitHubIssueOrPullRequestUriOpenerPriority', () => {
		const pullRequestUri = vscode.Uri.parse('https://github.com/microsoft/vscode/pull/123');

		it('is preferred for supported URLs', () => {
			assert.strictEqual(
				getGitHubIssueOrPullRequestUriOpenerPriority(pullRequestUri, true),
				vscode.ExternalUriOpenerPriority.Preferred,
			);
		});

		it('is disabled when the external URI handler is disabled', () => {
			assert.strictEqual(
				getGitHubIssueOrPullRequestUriOpenerPriority(pullRequestUri, false),
				vscode.ExternalUriOpenerPriority.None,
			);
		});

		it('is disabled for unsupported URLs', () => {
			assert.strictEqual(
				getGitHubIssueOrPullRequestUriOpenerPriority(vscode.Uri.parse('https://github.com/microsoft/vscode'), true),
				vscode.ExternalUriOpenerPriority.None,
			);
		});
	});
});
