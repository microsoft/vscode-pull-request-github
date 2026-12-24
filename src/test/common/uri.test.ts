/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { AccountType, IAccount, ITeam, reviewerId } from '../../github/interface';
import { DataUri, fromOpenIssueWebviewUri, fromOpenOrCheckoutPullRequestWebviewUri } from '../../common/uri';
import Logger from '../../common/logger';
import { MockExtensionContext } from '../mocks/mockExtensionContext';

describe('uri', () => {
	describe('fromOpenOrCheckoutPullRequestWebviewUri', () => {
		it('should parse the new simplified format with uri parameter', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=https://github.com/microsoft/vscode-css-languageservice/pull/460');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result?.owner, 'microsoft');
			assert.strictEqual(result?.repo, 'vscode-css-languageservice');
			assert.strictEqual(result?.pullRequestNumber, 460);
		});

		it('should parse the new simplified format with http (not https)', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=http://github.com/owner/repo/pull/123');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result?.owner, 'owner');
			assert.strictEqual(result?.repo, 'repo');
			assert.strictEqual(result?.pullRequestNumber, 123);
		});

		it('should parse the old JSON format for backward compatibility', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?%7B%22owner%22%3A%22microsoft%22%2C%22repo%22%3A%22vscode-css-languageservice%22%2C%22pullRequestNumber%22%3A460%7D');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result?.owner, 'microsoft');
			assert.strictEqual(result?.repo, 'vscode-css-languageservice');
			assert.strictEqual(result?.pullRequestNumber, 460);
		});

		it('should work for open-pull-request-webview path', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-pull-request-webview?uri=https://github.com/test/example/pull/789');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result?.owner, 'test');
			assert.strictEqual(result?.repo, 'example');
			assert.strictEqual(result?.pullRequestNumber, 789);
		});

		it('should return undefined for invalid authority', () => {
			const uri = vscode.Uri.parse('vscode://invalid-authority/checkout-pull-request?uri=https://github.com/owner/repo/pull/1');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});

		it('should return undefined for invalid path', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/invalid-path?uri=https://github.com/owner/repo/pull/1');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});

		it('should return undefined for invalid GitHub URL format', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=https://example.com/owner/repo/pull/1');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});

		it('should return undefined for non-numeric pull request number', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=https://github.com/owner/repo/pull/abc');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});

		it('should handle repos with dots and dashes', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=https://github.com/my-org/my.awesome-repo/pull/42');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result?.owner, 'my-org');
			assert.strictEqual(result?.repo, 'my.awesome-repo');
			assert.strictEqual(result?.pullRequestNumber, 42);
		});

		it('should handle repos with underscores', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=https://github.com/owner/repo_name/pull/1');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result?.owner, 'owner');
			assert.strictEqual(result?.repo, 'repo_name');
			assert.strictEqual(result?.pullRequestNumber, 1);
		});

		it('should validate owner and repo names', () => {
			// Invalid owner (empty)
			const uri1 = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=https://github.com//repo/pull/1');
			const result1 = fromOpenOrCheckoutPullRequestWebviewUri(uri1);
			assert.strictEqual(result1, undefined);
		});

		it('should reject URLs with extra path segments after PR number', () => {
			// URL with /files suffix should be rejected
			const uri1 = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=https://github.com/owner/repo/pull/123/files');
			const result1 = fromOpenOrCheckoutPullRequestWebviewUri(uri1);
			assert.strictEqual(result1, undefined);

			// URL with /commits suffix should be rejected
			const uri2 = vscode.Uri.parse('vscode://github.vscode-pull-request-github/checkout-pull-request?uri=https://github.com/owner/repo/pull/456/commits');
			const result2 = fromOpenOrCheckoutPullRequestWebviewUri(uri2);
			assert.strictEqual(result2, undefined);
		});

		it('should work for open-pull-request-changes path', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-pull-request-changes?uri=https://github.com/test/example/pull/999');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result?.owner, 'test');
			assert.strictEqual(result?.repo, 'example');
			assert.strictEqual(result?.pullRequestNumber, 999);
		});

		it('should parse JSON format for open-pull-request-changes path', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-pull-request-changes?%7B%22owner%22%3A%22testowner%22%2C%22repo%22%3A%22testrepo%22%2C%22pullRequestNumber%22%3A123%7D');
			const result = fromOpenOrCheckoutPullRequestWebviewUri(uri);

			assert.strictEqual(result?.owner, 'testowner');
			assert.strictEqual(result?.repo, 'testrepo');
			assert.strictEqual(result?.pullRequestNumber, 123);
		});
	});

	describe('fromOpenIssueWebviewUri', () => {
		it('should parse the new simplified format with uri parameter', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-issue-webview?uri=https://github.com/microsoft/vscode-tools/issues/964');
			const result = fromOpenIssueWebviewUri(uri);

			assert.strictEqual(result?.owner, 'microsoft');
			assert.strictEqual(result?.repo, 'vscode-tools');
			assert.strictEqual(result?.issueNumber, 964);
		});

		it('should parse the new simplified format with http (not https)', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-issue-webview?uri=http://github.com/owner/repo/issues/123');
			const result = fromOpenIssueWebviewUri(uri);

			assert.strictEqual(result?.owner, 'owner');
			assert.strictEqual(result?.repo, 'repo');
			assert.strictEqual(result?.issueNumber, 123);
		});

		it('should parse the old JSON format for backward compatibility', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-issue-webview?%7B%22owner%22%3A%22microsoft%22%2C%22repo%22%3A%22vscode-tools%22%2C%22issueNumber%22%3A964%7D');
			const result = fromOpenIssueWebviewUri(uri);

			assert.strictEqual(result?.owner, 'microsoft');
			assert.strictEqual(result?.repo, 'vscode-tools');
			assert.strictEqual(result?.issueNumber, 964);
		});

		it('should return undefined for invalid authority', () => {
			const uri = vscode.Uri.parse('vscode://invalid-authority/open-issue-webview?uri=https://github.com/owner/repo/issues/1');
			const result = fromOpenIssueWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});

		it('should return undefined for invalid path', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/invalid-path?uri=https://github.com/owner/repo/issues/1');
			const result = fromOpenIssueWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});

		it('should return undefined for non-github host', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-issue-webview?uri=https://example.com/owner/repo/issues/1');
			const result = fromOpenIssueWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});

		it('should return undefined for non-numeric issue number', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-issue-webview?uri=https://github.com/owner/repo/issues/abc');
			const result = fromOpenIssueWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});

		it('should reject URLs with extra path segments after issue number', () => {
			const uri = vscode.Uri.parse('vscode://github.vscode-pull-request-github/open-issue-webview?uri=https://github.com/owner/repo/issues/123/something');
			const result = fromOpenIssueWebviewUri(uri);

			assert.strictEqual(result, undefined);
		});
	});
});

