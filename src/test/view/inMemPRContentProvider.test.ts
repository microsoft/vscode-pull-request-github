/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as vscode from 'vscode';
import { createSandbox } from 'sinon';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { GitHubRepository } from '../../github/githubRepository';
import { PullRequestModel } from '../../github/pullRequestModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { InMemPRFileSystemProvider } from '../../view/inMemPRContentProvider';

describe('InMemPRFileSystemProvider', function () {
	it('keeps equal PR numbers in different repositories independent when reading and disposing', async function () {
		const sandbox = createSandbox();
		const reposManager = sandbox.createStubInstance(RepositoriesManager);
		const provider = new InMemPRFileSystemProvider(reposManager as unknown as RepositoriesManager, undefined!, undefined!);
		const registrations: vscode.Disposable[] = [];
		try {
			const uris = ['repoA', 'repoB'].map(name => {
				const remote = { url: `https://github.com/owner/${name}`, remoteName: 'origin' };
				const rootUri = vscode.Uri.file(`/work/${name}`);
				const pr = { number: 63, remote, githubRepository: { rootUri, remote } } as PullRequestModel;
				const manager = sandbox.createStubInstance(FolderRepositoryManager);
				manager.findRepo.callsFake(predicate => {
					const repo = { rootUri, remote } as GitHubRepository;
					return predicate(repo) ? repo : undefined;
				});
				const uri = vscode.Uri.from({
					scheme: 'pr', path: `/work/${name}/Makefile`,
					query: JSON.stringify({ prNumber: 63, remoteName: 'origin', repositoryRoot: rootUri.toString() }),
				});
				reposManager.getManagerForFile.withArgs(uri).returns(manager as unknown as FolderRepositoryManager);
				registrations.push(provider.registerTextDocumentContentProvider(pr, async () => name));
				return uri;
			});
			assert.strictEqual(new TextDecoder().decode(await provider.readFile(uris[0])), 'repoA');
			assert.strictEqual(new TextDecoder().decode(await provider.readFile(uris[1])), 'repoB');
			registrations[0].dispose();
			assert.strictEqual(new TextDecoder().decode(await provider.readFile(uris[1])), 'repoB');
		} finally {
			registrations.forEach(registration => registration.dispose());
			sandbox.restore();
		}
	});

	it('reads a registered PR after the remote URL of its repository is normalized', async function () {
		const sandbox = createSandbox();
		const reposManager = sandbox.createStubInstance(RepositoriesManager);
		const provider = new InMemPRFileSystemProvider(reposManager as unknown as RepositoriesManager, undefined!, undefined!);
		const rootUri = vscode.Uri.file('/work/repoA');
		const remote = { url: 'git@github.com:owner/repo.git', remoteName: 'origin' };
		const repository = { rootUri, remote } as GitHubRepository;
		const manager = sandbox.createStubInstance(FolderRepositoryManager);
		manager.findRepo.callsFake(predicate => predicate(repository) ? repository : undefined);
		const uri = vscode.Uri.from({
			scheme: 'pr', path: '/work/repoA/Makefile',
			query: JSON.stringify({ prNumber: 63, remoteName: 'origin', repositoryRoot: rootUri.toString() }),
		});
		reposManager.getManagerForFile.returns(manager as unknown as FolderRepositoryManager);
		const registration = provider.registerTextDocumentContentProvider(
			{ number: 63, remote, githubRepository: repository } as PullRequestModel, async () => 'content');
		try {
			repository.remote = { ...remote, url: 'https://github.com/owner/repo' } as GitHubRepository['remote'];
			assert.strictEqual(new TextDecoder().decode(await provider.readFile(uri)), 'content');
		} finally {
			registration.dispose();
			sandbox.restore();
		}
	});
});
