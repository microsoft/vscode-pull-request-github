/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as assert from 'assert';
import { DocumentNode, gql, NetworkStatus } from 'apollo-boost';
import { Response } from 'cross-fetch';
import { print } from 'graphql';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { GitHubManager } from '../../authentication/githubServer';
import * as enterpriseConfiguration from '../../authentication/configuration';
import { AuthenticationError, AuthProvider, GitHubServerType } from '../../common/authentication';
import Logger from '../../common/logger';
import { GitHubRemote, parseRemote } from '../../common/remote';
import { isObject } from '../../common/utils';
import { GithubRemoteSourceProvider } from '../../gitExtensionIntegration';
import { CredentialStore, CredentialStoreSessionsChangeEvent, GitHub } from '../../github/credentials';
import { GitHubRepository } from '../../github/githubRepository';
import { IssueModel } from '../../github/issueModel';
import { LoggingApolloClient, LoggingOctokit } from '../../github/loggingOctokit';
import { RepositoriesManager } from '../../github/repositoriesManager';
import * as utils from '../../github/utils';
import { PullRequestBuilder as GraphQLPullRequestBuilder } from '../builders/graphql/pullRequestBuilder';
import { RepositoryBuilder } from '../builders/rest/repoBuilder';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockTelemetry } from '../mocks/mockTelemetry';

const scopes = ['read:user', 'user:email', 'repo', 'workflow'];
const additionalScopes = [...scopes, 'project', 'read:org'];
const hostA = 'https://host-a.example';
const hostB = 'https://host-b.example';
const httpLink: typeof import('apollo-link-http') = require('apollo-link-http');
const viewerQuery = gql`query { viewer { login } }`;

function session(issuer?: string, overrides: Partial<vscode.AuthenticationSession> = {}): vscode.AuthenticationSession {
	return {
		id: 'session',
		account: { id: 'account', label: 'account' },
		accessToken: 'test-token',
		scopes,
		authorizationServer: issuer ? vscode.Uri.parse(issuer) : undefined,
		...overrides,
	};
}