/*---------------------------------------------------------------------------------------------
 *  Tests for DataUri.avatarCirclesAsImageDataUris
 *--------------------------------------------------------------------------------------------*/

class FakeFileSystem implements vscode.FileSystem {
	private files = new Map<string, Buffer>();
	private mtimes = new Map<string, number>();

	async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
		const key = uri.toString();
		if (!this.files.has(key)) {
			const error = new Error('File not found');
			(error as any).code = 'ENOENT';
			throw error;
		}
		return {
			type: vscode.FileType.File,
			ctime: this.mtimes.get(key)!,
			mtime: this.mtimes.get(key)!,
			size: this.files.get(key)!.byteLength,
		};
	}

	async readDirectory(): Promise<[string, vscode.FileType][]> {
		return [];
	}

	async createDirectory(): Promise<void> {
		return;
	}

	async readFile(uri: vscode.Uri): Promise<Uint8Array> {
		const key = uri.toString();
		if (!this.files.has(key)) {
			const error = new Error('File not found');
			(error as any).code = 'ENOENT';
			throw error;
		}
		return this.files.get(key)!;
	}

	async writeFile(uri: vscode.Uri, content: Uint8Array): Promise<void> {
		const key = uri.toString();
		this.files.set(key, Buffer.from(content));
		this.mtimes.set(key, Date.now());
	}

	async delete(uri: vscode.Uri): Promise<void> {
		this.files.delete(uri.toString());
	}

	async rename(): Promise<void> {
		return;
	}

	async copy(): Promise<void> {
		return;
	}

	isWritableFileSystem(): boolean | undefined {
		return true;
	}

	setFile(uri: vscode.Uri, contents: Buffer, mtime: number): void {
		this.files.set(uri.toString(), contents);
		this.mtimes.set(uri.toString(), mtime);
	}

	getContent(uri: vscode.Uri): Buffer | undefined {
		return this.files.get(uri.toString());
	}
}

