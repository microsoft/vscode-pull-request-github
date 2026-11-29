/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as vscode from 'vscode';
import { EXTENSION_ID } from '../../constants';
import { COMMIT_SHA_EXPRESSION, GHPRComment, GHPRCommentThread, replaceImages } from '../../github/prComment';
import { GitHubRepository } from '../../github/githubRepository';
import { AccountType } from '../../github/interface';
import { MockExtensionContext } from '../mocks/mockExtensionContext';

describe('commit SHA replacement', function () {
	it('should match 7-character commit SHAs', function () {
		const text = 'Fixed in commit 5cf56bc and also in abc1234';
		const matches = Array.from(text.matchAll(COMMIT_SHA_EXPRESSION));
		assert.strictEqual(matches.length, 2);
		assert.strictEqual(matches[0][1], '5cf56bc');
		assert.strictEqual(matches[1][1], 'abc1234');
	});

	it('should match 40-character commit SHAs', function () {
		const text = 'Fixed in commit 5cf56bc1234567890abcdef1234567890abcdef0';
		const matches = Array.from(text.matchAll(COMMIT_SHA_EXPRESSION));
		assert.strictEqual(matches.length, 1);
		assert.strictEqual(matches[0][0], '5cf56bc1234567890abcdef1234567890abcdef0');
	});

	it('should not match SHAs in URLs', function () {
		const text = 'https://github.com/owner/repo/commit/5cf56bc';
		const matches = Array.from(text.matchAll(COMMIT_SHA_EXPRESSION));
		assert.strictEqual(matches.length, 0);
	});

	it('should not match SHAs in code blocks', function () {
		const text = 'Fixed in commit 5cf56bc but not in `abc1234`';
		const matches = Array.from(text.matchAll(COMMIT_SHA_EXPRESSION));
		// The regex should only match the first SHA, not the one inside backticks
		assert.strictEqual(matches.length, 1);
		assert.strictEqual(matches[0][1], '5cf56bc');
	});

	it('should not match non-hex strings', function () {
		const text = 'Not a SHA: 1234xyz or ABCDEFG';
		const matches = Array.from(text.matchAll(COMMIT_SHA_EXPRESSION));
		assert.strictEqual(matches.length, 0);
	});

	it('should not match SHAs with alphanumeric prefix', function () {
		const text = 'prefix5cf56bc is not a SHA';
		const matches = Array.from(text.matchAll(COMMIT_SHA_EXPRESSION));
		assert.strictEqual(matches.length, 0);
	});

	it('should not match SHAs with alphanumeric suffix', function () {
		const text = '5cf56bcsuffix is not a SHA';
		const matches = Array.from(text.matchAll(COMMIT_SHA_EXPRESSION));
		assert.strictEqual(matches.length, 0);
	});
});

