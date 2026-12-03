/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { Octokit } from '@octokit/rest';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { AuthProvider } from '../../common/authentication';
import { Protocol } from '../../common/protocol';
import { Remote } from '../../common/remote';
import { CredentialStore, GitHub } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { GitHubRepository } from '../../github/githubRepository';
import { LoggingApolloClient, LoggingOctokit, RateLogger } from '../../github/loggingOctokit';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { NotificationsProvider } from '../../notifications/notificationsProvider';
import { MockTelemetry } from '../mocks/mockTelemetry';

describe('NotificationsProvider', function () {
	let sinon: SinonSandbox;

	beforeEach(function () {
		sinon = createSandbox();
	});

	afterEach(function () {
		sinon.restore();
	});

	function createHub(serverUri: string): { hub: GitHub, call: SinonStub } {
		const octokit = new LoggingOctokit(new Octokit({ baseUrl: serverUri }), new RateLogger(new MockTelemetry(), true));
		const call = sinon.stub(octokit, 'call').resolves({});
		return { hub: { serverUri: vscode.Uri.parse(serverUri), octokit, graphql: {} as LoggingApolloClient }, call };
	}

	function createProvider(hubs: Partial<Record<AuthProvider, GitHub>>, remoteUrls: string[]): NotificationsProvider {
		const credentialStore = { getHub: (authProviderId: AuthProvider) => hubs[authProviderId] } as CredentialStore;
		const gitHubRepositories = remoteUrls.map(url => ({ remote: new Remote('origin', url, new Protocol(url)) } as GitHubRepository));
		const repositoriesManager = { folderManagers: [{ gitHubRepositories } as FolderRepositoryManager] } as RepositoriesManager;
		return new NotificationsProvider(credentialStore, repositoriesManager);
	}

	it('uses the GitHub.com account when the enterprise session has no workspace repositories', async function () {
		const github = createHub('https://github.com');
		const enterprise = createHub('https://octo.ghe.com');
		const provider = createProvider({ [AuthProvider.github]: github.hub, [AuthProvider.githubEnterprise]: enterprise.hub }, ['https://github.com/microsoft/vscode.git']);

		await provider.markAsRead({ threadId: '1', notificationKey: 'key' });

		assert.strictEqual(github.call.calledOnce, true);
		assert.strictEqual(enterprise.call.called, false);
		provider.dispose();
	});

	it('uses the enterprise account when a workspace repository is on the enterprise server', async function () {
		const github = createHub('https://github.com');
		const enterprise = createHub('https://octo.ghe.com');
		const provider = createProvider({ [AuthProvider.github]: github.hub, [AuthProvider.githubEnterprise]: enterprise.hub }, ['https://octo.ghe.com/microsoft/vscode.git']);

		await provider.markAsRead({ threadId: '1', notificationKey: 'key' });

		assert.strictEqual(enterprise.call.calledOnce, true);
		assert.strictEqual(github.call.called, false);
		provider.dispose();
	});
});