function cacheFileUri(context: vscode.ExtensionContext, user: IAccount | ITeam): vscode.Uri {
	const baseId = reviewerId(user);
	let urlHash = 0;
	if (user.avatarUrl) {
		urlHash = user.avatarUrl.split('').reduce((a: number, b: string): number => {
			a = ((a << 5) - a) + b.charCodeAt(0);
			return a & a;
		}, 0);
	}
	const fileName = user.avatarUrl ? `${baseId}_${Math.abs(urlHash)}.jpg` : `${baseId}.jpg`;
	return vscode.Uri.joinPath(vscode.Uri.joinPath(context.globalStorageUri, 'userIcons'), fileName);
}

// Extract the embedded image bytes from the returned data URI
function extractImageBytesFromDataUri(dataUri: vscode.Uri): Buffer {
	const uriString = dataUri.toString(true);
	// Format: data:image/svg+xml;size:N;base64,<base64_encoded_svg>
	const base64Start = uriString.indexOf('base64,');
	if (base64Start === -1) {
		throw new Error('Invalid data URI format');
	}
	const svgBase64 = uriString.substring(base64Start + 7);
	const svg = Buffer.from(svgBase64, 'base64').toString('utf8');
	// Extract the inner image data URI from the SVG
	// Format: <image href="data:image/jpeg;size:N;base64,<base64_bytes>"/>
	const match = svg.match(/href="data:image\/[^;]+;size:\d+;base64,([^"]+)"/);
	if (!match) {
		throw new Error('Could not extract image data URI from SVG');
	}
	const innerBase64 = match[1];
	return Buffer.from(innerBase64, 'base64');
}