describe('replace images', function () {
	it('github.com', function () {
		const markdownBody = `Test image
![image](https://github.com/user-attachments/assets/714215c1-e994-4c69-be20-2276c558f7c3)
test again
![image](https://github.com/user-attachments/assets/3f2c170a-d0c3-4ac7-a9e5-ea13bf71a5bc)`;
		const htmlBody = `
<p dir="auto">Test image</p><p dir="auto"><a target="_blank" rel="noopener noreferrer" href="https://private-user-images.githubusercontent.com/38270282/445632993-714215c1-e994-4c69-be20-2276c558f7c3.png?jwt=TEST"><img src="https://private-user-images.githubusercontent.com/38270282/445632993-714215c1-e994-4c69-be20-2276c558f7c3.png?jwt=TEST" alt="image" style="max-width: 100%;"></a></p>
<p dir="auto">test again</p>
<p dir="auto"><a target="_blank" rel="noopener noreferrer" href="https://private-user-images.githubusercontent.com/38270282/445689518-3f2c170a-d0c3-4ac7-a9e5-ea13bf71a5bc.png?jwt=TEST"><img src="https://private-user-images.githubusercontent.com/38270282/445689518-3f2c170a-d0c3-4ac7-a9e5-ea13bf71a5bc.png?jwt=TEST" alt="image" style="max-width: 100%;"></a></p>`;
		const host = 'github.com';
		const replaced = replaceImages(markdownBody, htmlBody, host);
		const expected = `Test image
![image](https://private-user-images.githubusercontent.com/38270282/445632993-714215c1-e994-4c69-be20-2276c558f7c3.png?jwt=TEST)
test again
![image](https://private-user-images.githubusercontent.com/38270282/445689518-3f2c170a-d0c3-4ac7-a9e5-ea13bf71a5bc.png?jwt=TEST)`;
		assert.strictEqual(replaced, expected);
	});

	it('GHCE', function () {
		const markdownBody = `Test image
![image](https://test.ghe.com/user-attachments/assets/d81c6ab2-52a6-4ebf-b0c8-125492bd9662)`;
		const htmlBody = `
<p dir="auto">Test image</p>
<p dir="auto"><a target="_blank" rel="noopener noreferrer" href="https://test.ghe.com/github-production-user-asset-6210df/11296/2514616-d81c6ab2-52a6-4ebf-b0c8-125492bd9662.png?TEST"><img src="https://objects-origin.test.ghe.com/github-production-user-asset-6210df/11296/2514616-d81c6ab2-52a6-4ebf-b0c8-125492bd9662.png?TEST" alt="image" style="max-width: 100%;"></a></p>`;
		const host = 'test.ghe.com';
		const replaced = replaceImages(markdownBody, htmlBody, host);
		const expected = `Test image
![image](https://test.ghe.com/github-production-user-asset-6210df/11296/2514616-d81c6ab2-52a6-4ebf-b0c8-125492bd9662.png?TEST)`;

		assert.strictEqual(replaced, expected);
	});

	it('GHE', function () {
		const markdownBody = `Test
![image](https://alexr00-my-test-instance.ghe-test.com/my-user/my-repo/assets/6/c267d6ce-fbdd-41a0-b86d-760882bd0c82)
`;
		const htmlBody = ` <p dir="auto">Test<br>
<a target="_blank" rel="noopener noreferrer" href="https://media.alexr00-my-test-instance.ghe-test.com/user/6/files/c267d6ce-fbdd-41a0-b86d-760882bd0c82?TEST"><img src="https://media.alexr00-my-test-instance.ghe-test.com/user/6/files/c267d6ce-fbdd-41a0-b86d-760882bd0c82?TEST" alt="image" style="max-width: 100%;"></a></p>`;
		const host = 'alexr00-my-test-instance.ghe-test.com';
		const replaced = replaceImages(markdownBody, htmlBody, host);
		const expected = `Test
![image](https://media.alexr00-my-test-instance.ghe-test.com/user/6/files/c267d6ce-fbdd-41a0-b86d-760882bd0c82?TEST)
`;

		assert.strictEqual(replaced, expected);
	});
});

describe('permalink replacement', function () {
	it('expands each permalink when there are several on one line', async function () {
		const sha = '5cf56bc1234567890abcdef1234567890abcdef0';
		const first = `https://github.com/owner/repo/blob/${sha}/src/a.ts#L1`;
		const second = `https://github.com/owner/repo/blob/${sha}/src/b.ts#L2-L3`;
		const githubRepository = {
			remote: { host: 'github.com', owner: 'owner', repositoryName: 'repo' },
			rootUri: vscode.Uri.file('/nonexistent-permalink-root'),
			getLines: async (_sha: string, file: string) => `contents of ${file}`,
		} as unknown as GitHubRepository;
		const document = await vscode.workspace.openTextDocument({ content: '' });
		const thread = { uri: document.uri, comments: [] } as unknown as GHPRCommentThread;
		const context = new MockExtensionContext();
		// Load the emojis from the extension, not from the test folder, so a failed load isn't cached for later tests
		context.extensionUri = vscode.extensions.getExtension(EXTENSION_ID)!.extensionUri;
		const comment = new GHPRComment(context, {
			id: 1,
			graphNodeId: 'comment-1',
			body: '',
			createdAt: '',
			htmlUrl: '',
			url: 'https://github.com/owner/repo/pull/1#discussion_r1',
			diffHunk: '',
			user: { login: 'reviewer', id: '1', url: 'https://github.com/reviewer', accountType: AccountType.User },
		}, thread, [githubRepository]);

		const replaced: string = await (comment as any).replacePermalink(`Compare ${first} and ${second}`);

		const expanded = (file: string, permalink: string, lines: string) => `\n***\n[${file}](${permalink})\n\n${lines}\n\`\`\`\ncontents of ${file}\n\`\`\`\n***`;
		assert.strictEqual(replaced, `Compare ${expanded('src/a.ts', first, 'Line 1 in `5cf56bc`')} and ${expanded('src/b.ts', second, 'Lines 2 to 3 in `5cf56bc`')}`);
	});
});
