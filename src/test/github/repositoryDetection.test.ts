/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { Repository } from '../../api/api';
import { GitApiImpl } from '../../api/api1';
import { CredentialStore } from '../../github/credentials';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { detectRepositories } from '../../github/repositoryDetection';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';

describe('detectRepositories', function () {
	let sandbox: SinonSandbox;
	let context: MockExtensionContext;
	let openRepositories: Repository[];
	let onDidOpenRepository: vscode.EventEmitter<Repository>;
	let onDidChangeWorkspaceFolders: vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>;
	let workspaceFolders: SinonStub;
	let added: Repository[];

	function folder(path: string): vscode.WorkspaceFolder {
		return { uri: vscode.Uri.file(path), name: path, index: 0 };
	}

	function repository(path: string): MockRepository {
		const repo = new MockRepository();
		repo.rootUri = vscode.Uri.file(path);
		return repo;
	}

	function open(repo: Repository) {
		openRepositories.push(repo);
		onDidOpenRepository.fire(repo);
	}

	beforeEach(function () {
		sandbox = createSandbox();
		context = new MockExtensionContext();
		const telemetry = new MockTelemetry();
		const credentialStore = new CredentialStore(telemetry, context);
		const reposManager = new RepositoriesManager(credentialStore, telemetry);
		const git = new GitApiImpl(reposManager);
		openRepositories = [];
		onDidOpenRepository = new vscode.EventEmitter<Repository>();
		const onDidCloseRepository = new vscode.EventEmitter<Repository>();
		git.registerGitProvider({ repositories: openRepositories, onDidOpenRepository: onDidOpenRepository.event, onDidCloseRepository: onDidCloseRepository.event });
		onDidChangeWorkspaceFolders = new vscode.EventEmitter<vscode.WorkspaceFoldersChangeEvent>();
		sandbox.stub(vscode.workspace, 'onDidChangeWorkspaceFolders').value(onDidChangeWorkspaceFolders.event);
		workspaceFolders = sandbox.stub(vscode.workspace, 'workspaceFolders').value([folder('/first-session')]);
		added = [];
		context.subscriptions.push(credentialStore, reposManager, git, onDidOpenRepository, onDidCloseRepository, onDidChangeWorkspaceFolders,
			detectRepositories(git, reposManager, repo => added.push(repo)));
	});

	afterEach(function () {
		context.dispose();
		sandbox.restore();
	});

	it('adds the repositories opened in the current workspace folders', function () {
		// Such as the agents window showing the folder of another session.
		workspaceFolders.value([folder('/second-session')]);
		const inFolder = repository('/second-session');

		open(repository('/first-session'));
		open(inFolder);

		assert.deepStrictEqual(added, [inFolder]);
	});

	it('adds an open repository when its folder is added to the workspace', function () {
		const repo = repository('/second-session');
		open(repo);
		assert.deepStrictEqual(added, []);

		workspaceFolders.value([folder('/second-session')]);
		onDidChangeWorkspaceFolders.fire({ added: [folder('/second-session')], removed: [folder('/first-session')] });

		assert.deepStrictEqual(added, [repo]);
	});
});