describe('authIssuers', function () {
	let sinon: SinonSandbox;
	let context: MockExtensionContext;
	let store: CredentialStore;
	let selected: Map<string, vscode.AuthenticationSession>;
	let getSession: SinonStub;
	let apiCall: SinonStub;
	let graphqlFetch: SinonStub;
	let configuration: SinonStub;
	let showError: SinonStub;
	let changes: CredentialStoreSessionsChangeEvent[];
	let sessionEvents: vscode.EventEmitter<vscode.AuthenticationSessionsChangeEvent>;

	function enterpriseHub(): GitHub {
		const hub = store.getHub(AuthProvider.githubEnterprise);
		assert.ok(hub);
		return hub;
	}

	async function refreshSession(value?: vscode.AuthenticationSession, provider: AuthProvider = AuthProvider.githubEnterprise): Promise<void> {
		if (value) {
			selected.set(provider, value);
		} else {
			selected.delete(provider);
		}
		sessionEvents.fire({ provider: { id: provider, label: 'GitHub' } });
		await new Promise<void>(resolve => setImmediate(resolve));
	}

	beforeEach(function () {
		sinon = createSandbox();
		selected = new Map();
		changes = [];
		sinon.stub(process, 'env').value({ ...process.env, GITHUB_OAUTH_TOKEN: undefined, GITHUB_TEST_SERVER: undefined });
		const settings: vscode.WorkspaceConfiguration = {
			get: sinon.stub().callsFake((key: string, defaultValue?: unknown) => key === 'uri' ? hostA : defaultValue),
			has: sinon.stub().returns(true),
			inspect: sinon.stub().returns(undefined),
			update: sinon.stub().rejects(new Error('Tests must not write settings')),
		};
		configuration = sinon.stub(vscode.workspace, 'getConfiguration').returns(settings);
		getSession = sinon.stub(vscode.authentication, 'getSession').callsFake(async (provider, requestedScopes, options = {}) => {
			assert.ok(Array.isArray(requestedScopes), 'Expected a GitHub scopes request');
			const candidate = selected.get(provider);
			if (!candidate || !requestedScopes.every(scope => candidate.scopes.includes(scope))
				|| (options.account && options.account.id !== candidate.account.id)
				|| (options.authorizationServer && options.authorizationServer.toString() !== candidate.authorizationServer?.toString())) {
				return undefined;
			}
			return candidate;
		});
		sessionEvents = new vscode.EventEmitter<vscode.AuthenticationSessionsChangeEvent>();
		sinon.stub(vscode.authentication, 'onDidChangeSessions').value(sessionEvents.event);
		showError = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
		apiCall = sinon.stub(LoggingOctokit.prototype, 'call').resolves({
			data: { login: 'octocat', node_id: 'user', html_url: `${hostB}/octocat`, avatar_url: '', type: 'User' },
		});
		graphqlFetch = sinon.stub().callsFake(async () => new Response(JSON.stringify({ data: { viewer: { login: 'octocat' } } }), {
			status: 200, headers: { 'content-type': 'application/json' },
		}));
		const createHttpLink = httpLink.createHttpLink;
		sinon.stub(httpLink, 'createHttpLink').callsFake(options => createHttpLink({ ...options, fetch: graphqlFetch }));
		context = new MockExtensionContext();
		store = new CredentialStore(new MockTelemetry(), context);
		context.subscriptions.push(sessionEvents, store, store.onDidChangeSessions(e => changes.push(e)));
	});

	afterEach(function () {
		context.dispose();
		sinon.restore();
	});

	for (const deployment of [
		{ host: hostB, rest: `${hostB}/api/v3`, graphql: `${hostB}/api/graphql` },
		{ host: `${hostB}:8443/deployment`, rest: `${hostB}:8443/deployment/api/v3`, graphql: `${hostB}:8443/deployment/api/graphql` },
		{ host: 'https://tenant.ghe.com:8443/deployment', rest: 'https://api.tenant.ghe.com:8443/deployment', graphql: 'https://api.tenant.ghe.com:8443/deployment/graphql' },
	]) {
		it(`routes the session token to ${deployment.host} while host A remains configured`, async function () {
			const selectedSession = session(`${deployment.host}/login/oauth`);
			selected.set(AuthProvider.githubEnterprise, selectedSession);
			await store.create({ silent: true });
			const hub = enterpriseHub();

			assert.strictEqual(hub.session, selectedSession);
			assert.strictEqual(hub.serverUri.toString(), vscode.Uri.parse(deployment.host).toString());
			assert.strictEqual(hub.octokit.api.request.endpoint('GET /user').url, `${deployment.rest}/user`);
			assert.deepStrictEqual(await hub.octokit.api.auth(), { type: 'token', token: selectedSession.accessToken, tokenType: 'oauth' });
			await hub.graphql.query({ query: viewerQuery });
			assert.strictEqual(graphqlFetch.firstCall.args[0], deployment.graphql);
			assert.strictEqual(graphqlFetch.firstCall.args[1].headers.authorization, `Bearer ${selectedSession.accessToken}`);
			assert.strictEqual(configuration.calledWith('github-enterprise'), false);
			assert.strictEqual(showError.called, false);
		});
	}

	for (const issuer of [undefined, 'https://github.com/login/oauth']) {
		it(`preserves public routing ${issuer ? 'with' : 'without'} issuer metadata`, async function () {
			selected.set(AuthProvider.github, session(issuer));
			await store.create({ silent: true });
			const hub = store.getHub(AuthProvider.github);
			assert.ok(hub);
			assert.strictEqual(hub.octokit.api.request.endpoint('GET /user').url, 'https://api.github.com/user');
			await hub.graphql.query({ query: viewerQuery });
			assert.strictEqual(graphqlFetch.firstCall.args[0], 'https://api.github.com/graphql');
			assert.strictEqual(store.isAuthenticated(AuthProvider.githubEnterprise), false);
			assert.strictEqual(showError.called, false);
		});
	}

	describe('Enterprise server version warning', function () {
		for (const [version, unsupported] of [
			['3.9.9', true],
			['3.14.9', true],
			['enterprise-server@3.14.1', true],
			['3.15.0', false],
			['enterprise-server@3.20.2', false],
			['4.0.0', false],
			['unknown', false],
			[undefined, false],
		] as const) {
			it(`${unsupported ? 'warns' : 'does not warn'} for ${version ?? 'a missing version header'}`, async function () {
				const warning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
				apiCall.resolves({
					data: { login: 'octocat', node_id: 'user', html_url: `${hostB}/octocat`, avatar_url: '', type: 'User' },
					headers: version ? { 'x-github-enterprise-version': version } : {},
				});
				selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));

				await store.create({ silent: true });
				await store.getCurrentUser(AuthProvider.githubEnterprise);

				assert.strictEqual(warning.callCount, unsupported ? 1 : 0);
				if (unsupported) {
					assert.match(warning.firstCall.args[0], /GitHub Enterprise Server .*host-b\.example.*3\.15 or later/);
				}
			});
		}

		it('warns once per Enterprise server, including after an account refresh', async function () {
			const warning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			apiCall.resolves({
				data: { login: 'octocat', node_id: 'user', html_url: `${hostB}/octocat`, avatar_url: '', type: 'User' },
				headers: { 'x-github-enterprise-version': '3.14.0' },
			});
			selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));
			await store.create({ silent: true });
			await store.getCurrentUser(AuthProvider.githubEnterprise);
			await refreshSession(session(`${hostB}/login/oauth`, { accessToken: 'refreshed-token' }));
			await store.getCurrentUser(AuthProvider.githubEnterprise);
			await refreshSession(session(`${hostA}/login/oauth`));
			await store.getCurrentUser(AuthProvider.githubEnterprise);

			assert.strictEqual(warning.callCount, 2);
			assert.match(warning.firstCall.args[0], /host-b\.example/);
			assert.match(warning.secondCall.args[0], /host-a\.example/);
		});

		it('does not warn for a GitHub.com session', async function () {
			const warning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			apiCall.resolves({
				data: { login: 'octocat', node_id: 'user', html_url: 'https://github.com/octocat', avatar_url: '', type: 'User' },
				headers: { 'x-github-enterprise-version': '3.14.0' },
			});
			selected.set(AuthProvider.github, session());
			await store.create({ silent: true });
			await store.getCurrentUser(AuthProvider.github);
			sinon.assert.notCalled(warning);
		});

		it('checks metadata when the Enterprise version header is not exposed', async function () {
			const warning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			apiCall.onFirstCall().resolves({
				data: { login: 'octocat', node_id: 'user', html_url: `${hostB}/octocat`, avatar_url: '', type: 'User' },
				headers: {},
			});
			apiCall.onSecondCall().resolves({ data: { installed_version: '3.14.2' } });
			selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));

			await store.create({ silent: true });
			await store.getCurrentUser(AuthProvider.githubEnterprise);
			await new Promise<void>(resolve => setImmediate(resolve));

			sinon.assert.calledOnce(warning);
			assert.match(warning.firstCall.args[0], /3\.14\.2.*3\.15 or later/);
		});

		it('keeps the user available if the Enterprise metadata request fails', async function () {
			const warning = sinon.stub(Logger, 'warn');
			apiCall.onFirstCall().resolves({
				data: { login: 'octocat', node_id: 'user', html_url: `${hostB}/octocat`, avatar_url: '', type: 'User' },
				headers: {},
			});
			apiCall.onSecondCall().rejects(new Error('Metadata unavailable'));
			selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));

			await store.create({ silent: true });
			assert.strictEqual((await store.getCurrentUser(AuthProvider.githubEnterprise)).login, 'octocat');
			await new Promise<void>(resolve => setImmediate(resolve));

			assert.ok(warning.calledWithMatch(/Unable to determine GitHub Enterprise version.*Metadata unavailable/));
		});

		it('does not request metadata for GHE.com hosts when the version header is absent', async function () {
			const warning = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
			apiCall.resolves({
				data: { login: 'octocat', node_id: 'user', html_url: 'https://tenant.ghe.com/octocat', avatar_url: '', type: 'User' },
				headers: {},
			});
			selected.set(AuthProvider.githubEnterprise, session('https://tenant.ghe.com/login/oauth'));

			await store.create({ silent: true });
			await store.getCurrentUser(AuthProvider.githubEnterprise);
			await new Promise<void>(resolve => setImmediate(resolve));

			sinon.assert.calledOnce(apiCall);
			sinon.assert.notCalled(warning);
		});
	});

	it('loads and updates Enterprise projects after granting additional scopes', async function () {
		const existing = { id: 'existing-item', project: { id: 'existing-project', title: 'Existing project' } };
		const replacement = { id: 'new-project', title: 'New project' };
		const organization = { id: 'org-project', title: 'Organization project' };
		const source = new GraphQLPullRequestBuilder().build();
		assert.ok(source.repository);
		const rawItem = source.repository.pullRequest;
		const requests: { operationName: string; query: string; variables: Record<string, unknown> }[] = [];
		const respond = (document: DocumentNode, variables: unknown) => {
			const operation = document.definitions.find(definition => definition.kind === 'OperationDefinition');
			assert.ok(operation?.name);
			assert.ok(isObject(variables));
			const request = { operationName: operation.name.value, query: print(document), variables };
			requests.push(request);
			const item = { ...rawItem, projectItems: request.variables.includeProjects ? { nodes: [existing] } : undefined };
			switch (request.operationName) {
				case 'PullRequest':
					return { repository: { pullRequest: item } };
				case 'Issue':
					return { repository: { issue: item } };
				case 'GetRepoProjects':
					return { repository: { projectsV2: { nodes: [replacement] } } };
				case 'GetOrgProjects':
					return { organization: { projectsV2: { nodes: [organization] } } };
				case 'RemovePullRequestFromProject':
					return { deleteProjectV2Item: { deletedItemId: existing.id } };
				case 'AddPullRequestToProject':
					return { addProjectV2ItemById: { item: { id: 'new-item' } } };
				case 'CreatePullRequest':
					return { createPullRequest: { pullRequest: item } };
				case 'RevertPullRequest':
					return { revertPullRequest: { revertPullRequest: item } };
				default:
					throw new Error(`Unexpected GraphQL operation ${request.operationName}`);
			}
		};
		sinon.stub(LoggingApolloClient.prototype, 'query').callsFake(async options => ({
			data: respond(options.query, options.variables), loading: false, networkStatus: NetworkStatus.ready, stale: false,
		}));
		sinon.stub(LoggingApolloClient.prototype, 'mutate').callsFake(async options => ({
			data: respond(options.mutation, options.variables),
		}));
		selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));
		await store.create({ silent: true });
		const remote = parseRemote('origin', `${hostB}/owner/repo`);
		assert.ok(remote);
		const repo = new GitHubRepository(1, GitHubRemote.remoteAsGitHub(remote, GitHubServerType.Enterprise), context.extensionUri, store, new MockTelemetry(), true);
		context.subscriptions.push(repo);

		const before = await repo.getPullRequest(1347, 'test', false, false, 'overview');
		assert.ok(before);
		assert.strictEqual(before.item.projectItems, undefined);
		assert.strictEqual(requests[0].variables.includeProjects, false);
		assert.strictEqual(await repo.canGetProjectsNow(), false);
		assert.strictEqual(repo.areQueriesLimited, true);

		const revertedWithoutScopes = await repo.revertPullRequest('pr', 'Revert', '', false);
		assert.strictEqual(revertedWithoutScopes.item.projectItems, undefined);
		assert.strictEqual(requests[requests.length - 1].variables.includeProjects, false);

		selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`, { id: 'upgraded', scopes: additionalScopes }));
		await store.getHubEnsureAdditionalScopes(AuthProvider.githubEnterprise);
		const pullRequest = await repo.getPullRequest(1347, 'test', false, false, 'overview');
		assert.ok(pullRequest);
		assert.deepStrictEqual(pullRequest.item.projectItems, [existing]);
		const upgradedRequest = requests.find(request => request.operationName === 'PullRequest' && request.variables.includeProjects);
		assert.ok(upgradedRequest);
		assert.match(upgradedRequest.query, /projectItems/);
		assert.doesNotMatch(upgradedRequest.query, /stackEntry|assignedActors/);
		assert.strictEqual(await repo.canGetProjectsNow(), true);
		assert.deepStrictEqual(await repo.getProjects(), [replacement]);
		assert.deepStrictEqual(await repo.getOrgProjects(), [organization]);

		sinon.stub(repo, 'getMaxIssue').resolves(1347);
		sinon.stub(repo, 'getMaxPullRequest').resolves(1347);
		sinon.stub(IssueModel.prototype, 'getLastUpdateTime').callsFake(async time => time);
		const issue = await repo.getIssue(1347);
		assert.deepStrictEqual(issue?.item.projectItems, [existing]);
		assert.strictEqual(requests.find(request => request.operationName === 'Issue')?.variables.includeProjects, true);

		assert.deepStrictEqual(await pullRequest.updateProjects([replacement]), [{ id: 'new-item', project: replacement }]);
		assert.deepStrictEqual(requests.slice(-2).map(request => request.operationName), ['RemovePullRequestFromProject', 'AddPullRequestToProject']);

		sinon.stub(repo, 'getMetadata').resolves({ ...new RepositoryBuilder().build(), node_id: 'repository' });
		const created = await repo.createPullRequest({ owner: 'owner', repo: 'repo', base: 'main', head: 'branch', title: 'New PR' });
		assert.deepStrictEqual(created.item.projectItems, [existing]);
		const reverted = await repo.revertPullRequest('pr', 'Revert', '', false);
		assert.deepStrictEqual(reverted.item.projectItems, [existing]);
		assert.deepStrictEqual(requests.slice(-2).map(request => [request.operationName, request.variables.includeProjects]), [
			['CreatePullRequest', true], ['RevertPullRequest', true],
		]);
	});

	it('keeps project access when a query falls back to the limited schema', async function () {
		const requests: { query: string; variables: Record<string, unknown> }[] = [];
		sinon.stub(LoggingApolloClient.prototype, 'query').callsFake(async options => {
			assert.ok(isObject(options.variables));
			requests.push({ query: print(options.query), variables: { ...options.variables } });
			if (requests.length === 1) {
				throw Object.assign(new Error('Unsupported field'), {
					graphQLErrors: [{ extensions: { code: 'undefinedField' } }],
				});
			}
			return { data: { repository: {} }, loading: false, networkStatus: NetworkStatus.ready, stale: false };
		});
		selected.set(AuthProvider.github, session(undefined, { scopes: additionalScopes }));
		await store.create({ silent: true });
		const remote = parseRemote('origin', 'https://github.com/owner/repo');
		assert.ok(remote);
		const repo = new GitHubRepository(1, GitHubRemote.remoteAsGitHub(remote, GitHubServerType.GitHubDotCom), context.extensionUri, store, new MockTelemetry(), true);
		context.subscriptions.push(repo);
		await repo.ensure();

		await repo.query({ query: repo.schema.PullRequest, variables: { owner: 'owner', name: 'repo', number: 1 } });

		assert.strictEqual(requests.length, 2);
		assert.match(requests[0].query, /stackEntry/);
		assert.doesNotMatch(requests[1].query, /stackEntry/);
		assert.strictEqual(requests[1].variables.includeProjects, true);
		assert.strictEqual(repo.areQueriesLimited, true);
		assert.strictEqual(await repo.canGetProjectsNow(), true);
	});

	it('preserves public environment-token authentication', async function () {
		process.env.GITHUB_OAUTH_TOKEN = 'public-test-token';
		await store.create({ silent: true });
		const hub = store.getHub(AuthProvider.github);
		assert.ok(hub);
		assert.strictEqual(hub.session, undefined);
		assert.strictEqual(hub.octokit.api.request.endpoint('GET /user').url, 'https://api.github.com/user');
		assert.strictEqual(getSession.calledWith(AuthProvider.github), false);
	});

	for (const issuer of [undefined, `${hostB}/api/v3`]) {
		it(`reports unavailable enterprise provenance (${issuer ?? 'missing'}) without guessing a host`, async function () {
			selected.set(AuthProvider.githubEnterprise, session(issuer, { account: { id: hostB, label: hostB } }));
			await store.create({ silent: true });
			assert.strictEqual(store.isAuthenticated(AuthProvider.githubEnterprise), false);
			assert.strictEqual(apiCall.called, false);
			assert.strictEqual(showError.calledOnce, true);
			assert.match(showError.firstCall.args[0], /GitHub Enterprise is unavailable.*authorization server/);
			assert.strictEqual(configuration.calledWith('github-enterprise'), false);
		});
	}

	it('replaces cached clients for issuer or token changes, not unchanged sessions', async function () {
		const original = session(`${hostA}/login/oauth`);
		selected.set(AuthProvider.githubEnterprise, original);
		await store.create({ silent: true });
		const firstHub = enterpriseHub();
		await refreshSession(original);
		assert.strictEqual(enterpriseHub(), firstHub);
		assert.strictEqual(changes.length, 0);

		await refreshSession(session(`${hostB}/login/oauth`));
		const secondHub = enterpriseHub();
		assert.notStrictEqual(secondHub, firstHub);
		assert.strictEqual(secondHub.serverUri.toString(), vscode.Uri.parse(hostB).toString());
		await refreshSession(session(`${hostB}/login/oauth`, { accessToken: 'refreshed-token' }));
		assert.notStrictEqual(enterpriseHub(), secondHub);
		assert.deepStrictEqual(changes.map(e => ({ account: e.accountChanged, server: e.serverChanged })), [
			{ account: false, server: true }, { account: false, server: false },
		]);
		await refreshSession();
		assert.strictEqual(store.isAuthenticated(AuthProvider.githubEnterprise), false);
	});

	it('does not overwrite a newer selected connection with an older lookup', async function () {
		let resolveOld!: (value: vscode.AuthenticationSession) => void;
		getSession.onFirstCall().returns(new Promise<vscode.AuthenticationSession>(resolve => resolveOld = resolve));
		const pending = store.create({ silent: true });
		await refreshSession(session(`${hostB}/login/oauth`));
		resolveOld(session(`${hostA}/login/oauth`));
		await pending;
		assert.strictEqual(enterpriseHub().serverUri.toString(), vscode.Uri.parse(hostB).toString());
	});

	it('keeps scope upgrades on the selected account and issuer', async function () {
		const original = session(`${hostB}/login/oauth`);
		selected.set(AuthProvider.githubEnterprise, original);
		await store.create({ silent: true });
		const upgraded = session(`${hostB}/login/oauth`, { id: 'upgraded', scopes: additionalScopes });
		selected.set(AuthProvider.githubEnterprise, upgraded);
		getSession.resetHistory();
		const hub = await store.getHubEnsureAdditionalScopes(AuthProvider.githubEnterprise);
		assert.strictEqual(hub?.session, upgraded);
		assert.deepStrictEqual(getSession.firstCall.args, [AuthProvider.githubEnterprise, additionalScopes, {
			createIfNone: true, account: original.account, authorizationServer: original.authorizationServer,
		}]);
	});

	it('preserves the connection when a scope upgrade is canceled or returns a different issuer', async function () {
		selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));
		await store.create({ silent: true });
		const hub = enterpriseHub();
		const upgrade = getSession.withArgs(AuthProvider.githubEnterprise, additionalScopes);
		upgrade.rejects(new Error('User did not consent to login.'));
		await assert.rejects(store.getHubEnsureAdditionalScopes(AuthProvider.githubEnterprise), /User did not consent/);
		assert.strictEqual(enterpriseHub(), hub);
		upgrade.resolves(session(`${hostA}/login/oauth`, { scopes: additionalScopes }));
		assert.strictEqual(await store.getHubEnsureAdditionalScopes(AuthProvider.githubEnterprise), undefined);
		assert.strictEqual(enterpriseHub(), hub);
		assert.strictEqual(store.isAuthenticatedWithAdditionalScopes(AuthProvider.githubEnterprise), false);
		assert.match(showError.firstCall.args[0], /no longer matches.*account or server/);
	});

	it('matches repositories and server discovery to the selected deployment', async function () {
		selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));
		await store.create({ silent: true });
		const manager = new GitHubManager(store);
		const selectedRemote = parseRemote('origin', `${hostB}/owner/repo`);
		assert.ok(selectedRemote);
		assert.strictEqual(await manager.isGitHub(selectedRemote), GitHubServerType.Enterprise);
		for (const host of [hostA, hostB]) {
			const remote = parseRemote('origin', `${host}/owner/repo`);
			assert.ok(remote);
			const repo = new GitHubRepository(1, GitHubRemote.remoteAsGitHub(remote, GitHubServerType.Enterprise), context.extensionUri, store, new MockTelemetry(), true);
			context.subscriptions.push(repo);
			if (host === hostA) {
				await assert.rejects(repo.ensure(), /does not match the GitHub server/);
			} else {
				await repo.ensure();
				assert.strictEqual(repo.hub, enterpriseHub());
				await refreshSession(session(`${hostA}/login/oauth`));
				assert.throws(() => repo.hub, AuthenticationError);
			}
		}
	});

	it('does not reuse repository-search results from another connection', async function () {
		selected.set(AuthProvider.githubEnterprise, session(`${hostA}/login/oauth`));
		await store.create({ silent: true });
		const provider = new GithubRemoteSourceProvider(store, AuthProvider.githubEnterprise);
		apiCall.onCall(apiCall.callCount).resolves({ data: [{ full_name: 'owner/repo', clone_url: `${hostA}/owner/repo`, description: '' }] });
		assert.strictEqual((await provider.getRemoteSources()).length, 1);
		await refreshSession(session(`${hostB}/login/oauth`));
		apiCall.onCall(apiCall.callCount).resolves({ data: { items: [] } });
		assert.deepStrictEqual(await provider.getRemoteSources('query'), []);
	});

	it('recognizes configured instances without probing or selecting an authentication session', async function () {
		const configured = vscode.Uri.parse(`${hostB}:8443/deployment`);
		sinon.stub(enterpriseConfiguration, 'getEnterpriseUris').returns([configured]);
		const probe = sinon.stub(GitHubManager, 'getOptions').rejects(new Error('Network probe required'));
		const manager = new GitHubManager(store);
		for (const url of [`${configured.toString()}/owner/repo`, 'git@host-b.example:owner/repo']) {
			const remote = parseRemote('origin', url);
			assert.ok(remote);
			assert.strictEqual(await manager.isGitHub(remote), GitHubServerType.Enterprise);
		}
		assert.strictEqual(probe.called || getSession.called, false);
		for (const url of [`${hostB}:9443/deployment/owner/repo`, `${hostB}:8443/other/owner/repo`, `${hostA}/owner/repo`]) {
			const remote = parseRemote('origin', url);
			assert.ok(remote);
			await assert.rejects(manager.isGitHub(remote), /Network probe required/);
		}
	});

	it('keeps an unchanged selected client when other configured hosts change', async function () {
		const original = session(`${hostA}/login/oauth`);
		selected.set(AuthProvider.githubEnterprise, original);
		await store.create({ silent: true });
		const hub = enterpriseHub();
		for (const instances of [[hostA, hostB], [hostB, hostA], [hostA]]) {
			const settings: vscode.WorkspaceConfiguration = {
				get: sinon.stub().withArgs('uris').returns(instances),
				inspect: sinon.stub().returns({ key: 'uris', globalValue: instances }),
				has: sinon.stub().returns(true),
				update: sinon.stub().rejects(new Error('Unexpected settings write')),
			};
			configuration.withArgs('github-enterprise').returns(settings);
			await refreshSession(original);
			assert.strictEqual(enterpriseHub(), hub);
		}
		assert.deepStrictEqual(changes, []);
	});

	it('retires the active Enterprise client without affecting the public client or reusing its token', async function () {
		selected.set(AuthProvider.github, session());
		selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));
		await store.create({ silent: true });
		const publicHub = store.getHub(AuthProvider.github);
		const remote = parseRemote('origin', `${hostB}/owner/repo`);
		assert.ok(remote);
		const repo = new GitHubRepository(1, GitHubRemote.remoteAsGitHub(remote, GitHubServerType.Enterprise), context.extensionUri, store, new MockTelemetry(), true);
		context.subscriptions.push(repo);
		await repo.ensure();
		getSession.resetHistory();

		await refreshSession();

		assert.strictEqual(store.getHub(AuthProvider.githubEnterprise), undefined);
		assert.strictEqual(store.getHub(AuthProvider.github), publicHub);
		assert.throws(() => repo.hub, AuthenticationError);
		assert.ok(getSession.getCalls().every(call => call.args[0] === AuthProvider.githubEnterprise && call.args[2].silent === true));

		await refreshSession(session(`${hostB}/login/oauth`));
		await repo.ensure();
		assert.strictEqual(repo.hub, enterpriseHub());
		assert.strictEqual(store.getHub(AuthProvider.github), publicHub);
	});

	it('keeps forced reauthentication pinned to the selected account and issuer', async function () {
		const original = session(`${hostB}/login/oauth`);
		selected.set(AuthProvider.githubEnterprise, original);
		await store.create({ silent: true });
		getSession.resetHistory();
		await store.handleAuthError(AuthProvider.githubEnterprise, enterpriseHub());
		const forced = getSession.getCalls().filter(call => call.args[2].forceNewSession);
		assert.strictEqual(forced.length, 1);
		assert.strictEqual(forced[0].args[0], AuthProvider.githubEnterprise);
		assert.deepStrictEqual(forced[0].args[2].account, original.account);
		assert.deepStrictEqual(forced[0].args[2].authorizationServer, original.authorizationServer);
	});

	it('does not force reauthentication when only the same account on another Enterprise server remains', async function () {
		selected.set(AuthProvider.githubEnterprise, session(`${hostB}/login/oauth`));
		await store.create({ silent: true });
		const hub = enterpriseHub();
		// The session moved to another server, but the session change event has not been handled yet.
		selected.set(AuthProvider.githubEnterprise, session(`${hostA}/login/oauth`, { id: 'host-a-session' }));
		getSession.resetHistory();

		assert.deepStrictEqual(await store.handleAuthError(AuthProvider.githubEnterprise, hub), { canceled: true });
		assert.ok(getSession.called);
		assert.ok(getSession.getCalls().every(call => !call.args[2].forceNewSession));
	});

	it('does not open a picker or guess a host when silent native selection is unavailable', async function () {
		await store.create({ silent: true });
		assert.strictEqual(store.isAnyAuthenticated(), false);
		assert.ok(getSession.getCalls().every(call => call.args[2].silent === true));
		assert.ok(getSession.getCalls().every(call => !call.args[2].authorizationServer));
		assert.strictEqual(showError.called, false);
	});

	describe('selected review feedback', function () {
		for (const issuer of [undefined, `${hostB}/login/oauth`]) {
			it(`reports ${issuer ? 'successful' : 'unavailable'} Copilot authentication accurately`, async function () {
				const telemetry = sinon.spy(MockTelemetry.prototype, 'sendTelemetryEvent');
				sinon.stub(vscode.commands, 'executeCommand').resolves(true);
				selected.set(AuthProvider.githubEnterprise, session(issuer));

				assert.strictEqual(await store.tryPromptForCopilotAuth(), !!issuer);
				assert.ok(telemetry.calledWithExactly('remoteAgent.command.auth', { succeeded: issuer ? 'true' : 'false' }));
			});
		}

		for (const provider of [AuthProvider.github, AuthProvider.githubEnterprise]) {
			it(`refreshes ${provider} repository clients without discarding same-account metadata`, async function () {
				const host = provider === AuthProvider.github ? 'https://github.com' : hostB;
				const type = provider === AuthProvider.github ? GitHubServerType.GitHubDotCom : GitHubServerType.Enterprise;
				selected.set(provider, session(`${host}/login/oauth`));
				await store.create({ silent: true });
				const remote = parseRemote('origin', `${host}/owner/repo`);
				assert.ok(remote);
				const repo = new GitHubRepository(1, GitHubRemote.remoteAsGitHub(remote, type), context.extensionUri, store, new MockTelemetry(), true);
				context.subscriptions.push(repo);
				await repo.ensure();
				const metadata = await repo.getMetadata();

				const refreshed = session(`${host}/login/oauth`, { accessToken: 'refreshed-token' });
				await refreshSession(refreshed, provider);
				assert.strictEqual(repo.hub, store.getHub(provider));
				assert.strictEqual(await repo.getMetadata(), metadata);
				await repo.query({ query: viewerQuery });
				assert.strictEqual(graphqlFetch.lastCall.args[1].headers.authorization, 'Bearer refreshed-token');

				selected.set(provider, { ...refreshed, accessToken: 'upgraded-token', scopes: additionalScopes });
				await store.getHubEnsureAdditionalScopes(provider);
				assert.strictEqual(repo.hub, store.getHub(provider));
				assert.strictEqual(await repo.getMetadata(), metadata);
				await repo.ensure();
				if (provider === AuthProvider.github) {
					assert.ok(repo.schema.GetRepoProjects);
				}

				await refreshSession(session(`${host}/login/oauth`, { account: { id: 'other', label: 'other' } }), provider);
				assert.notStrictEqual(await repo.getMetadata(), metadata);
			});
		}

		for (const remoteKind of ['enterprise', 'unknown', 'public']) {
			it(`uses the intended login fallback for ${remoteKind} remotes`, async function () {
				selected.set(AuthProvider.github, session());
				await store.create({ silent: true });
				const publicHub = store.getHub(AuthProvider.github);
				assert.ok(publicHub);
				const remote = parseRemote('origin', `${hostB}/owner/repo`);
				assert.ok(remote);
				sinon.stub(utils, 'findDotComAndEnterpriseRemotes').resolves({
					dotComRemotes: remoteKind === 'public' ? [remote] : [],
					enterpriseRemotes: remoteKind === 'enterprise' ? [remote] : [],
					unknownRemotes: remoteKind === 'unknown' ? [remote] : [],
				});
				const login = sinon.stub(store, 'login').resolves(undefined);
				login.withArgs(AuthProvider.github).resolves(publicHub);
				const repositories = new RepositoriesManager(store, new MockTelemetry());
				context.subscriptions.push(repositories);

				assert.strictEqual(await repositories.authenticate(), remoteKind !== 'enterprise');
				assert.deepStrictEqual(login.getCalls().map(call => call.args[0]), remoteKind === 'public'
					? [AuthProvider.github]
					: remoteKind === 'enterprise' ? [AuthProvider.githubEnterprise] : [AuthProvider.githubEnterprise, AuthProvider.github]);
			});
		}
	});
});
