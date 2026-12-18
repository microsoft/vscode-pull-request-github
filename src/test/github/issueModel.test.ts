/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { SinonSandbox, SinonStub, createSandbox } from 'sinon';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { GitHubServerType } from '../../common/authentication';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { OctokitCommon } from '../../github/common';
import { CredentialStore } from '../../github/credentials';
import { GithubItemStateEnum } from '../../github/interface';
import { IssueModel } from '../../github/issueModel';
import { convertRESTPullRequestToRawPullRequest, convertRESTSubIssue } from '../../github/utils';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';

const telemetry = new MockTelemetry();
const protocol = new Protocol('https://github.com/github/test.git');
const remote = new GitHubRemote('test', 'github/test', protocol, GitHubServerType.GitHubDotCom);

const restSubIssueSameRepo = {
	id: 101,
	number: 7,
	title: 'open child',
	state: 'open',
	html_url: 'https://github.com/github/test/issues/7',
	repository_url: 'https://api.github.com/repos/github/test',
	assignees: [
		{
			login: 'alice',
			id: 1,
			node_id: 'MDQ6VXNlcjE=',
			avatar_url: 'https://avatars.githubusercontent.com/u/1',
			html_url: 'https://github.com/alice',
			type: 'User',
		},
	],
};

const restSubIssueOtherRepo = {
	id: 102,
	number: 9,
	title: 'closed child',
	state: 'closed',
	html_url: 'https://github.com/other/thing/issues/9',
	repository_url: 'https://api.github.com/repos/other/thing',
	assignees: null,
};

const PARENT_ROUTE = 'GET /repos/{owner}/{repo}/issues/{issue_number}/parent';

/** A resolved Octokit response, with the rate-limit headers that LoggingOctokit reads from every REST response. */
function okResponse<T>(data: T) {
	return { data, status: 200, headers: { 'x-ratelimit-limit': '5000', 'x-ratelimit-remaining': '4999' } };
}

