/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import * as vscode from 'vscode';

import { MockRepository } from '../mocks/mockRepository';
import { PullRequestGitHelper } from '../../github/pullRequestGitHelper';
import { PullRequestModel } from '../../github/pullRequestModel';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { GitHubRemote, Remote } from '../../common/remote';
import { Protocol } from '../../common/protocol';
import { CredentialStore } from '../../github/credentials';
import { MockTelemetry } from '../mocks/mockTelemetry';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { SinonSandbox, createSandbox } from 'sinon';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { RefType } from '../../api/api1';
import { RepositoryBuilder } from '../builders/rest/repoBuilder';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { GitHubServerType } from '../../common/authentication';
import { mockCheckoutBranchTitle } from '../mocks/mockCheckoutBranchTitle';

describe('PullRequestGitHelper', function () {
	let sinon: SinonSandbox;
	let repository: MockRepository;
	let telemetry: MockTelemetry;
	let credentialStore: CredentialStore;
	let context: MockExtensionContext;

	beforeEach(function () {
		sinon = createSandbox();

		MockCommandRegistry.install(sinon);

		repository = new MockRepository();
		telemetry = new MockTelemetry();
		context = new MockExtensionContext();
		credentialStore = new CredentialStore(telemetry, context);
	});

	afterEach(function () {
		sinon.restore();
	});

	async function checkout(pullRequest: PullRequestModel, remotes: Remote[]) {
		await PullRequestGitHelper.fetchAndCheckout(repository, remotes, pullRequest, { report: () => undefined });
	}

	describe('fetchAndCheckout', function () {
		it('uses the existing SSH remote for an Enterprise deployment on a custom port and path', async () => {
			const ssh = 'git@host.example:owner/repo.git';
			const https = 'https://host.example:8443/deployment/owner/repo.git';
			const remote = new GitHubRemote('origin', ssh, new Protocol(ssh), GitHubServerType.Enterprise);
			const github = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);
			const item = new PullRequestBuilder()
				.base(b => b.repo((r: RepositoryBuilder) => r.clone_url(https)))
				.head(h => h.ref('feature').repo((r: RepositoryBuilder) => r.clone_url(https)))
				.build();
			const pr = new PullRequestModel(credentialStore, telemetry, github, remote, convertRESTPullRequestToRawPullRequest(item, github));
			await repository.addRemote('origin', ssh);
			await repository.createBranch('refs/remotes/origin/feature', false, 'sha');
			sinon.stub(repository, 'fetch').resolves();

			await checkout(pr, [remote]);

			assert.strictEqual(repository.state.HEAD?.name, 'feature');
			assert.strictEqual(repository.state.HEAD?.upstream?.remote, 'origin');
			assert.strictEqual(repository.state.remotes.length, 1);
		});

		it('creates a unique branch when local branch exists with different commit to preserve user work', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(100)
					.user(u => u.login('me'))
					.base(b => {
						(b.repo)(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
					})
					.head(h => {
						h.repo(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
						h.ref('my-branch');
					})
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			// Setup: local branch exists with different commit than remote
			await repository.createBranch('my-branch', false, 'local-commit-hash');

			// Setup: remote branch has different commit
			await repository.createBranch('refs/remotes/origin/my-branch', false, 'remote-commit-hash');

			const remotes = [remote];

			// Expect fetch to be called
			repository.expectFetch('origin', 'my-branch');

			await checkout(pullRequest, remotes);

			// Verify that the original local branch is preserved
			const originalBranch = await repository.getBranch('my-branch');
			assert.strictEqual(originalBranch.commit, 'local-commit-hash', 'Original branch should be preserved');

			// Verify that a unique branch was created with the correct commit
			const uniqueBranch = await repository.getBranch('pr/me/100');
			assert.strictEqual(uniqueBranch.commit, 'remote-commit-hash', 'Unique branch should have remote commit');
			assert.strictEqual(repository.state.HEAD?.name, 'pr/me/100', 'Should check out the unique branch');
		});

		it('checks out and pulls an existing branch that is only behind the PR head', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(100)
					.user(u => u.login('me'))
					.base(b => {
						(b.repo)(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
					})
					.head(h => {
						h.repo(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
						h.ref('my-branch');
					})
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			await repository.createBranch('my-branch', false, 'local-commit-hash');
			await repository.createBranch('refs/remotes/origin/my-branch', false, 'remote-commit-hash');
			await repository.setBranchUpstream('my-branch', 'refs/remotes/origin/my-branch');
			Object.assign(await repository.getBranch('my-branch'), { ahead: 0, behind: 1 });
			await repository.createBranch('other-branch', true, 'other-commit-hash');

			repository.expectFetch('origin', 'my-branch');
			repository.expectPull();
			const pull = sinon.spy(repository, 'pull');

			await checkout(pullRequest, [remote]);

			assert.strictEqual(repository.state.HEAD?.name, 'my-branch', 'Should check out the existing branch');
			assert.strictEqual(pull.calledOnce, true, 'Should fast-forward the existing branch');
			await assert.rejects(repository.getBranch('pr/me/100'), 'Should not create a unique branch');
			assert.strictEqual(await repository.getConfig('branch.my-branch.github-pr-owner-number'), 'owner#name#100');
		});

		it('pulls an already checked out branch that is only behind the PR head', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(100)
					.user(u => u.login('me'))
					.base(b => {
						(b.repo)(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
					})
					.head(h => {
						h.repo(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
						h.ref('my-branch');
					})
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			await repository.createBranch('my-branch', true, 'local-commit-hash');
			await repository.createBranch('refs/remotes/origin/my-branch', false, 'remote-commit-hash');
			await repository.setBranchUpstream('my-branch', 'refs/remotes/origin/my-branch');
			Object.assign(await repository.getBranch('my-branch'), { ahead: 0, behind: 1 });

			repository.expectFetch('origin', 'my-branch');
			repository.expectPull();
			const checkoutBranch = sinon.spy(repository, 'checkout');
			const pull = sinon.spy(repository, 'pull');

			await checkout(pullRequest, [remote]);

			assert.strictEqual(checkoutBranch.called, false, 'Should not check out the current branch again');
			assert.strictEqual(pull.calledOnce, true, 'Should fast-forward the current branch');
			await assert.rejects(repository.getBranch('pr/me/100'), 'Should not create a unique branch');
			assert.strictEqual(await repository.getConfig('branch.my-branch.github-pr-owner-number'), 'owner#name#100');
		});

		it('creates a unique branch when the behind PR branch is checked out in another worktree', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(100)
					.user(u => u.login('me'))
					.base(b => {
						(b.repo)(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
					})
					.head(h => {
						h.repo(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
						h.ref('my-branch');
					})
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			await repository.createBranch('my-branch', false, 'local-commit-hash');
			await repository.createBranch('refs/remotes/origin/my-branch', false, 'remote-commit-hash');
			await repository.setBranchUpstream('my-branch', 'refs/remotes/origin/my-branch');
			Object.assign(await repository.getBranch('my-branch'), { ahead: 0, behind: 1 });
			repository.setWorktrees([{
				name: 'my-branch-worktree',
				path: 'C:\\repo-worktrees\\my-branch',
				ref: 'refs/heads/my-branch',
				main: false,
				detached: false,
			}]);

			repository.expectFetch('origin', 'my-branch');
			const pull = sinon.spy(repository, 'pull');

			await checkout(pullRequest, [remote]);

			const originalBranch = await repository.getBranch('my-branch');
			assert.strictEqual(originalBranch.commit, 'local-commit-hash', 'Original branch should be preserved');
			const uniqueBranch = await repository.getBranch('pr/me/100');
			assert.strictEqual(uniqueBranch.commit, 'remote-commit-hash', 'Unique branch should have remote commit');
			assert.strictEqual(repository.state.HEAD?.name, 'pr/me/100', 'Should check out the unique branch');
			assert.strictEqual(pull.called, false, 'Should not pull a branch checked out in another worktree');
		});

		it('creates a unique branch even when currently checked out on conflicting local branch', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(100)
					.user(u => u.login('me'))
					.base(b => {
						(b.repo)(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
					})
					.head(h => {
						h.repo(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
						h.ref('my-branch');
					})
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			// Setup: local branch exists with different commit than remote AND is currently checked out
			await repository.createBranch('my-branch', true, 'local-commit-hash'); // checkout = true

			// Setup: remote branch has different commit
			await repository.createBranch('refs/remotes/origin/my-branch', false, 'remote-commit-hash');

			const remotes = [remote];

			// Expect fetch to be called
			repository.expectFetch('origin', 'my-branch');

			await checkout(pullRequest, remotes);

			// Verify that the original local branch is preserved with its commit
			const originalBranch = await repository.getBranch('my-branch');
			assert.strictEqual(originalBranch.commit, 'local-commit-hash', 'Original branch should be preserved');

			// Verify that a unique branch was created and checked out
			const uniqueBranch = await repository.getBranch('pr/me/100');
			assert.strictEqual(uniqueBranch.commit, 'remote-commit-hash', 'Unique branch should have remote commit');
			assert.strictEqual(repository.state.HEAD?.name, 'pr/me/100', 'Should check out the unique branch');
		});

		describe('new branch for a same-repository pull request', function () {
			async function createSameRepositoryPullRequest() {
				const url = 'git@github.com:owner/name.git';
				const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
				const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

				const prItem = convertRESTPullRequestToRawPullRequest(
					new PullRequestBuilder()
						.number(100)
						.user(u => u.login('me'))
						.base(b => {
							(b.repo)(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
						})
						.head(h => {
							h.repo(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
							h.ref('my-branch');
						})
						.build(),
					gitHubRepository,
				);

				await repository.createBranch('refs/remotes/origin/my-branch', false, 'remote-commit-hash');
				// Like `git fetch origin my-branch`, only update the remote-tracking branch; MockRepository.fetch would also create a local branch.
				const fetch = sinon.stub(repository, 'fetch').resolves();
				return { remote, fetch, pullRequest: new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem) };
			}

			it('creates the branch with the configured checkout branch name', async function () {
				const { remote, fetch, pullRequest } = await createSameRepositoryPullRequest();
				mockCheckoutBranchTitle(sinon, 'review/${number}', repository.rootUri);

				await checkout(pullRequest, [remote]);

				const branch = await repository.getBranch('review/100');
				assert.deepStrictEqual(
					{ fetches: fetch.args, head: repository.state.HEAD?.name, commit: branch.commit, upstream: branch.upstream, prMetadata: await repository.getConfig('branch.review/100.github-pr-owner-number') },
					{ fetches: [['origin', 'my-branch']], head: 'review/100', commit: 'remote-commit-hash', upstream: { remote: 'origin', name: 'my-branch' }, prMetadata: 'owner#name#100' },
				);
				await assert.rejects(repository.getBranch('my-branch'), 'Should not create a branch named after the PR head');
			});

			it('keeps the pull request branch name when no checkout branch name is configured', async function () {
				const { remote, fetch, pullRequest } = await createSameRepositoryPullRequest();

				await checkout(pullRequest, [remote]);

				const branch = await repository.getBranch('my-branch');
				assert.deepStrictEqual(
					{ fetches: fetch.args, head: repository.state.HEAD?.name, commit: branch.commit, upstream: branch.upstream, prMetadata: await repository.getConfig('branch.my-branch.github-pr-owner-number') },
					{ fetches: [['origin', 'my-branch']], head: 'my-branch', commit: 'remote-commit-hash', upstream: { remote: 'origin', name: 'my-branch' }, prMetadata: 'owner#name#100' },
				);
			});
		});
	});

	describe('checkoutFromFork', function () {
		function createForkPullRequest() {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('elsewhere', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);
			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(100)
					.user(u => u.login('me'))
					.base(b => {
						(b.repo)(r => (<RepositoryBuilder>r).clone_url('git@github.com:owner/name.git'));
					})
					.head(h => {
						h.repo(r => (<RepositoryBuilder>r).clone_url('git@github.com:you/name.git'));
						h.ref('my-branch');
					})
					.build(),
				gitHubRepository,
			);
			return {
				remote,
				pullRequest: new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem),
			};
		}

		it('fetches, checks out, and configures a branch from a fork', async function () {
			sinon.stub(vscode.workspace, 'isResourceTrusted').resolves(true);
			const { remote, pullRequest } = createForkPullRequest();

			repository.expectFetch('you', 'my-branch:pr/me/100');
			repository.expectPull(true);

			await checkout(pullRequest, [remote]);

			assert.deepStrictEqual(repository.state.remotes, [
				{
					name: 'you',
					fetchUrl: 'git@github.com:you/name',
					pushUrl: 'git@github.com:you/name',
					isReadOnly: false,
				},
			]);
			assert.deepStrictEqual(repository.state.HEAD, {
				type: RefType.Head,
				name: 'pr/me/100',
				commit: undefined,
				upstream: {
					remote: 'you',
					name: 'my-branch',
				},
			});
			assert.strictEqual(await repository.getConfig('branch.pr/me/100.github-pr-owner-number'), 'owner#name#100');
		});

		it('stops before checking out and removes the PR fork remote when trust is revoked during fetch', async function () {
			const trusted = sinon.stub(vscode.workspace, 'isResourceTrusted').resolves(true);
			const { remote, pullRequest } = createForkPullRequest();
			await repository.createBranch('main', true, 'main-sha');
			const originalFetch = repository.fetch.bind(repository);
			repository.expectFetch('you', 'my-branch:pr/me/100');
			sinon.stub(repository, 'fetch').callsFake(async (r, ref) => {
				await originalFetch(r, ref);
				trusted.resolves(false);
			});

			await assert.rejects(checkout(pullRequest, [remote]), /Pull request #100 is no longer trusted\./);

			assert.strictEqual(repository.state.HEAD?.name, 'main');
			assert.deepStrictEqual(repository.state.remotes, []);
			assert.strictEqual(await repository.getConfig('branch.pr/me/100.github-pr-owner-number'), '');
			await assert.rejects(repository.getBranch('pr/me/100'));
		});

		it('associates the fork branch with the PR before setting upstream', async function () {
			sinon.stub(vscode.workspace, 'isResourceTrusted').resolves(true);
			const { remote, pullRequest } = createForkPullRequest();
			repository.expectFetch('you', 'my-branch:pr/me/100');
			sinon.stub(repository, 'setBranchUpstream').rejects(new Error('Git config failed'));

			await assert.rejects(checkout(pullRequest, [remote]), /Git config failed/);

			assert.strictEqual(repository.state.HEAD?.name, 'pr/me/100');
			assert.strictEqual(await repository.getConfig('branch.pr/me/100.github-pr-owner-number'), 'owner#name#100');
		});

		it('stops before reconnecting an existing fork branch when trust is revoked during fetch', async function () {
			const trusted = sinon.stub(vscode.workspace, 'isResourceTrusted').resolves(true);
			const { remote, pullRequest } = createForkPullRequest();
			await repository.createBranch('main', true, 'main-sha');
			await repository.createBranch('pr/me/100', false, 'local-sha');
			await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest, 'pr/me/100');
			sinon.stub(repository, 'fetch').callsFake(async () => {
				trusted.resolves(false);
			});
			const setUpstream = sinon.spy(repository, 'setBranchUpstream');

			await assert.rejects(checkout(pullRequest, [remote]), /Pull request #100 is no longer trusted\./);

			assert.ok(setUpstream.notCalled);
			assert.strictEqual(repository.state.HEAD?.name, 'main');
			assert.deepStrictEqual(repository.state.remotes, []);
		});
	});

	describe('calculateUniqueBranchNameForPR', function () {
		it('uses default template to create branch name', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(42)
					.user(u => u.login('testuser'))
					.title('Add new feature')
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			const branchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
			assert.strictEqual(branchName, 'pr/testuser/42', 'Should use default template');
		});

		it('uses custom template with ${owner} and ${number}', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(42)
					.user(u => u.login('testuser'))
					.title('Add new feature')
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			// Set custom template
			const configStub = sinon.stub().returns('feature/${owner}-${number}');
			sinon.stub(vscode.workspace, 'getConfiguration').returns({
				get: configStub,
			} as any);

			const branchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
			assert.strictEqual(branchName, 'feature/testuser-42', 'Should use custom template with ${owner} and ${number}');
		});

		it('uses custom template with ${title}', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(42)
					.user(u => u.login('testuser'))
					.title('Add new feature')
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			// Set custom template
			const configStub = sinon.stub().returns('pr-${number}-${title}');
			sinon.stub(vscode.workspace, 'getConfiguration').returns({
				get: configStub,
			} as any);

			const branchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
			assert.strictEqual(branchName, 'pr-42-Add-new-feature', 'Should use custom template with sanitized title');
		});

		it('uses the template of the repository folder and drops characters git rejects from the title', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(42)
					.user(u => u.login('testuser'))
					.title('Support Result<T> | Option<T>')
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);
			mockCheckoutBranchTitle(sinon, 'review/${number}/${title}', repository.rootUri);

			const branchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
			assert.strictEqual(branchName, 'review/42/Support-ResultT-OptionT');
		});

		for (const { template, title, expected } of [
			{ template: '${title}', title: '- Update dependencies', expected: 'Update-dependencies' },
			{ template: '${sanitizedLowercaseTitle}', title: '-- Update Dependencies', expected: 'update-dependencies' },
			{ template: 'review/${number}/${title}', title: '???', expected: 'review/42/42' },
			{ template: '${sanitizedLowercaseTitle}', title: '- ?', expected: '42' },
		]) {
			it(`creates a branch name git accepts from template '${template}' and title '${title}'`, async function () {
				const url = 'git@github.com:owner/name.git';
				const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
				const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

				const prItem = convertRESTPullRequestToRawPullRequest(
					new PullRequestBuilder()
						.number(42)
						.user(u => u.login('testuser'))
						.title(title)
						.build(),
					gitHubRepository,
				);

				const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);
				mockCheckoutBranchTitle(sinon, template, repository.rootUri);

				const branchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
				assert.strictEqual(branchName, expected);
			});
		}

		it('creates unique branch name when branch already exists', async function () {
			const url = 'git@github.com:owner/name.git';
			const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
			const gitHubRepository = new MockGitHubRepository(remote, credentialStore, telemetry, sinon);

			const prItem = convertRESTPullRequestToRawPullRequest(
				new PullRequestBuilder()
					.number(42)
					.user(u => u.login('testuser'))
					.title('Add new feature')
					.build(),
				gitHubRepository,
			);

			const pullRequest = new PullRequestModel(credentialStore, telemetry, gitHubRepository, remote, prItem);

			// Create existing branch with the same name
			await repository.createBranch('pr/testuser/42', false, 'some-commit-hash');

			const branchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
			assert.strictEqual(branchName, 'pr/testuser/42-1', 'Should append -1 when branch exists');
		});
	});

	describe('associateBranchWithPullRequest', function () {
		const pullRequest = (number: number) => ({
			number,
			base: {
				repositoryCloneUrl: {
					owner: 'owner',
					repositoryName: 'name',
				},
			},
		}) as PullRequestModel;

		it('replaces pull request metadata instead of appending values', async function () {
			await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest(100), 'feature');
			await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest(100), 'feature');
			await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest(101), 'feature');

			const key = 'branch.feature.github-pr-owner-number';
			assert.deepStrictEqual((await repository.getConfigs()).filter(config => config.key === key), [
				{ key, value: 'owner#name#101' },
			]);
		});

		it('does not append metadata during concurrent associations', async function () {
			await Promise.all([
				PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest(100), 'feature'),
				PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest(100), 'feature'),
			]);

			const key = 'branch.feature.github-pr-owner-number';
			assert.deepStrictEqual((await repository.getConfigs()).filter(config => config.key === key), [
				{ key, value: 'owner#name#100' },
			]);
		});

		it('does not append to existing duplicate metadata', async function () {
			const key = 'branch.feature.github-pr-owner-number';
			await repository.setConfig(key, 'owner#name#100');
			await repository.setConfig(key, 'owner#name#100');

			await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest(100), 'feature');

			assert.strictEqual((await repository.getConfigs()).filter(config => config.key === key).length, 2);
		});
	});

	describe('associateBaseBranchWithBranch', function () {
		it('replaces base branch metadata instead of appending values', async function () {
			await PullRequestGitHelper.associateBaseBranchWithBranch(repository, 'feature', { owner: 'owner', repo: 'name', branch: 'main' });
			await PullRequestGitHelper.associateBaseBranchWithBranch(repository, 'feature', { owner: 'owner', repo: 'name', branch: 'main' });
			await PullRequestGitHelper.associateBaseBranchWithBranch(repository, 'feature', { owner: 'owner', repo: 'name', branch: 'next' });

			const key = 'branch.feature.github-pr-base-branch';
			assert.deepStrictEqual((await repository.getConfigs()).filter(config => config.key === key), [
				{ key, value: 'owner#name#next' },
			]);
		});
	});

	describe('getMatchingPullRequestMetadataForBranches', function () {
		it('returns the highest-numbered PR when duplicate config entries exist for the branch', async function () {
			// Simulate the case where a branch name has been associated with multiple
			// PRs over time and `git config --get-all` returns duplicate entries.
			// The helper should prefer the most recent association (highest PR
			// number for the same owner/repo), not the lowest.
			sinon.stub(repository, 'getConfigs').resolves([
				{ key: 'branch.feature.github-pr-owner-number', value: 'owner#name#5' },
				{ key: 'branch.feature.github-pr-owner-number', value: 'owner#name#42' },
				{ key: 'branch.feature.github-pr-owner-number', value: 'other#name#42' },
				{ key: 'branch.feature.github-pr-owner-number', value: 'owner#name#17' },
				{ key: 'branch.other.github-pr-owner-number', value: 'owner#name#999' },
			]);

			const metadata = await PullRequestGitHelper.getMatchingPullRequestMetadataForBranches(repository, ['feature']);

			assert.deepStrictEqual(metadata.get('feature'), {
				owner: 'owner',
				repositoryName: 'name',
				prNumber: 42,
			});
		});

		it('ignores entries whose PR number is not a finite integer', async function () {
			// Malformed config values (e.g. `owner#name#abc`) parse to a metadata
			// object with `prNumber: NaN`. Such entries must be filtered out so
			// they do not poison the numeric sort and cause invalid metadata to
			// be returned in preference to a valid entry.
			sinon.stub(repository, 'getConfigs').resolves([
				{ key: 'branch.feature.github-pr-owner-number', value: 'owner#name#abc' },
				{ key: 'branch.feature.github-pr-owner-number', value: 'owner#name#7' },
			]);

			const metadata = await PullRequestGitHelper.getMatchingPullRequestMetadataForBranches(repository, ['feature']);

			assert.deepStrictEqual(metadata.get('feature'), {
				owner: 'owner',
				repositoryName: 'name',
				prNumber: 7,
			});
		});

		it('returns undefined when no config entries parse to valid metadata', async function () {
			sinon.stub(repository, 'getConfigs').resolves([
				{ key: 'branch.feature.github-pr-owner-number', value: 'owner#name#abc' },
				{ key: 'branch.feature.github-pr-owner-number', value: 'not-valid' },
			]);

			const metadata = await PullRequestGitHelper.getMatchingPullRequestMetadataForBranches(repository, ['feature']);

			assert.strictEqual(metadata.get('feature'), undefined);
		});
	});
});
