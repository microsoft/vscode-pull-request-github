/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as vscode from 'vscode';
import { AuthProvider } from '../../common/authentication';
import { Protocol } from '../../common/protocol';
import { Remote } from '../../common/remote';
import { CredentialStore, GitHub } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { GitHubRepository } from '../../github/githubRepository';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { NotificationsProvider } from '../../notifications/notificationsProvider';

describe('NotificationsProvider', function () {
	const github = { serverUri: vscode.Uri.parse('https://github.com') } as GitHub;
	const enterprise = { serverUri: vscode.Uri.parse('https://octo.ghe.com') } as GitHub;

	function createProvider(remoteUrls: string[]): NotificationsProvider {
		const hubs: Record<AuthProvider, GitHub> = { [AuthProvider.github]: github, [AuthProvider.githubEnterprise]: enterprise };
		const credentialStore = { getHub: (authProviderId: AuthProvider) => hubs[authProviderId] } as CredentialStore;
		const gitHubRepositories = remoteUrls.map(url => ({ remote: new Remote('origin', url, new Protocol(url)) } as GitHubRepository));
		const repositoriesManager = { folderManagers: [{ gitHubRepositories } as FolderRepositoryManager] } as RepositoriesManager;
		return new NotificationsProvider(credentialStore, repositoriesManager);
	}

	it('uses the GitHub.com account when the enterprise session has no workspace repositories', function () {
		const provider = createProvider(['https://github.com/microsoft/vscode.git']);

		assert.strictEqual(provider.getSource(), github);
		provider.dispose();
	});

	it('uses the enterprise account when a workspace repository is on the enterprise server', function () {
		const provider = createProvider(['https://octo.ghe.com/microsoft/vscode.git']);

		assert.strictEqual(provider.getSource(), enterprise);
		provider.dispose();
	});
});