describe('IssueModel sub-issues', function () {
	let sinon: SinonSandbox;
	let credentials: CredentialStore;
	let repo: MockGitHubRepository;
	let context: MockExtensionContext;
	let issue: IssueModel;

	beforeEach(function () {
		sinon = createSandbox();
		MockCommandRegistry.install(sinon);

		context = new MockExtensionContext();
		credentials = new CredentialStore(telemetry, context);
		repo = new MockGitHubRepository(remote, credentials, telemetry, sinon);
		issue = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1000).build(), repo));
	});

	afterEach(function () {
		repo.dispose();
		context.dispose();
		credentials.dispose();
		sinon.restore();
	});

	it('getSubIssues maps the REST response', async function () {
		repo.queryProvider.expectOctokitRequest(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 }],
			[restSubIssueSameRepo, restSubIssueOtherRepo],
		);

		const subIssues = await issue.getSubIssues();

		assert.strictEqual(subIssues.length, 2);
		assert.strictEqual(subIssues[0].number, 7);
		assert.strictEqual(subIssues[0].title, 'open child');
		assert.strictEqual(subIssues[0].state, GithubItemStateEnum.Open);
		assert.strictEqual(subIssues[0].url, 'https://github.com/github/test/issues/7');
		assert.strictEqual(subIssues[0].owner, 'github');
		assert.strictEqual(subIssues[0].repo, 'test');
		assert.deepStrictEqual(subIssues[0].assignees.map(a => a.login), ['alice']);

		assert.strictEqual(subIssues[1].number, 9);
		assert.strictEqual(subIssues[1].state, GithubItemStateEnum.Closed);
		assert.strictEqual(subIssues[1].url, 'https://github.com/other/thing/issues/9');
		assert.strictEqual(subIssues[1].owner, 'other');
		assert.strictEqual(subIssues[1].repo, 'thing');
		assert.deepStrictEqual(subIssues[1].assignees, []);
	});

	it('getSubIssues follows Link rel="next" and concatenates pages', async function () {
		const firstPage = Array.from({ length: 100 }, (_, i) => ({
			...restSubIssueSameRepo,
			id: 1000 + i,
			number: 1000 + i,
			html_url: `https://github.com/github/test/issues/${1000 + i}`,
		}));
		const link = '<https://api.github.com/repositories/1/issues/1000/sub_issues?per_page=100&page=2>; rel="next", <https://api.github.com/repositories/1/issues/1000/sub_issues?per_page=100&page=2>; rel="last"';
		repo.queryProvider.expectOctokitRequest(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 }],
			firstPage,
			200,
			{ link },
		);
		const secondPageArgs = { owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 2 };
		repo.queryProvider.expectOctokitRequest(
			['issues', 'listSubIssues'],
			[secondPageArgs],
			[restSubIssueOtherRepo],
		);

		const subIssues = await issue.getSubIssues();

		assert.strictEqual(subIssues.length, 101);
		assert.strictEqual(subIssues[0].number, 1000);
		assert.strictEqual(subIssues[99].number, 1099);
		assert.strictEqual(subIssues[100].number, 9);
		assert.strictEqual(subIssues[100].owner, 'other');
		assert.strictEqual(subIssues[100].repo, 'thing');

		const listStub = repo.queryProvider.octokit.issues.listSubIssues as unknown as SinonStub;
		assert.strictEqual(listStub.callCount, 2);
		assert.deepStrictEqual(listStub.secondCall.args[0], secondPageArgs);
	});

	it('getSubIssues returns [] when the endpoint is unavailable', async function () {
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);

		assert.deepStrictEqual(await issue.getSubIssues(), []);
		assert.strictEqual(repo.areSubIssuesUnsupported, false);
	});

	it('getParentIssue maps the REST response', async function () {
		repo.queryProvider.expectOctokitRequest(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			{ ...restSubIssueOtherRepo, number: 42 },
		);

		const parent = await issue.getParentIssue();

		assert.strictEqual(parent?.number, 42);
		assert.strictEqual(parent?.title, 'closed child');
		assert.strictEqual(parent?.state, GithubItemStateEnum.Closed);
		assert.strictEqual(parent?.url, 'https://github.com/other/thing/issues/9');
		assert.strictEqual(parent?.owner, 'other');
		assert.strictEqual(parent?.repo, 'thing');
		assert.deepStrictEqual(parent?.assignees, []);
	});

	it('getParentIssue returns undefined when the issue has no parent', async function () {
		repo.queryProvider.expectOctokitError(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			Object.assign(new Error('No parent issue found'), { status: 404 }),
		);

		assert.strictEqual(await issue.getParentIssue(), undefined);
	});

	it('getParentIssue caches the parent', async function () {
		repo.queryProvider.expectOctokitRequest(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			{ ...restSubIssueOtherRepo, number: 42 },
		);
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;

		const first = await issue.getParentIssue();
		const second = await issue.getParentIssue();

		assert.strictEqual(requestStub.callCount, 1);
		assert.strictEqual(second?.number, 42);
		assert.deepStrictEqual(second, first);
	});

	it('getParentIssue caches the absence of a parent', async function () {
		repo.queryProvider.expectOctokitError(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			Object.assign(new Error('No parent issue found'), { status: 404 }),
		);
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;

		assert.strictEqual(await issue.getParentIssue(), undefined);
		assert.strictEqual(await issue.getParentIssue(), undefined);

		assert.strictEqual(requestStub.callCount, 1);
	});

	it('getParentIssue shares an in-flight request', async function () {
		repo.queryProvider.expectOctokitRequest(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			{ ...restSubIssueOtherRepo, number: 42 },
		);
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;

		const [first, second] = await Promise.all([issue.getParentIssue(), issue.getParentIssue()]);

		assert.strictEqual(requestStub.callCount, 1);
		assert.strictEqual(first?.number, 42);
		assert.strictEqual(second?.number, 42);
	});

	it('getParentIssue requests again after the TTL', async function () {
		repo.queryProvider.expectOctokitRequest(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			{ ...restSubIssueOtherRepo, number: 42 },
		);
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;
		const clock = sinon.useFakeTimers({ now: Date.now(), toFake: ['Date'] });

		await issue.getParentIssue();
		clock.tick(5 * 60 * 1000 + 1);
		await issue.getParentIssue();

		assert.strictEqual(requestStub.callCount, 2);
		clock.restore();
	});

	it('clearParentIssueCache forces a new request', async function () {
		repo.queryProvider.expectOctokitRequest(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			{ ...restSubIssueOtherRepo, number: 42 },
		);
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;

		await issue.getParentIssue();
		issue.clearParentIssueCache();
		await issue.getParentIssue();

		assert.strictEqual(requestStub.callCount, 2);
	});

	it('clearParentIssueCache during an in-flight request starts a new request and drops the stale result', async function () {
		const args = { owner: 'github', repo: 'test', issue_number: 1000 };
		repo.queryProvider.expectOctokitRequest(['request'], [PARENT_ROUTE, args], { ...restSubIssueOtherRepo, number: 42 });
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;
		let resolveFirst!: (response: unknown) => void;
		let resolveSecond!: (response: unknown) => void;
		requestStub.withArgs(PARENT_ROUTE, args)
			.onFirstCall().returns(new Promise(r => resolveFirst = r))
			.onSecondCall().returns(new Promise(r => resolveSecond = r));

		const first = issue.getParentIssue();
		issue.clearParentIssueCache();
		const second = issue.getParentIssue();
		await new Promise<void>(r => setImmediate(r));
		assert.strictEqual(requestStub.callCount, 2);

		resolveSecond(okResponse({ ...restSubIssueOtherRepo, number: 42 }));
		assert.strictEqual((await second)?.number, 42);
		resolveFirst(okResponse({ ...restSubIssueOtherRepo, number: 41 }));
		assert.strictEqual((await first)?.number, 41);

		assert.strictEqual((await issue.getParentIssue())?.number, 42);
		assert.strictEqual(requestStub.callCount, 2);
	});

	it('clearParentIssueCache does not let an older in-flight request clear a newer one', async function () {
		const args = { owner: 'github', repo: 'test', issue_number: 1000 };
		repo.queryProvider.expectOctokitRequest(['request'], [PARENT_ROUTE, args], { ...restSubIssueOtherRepo, number: 42 });
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;
		let resolveFirst!: (response: unknown) => void;
		let resolveSecond!: (response: unknown) => void;
		requestStub.withArgs(PARENT_ROUTE, args)
			.onFirstCall().returns(new Promise(r => resolveFirst = r))
			.onSecondCall().returns(new Promise(r => resolveSecond = r));

		const first = issue.getParentIssue();
		issue.clearParentIssueCache();
		const second = issue.getParentIssue();
		await new Promise<void>(r => setImmediate(r));
		assert.strictEqual(requestStub.callCount, 2);

		resolveFirst(okResponse({ ...restSubIssueOtherRepo, number: 41 }));
		assert.strictEqual((await first)?.number, 41);

		const joined = issue.getParentIssue();
		await new Promise<void>(r => setImmediate(r));
		assert.strictEqual(requestStub.callCount, 2);

		resolveSecond(okResponse({ ...restSubIssueOtherRepo, number: 42 }));
		assert.strictEqual((await joined)?.number, 42);
		assert.strictEqual((await second)?.number, 42);
		assert.strictEqual(requestStub.callCount, 2);
	});

	it('getParentIssue does not cache other errors', async function () {
		repo.queryProvider.expectOctokitError(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			Object.assign(new Error('Server Error'), { status: 500 }),
		);
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;

		assert.strictEqual(await issue.getParentIssue(), undefined);
		assert.strictEqual(await issue.getParentIssue(), undefined);

		assert.strictEqual(requestStub.callCount, 2);
	});

	it('does not mark sub-issues unsupported after a single 404', async function () {
		sinon.stub(repo, 'areQueriesLimited').get(() => true);
		const otherIssue = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1001).build(), repo));
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);
		repo.queryProvider.expectOctokitRequest(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1001, per_page: 100, page: 1 }],
			[],
		);
		const listSubIssues = repo.queryProvider.octokit.issues.listSubIssues as unknown as SinonStub;

		assert.deepStrictEqual(await issue.getSubIssues(), []);
		assert.strictEqual(repo.areSubIssuesUnsupported, false);

		assert.deepStrictEqual(await otherIssue.getSubIssues(), []);
		assert.strictEqual(listSubIssues.callCount, 2);
	});

	it('does not mark sub-issues unsupported after repeated 404s for the same issue', async function () {
		sinon.stub(repo, 'areQueriesLimited').get(() => true);
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);

		await issue.getSubIssues();
		await issue.getSubIssues();

		assert.strictEqual(repo.areSubIssuesUnsupported, false);
	});

	it('stops requesting sub-issues and the parent once two issues lack them', async function () {
		sinon.stub(repo, 'areQueriesLimited').get(() => true);
		const otherIssue = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1001).build(), repo));
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1001, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);
		repo.queryProvider.expectOctokitRequest(
			['request'],
			[PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }],
			{ ...restSubIssueOtherRepo, number: 42 },
		);
		const listSubIssues = repo.queryProvider.octokit.issues.listSubIssues as unknown as SinonStub;
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;

		assert.deepStrictEqual(await issue.getSubIssues(), []);
		assert.strictEqual(repo.areSubIssuesUnsupported, false);
		assert.deepStrictEqual(await otherIssue.getSubIssues(), []);
		assert.strictEqual(repo.areSubIssuesUnsupported, true);

		assert.deepStrictEqual(await issue.getSubIssues(), []);
		assert.strictEqual(await issue.getParentIssue(), undefined);

		assert.strictEqual(listSubIssues.callCount, 2);
		assert.strictEqual(requestStub.callCount, 0);
	});

	it('a successful listing resets the sub-issue not-found count', async function () {
		sinon.stub(repo, 'areQueriesLimited').get(() => true);
		const otherIssue = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1001).build(), repo));
		const issueC = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1002).build(), repo));
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);
		repo.queryProvider.expectOctokitRequest(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1001, per_page: 100, page: 1 }],
			[],
		);
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1002, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);

		assert.deepStrictEqual(await issue.getSubIssues(), []);
		assert.deepStrictEqual(await otherIssue.getSubIssues(), []);
		assert.deepStrictEqual(await issueC.getSubIssues(), []);
		assert.strictEqual(repo.areSubIssuesUnsupported, false);
	});

	it('a listing that succeeds after the threshold re-enables sub-issues', async function () {
		sinon.stub(repo, 'areQueriesLimited').get(() => true);
		const argsA = { owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 };
		repo.queryProvider.expectOctokitRequest(['issues', 'listSubIssues'], [argsA], []);
		const listSubIssues = repo.queryProvider.octokit.issues.listSubIssues as unknown as SinonStub;
		let resolveListingA!: (response: unknown) => void;
		listSubIssues.withArgs(argsA).onFirstCall().returns(new Promise(r => resolveListingA = r));
		const notFound = Object.assign(new Error('Not Found'), { status: 404 });
		repo.queryProvider.expectOctokitError(['issues', 'listSubIssues'], [{ owner: 'github', repo: 'test', issue_number: 1001, per_page: 100, page: 1 }], notFound);
		repo.queryProvider.expectOctokitError(['issues', 'listSubIssues'], [{ owner: 'github', repo: 'test', issue_number: 1002, per_page: 100, page: 1 }], notFound);
		repo.queryProvider.expectOctokitRequest(['issues', 'listSubIssues'], [{ owner: 'github', repo: 'test', issue_number: 1003, per_page: 100, page: 1 }], []);
		repo.queryProvider.expectOctokitRequest(['request'], [PARENT_ROUTE, { owner: 'github', repo: 'test', issue_number: 1000 }], { ...restSubIssueOtherRepo, number: 42 });
		const requestStub = repo.queryProvider.octokit.request as unknown as SinonStub;
		const otherIssue = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1001).build(), repo));
		const issueC = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1002).build(), repo));
		const issueD = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1003).build(), repo));

		// Issue A starts its listing while the flag is still false, and that listing is in flight when the flag gets set.
		const listingA = issue.getSubIssues();
		await new Promise<void>(r => setImmediate(r));
		assert.strictEqual(listSubIssues.callCount, 1);

		assert.deepStrictEqual(await otherIssue.getSubIssues(), []);
		assert.deepStrictEqual(await issueC.getSubIssues(), []);
		assert.strictEqual(repo.areSubIssuesUnsupported, true);

		resolveListingA(okResponse([]));
		assert.deepStrictEqual(await listingA, []);
		assert.strictEqual(repo.areSubIssuesUnsupported, false);

		assert.deepStrictEqual(await issueD.getSubIssues(), []);
		assert.strictEqual(listSubIssues.callCount, 4);
		assert.strictEqual((await issue.getParentIssue())?.number, 42);
		assert.strictEqual(requestStub.callCount, 1);
	});

	it('keeps sub-issues enabled after a successful listing even if later issues 404', async function () {
		sinon.stub(repo, 'areQueriesLimited').get(() => true);
		const otherIssue = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1001).build(), repo));
		const issueC = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1002).build(), repo));
		const issueD = new IssueModel(telemetry, repo, remote, convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(1003).build(), repo));
		repo.queryProvider.expectOctokitRequest(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1000, per_page: 100, page: 1 }],
			[],
		);
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1001, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);
		repo.queryProvider.expectOctokitError(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1002, per_page: 100, page: 1 }],
			Object.assign(new Error('Not Found'), { status: 404 }),
		);
		repo.queryProvider.expectOctokitRequest(
			['issues', 'listSubIssues'],
			[{ owner: 'github', repo: 'test', issue_number: 1003, per_page: 100, page: 1 }],
			[restSubIssueOtherRepo],
		);
		const listSubIssues = repo.queryProvider.octokit.issues.listSubIssues as unknown as SinonStub;

		assert.deepStrictEqual(await issue.getSubIssues(), []);
		assert.deepStrictEqual(await otherIssue.getSubIssues(), []);
		assert.deepStrictEqual(await issueC.getSubIssues(), []);
		assert.strictEqual(repo.areSubIssuesUnsupported, false);

		const subIssues = await issueD.getSubIssues();
		assert.strictEqual(listSubIssues.callCount, 4);
		assert.strictEqual(subIssues.length, 1);
		assert.strictEqual(subIssues[0].number, 9);
		assert.strictEqual(subIssues[0].url, 'https://github.com/other/thing/issues/9');
		assert.strictEqual(repo.areSubIssuesUnsupported, false);
	});

	it('convertRESTSubIssue parses GHES repository_url', function () {
		const subIssue = convertRESTSubIssue({
			...restSubIssueSameRepo,
			repository_url: 'https://ghe.example.com/api/v3/repos/o/r',
		} as OctokitCommon.IssuesListSubIssuesResponseData[number], repo);

		assert.strictEqual(subIssue.owner, 'o');
		assert.strictEqual(subIssue.repo, 'r');
	});
});
