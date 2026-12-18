/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { SinonSandbox, SinonStub, createSandbox } from 'sinon';
import * as vscode from 'vscode';
import { Status } from '../../api/api1';
import * as PersistentState from '../../common/persistentState';
import { Protocol } from '../../common/protocol';
import { autoStashBeforeCheckout, deferAutoStashRestore, getAutoStashes, resetAutoStashForTesting, restoreAutoStashes } from '../../github/autoStash';
import { ReviewManager } from '../../view/reviewManager';
import { ReviewsManager } from '../../view/reviewsManager';
import { MockExtensionContext } from '../mocks/mockExtensionContext';
import { MockRepository } from '../mocks/mockRepository';
import { MockTelemetry } from '../mocks/mockTelemetry';

describe('Auto-stash on checkout', function () {
	let sinon: SinonSandbox;
	let repository: MockRepository;
	// The repository's stash list, newest first, as `git stash list` shows it.
	let stashList: string[];
	let createStash: SinonStub;
	let popStash: SinonStub;
	let getCommit: SinonStub;
	let showInformationMessage: SinonStub;
	let showWarningMessage: SinonStub;
	let showErrorMessage: SinonStub;

	function makeDirty() {
		(repository.state as any).workingTreeChanges = [{
			uri: vscode.Uri.file('/root/file.ts'),
			originalUri: vscode.Uri.file('/root/file.ts'),
			renameUri: undefined,
			status: Status.MODIFIED,
		}];
	}

	function makeClean() {
		(repository.state as any).workingTreeChanges = [];
		(repository.state as any).indexChanges = [];
	}

	async function checkout(branch: string) {
		makeClean();
		await repository.createBranch(branch, true);
	}

	/** Reads `stash@{n}` and fails past the end of the stash list as the built-in Git extension does. */
	async function readStash(ref: string) {
		const match = /^stash@\{(\d+)\}$/.exec(ref);
		const message = match ? stashList[Number(match[1])] : undefined;
		if (message === undefined) {
			const error: Error & { stderr?: string } = new Error('Failed to execute git');
			error.stderr = stashList.length === 0
				? `fatal: bad revision '${ref}'\n`
				: `fatal: log for 'stash' only has ${stashList.length} entries\n`;
			throw error;
		}
		return { hash: `hash of ${message}`, message, parents: [] };
	}

	/** A pull request whose head is in the base repository, so no fork trust is asked. */
	function pullRequest(number: number) {
		const repositoryCloneUrl = new Protocol('https://github.com/owner/repo');
		return { number, githubRepository: {}, validatePullRequestModel: () => true, head: { repositoryCloneUrl }, base: { repositoryCloneUrl } } as any;
	}

	beforeEach(async function () {
		sinon = createSandbox();
		resetAutoStashForTesting();
		PersistentState.init(new MockExtensionContext());
		repository = new MockRepository();
		await repository.createBranch('main', true);
		stashList = [];

		createStash = sinon.stub().callsFake(async (options?: { message?: string }) => {
			if (repository.state.workingTreeChanges.length === 0 && repository.state.indexChanges.length === 0) {
				throw new Error('No local changes to save');
			}
			stashList.unshift(`On ${repository.state.HEAD?.name}: ${options?.message ?? 'WIP'}`);
			makeClean();
		});
		popStash = sinon.stub().callsFake(async (index: number = 0) => {
			if (index >= stashList.length) {
				throw new Error('No stash found.');
			}
			stashList.splice(index, 1);
		});
		(repository as any).createStash = createStash;
		(repository as any).popStash = popStash;
		getCommit = sinon.stub(repository, 'getCommit').callsFake(readStash);
		// Git reads HEAD again from the repository, not from its cached state.
		sinon.stub(repository, 'getBranch').callThrough()
			.withArgs('HEAD').callsFake(async () => repository.state.HEAD!);
		sinon.stub(repository, 'add').resolves();

		// The interactive commands of the built-in Git extension, as the user sees them: `git.stash`
		// resolves `false` when the user cancels its message prompt, `git.stashPop` opens a picker.
		const executeCommand = sinon.stub(vscode.commands, 'executeCommand').callThrough();
		executeCommand.withArgs('git.stash').resolves(false);
		executeCommand.withArgs('git.stashPop').resolves(undefined);

		showInformationMessage = sinon.stub(vscode.window, 'showInformationMessage').resolves(undefined);
		showWarningMessage = sinon.stub(vscode.window, 'showWarningMessage').resolves(undefined);
		showErrorMessage = sinon.stub(vscode.window, 'showErrorMessage').resolves(undefined);
		sinon.stub(vscode.workspace, 'getConfiguration').callThrough()
			.withArgs('githubPullRequests').returns({
				get: (key: string, defaultValue?: unknown) => key === 'autoStashOnCheckout' ? true : defaultValue,
			} as any);
	});

	afterEach(function () {
		resetAutoStashForTesting();
		sinon.restore();
	});

	it('stashes without the uncommitted changes prompt when checking out from the pull request view', async function () {
		makeDirty();
		// What the user would pick if the uncommitted changes prompt still showed.
		showInformationMessage.resolves('Stash changes');
		// The checkout of the pull request.
		const withProgress = sinon.stub(vscode.window, 'withProgress').callsFake(() => checkout('pr-a'));
		const reviewsManager = { _telemetry: new MockTelemetry(), _reviewManagers: [] } as unknown as ReviewsManager;

		await ReviewsManager.prototype.switchToPr.call(reviewsManager, { repository } as any, pullRequest(1), repository, false);

		assert.deepStrictEqual({
			promptShown: showInformationMessage.called,
			createStashCalls: createStash.callCount,
			checkoutStarted: withProgress.called,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			promptShown: false,
			createStashCalls: 1,
			checkoutStarted: true,
			tracked: ['main'],
		});
	});

	it('restores the stash after checking out a second pull request before returning', async function () {
		makeDirty();
		const first = await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		const second = await autoStashBeforeCheckout(repository, 2);
		await checkout('pr-b');
		await repository.checkout('main');
		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			results: [first, second],
			pops: popStash.args,
			stashList,
			tracked: getAutoStashes(repository),
		}, {
			results: ['stashed', 'nothing'],
			pops: [[0]],
			stashList: [],
			tracked: [],
		});
	});

	it('does not continue as if protected when the stash fails', async function () {
		makeDirty();
		createStash.rejects(new Error('Could not save index tree'));

		const result = await autoStashBeforeCheckout(repository, 1);

		assert.deepStrictEqual({
			result,
			tracked: getAutoStashes(repository),
			errorShown: showErrorMessage.callCount,
		}, {
			result: 'failed',
			tracked: [],
			errorShown: 1,
		});
	});

	it('pops only its own stash when other stashes exist', async function () {
		stashList.push('On main: my own work');
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		stashList.unshift('On pr-a: unrelated work');
		await repository.checkout('main');
		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			pops: popStash.args,
			stashList,
			tracked: getAutoStashes(repository),
		}, {
			pops: [[1]],
			stashList: ['On pr-a: unrelated work', 'On main: my own work'],
			tracked: [],
		});
	});

	it('keeps tracking the stash and warns when restoring it fails', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		popStash.rejects(new Error('Your local changes would be overwritten'));
		await repository.checkout('main');
		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			tracked: getAutoStashes(repository).map(entry => entry.branch),
			stashCount: stashList.length,
			warningShown: showWarningMessage.callCount,
		}, {
			tracked: ['main'],
			stashCount: 1,
			warningShown: 1,
		});
	});

	it('keeps the stash when another branch is checked out while the stash is looked up', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		await repository.checkout('main');
		// The pull request is checked out again while the stash list is read.
		getCommit.callsFake(async (ref: string) => {
			await repository.checkout('pr-a');
			return readStash(ref);
		});
		await restoreAutoStashes(repository, 'main');
		const whileMoved = { pops: popStash.args.length, tracked: getAutoStashes(repository).map(entry => entry.branch) };

		getCommit.callsFake(readStash);
		await repository.checkout('main');
		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			whileMoved,
			afterReturn: { pops: popStash.args, stashList, tracked: getAutoStashes(repository) },
		}, {
			whileMoved: { pops: 0, tracked: ['main'] },
			afterReturn: { pops: [[0]], stashList: [], tracked: [] },
		});
	});

	it('keeps the stash and warns when the stash list cannot be read', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		getCommit.rejects(new Error('spawn git EMFILE'));
		await repository.checkout('main');
		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			pops: popStash.callCount,
			stashCount: stashList.length,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
			warningShown: showWarningMessage.callCount,
		}, {
			pops: 0,
			stashCount: 1,
			tracked: ['main'],
			warningShown: 1,
		});
	});

	it('keeps the stash and warns when it is not among the stashes searched', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		// More newer stashes than the restore searches.
		stashList.unshift(...Array.from({ length: 50 }, (_, i) => `On pr-a: other work ${i}`));
		await repository.checkout('main');
		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			pops: popStash.callCount,
			stashCount: stashList.length,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
			warningShown: showWarningMessage.callCount,
		}, {
			pops: 0,
			stashCount: 51,
			tracked: ['main'],
			warningShown: 1,
		});
	});

	it('stops tracking the stash when it was removed outside of the extension', async function () {
		stashList.push('On main: my own work');
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		// The user pops the auto-stash themselves.
		stashList.shift();
		await repository.checkout('main');
		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			pops: popStash.callCount,
			stashList,
			tracked: getAutoStashes(repository),
			warningShown: showWarningMessage.callCount,
		}, {
			pops: 0,
			stashList: ['On main: my own work'],
			tracked: [],
			warningShown: 0,
		});
	});

	it('restores the stash when a newer stash is dropped while the stash list is read', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		stashList.unshift('On pr-a: unrelated work');
		await repository.checkout('main');
		// The unrelated stash is dropped right after it is read, which moves the auto-stash to where the read has been.
		let dropped = false;
		getCommit.callsFake(async (ref: string) => {
			const commit = await readStash(ref);
			if (!dropped) {
				dropped = true;
				stashList.shift();
			}
			return commit;
		});

		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			pops: popStash.args,
			stashList,
			tracked: getAutoStashes(repository),
		}, {
			pops: [[0]],
			stashList: [],
			tracked: [],
		});
	});

	/** Returns to `main` with an auto-stash to restore, and holds the restore's stash lookup until `release` is called. */
	async function holdRestoreLookup() {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		await repository.checkout('main');
		// Popping puts the changes back into the working tree.
		popStash.callsFake(async (index: number = 0) => {
			stashList.splice(index, 1);
			makeDirty();
		});
		let release!: () => void;
		const released = new Promise<void>(resolve => release = resolve);
		getCommit.callsFake(async (ref: string) => {
			await released;
			return readStash(ref);
		});
		return release;
	}

	it('stashes the restored changes again when a pull request is checked out during the restore', async function () {
		const release = await holdRestoreLookup();
		const restore = restoreAutoStashes(repository, 'main');
		const stashed = autoStashBeforeCheckout(repository, 2);
		release();
		const [result] = await Promise.all([stashed, restore]);

		assert.deepStrictEqual({
			result,
			pops: popStash.callCount,
			stashList: stashList.map(message => message.replace(/\(\d+\)$/, '(time)')),
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			result: 'stashed',
			pops: 1,
			stashList: ['On main: vscode-pr: auto-stash before checking out #2 (time)'],
			tracked: ['main'],
		});
	});

	it('does not check out a pull request until the restore is done', async function () {
		const release = await holdRestoreLookup();
		let stashListAtCheckout: string[] | undefined;
		const reviewManager = {
			id: 'test',
			statusBarItem: { hide: () => { } },
			showStatusBarIfSelected: () => { },
			_repository: repository,
			_folderRepoManager: {
				fetchAndCheckout: async () => {
					stashListAtCheckout = [...stashList];
					// Ends the switch, as when the user cancels it.
					throw new Error('User aborted');
				},
			},
		} as unknown as ReviewManager;

		const restore = restoreAutoStashes(repository, 'main');
		const switched = ReviewManager.prototype.switch.call(reviewManager, pullRequest(2));
		release();
		await Promise.all([switched, restore]);

		assert.deepStrictEqual({ stashListAtCheckout, pops: popStash.callCount }, { stashListAtCheckout: [], pops: 1 });
	});

	it('keeps the auto-stash when the current branch cannot be read before popping', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		await repository.checkout('main');
		(repository.getBranch as SinonStub).withArgs('HEAD').rejects(new Error('Failed to execute git'));

		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			pops: popStash.callCount,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			pops: 0,
			tracked: ['main'],
		});
	});

	it('restores the branch checked out while the restore of another branch is in progress', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		await checkout('work');
		makeDirty();
		await autoStashBeforeCheckout(repository, 2);
		await checkout('pr-b');
		await repository.checkout('main');
		let release!: () => void;
		const released = new Promise<void>(resolve => release = resolve);
		getCommit.callsFake(async (ref: string) => {
			await released;
			return readStash(ref);
		});

		// The restore of `main` waits in its stash lookup while the user checks out `work`.
		const restoreMain = restoreAutoStashes(repository, 'main');
		await repository.checkout('work');
		const restoreWork = restoreAutoStashes(repository, 'work');
		release();
		await Promise.all([restoreMain, restoreWork]);

		assert.deepStrictEqual({
			pops: popStash.callCount,
			stashList: stashList.map(message => message.replace(/\(\d+\)$/, '(time)')),
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			pops: 1,
			stashList: ['On main: vscode-pr: auto-stash before checking out #1 (time)'],
			tracked: ['main'],
		});
	});

	it('waits for the checkout to finish, including its pull, before restoring', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		let stashListAtPull: string[] | undefined;

		await deferAutoStashRestore(repository, async () => {
			await repository.checkout('main');
			// The HEAD change listener restores as soon as the checkout is done.
			await restoreAutoStashes(repository, 'main');
			// The pull that follows the checkout.
			stashListAtPull = stashList.map(message => message.replace(/\(\d+\)$/, '(time)'));
		});

		assert.deepStrictEqual({
			stashListAtPull,
			pops: popStash.callCount,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			stashListAtPull: ['On main: vscode-pr: auto-stash before checking out #1 (time)'],
			pops: 1,
			tracked: [],
		});
	});

	it('restores the branch Git has checked out when the checkout ends, even if the cached HEAD is stale', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		let gitHead = 'pr-a';
		(repository.getBranch as SinonStub).withArgs('HEAD').callsFake(async () => ({ ...repository.state.HEAD!, name: gitHead }));

		await deferAutoStashRestore(repository, async () => {
			// Git is on `main`, but the repository state hasn't been refreshed yet.
			gitHead = 'main';
		});

		assert.deepStrictEqual({
			cachedHead: repository.state.HEAD?.name,
			pops: popStash.callCount,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			cachedHead: 'pr-a',
			pops: 1,
			tracked: [],
		});
	});

	it('finds the auto-stash when another stash is created right after it', async function () {
		makeDirty();
		createStash.callsFake(async (options?: { message?: string }) => {
			stashList.unshift(`On main: ${options?.message}`);
			makeClean();
			// Another stash, such as one from a terminal, lands before the extension reads the stash list.
			stashList.unshift('On main: WIP on main');
		});

		const result = await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		await repository.checkout('main');
		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			result,
			errorShown: showErrorMessage.called,
			pops: popStash.args,
			stashList,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			result: 'stashed',
			errorShown: false,
			pops: [[1]],
			stashList: ['On main: WIP on main'],
			tracked: [],
		});
	});

	it('keeps the auto-stash and checks out when the stash list cannot be read after stashing', async function () {
		makeDirty();
		getCommit.rejects(new Error('Failed to execute git'));

		const result = await autoStashBeforeCheckout(repository, 1);

		assert.deepStrictEqual({
			result,
			errorShown: showErrorMessage.called,
			stashes: stashList.length,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			result: 'stashed',
			errorShown: false,
			stashes: 1,
			tracked: ['main'],
		});
	});

	it('stashes from the branch Git has checked out when the cached HEAD is stale', async function () {
		makeDirty();
		// Git is on `work`, but the repository state still says `main`.
		(repository.getBranch as SinonStub).withArgs('HEAD').callsFake(async () => ({ ...repository.state.HEAD!, name: 'work' }));

		const result = await autoStashBeforeCheckout(repository, 1);

		assert.deepStrictEqual({
			result,
			cachedHead: repository.state.HEAD?.name,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			result: 'stashed',
			cachedHead: 'main',
			tracked: ['work'],
		});
	});

	it('pops the auto-stash, not a stash created while the branch is checked before popping', async function () {
		makeDirty();
		await autoStashBeforeCheckout(repository, 1);
		await checkout('pr-a');
		await repository.checkout('main');
		let created = false;
		(repository.getBranch as SinonStub).withArgs('HEAD').callsFake(async () => {
			if (!created) {
				// Another stash, such as one from a terminal, moves the auto-stash to `stash@{1}`.
				created = true;
				stashList.unshift('On main: WIP on main');
			}
			return repository.state.HEAD!;
		});

		await restoreAutoStashes(repository, 'main');

		assert.deepStrictEqual({
			pops: popStash.args,
			stashList,
			tracked: getAutoStashes(repository),
		}, {
			pops: [[1]],
			stashList: ['On main: WIP on main'],
			tracked: [],
		});
	});

	it('does not restore the auto-stash between the check for uncommitted changes and the checkout', async function () {
		makeDirty();
		let stashListAtCheckout: string[] | undefined;
		sinon.stub(vscode.window, 'withProgress').callsFake(async () => {
			// The HEAD change listener tries to restore the stash that was just created, before the checkout.
			await restoreAutoStashes(repository, 'main');
			stashListAtCheckout = stashList.map(message => message.replace(/\(\d+\)$/, '(time)'));
			await checkout('pr-a');
		});
		const reviewsManager = { _telemetry: new MockTelemetry(), _reviewManagers: [] } as unknown as ReviewsManager;

		await ReviewsManager.prototype.switchToPr.call(reviewsManager, { repository } as any, pullRequest(1), repository, false);

		assert.deepStrictEqual({
			stashListAtCheckout,
			pops: popStash.callCount,
			tracked: getAutoStashes(repository).map(entry => entry.branch),
		}, {
			stashListAtCheckout: ['On main: vscode-pr: auto-stash before checking out #1 (time)'],
			pops: 0,
			tracked: ['main'],
		});
	});
});
