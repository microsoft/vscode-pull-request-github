/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { Repository } from '../../api/api';
import { GitHubServerType } from '../../common/authentication';
import Logger from '../../common/logger';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { CredentialStore } from '../../github/credentials';
import { PullRequestModel } from '../../github/pullRequestModel';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { checkoutPRInWorktree } from '../../github/worktree';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { RepositoryBuilder } from '../builders/rest/repoBuilder';
import { mockCheckoutBranchTitle } from '../mocks/mockCheckoutBranchTitle';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';

describe('checkoutPRInWorktree', () => {
	let sandbox: SinonSandbox;
	let telemetry: MockTelemetry;
	let context: MockExtensionContext;
	let credentialStore: CredentialStore;
	let gitHubRepository: MockGitHubRepository;
	let repository: MockRepository & Pick<Repository, 'createWorktree' | 'deleteWorktree'>;
	let cancellation: vscode.CancellationTokenSource;
	let fetch: SinonStub;
	let createWorktree: SinonStub;
	let deleteWorktree: SinonStub;
	let showSaveDialog: SinonStub;
	let showInformation: SinonStub;
	let requestTrust: SinonStub<[vscode.ResourceTrustRequestOptions], Thenable<boolean | undefined>>;
	let isTrusted: SinonStub<[vscode.Uri], Thenable<boolean>>;
	let showError: SinonStub;
	let logError: SinonStub;
	const worktreeUri = vscode.Uri.file('/worktrees/pr-42');
	const baseUrl = 'git@github.com:upstream/repo.git';
	const forkUrl = 'https://github.com/contributor/repo.git';
	const baseRemote = new GitHubRemote('origin', baseUrl, new Protocol(baseUrl), GitHubServerType.GitHubDotCom);

	beforeEach(async () => {
		sandbox = createSandbox();
		MockCommandRegistry.install(sandbox);
		telemetry = new MockTelemetry();
		context = new MockExtensionContext();
		credentialStore = new CredentialStore(telemetry, context);
		gitHubRepository = new MockGitHubRepository(baseRemote, credentialStore, telemetry, sandbox);
		cancellation = new vscode.CancellationTokenSource();
		createWorktree = sandbox.stub().resolves();
		deleteWorktree = sandbox.stub().resolves();
		repository = Object.assign(new MockRepository(), { createWorktree, deleteWorktree });
		await repository.addRemote('origin', baseUrl);
		fetch = sandbox.stub(repository, 'fetch').resolves();
		showSaveDialog = sandbox.stub(vscode.window, 'showSaveDialog').resolves(worktreeUri);
		sandbox.stub(vscode.window, 'withProgress').callsFake((_options, task) =>
			task({ report: () => undefined }, cancellation.token));
		showInformation = sandbox.stub(vscode.window, 'showInformationMessage').resolves();
		requestTrust = sandbox.stub(vscode.workspace, 'requestResourceTrust').resolves(true);
		isTrusted = sandbox.stub(vscode.workspace, 'isResourceTrusted').resolves(true);
		showError = sandbox.stub(vscode.window, 'showErrorMessage').resolves();
		logError = sandbox.stub(Logger, 'error');
	});

	afterEach(() => {
		cancellation.dispose();
		gitHubRepository.dispose();
		credentialStore.dispose();
		context.dispose();
		sandbox.restore();
	});

	function createPullRequest(headRef = 'feature', headCloneUrl = forkUrl, number = 42): PullRequestModel {
		const item = convertRESTPullRequestToRawPullRequest(
			new PullRequestBuilder()
				.number(number)
				.user(u => u.login('contributor'))
				.base(b => b.repo((r: RepositoryBuilder) => r.clone_url(baseUrl)))
				.head(h => h.ref(headRef).repo((r: RepositoryBuilder) => r.clone_url(headCloneUrl)))
				.build(),
			gitHubRepository,
		);
		return new PullRequestModel(credentialStore, telemetry, gitHubRepository, baseRemote, item);
	}

	async function checkout(pullRequest: PullRequestModel = createPullRequest()) {
		await checkoutPRInWorktree(telemetry, repository, pullRequest);
	}

	function getAssociatedPullRequest(branchName: string): Promise<string> {
		return repository.getConfig(`branch.${branchName}.github-pr-owner-number`);
	}

	it('creates a fork remote using the base protocol and checks out its branch', async () => {
		await checkout();

		assert.ok(requestTrust.calledOnce);
		const { uri, message } = requestTrust.firstCall.args[0];
		assert.strictEqual(uri.toString(), 'vscode-vfs://github/contributor/repo');
		assert.ok(message?.includes('contributor/repo'));
		assert.ok(fetch.calledOnceWithExactly({ remote: 'contributor', ref: '+refs/heads/feature:refs/remotes/contributor/feature' }));
		assert.strictEqual(repository.state.remotes[1].fetchUrl, 'git@github.com:contributor/repo');
		assert.strictEqual(await repository.getConfig('remote.contributor.github-pr-remote'), 'true');
		assert.ok(createWorktree.calledOnceWithExactly({
			path: worktreeUri.fsPath,
			commitish: 'contributor/feature',
			branch: 'pr/contributor/42',
		}));
		assert.strictEqual(await getAssociatedPullRequest('pr/contributor/42'), 'upstream#repo#42');
		assert.ok(showError.notCalled);
	});

	it('requests the same repository trust for different branches and pull requests from a fork', async () => {
		showSaveDialog.resolves(undefined);
		await checkout();
		await checkout(createPullRequest('other-branch', 'git@github.com:contributor/repo.git', 43));

		assert.ok(requestTrust.calledTwice);
		assert.strictEqual(requestTrust.firstCall.args[0].uri.toString(), requestTrust.secondCall.args[0].uri.toString());
	});

	it('keeps the Enterprise instance, port and deployment path in the fork trust URI', async () => {
		await checkout(createPullRequest('feature', 'https://host.example:8443/deployment/contributor/repo.git'));

		assert.strictEqual(requestTrust.firstCall.args[0].uri.toString(), 'https://host.example:8443/deployment/contributor/repo');
		assert.strictEqual(repository.state.remotes[1].fetchUrl, requestTrust.firstCall.args[0].uri.toString());
	});

	it('stops before choosing a location or changing git state when fork trust is dismissed', async () => {
		requestTrust.resolves(undefined);
		const addRemote = sandbox.spy(repository, 'addRemote');

		await checkout(createPullRequest('feature', 'https://github.com/upstream/other-repo.git'));

		assert.ok(requestTrust.calledOnce);
		assert.strictEqual(requestTrust.firstCall.args[0].uri.toString(), 'vscode-vfs://github/upstream/other-repo');
		assert.ok(showSaveDialog.notCalled);
		assert.ok(addRemote.notCalled);
		assert.ok(fetch.notCalled);
		assert.ok(createWorktree.notCalled);
	});

	it('stops before adding a remote or fetching when fork trust is revoked during the location dialog', async () => {
		showSaveDialog.callsFake(async () => {
			isTrusted.resolves(false);
			return worktreeUri;
		});
		const addRemote = sandbox.spy(repository, 'addRemote');

		await checkout();

		assert.ok(addRemote.notCalled);
		assert.ok(fetch.notCalled);
		assert.ok(createWorktree.notCalled);
		assert.ok(deleteWorktree.notCalled);
		assert.ok(showError.calledOnceWithExactly('Failed to create worktree: Pull request #42 is no longer trusted.'));
	});

	it('stops before creating the worktree and removes the PR fork remote when trust is revoked during fetch', async () => {
		fetch.callsFake(async () => {
			await repository.addRemote('manual-fork', 'git@github.com:contributor/repo');
			isTrusted.resolves(false);
		});

		await checkout();

		assert.ok(fetch.calledOnce);
		assert.ok(createWorktree.notCalled);
		assert.ok(deleteWorktree.notCalled);
		assert.deepStrictEqual(repository.state.remotes.map(r => r.name), ['origin', 'manual-fork']);
		assert.strictEqual(await getAssociatedPullRequest('pr/contributor/42'), '');
		assert.ok(showError.calledOnceWithExactly('Failed to create worktree: Pull request #42 is no longer trusted.'));
	});

	it('removes the worktree and PR fork remote without prompting to open when trust is revoked during worktree creation', async () => {
		createWorktree.callsFake(async () => {
			isTrusted.resolves(false);
		});

		await checkout();

		assert.ok(createWorktree.calledOnce);
		assert.ok(deleteWorktree.calledOnceWithExactly(worktreeUri.fsPath, { force: true }));
		assert.deepStrictEqual(repository.state.remotes.map(r => r.name), ['origin']);
		assert.ok(showInformation.notCalled);
		assert.ok(showError.calledOnceWithExactly('Pull request #42 is no longer trusted. The worktree was removed.'));
	});

	it('removes the worktree and does not open it when fork trust is revoked while choosing how to open it', async () => {
		const openFolder = sandbox.stub(vscode.commands, 'executeCommand').callThrough().withArgs('vscode.openFolder').resolves();
		showInformation.callsFake(async () => {
			isTrusted.resolves(false);
			return 'New Window';
		});

		await checkout();

		assert.ok(createWorktree.calledOnce);
		assert.ok(deleteWorktree.calledOnceWithExactly(worktreeUri.fsPath, { force: true }));
		assert.deepStrictEqual(repository.state.remotes.map(r => r.name), ['origin']);
		assert.ok(openFolder.notCalled);
		assert.ok(showError.calledOnceWithExactly('Pull request #42 is no longer trusted. The worktree was removed.'));
	});

	it('removes the worktree even if the open dialog is dismissed after fork trust is revoked', async () => {
		showInformation.callsFake(async () => {
			isTrusted.resolves(false);
			return undefined;
		});

		await checkout();

		assert.ok(deleteWorktree.calledOnceWithExactly(worktreeUri.fsPath, { force: true }));
		assert.deepStrictEqual(repository.state.remotes.map(r => r.name), ['origin']);
		assert.ok(showError.calledOnceWithExactly('Pull request #42 is no longer trusted. The worktree was removed.'));
	});

	it('tells the user to remove the worktree manually if cleanup fails after fork trust is revoked', async () => {
		const openFolder = sandbox.stub(vscode.commands, 'executeCommand').callThrough().withArgs('vscode.openFolder').resolves();
		deleteWorktree.rejects(new Error('Permission denied'));
		showInformation.callsFake(async () => {
			isTrusted.resolves(false);
			return 'Current Window';
		});

		await checkout();

		assert.ok(openFolder.notCalled);
		assert.ok(deleteWorktree.calledOnceWithExactly(worktreeUri.fsPath, { force: true }));
		assert.ok(showError.calledOnceWithExactly(
			`Pull request #42 is no longer trusted. Remove the worktree at ${worktreeUri.fsPath} manually.`,
		));
	});

	it('reuses an existing fork remote regardless of its name or protocol', async () => {
		await repository.addRemote('push-only-match', 'https://github.com/another/repo.git', forkUrl);
		await repository.addRemote('existing-fork', 'git@github.com:contributor/repo.git');
		const addRemote = sandbox.spy(repository, 'addRemote');

		await checkout();

		assert.ok(addRemote.notCalled);
		// The explicit destination creates the start point even if the reused remote's refspec doesn't cover the branch
		assert.ok(fetch.calledOnceWithExactly({ remote: 'existing-fork', ref: '+refs/heads/feature:refs/remotes/existing-fork/feature' }));
		assert.strictEqual(createWorktree.firstCall.args[0].commitish, 'existing-fork/feature');
		assert.ok(showError.notCalled);
	});

	it('avoids conflicting remote names', async () => {
		await repository.addRemote('contributor', 'https://github.com/someone-else/repo.git');

		await checkout();

		assert.ok(fetch.calledOnceWithExactly({ remote: 'contributor1', ref: '+refs/heads/feature:refs/remotes/contributor1/feature' }));
		assert.strictEqual(createWorktree.firstCall.args[0].commitish, 'contributor1/feature');
		assert.ok(showError.notCalled);
	});

	it('does not reuse a local main branch for a fork PR from main', async () => {
		await repository.createBranch('main', true, 'upstream-commit');
		await repository.createBranch('pr/contributor/42', false, 'existing-pr-commit');
		const originalHead = repository.state.HEAD;

		await checkout(createPullRequest('main'));

		assert.ok(fetch.calledOnceWithExactly({ remote: 'contributor', ref: '+refs/heads/main:refs/remotes/contributor/main' }));
		assert.ok(createWorktree.calledOnceWithExactly({
			path: worktreeUri.fsPath,
			commitish: 'contributor/main',
			branch: 'pr/contributor/42-1',
		}));
		assert.strictEqual(repository.state.HEAD, originalHead);
		assert.strictEqual((await repository.getBranch('main')).commit, 'upstream-commit');
		assert.strictEqual(await getAssociatedPullRequest('pr/contributor/42-1'), 'upstream#repo#42');
		assert.strictEqual(await getAssociatedPullRequest('main'), '');
		assert.ok(showError.notCalled);
	});

	it('preserves same-repository checkout behavior for a new branch', async () => {
		const addRemote = sandbox.spy(repository, 'addRemote');

		await checkout(createPullRequest('feature', 'https://github.com/upstream/repo.git'));

		assert.ok(requestTrust.notCalled);
		assert.ok(addRemote.notCalled);
		assert.ok(fetch.calledOnceWithExactly({ remote: 'origin', ref: '+refs/heads/feature:refs/remotes/origin/feature' }));
		assert.ok(createWorktree.calledOnceWithExactly({
			path: worktreeUri.fsPath,
			commitish: 'origin/feature',
			branch: 'feature',
		}));
		assert.strictEqual(await getAssociatedPullRequest('feature'), 'upstream#repo#42');
		assert.ok(showError.notCalled);
	});

	it('preserves same-repository checkout behavior for an existing branch', async () => {
		await repository.createBranch('feature', false, 'local-commit');

		await checkout(createPullRequest('feature', baseUrl));

		assert.ok(createWorktree.calledOnceWithExactly({
			path: worktreeUri.fsPath,
			commitish: 'feature',
		}));
		assert.strictEqual(await getAssociatedPullRequest('feature'), 'upstream#repo#42');
		assert.ok(showError.notCalled);
	});

	it('names a new same-repository branch with the configured checkout branch name', async () => {
		mockCheckoutBranchTitle(sandbox, 'review/${number}', repository.rootUri);

		await checkout(createPullRequest('feature', baseUrl));

		assert.ok(createWorktree.calledOnceWithExactly({
			path: worktreeUri.fsPath,
			commitish: 'origin/feature',
			branch: 'review/42',
		}));
		assert.strictEqual(await getAssociatedPullRequest('review/42'), 'upstream#repo#42');
		assert.ok(showError.notCalled);
	});

	it('reuses an existing same-repository branch when a checkout branch name is configured', async () => {
		mockCheckoutBranchTitle(sandbox, 'review/${number}', repository.rootUri);
		await repository.createBranch('feature', false, 'local-commit');

		await checkout(createPullRequest('feature', baseUrl));

		assert.ok(createWorktree.calledOnceWithExactly({
			path: worktreeUri.fsPath,
			commitish: 'feature',
		}));
		assert.strictEqual(await getAssociatedPullRequest('feature'), 'upstream#repo#42');
		assert.ok(showError.notCalled);
	});

	it('does not create a remote or fetch when the location dialog is cancelled', async () => {
		showSaveDialog.resolves(undefined);
		const addRemote = sandbox.spy(repository, 'addRemote');

		await checkout();

		assert.ok(addRemote.notCalled);
		assert.ok(fetch.notCalled);
		assert.ok(createWorktree.notCalled);
	});

	for (const error of [
		Object.assign(new Error('Failed to execute git'), { stderr: 'fatal: could not read from remote repository\n' }),
		{ message: 'Failed to execute git', stderr: 'fatal: could not read from remote repository\n' },
	]) {
		it(`surfaces Git stderr from ${error instanceof Error ? 'Error instances' : 'plain objects'}`, async () => {
			fetch.callsFake(async () => { throw error; });

			await checkout();

			assert.ok(showError.calledOnceWithExactly('Failed to create worktree: fatal: could not read from remote repository'));
			assert.ok(logError.calledOnceWithExactly(
				'Failed to create worktree: fatal: could not read from remote repository', 'Worktree'));
			assert.ok(createWorktree.notCalled);
		});
	}

	it('shows only Git error lines and logs the full Git output', async () => {
		const stderr = 'Preparing worktree (new branch \'pr/contributor/42\')\nfatal: \'/worktrees/pr-42\' already exists\n';
		createWorktree.rejects(Object.assign(new Error('Failed to execute git'), { stderr }));

		await checkout();

		assert.ok(showError.calledOnceWithExactly('Failed to create worktree: fatal: \'/worktrees/pr-42\' already exists'));
		assert.ok(logError.calledOnceWithExactly(`Failed to create worktree: ${stderr.trim()}`, 'Worktree'));
		assert.strictEqual(await getAssociatedPullRequest('pr/contributor/42'), '');
	});

	it('preserves ordinary error messages when Git stderr is empty', async () => {
		createWorktree.rejects(Object.assign(new Error('Worktree path already exists'), { stderr: ' \n' }));

		await checkout();

		assert.ok(showError.calledOnceWithExactly('Failed to create worktree: Worktree path already exists'));
	});
});
