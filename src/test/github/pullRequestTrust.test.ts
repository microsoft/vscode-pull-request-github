/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { GitErrorCodes } from '../../api/api1';
import { GitHubServerType } from '../../common/authentication';
import { GitHubRef } from '../../common/githubRef';
import { Protocol } from '../../common/protocol';
import { GitHubRemote } from '../../common/remote';
import { CredentialStore } from '../../github/credentials';
import { PullRequestGitHelper } from '../../github/pullRequestGitHelper';
import { PullRequestModel } from '../../github/pullRequestModel';
import { confirmForkTrust, watchForkTrust } from '../../github/pullRequestTrust';
import { convertRESTPullRequestToRawPullRequest } from '../../github/utils';
import { PullRequestBuilder } from '../builders/rest/pullRequestBuilder';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockGitHubRepository } from '../mocks/mockGitHubRepository';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';

describe('Pull request fork trust', () => {
	const sandbox = createSandbox();
	let context: MockExtensionContext;
	let pr: PullRequestModel;
	let trust: SinonStub;
	let warning: SinonStub;
	let error: SinonStub;

	function ref(url: string) {
		return new GitHubRef('feature', 'owner:feature', 'sha', url, 'owner', 'repo', false);
	}

	beforeEach(() => {
		MockCommandRegistry.install(sandbox);
		context = new MockExtensionContext();
		const telemetry = new MockTelemetry();
		const credentials = new CredentialStore(telemetry, context);
		const url = 'https://github.com/upstream/repo';
		const remote = new GitHubRemote('origin', url, new Protocol(url), GitHubServerType.GitHubDotCom);
		const github = new MockGitHubRepository(remote, credentials, telemetry, sandbox);
		const item = convertRESTPullRequestToRawPullRequest(new PullRequestBuilder().number(42).build(), github);
		pr = new PullRequestModel(credentials, telemetry, github, remote, item);
		pr.head = ref('https://github.com/fork/repo');
		pr.base = ref(url);
		context.subscriptions.push(pr, github, credentials);
		trust = sandbox.stub(vscode.workspace, 'requestResourceTrust').resolves(false);
		warning = sandbox.stub(vscode.window, 'showWarningMessage').resolves(undefined);
		error = sandbox.stub(vscode.window, 'showErrorMessage').resolves(undefined);
	});

	afterEach(() => {
		context.dispose();
		sandbox.restore();
	});

	it('keeps the upstream branch explanation when the fork was deleted', async () => {
		pr.head = null;
		assert.strictEqual(await confirmForkTrust(pr), false);
		assert.ok(warning.calledOnce);
		assert.ok(warning.firstCall.args.includes('Open on GitHub'));
		assert.ok(trust.notCalled);
	});

	it('rejects incomplete or relative repository identities without requesting trust', async () => {
		for (const url of ['https://host.example/repo', 'https://host.example/../repo', 'https://host.example/owner/..', 'https://host.example/owner/repo%23name']) {
			pr.head = ref(url);
			assert.strictEqual(await confirmForkTrust(pr), false, url);
		}
		pr.head = ref('https://github.com/fork/repo');
		sandbox.stub(pr, 'base').value(undefined);
		assert.strictEqual(await confirmForkTrust(pr), false);
		assert.ok(error.called);
		assert.ok(trust.notCalled);
	});

	it('recognizes public SSH aliases but distinguishes Enterprise ports and deployment paths', async () => {
		pr.head = ref('git@ssh.github.com:Upstream/REPO.git');
		assert.ok(await confirmForkTrust(pr));
		assert.ok(trust.notCalled);
		const source = 'https://host.example:8443/site/owner/my_repo';
		pr.head = ref(source);
		for (const base of ['https://host.example:8443/other/owner/my_repo', 'https://host.example:9443/site/owner/my_repo']) {
			pr.base = ref(base);
			assert.strictEqual(await confirmForkTrust(pr), false);
			assert.strictEqual(trust.lastCall.args[0].uri.toString(), source);
			assert.ok(trust.lastCall.args[0].message.includes('`' + source + '`'));
		}
		assert.ok(trust.calledTwice);
	});

	it('fails closed without a second approval path when the trust service fails', async () => {
		trust.rejects(new Error('Service unavailable'));
		assert.strictEqual(await confirmForkTrust(pr), false);
		assert.ok(warning.notCalled);
		assert.ok(error.calledOnce);
	});

	describe('revocation while checked out', () => {
		let repo: MockRepository;
		let trusted: SinonStub;
		let stash: SinonStub;
		let close: SinonStub;
		let changes: vscode.EventEmitter<void>;
		let listener: vscode.Disposable;

		beforeEach(async () => {
			changes = new vscode.EventEmitter<void>();
			sandbox.stub(vscode.workspace, 'onDidChangeWorkspaceTrustedFolders').value(changes.event);
			trusted = sandbox.stub(vscode.workspace, 'isResourceTrusted').resolves(true);
			close = sandbox.stub(vscode.commands, 'executeCommand').callThrough().withArgs('workbench.action.closeFolder').resolves();
			sandbox.stub(vscode.window, 'showInformationMessage').resolves();
			stash = sandbox.stub().resolves();
			repo = Object.assign(new MockRepository(), { createStash: stash });
			await repo.addRemote('origin', 'https://github.com/upstream/repo');
			await repo.addRemote('fork', 'https://github.com/fork/repo');
			await repo.setConfig('remote.fork.github-pr-remote', 'true');
			await repo.addRemote('manual-fork', 'git@github.com:fork/repo');
			await repo.createBranch('main', false);
			await repo.createBranch('pr/fork/42', true, 'local-commit');
			context.subscriptions.push(changes);
			startWatching();
		});

		function startWatching() {
			const watcher = watchForkTrust(pr, repo);
			assert.ok(watcher);
			listener = watcher;
			context.subscriptions.push(listener);
		}

		async function revoke() {
			trusted.resolves(false);
			changes.fire();
			await new Promise<void>(resolve => setImmediate(resolve));
		}

		it('recovers once when the initial trust check and an overlapping event both report untrusted', async () => {
			listener.dispose();
			trusted.resolves(false);
			const checkout = sandbox.spy(repo, 'checkout');
			startWatching();
			changes.fire();
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.ok(warning.calledOnce);
			assert.ok(checkout.calledOnceWithExactly('main'));
			assert.deepStrictEqual(repo.state.remotes.map(remote => remote.name), ['origin', 'manual-fork']);
		});

		it('ignores a failed initial read but recovers on the first explicit false', async () => {
			listener.dispose();
			trusted.rejects(new Error('Trust service unavailable'));
			startWatching();
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.ok(warning.notCalled);
			await revoke();
			assert.ok(warning.calledOnce);
			assert.strictEqual(repo.state.HEAD?.name, 'main');
		});

		it('still switches to the default branch if a trust read fails during recovery', async () => {
			const getBranch = repo.getBranch.bind(repo);
			sandbox.stub(repo, 'getBranch').callsFake(async name => {
				trusted.rejects(new Error('Trust service unavailable'));
				return getBranch(name);
			});
			await revoke();
			assert.ok(warning.calledOnce);
			assert.strictEqual(repo.state.HEAD?.name, 'main');
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin', 'fork', 'manual-fork']);
			assert.ok(close.notCalled);
		});

		it('retries recovery on a later untrusted event if an earlier recovery did not leave the fork', async () => {
			const checkout = sandbox.stub(repo, 'checkout').callThrough();
			checkout.onFirstCall().rejects(new Error('Branch in use by another worktree'));
			await revoke();
			assert.ok(warning.calledOnce);
			assert.strictEqual(repo.state.HEAD?.name, 'pr/fork/42');
			assert.ok(close.calledOnce);

			await revoke();
			assert.ok(warning.calledTwice);
			assert.strictEqual(repo.state.HEAD?.name, 'main');
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin', 'manual-fork']);
		});

		it('does not switch or stash when trust is restored during the default branch lookup', async () => {
			const getBranch = repo.getBranch.bind(repo);
			sandbox.stub(repo, 'getBranch').callsFake(async name => {
				trusted.resolves(true);
				return getBranch(name);
			});
			const checkout = sandbox.spy(repo, 'checkout');
			const remove = sandbox.spy(repo, 'removeRemote');
			await revoke();
			assert.ok(warning.calledOnce);
			assert.ok(checkout.notCalled);
			assert.ok(stash.notCalled);
			assert.ok(remove.notCalled);
			assert.ok(close.notCalled);
		});

		it('leaves the new branch alone if HEAD changes during the last trust read', async () => {
			const getBranch = repo.getBranch.bind(repo);
			sandbox.stub(repo, 'getBranch').callsFake(async name => {
				trusted.callsFake(async () => {
					await repo.createBranch('other', true);
					trusted.resolves(false);
					return false;
				});
				return getBranch(name);
			});
			const checkout = sandbox.spy(repo, 'checkout');
			await revoke();
			assert.strictEqual(repo.state.HEAD?.name, 'other');
			assert.ok(checkout.notCalled);
			assert.ok(close.notCalled);
		});

		it('does not stash edits if trust is restored during a failed checkout', async () => {
			sandbox.stub(repo, 'checkout').callsFake(async () => {
				trusted.resolves(true);
				throw Object.assign(new Error('Dirty'), { gitErrorCode: GitErrorCodes.DirtyWorkTree });
			});
			await revoke();
			assert.ok(stash.notCalled);
			assert.ok(close.notCalled);
			assert.ok(error.notCalled);
		});

		it('ignores unrelated events, switches back once, and removes only the PR-created fork remote', async () => {
			changes.fire();
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.ok(warning.notCalled);
			const revocation = revoke();
			changes.fire();
			await revocation;
			assert.ok(warning.calledOnce);
			assert.ok(warning.firstCall.args[1].modal);
			assert.strictEqual(warning.firstCall.args[2], 'Switch to Default Branch');
			assert.strictEqual(warning.firstCall.args[3], 'Trust Fork Again');
			assert.strictEqual(repo.state.HEAD?.name, 'main');
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin', 'manual-fork']);
			assert.ok(stash.notCalled);
			assert.ok(close.notCalled);
		});

		it('still detects revocation after a transient trust read failure', async () => {
			trusted.rejects(new Error('Transient failure'));
			changes.fire();
			await new Promise<void>(resolve => setImmediate(resolve));
			assert.ok(warning.notCalled);

			await revoke();
			assert.ok(warning.calledOnce);
			assert.strictEqual(repo.state.HEAD?.name, 'main');
		});

		it('reconnects the original local branch when checking out a fork again after revocation', async () => {
			await repo.removeRemote('manual-fork');
			const branch = 'pr/fork/42';
			// Git removes the upstream settings with the remote, but retains the pull request association.
			await PullRequestGitHelper.associateBranchWithPullRequest(repo, pr, branch);
			await revoke();
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin']);

			trust.resolves(true);
			trusted.resolves(true);
			assert.ok(await confirmForkTrust(pr));
			const fetch = sandbox.spy(repo, 'fetch');
			const reconnect = sandbox.spy(repo, 'setBranchUpstream');
			const checkout = sandbox.spy(repo, 'checkout');
			repo.expectFetch('fork', '+refs/heads/feature:refs/remotes/fork/feature');
			await PullRequestGitHelper.fetchAndCheckout(repo, [], pr, { report: () => undefined });

			assert.ok(fetch.calledOnce);
			assert.ok(reconnect.calledOnceWithExactly(branch, 'refs/remotes/fork/feature'));
			assert.ok(reconnect.calledBefore(checkout));
			assert.ok(checkout.calledOnceWithExactly(branch));
			assert.strictEqual(repo.state.HEAD?.commit, 'local-commit');
			assert.deepStrictEqual(repo.state.HEAD?.upstream, { remote: 'fork', name: 'feature' });
		});

		it('preserves the remote if trust is restored while switching branches', async () => {
			const checkout = repo.checkout.bind(repo);
			sandbox.stub(repo, 'checkout').callsFake(async branch => {
				await checkout(branch);
				trusted.resolves(true);
				changes.fire();
			});
			const remove = sandbox.spy(repo, 'removeRemote');
			await revoke();
			assert.strictEqual(repo.state.HEAD?.name, 'main');
			assert.ok(remove.notCalled);
		});

		it('keeps the remote if the final trust check fails', async () => {
			const getConfig = repo.getConfig.bind(repo);
			sandbox.stub(repo, 'getConfig').callsFake(async key => {
				trusted.rejects(new Error('Trust service unavailable'));
				return getConfig(key);
			});
			const remove = sandbox.spy(repo, 'removeRemote');
			await revoke();
			assert.strictEqual(repo.state.HEAD?.name, 'main');
			assert.ok(remove.notCalled);
		});

		it('keeps the branch and fork remote only if VS Code grants trust again', async () => {
			warning.resolves('Trust Fork Again');
			trust.resolves(true);
			await revoke();
			assert.ok(trust.calledOnce);
			assert.strictEqual(trust.firstCall.args[0].uri.toString(), 'vscode-vfs://github/fork/repo');
			assert.strictEqual(repo.state.HEAD?.name, 'pr/fork/42');
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin', 'fork', 'manual-fork']);
		});

		it('stashes tracked and untracked edits and retries if restoring trust is declined', async () => {
			warning.resolves('Trust Fork Again');
			const checkout = sandbox.stub(repo, 'checkout').callThrough();
			checkout.onFirstCall().rejects(Object.assign(new Error('Dirty'), { gitErrorCode: GitErrorCodes.DirtyWorkTree }));
			await revoke();
			assert.ok(trust.calledOnce);
			assert.ok(stash.calledOnce);
			assert.strictEqual(stash.firstCall.args[0].includeUntracked, true);
			assert.ok(checkout.calledTwice);
			assert.strictEqual(repo.state.HEAD?.name, 'main');
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin', 'manual-fork']);
			assert.ok(close.notCalled);
		});

		it('removes the PR fork remote, warns, and closes the workspace if Git cannot leave the fork', async () => {
			const removeRemote = sandbox.spy(repo, 'removeRemote');
			sandbox.stub(repo, 'checkout').rejects(new Error('Branch in use by another worktree'));
			await revoke();
			assert.ok(stash.notCalled);
			assert.ok(removeRemote.calledOnceWithExactly('fork'));
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin', 'manual-fork']);
			assert.ok(error.calledOnce);
			assert.ok(close.calledOnceWithExactly('workbench.action.closeFolder'));
			assert.ok(removeRemote.calledBefore(close));
			assert.ok(error.calledBefore(close));
		});

		it('does not retry checkout if preserving local edits fails', async () => {
			const checkout = sandbox.stub(repo, 'checkout').rejects(Object.assign(new Error('Dirty'), { gitErrorCode: GitErrorCodes.DirtyWorkTree }));
			stash.rejects(new Error('Cannot create stash'));
			await revoke();
			assert.ok(checkout.calledOnce);
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin', 'manual-fork']);
			assert.ok(error.calledOnce);
			assert.ok(close.calledOnceWithExactly('workbench.action.closeFolder'));
		});

		it('cleans up the revoked remote even if a branch change disposes the watcher during the warning', async () => {
			warning.callsFake(async () => {
				await repo.createBranch('other', true);
				listener.dispose();
			});
			await revoke();
			assert.strictEqual(repo.state.HEAD?.name, 'other');
			assert.deepStrictEqual(repo.state.remotes.map(r => r.name), ['origin', 'manual-fork']);
			assert.ok(close.notCalled);
		});

		it('removes an Enterprise SSH PR fork remote when the HTTPS fork URI is revoked', async () => {
			listener.dispose();
			pr.base = ref('https://host.example:8443/deployment/upstream/repo');
			pr.head = ref('https://host.example:8443/deployment/enterprise-fork/repo');
			const enterpriseRepo = new MockRepository();
			await enterpriseRepo.addRemote('origin', 'git@host.example:upstream/repo');
			await enterpriseRepo.addRemote('enterprise-fork', 'git@host.example:enterprise-fork/repo');
			await enterpriseRepo.setConfig('remote.enterprise-fork.github-pr-remote', 'true');
			await enterpriseRepo.createBranch('main', false);
			await enterpriseRepo.createBranch('pr/enterprise-fork/42', true);
			const enterpriseWatcher = watchForkTrust(pr, enterpriseRepo);
			assert.ok(enterpriseWatcher);
			context.subscriptions.push(enterpriseWatcher);

			await revoke();
			assert.strictEqual(enterpriseRepo.state.HEAD?.name, 'main');
			assert.deepStrictEqual(enterpriseRepo.state.remotes.map(r => r.name), ['origin']);
		});
	});
});
