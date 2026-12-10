/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { SinonSandbox, SinonStub, createSandbox } from 'sinon';
import * as vscode from 'vscode';
import { Status } from '../../api/api1';
import * as PersistentState from '../../common/persistentState';
import { autoStashBeforeCheckout, getAutoStashes, resetAutoStashForTesting, restoreAutoStashes } from '../../github/autoStash';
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
		sinon.stub(repository, 'getCommit').callsFake(async (ref: string) => {
			const match = /^stash@\{(\d+)\}$/.exec(ref);
			const message = match ? stashList[Number(match[1])] : undefined;
			if (message === undefined) {
				throw new Error(`bad revision '${ref}'`);
			}
			return { hash: `stash${match![1]}`, message, parents: [] };
		});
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
		const withProgress = sinon.spy(vscode.window, 'withProgress');
		const reviewsManager = { _telemetry: new MockTelemetry(), _reviewManagers: [] } as unknown as ReviewsManager;

		await ReviewsManager.prototype.switchToPr.call(reviewsManager, { repository } as any, { number: 1, githubRepository: {} } as any, repository, false);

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
});