describe('DataUri.avatarCirclesAsImageDataUris', () => {
	let sinonSandbox: SinonSandbox;
	let context: MockExtensionContext;
	let fakeFs: FakeFileSystem;
	let loggerErrorStub: SinonStub | undefined;

	const width = 28;
	const height = 28;
	const user: IAccount = {
		login: 'octocat',
		id: '1',
		avatarUrl: 'https://avatars.githubusercontent.com/u/1?v=1',
		url: 'https://github.com/octocat',
		accountType: AccountType.User,
	};

	beforeEach(function () {
		sinonSandbox = createSandbox();
		context = new MockExtensionContext();
		fakeFs = new FakeFileSystem();
		sinonSandbox.stub(vscode.workspace, 'fs').value(fakeFs as vscode.FileSystem);
		loggerErrorStub = sinonSandbox.stub(Logger, 'error');
	});

	afterEach(function () {
		context.dispose();
		sinonSandbox.restore();
	});

	// Mock fetcher that throws an error
	function createFetcherError(): typeof fetch {
		return async () => {
			throw new Error('network error');
		};
	}

	// Mock fetcher that counts calls
	let fetcherCallCount = 0;
	function createCountingFetcher(responseBody: Buffer): typeof fetch {
		return async () => {
			fetcherCallCount++;
			return {
				ok: true,
				status: 200,
				statusText: 'OK',
				headers: {
					get: (name: string) => name.toLowerCase() === 'content-type' ? 'image/jpeg' : null,
				},
				arrayBuffer: async () => responseBody.buffer.slice(responseBody.byteOffset, responseBody.byteOffset + responseBody.byteLength),
			} as any;
		};
	}

	it('returns the cached avatar without fetching when the cache is fresh', async function () {
		const cached = Buffer.from('cached-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now());
		fetcherCallCount = 0;
		const fetcher = createCountingFetcher(Buffer.from('should-not-be-called'));
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		assert.deepStrictEqual(imageBytes, cached);
		assert.strictEqual(fetcherCallCount, 0);
	});

	it('attempts a refresh when the cached avatar is stale', async function () {
		const cached = Buffer.from('cached-avatar-bytes');
		const updated = Buffer.from('updated-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);
		fetcherCallCount = 0;
		const fetcher = createCountingFetcher(updated);
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		assert.deepStrictEqual(imageBytes, updated);
		assert.strictEqual(fetcherCallCount, 1);
	});

	it('returns the new image and updates the cache after a successful refresh', async function () {
		const cached = Buffer.from('cached-avatar-bytes');
		const updated = Buffer.from('updated-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);
		fetcherCallCount = 0;
		const fetcher = createCountingFetcher(updated);
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		assert.deepStrictEqual(imageBytes, updated);
		assert.strictEqual(fetcherCallCount, 1);
		// Verify cache was updated
		const cachedContent = fakeFs.getContent(file);
		assert.ok(cachedContent);
		assert.deepStrictEqual(cachedContent, updated);
	});

	it('returns the previously cached avatar when a refresh fails after retries', async function () {
		const cached = Buffer.from('cached-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);
		let callCount = 0;
		const fetcher = async () => {
			callCount++;
			throw new Error('network error');
		};
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		assert.deepStrictEqual(imageBytes, cached);
		assert.strictEqual(callCount, 2);
		// Verify old cache remains unchanged
		const cachedContent = fakeFs.getContent(file);
		assert.ok(cachedContent);
		assert.deepStrictEqual(cachedContent, cached);
		assert.ok(loggerErrorStub!.calledOnce);
	});

	it('fetches and caches when there is no cached avatar', async function () {
		const updated = Buffer.from('updated-avatar-bytes');
		fetcherCallCount = 0;
		const fetcher = createCountingFetcher(updated);
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		assert.deepStrictEqual(imageBytes, updated);
		const file = cacheFileUri(context, user);
		const cachedContent = fakeFs.getContent(file);
		assert.ok(cachedContent);
		assert.deepStrictEqual(cachedContent, updated);
		assert.strictEqual(fetcherCallCount, 1);
	});

	it('returns a generic icon when there is no cached avatar and fetching fails', async function () {
		let callCount = 0;
		const fetcher = async () => {
			callCount++;
			throw new Error('network error');
		};
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		assert.strictEqual(callCount, 2);
		assert.ok(loggerErrorStub!.calledOnce);
		// Verify it's a generic icon SVG data URI containing the person icon content
		const uriString = result[0]!.toString(true);
		assert.ok(uriString.startsWith('data:image/svg+xml'));
		// Decode the outer data URI and verify it contains the generic icon SVG
		const base64Start = uriString.indexOf('base64,');
		assert.ok(base64Start !== -1);
		const svgBase64 = uriString.substring(base64Start + 7);
		const svg = Buffer.from(svgBase64, 'base64').toString('utf8');
		assert.ok(svg.includes('currentColor'));
		assert.ok(svg.includes('viewBox="0 0 16 16"'));
	});

	it('returns the cached avatar without fetching when localOnly is true even if stale', async function () {
		const cached = Buffer.from('cached-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);
		fetcherCallCount = 0;
		const fetcher = createCountingFetcher(Buffer.from('should-not-be-called'));
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, true, fetcher);
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		assert.deepStrictEqual(imageBytes, cached);
		assert.strictEqual(fetcherCallCount, 0);
	});

	it('returns undefined for the user when localOnly is true and no cached avatar exists', async function () {
		fetcherCallCount = 0;
		const fetcher = createCountingFetcher(Buffer.from('should-not-be-called'));
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, true, fetcher);
		assert.strictEqual(result[0], undefined);
		assert.strictEqual(fetcherCallCount, 0);
	});

	it('preserves the old cached avatar when a refresh returns an empty body', async function () {
		const cached = Buffer.from('cached-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);
		let callCount = 0;
		const fetcher = async () => {
			callCount++;
			return {
				ok: true,
				status: 200,
				statusText: 'OK',
				headers: {
					get: (name: string) => name.toLowerCase() === 'content-type' ? 'image/jpeg' : null,
				},
				arrayBuffer: async () => new ArrayBuffer(0),
			} as any;
		};
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		assert.deepStrictEqual(imageBytes, cached);
		assert.strictEqual(callCount, 2);
		// Verify old cache remains unchanged
		const cachedContent = fakeFs.getContent(file);
		assert.ok(cachedContent);
		assert.deepStrictEqual(cachedContent, cached);
		assert.ok(loggerErrorStub!.calledOnce);
	});

	it('returns a generic icon when a refresh returns an empty body with no cached avatar', async function () {
		let callCount = 0;
		const fetcher = async () => {
			callCount++;
			return {
				ok: true,
				status: 200,
				statusText: 'OK',
				headers: {
					get: (name: string) => name.toLowerCase() === 'content-type' ? 'image/jpeg' : null,
				},
				arrayBuffer: async () => new ArrayBuffer(0),
			} as any;
		};
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		assert.strictEqual(callCount, 2);
		assert.ok(loggerErrorStub!.calledOnce);
		// Verify no cache file was written (empty body should not be cached)
		const file = cacheFileUri(context, user);
		const cachedContent = fakeFs.getContent(file);
		assert.strictEqual(cachedContent, undefined);
	});

	it('deduplicates concurrent stale-avatar refreshes for the same user', async function () {
		const cached = Buffer.from('cached-avatar-bytes');
		const updated = Buffer.from('updated-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);
		let fetchCallCount = 0;
		const fetcher = async () => {
			fetchCallCount++;
			// Simulate some delay to ensure both calls overlap
			await new Promise(resolve => setTimeout(resolve, 10));
			return {
				ok: true,
				status: 200,
				statusText: 'OK',
				headers: {
					get: (name: string) => name.toLowerCase() === 'content-type' ? 'image/jpeg' : null,
				},
				arrayBuffer: async () => updated.buffer.slice(updated.byteOffset, updated.byteOffset + updated.byteLength),
			} as any;
		};
		const [result1, result2] = await Promise.all([
			DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher),
			DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher),
		]);
		assert.ok(result1[0]);
		assert.ok(result2[0]);
		const imageBytes1 = extractImageBytesFromDataUri(result1[0]);
		const imageBytes2 = extractImageBytesFromDataUri(result2[0]);
		assert.deepStrictEqual(imageBytes1, updated);
		assert.deepStrictEqual(imageBytes2, updated);
		assert.strictEqual(fetchCallCount, 1);
	});

	it('allows a retry after a failed in-flight refresh', async function () {
		const cached = Buffer.from('cached-avatar-bytes');
		const updated = Buffer.from('updated-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);

		// First call fails
		let firstCallCount = 0;
		const failingFetcher = async () => {
			firstCallCount++;
			throw new Error('network error');
		};
		const result1 = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, failingFetcher);
		assert.ok(result1[0]);
		const imageBytes1 = extractImageBytesFromDataUri(result1[0]);
		assert.deepStrictEqual(imageBytes1, cached);
		assert.strictEqual(firstCallCount, 2);
		assert.ok(loggerErrorStub!.calledOnce);

		// Second call should succeed (not permanently blocked by the failed refresh)
		loggerErrorStub!.resetHistory();
		fetcherCallCount = 0;
		const successFetcher = createCountingFetcher(updated);
		const result2 = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, successFetcher);
		assert.ok(result2[0]);
		const imageBytes2 = extractImageBytesFromDataUri(result2[0]);
		assert.deepStrictEqual(imageBytes2, updated);
		assert.ok(fetcherCallCount > 0);
	});

	it('uses the latest cached bytes when the cache is refreshed concurrently', async function () {
		const oldBytes = Buffer.from('old-avatar-bytes');
		const newBytes = Buffer.from('new-avatar-bytes');
		const file = cacheFileUri(context, user);
		// Start with an old (stale) cached avatar
		fakeFs.setFile(file, oldBytes, Date.now() - 25 * 60 * 60 * 1000);

		// Simulate another operation that updates the cache before our read
		// by updating the file and mtime between staleness check and read.
		const originalStat = fakeFs.stat.bind(fakeFs);
		let statCalled = false;
		fakeFs.stat = async (uri: vscode.Uri) => {
			if (!statCalled) {
				statCalled = true;
				// Update the cache BEFORE calling originalStat so it returns fresh stat
				fakeFs.setFile(file, newBytes, Date.now());
			}
			const result = await originalStat(uri);
			return result;
		};

		fetcherCallCount = 0;
		const fetcher = createCountingFetcher(Buffer.from('should-not-be-called'));
		const result = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		// Should use the new bytes, not the old bytes
		assert.deepStrictEqual(imageBytes, newBytes);
		// No network request should be made since cache is now fresh
		assert.strictEqual(fetcherCallCount, 0);
	});

	function useAsyncFakeTimers() {
		return sinonSandbox.useFakeTimers() as ReturnType<SinonSandbox['useFakeTimers']> & {
			tickAsync(ms: number): Promise<number>;
		};
	}

	function createAbortableHangingFetcher(onAbort?: (signal: AbortSignal | undefined) => void, onCall?: () => void) {
		let resolveStarted!: () => void;
		const started = new Promise<void>(resolve => {
			resolveStarted = resolve;
		});
		const fetcher = async (_url: string, options?: { signal?: AbortSignal }) => {
			onCall?.();
			return new Promise<Response>((_resolve, reject) => {
				options?.signal?.addEventListener('abort', () => {
					onAbort?.(options?.signal);
					const err = new Error('The operation was aborted.') as Error & { name?: string };
					err.name = 'AbortError';
					reject(err);
				});
				resolveStarted();
			});
		};
		return { fetcher, started };
	}

	it('returns old cached bytes when a stale avatar refresh times out', async function () {
		const clock = useAsyncFakeTimers();
		const cached = Buffer.from('cached-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);

		let abortSignal: AbortSignal | undefined;
		let aborted = false;
		const { fetcher, started } = createAbortableHangingFetcher((signal) => {
			aborted = true;
			abortSignal = signal;
		});

		const promise = DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		await started;
		await clock.tickAsync(10_000);
		const result = await promise;
		assert.ok(result[0]);
		const imageBytes = extractImageBytesFromDataUri(result[0]);
		assert.deepStrictEqual(imageBytes, cached);
		assert.ok(aborted, 'AbortSignal should have been aborted');
		assert.ok(abortSignal?.aborted, 'AbortController should be aborted');
	});

	it('completes a mixed batch when one stale avatar refresh times out', async function () {
		const clock = useAsyncFakeTimers();
		const fresh = Buffer.from('fresh-avatar-bytes');
		const cached = Buffer.from('cached-avatar-bytes');
		const freshUser: IAccount = {
			login: 'fresh-user',
			id: '2',
			avatarUrl: 'https://avatars.githubusercontent.com/u/2?v=1',
			url: 'https://github.com/fresh-user',
			accountType: AccountType.User,
		};
		const freshFile = cacheFileUri(context, freshUser);
		fakeFs.setFile(freshFile, fresh, Date.now());

		const staleFile = cacheFileUri(context, user);
		fakeFs.setFile(staleFile, cached, Date.now() - 25 * 60 * 60 * 1000);

		let aborted = false;
		const { fetcher, started } = createAbortableHangingFetcher(() => {
			aborted = true;
		});

		const promise = DataUri.avatarCirclesAsImageDataUris(context, [user, freshUser], width, height, false, fetcher);
		await started;
		await clock.tickAsync(10_000);
		const results = await promise;
		assert.ok(results[0]);
		assert.ok(results[1]);
		const freshBytes = extractImageBytesFromDataUri(results[1]!);
		assert.deepStrictEqual(freshBytes, fresh);
		const cachedBytes = extractImageBytesFromDataUri(results[0]!);
		assert.deepStrictEqual(cachedBytes, cached);
		assert.ok(aborted, 'AbortSignal should have been aborted');
	});

	it('shares one fetch for concurrent stale avatar timeouts', async function () {
		const clock = useAsyncFakeTimers();
		const cached = Buffer.from('cached-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);

		let fetchCallCount = 0;
		let aborted = false;
		const { fetcher, started } = createAbortableHangingFetcher(
			() => { aborted = true; },
			() => { fetchCallCount++; },
		);

		const p1 = DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		const p2 = DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		await started;
		await clock.tickAsync(10_000);
		const [result1, result2] = await Promise.all([p1, p2]);
		assert.ok(result1[0]);
		assert.ok(result2[0]);
		assert.deepStrictEqual(extractImageBytesFromDataUri(result1[0]), cached);
		assert.deepStrictEqual(extractImageBytesFromDataUri(result2[0]), cached);
		assert.strictEqual(fetchCallCount, 1, 'Concurrent calls should share one fetch');
		assert.ok(aborted, 'AbortSignal should have been aborted');
	});

	it('allows a subsequent refresh after a timed-out refresh', async function () {
		const clock = useAsyncFakeTimers();
		const cached = Buffer.from('cached-avatar-bytes');
		const updated = Buffer.from('updated-avatar-bytes');
		const file = cacheFileUri(context, user);
		fakeFs.setFile(file, cached, Date.now() - 25 * 60 * 60 * 1000);

		// First call: fetcher hangs until abort
		let aborted = false;
		const { fetcher: slowFetcher, started } = createAbortableHangingFetcher(() => {
			aborted = true;
		});

		const p1 = DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, slowFetcher);
		await started;
		await clock.tickAsync(10_000);
		const result1 = await p1;
		assert.ok(result1[0]);
		assert.deepStrictEqual(extractImageBytesFromDataUri(result1[0]), cached);
		assert.ok(aborted);

		// Second call: fetcher succeeds quickly
		let fetchCallCount = 0;
		const successFetcher = async () => {
			fetchCallCount++;
			return {
				ok: true,
				status: 200,
				statusText: 'OK',
				headers: {
					get: (name: string) => name.toLowerCase() === 'content-type' ? 'image/jpeg' : null,
				},
				arrayBuffer: async () => updated.buffer.slice(updated.byteOffset, updated.byteOffset + updated.byteLength),
			} as any;
		};

		const result2 = await DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, successFetcher);
		assert.ok(result2[0]);
		assert.deepStrictEqual(extractImageBytesFromDataUri(result2[0]), updated);
		assert.strictEqual(fetchCallCount, 1);
	});

	it('returns generic icon when a stale refresh with no cached avatar times out', async function () {
		const clock = useAsyncFakeTimers();
		// No cached avatar exists
		const file = cacheFileUri(context, user);
		assert.strictEqual(fakeFs.getContent(file), undefined);

		let aborted = false;
		const { fetcher, started } = createAbortableHangingFetcher(() => {
			aborted = true;
		});

		const promise = DataUri.avatarCirclesAsImageDataUris(context, [user], width, height, false, fetcher);
		await started;
		await clock.tickAsync(10_000);
		const result = await promise;
		assert.ok(result[0]);
		// Verify generic icon SVG was returned
		const uriString = result[0]!.toString(true);
		assert.ok(uriString.startsWith('data:image/svg+xml'));
		const base64Start = uriString.indexOf('base64,');
		assert.ok(base64Start !== -1);
		const svg = Buffer.from(uriString.substring(base64Start + 7), 'base64').toString('utf8');
		assert.ok(svg.includes('currentColor'));
		assert.ok(svg.includes('viewBox="0 0 16 16"'));
		// Verify the request was aborted
		assert.ok(aborted, 'AbortSignal should have been aborted');
		// Verify no empty cache entry was written
		assert.strictEqual(fakeFs.getContent(file), undefined);
	});
});
