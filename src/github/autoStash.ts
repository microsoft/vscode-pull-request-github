/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Commit, Repository } from '../api/api';
import { Status } from '../api/api1';
import Logger from '../common/logger';
import { formatError } from '../common/utils';

const LOG_ID = 'AutoStash';

/** How many stash entries are searched for an auto-stash, after creating it and when restoring it. */
const MAX_STASH_SEARCH = 50;

export type AutoStashResult = 'stashed' | 'nothing' | 'failed' | 'unsupported';

/**
 * A stash created by the extension before it checked out a pull request.
 */
export interface AutoStashEntry {
	/** The unique message the stash was created with, used to find it in the stash list. */
	readonly message: string;
	/** The branch the changes were stashed from, where they are restored. */
	readonly branch: string;
}

type StashingRepository = Repository & Required<Pick<Repository, 'createStash' | 'popStash'>>;

/** Outstanding auto-stashes per repository root, oldest first. They survive checkouts of other pull requests. */
const autoStashes = new Map<string, AutoStashEntry[]>();
/** The restores in progress or queued per repository root, chained so that they run one after another. */
const restoring = new Map<string, Promise<void>>();
/** The number of checkouts in progress per repository root that restores wait for (see {@link deferAutoStashRestore}). */
const deferrals = new Map<string, number>();

export function getAutoStashes(repository: Repository): AutoStashEntry[] {
	return [...(autoStashes.get(repository.rootUri.toString()) ?? [])];
}

/**
 * Resolves when no auto-stash of the repository is being restored. Checkouts wait for it, so that they don't move HEAD
 * while restored changes are popped.
 */
export async function waitForAutoStashRestore(repository: Repository): Promise<void> {
	const key = repository.rootUri.toString();
	let restore: Promise<void> | undefined;
	while ((restore = restoring.get(key))) {
		await restore;
	}
}

/**
 * Runs a checkout, and whatever follows it such as a pull, without restoring auto-stashes in between: restored
 * changes would get in the way of the pull. The operation starts once no restore is in progress, so that it doesn't
 * move HEAD while changes are popped. When the last deferred operation of the repository ends, the auto-stashes of
 * the branch it is then on are restored.
 */
export async function deferAutoStashRestore<T>(repository: Repository, operation: () => Promise<T>): Promise<T> {
	const key = repository.rootUri.toString();
	// Checked and counted without awaiting in between, so that no restore starts in the meantime.
	let restore: Promise<void> | undefined;
	while ((restore = restoring.get(key))) {
		await restore;
	}
	deferrals.set(key, (deferrals.get(key) ?? 0) + 1);
	try {
		return await operation();
	} finally {
		const remaining = (deferrals.get(key) ?? 1) - 1;
		if (remaining > 0) {
			deferrals.set(key, remaining);
		} else {
			deferrals.delete(key);
			// Git is asked, since the repository state can lag behind the checkout and pull that just ended.
			// A checkout that starts while HEAD is read defers the restore again.
			const branch = await readHead(repository);
			if (branch) {
				await restoreAutoStashes(repository, branch);
			}
		}
	}
}

export function resetAutoStashForTesting(): void {
	autoStashes.clear();
	restoring.clear();
	deferrals.clear();
}

function supportsStash(repository: Repository): repository is StashingRepository {
	return typeof repository.createStash === 'function' && typeof repository.popStash === 'function';
}

function hasChangesToStash(repository: Repository): boolean {
	return repository.state.indexChanges.length > 0
		|| repository.state.workingTreeChanges.some(change => change.status !== Status.UNTRACKED);
}

/**
 * Stashes the uncommitted changes of a repository before a pull request is checked out, and remembers the stash
 * so that it can be restored when the repository returns to the current branch.
 * @returns `nothing` when there are no changes to stash, `unsupported` when the Git extension can't stash
 * programmatically, `failed` when stashing failed (the checkout must not continue), and `stashed` otherwise.
 */
export async function autoStashBeforeCheckout(repository: Repository, prNumber: number): Promise<AutoStashResult> {
	// Changes that are being restored are stashed again with the others.
	await waitForAutoStashRestore(repository);
	if (!hasChangesToStash(repository)) {
		return 'nothing';
	}
	if (!supportsStash(repository)) {
		return 'unsupported';
	}

	// Read from Git, since the repository state can lag behind a checkout.
	const branch = await readHead(repository);
	const message = `vscode-pr: auto-stash before checking out #${prNumber} (${Date.now()})`;
	try {
		if (!branch) {
			throw new Error(vscode.l10n.t('The repository is not on a branch.'));
		}
		await repository.createStash({ message });
		// Searched by its message rather than expected at `stash@{0}`, since another stash can be created meanwhile.
		// When the stash list can't be read, the stash is tracked anyway: it was created, and restoring looks for it again.
		if ((await findStash(repository, message)) === 'absent') {
			throw new Error(vscode.l10n.t('The stash could not be found after it was created.'));
		}
	} catch (e) {
		Logger.error(`Failed to auto-stash changes before checking out #${prNumber}: ${formatError(e)}`, LOG_ID);
		void vscode.window.showErrorMessage(vscode.l10n.t('The pull request was not checked out because your changes could not be stashed: {0}', formatError(e)));
		return 'failed';
	}

	const key = repository.rootUri.toString();
	autoStashes.set(key, [...(autoStashes.get(key) ?? []), { message, branch }]);
	Logger.appendLine(`Auto-stashed changes on ${branch} before checking out #${prNumber}`, LOG_ID);
	return 'stashed';
}

async function isStashAt(repository: Repository, index: number, message: string): Promise<boolean> {
	const commit = await repository.getCommit(`stash@{${index}}`);
	return commit.message.includes(message);
}

/** Git's error when a stash reference is past the end of the stash list. The Git extension runs Git with English messages. */
const END_OF_STASH_LIST = /fatal: (log for 'stash' only has \d+ entries|bad revision 'stash@\{\d+\}')/;

function isEndOfStashList(e: unknown): boolean {
	const stderr = (e as { stderr?: unknown } | undefined)?.stderr;
	return typeof stderr === 'string' && END_OF_STASH_LIST.test(stderr);
}

/**
 * Searches the stash list for the stash created with `message`. The result is `absent` only when the whole stash list
 * was read twice without finding it and both reads found the same stashes, and `unknown` when the stash list couldn't
 * be read, changed between the reads, or has more entries than are searched.
 */
async function findStash(repository: Repository, message: string): Promise<{ readonly index: number } | 'absent' | 'unknown'> {
	// Stashes are read one at a time, so a stash dropped during a read moves this one past where the read has been.
	const first = await searchStashList(repository, message);
	if (!Array.isArray(first)) {
		return first;
	}
	const second = await searchStashList(repository, message);
	if (!Array.isArray(second)) {
		return second;
	}
	if (first.join() === second.join()) {
		return 'absent';
	}
	Logger.warn(`The stash list changed while looking for auto-stash "${message}"`, LOG_ID);
	return 'unknown';
}

/**
 * Reads the stash list until the stash created with `message` is found.
 * @returns the hashes of the stashes read when the end of the stash list is reached without finding it.
 */
async function searchStashList(repository: Repository, message: string): Promise<{ readonly index: number } | 'unknown' | string[]> {
	const hashes: string[] = [];
	for (let index = 0; index < MAX_STASH_SEARCH; index++) {
		let commit: Commit;
		try {
			commit = await repository.getCommit(`stash@{${index}}`);
		} catch (e) {
			if (isEndOfStashList(e)) {
				return hashes;
			}
			Logger.error(`Failed to read stash@{${index}}: ${formatError(e)}`, LOG_ID);
			return 'unknown';
		}
		if (commit.message.includes(message)) {
			return { index };
		}
		hashes.push(commit.hash);
	}
	Logger.warn(`Auto-stash "${message}" is not among the newest ${MAX_STASH_SEARCH} stashes`, LOG_ID);
	return 'unknown';
}

/**
 * Reads which branch is checked out from Git rather than from the repository state, which can lag behind a checkout.
 * @returns `undefined` when HEAD is detached or Git can't tell, so that nothing is stashed or restored.
 */
async function readHead(repository: Repository): Promise<string | undefined> {
	try {
		return (await repository.getBranch('HEAD')).name;
	} catch (e) {
		Logger.warn(`Failed to read HEAD: ${formatError(e)}`, LOG_ID);
		return undefined;
	}
}

/**
 * Checks with Git that `branch` is still checked out, since another checkout can complete while the stash list is read.
 * When Git can't tell, the repository is treated as not being on `branch`, so that nothing is popped onto another branch.
 */
async function isOnBranch(repository: Repository, branch: string): Promise<boolean> {
	return (await readHead(repository)) === branch;
}

/**
 * Restores the changes that were auto-stashed on `branch`, newest first. Only stashes the extension created are popped.
 * A stash that can't be popped stays tracked, so it is tried again the next time the repository returns to `branch`.
 * Restores of a repository run one after another, and none starts while a checkout defers them.
 */
export async function restoreAutoStashes(repository: Repository, branch: string): Promise<void> {
	const key = repository.rootUri.toString();
	if (!supportsStash(repository) || deferrals.has(key) || !hasAutoStashes(key, branch)) {
		return;
	}

	const restore = (restoring.get(key) ?? Promise.resolve())
		.then(() => popAutoStashes(repository, key, branch))
		.catch(e => Logger.error(`Failed to restore auto-stashes: ${formatError(e)}`, LOG_ID));
	restoring.set(key, restore);
	try {
		await restore;
	} finally {
		if (restoring.get(key) === restore) {
			restoring.delete(key);
		}
	}
}

function hasAutoStashes(key: string, branch: string): boolean {
	return (autoStashes.get(key) ?? []).some(entry => entry.branch === branch);
}

async function popAutoStashes(repository: StashingRepository, key: string, branch: string): Promise<void> {
	// Read when the restore runs, after the restores queued before it.
	const entries = (autoStashes.get(key) ?? []).filter(entry => entry.branch === branch).reverse();
	for (const entry of entries) {
		const lookup = await findStash(repository, entry.message);
		if (lookup === 'absent') {
			// The stash was popped or dropped outside of the extension.
			Logger.appendLine(`Auto-stash "${entry.message}" is no longer in the stash list`, LOG_ID);
			untrack(key, entry);
			continue;
		}
		if (lookup === 'unknown') {
			void vscode.window.showWarningMessage(vscode.l10n.t('Your changes that were stashed before checking out a pull request were not restored because the stash that holds them could not be identified. Look for the stash "{0}" in the stash list.', entry.message));
			return;
		}
		if (!(await isOnBranch(repository, branch))) {
			// The stash stays tracked and is restored when the repository returns to the branch.
			Logger.appendLine(`Not restoring auto-stash "${entry.message}": ${branch} is no longer checked out`, LOG_ID);
			return;
		}
		// A stash created or dropped while HEAD is read moves this one in the stash list: look for it again.
		if (!(await isStashAt(repository, lookup.index, entry.message).catch(() => false))) {
			return popAutoStashes(repository, key, branch);
		}
		try {
			await repository.popStash(lookup.index);
		} catch (e) {
			Logger.error(`Failed to restore auto-stash "${entry.message}": ${formatError(e)}`, LOG_ID);
			void vscode.window.showWarningMessage(vscode.l10n.t('Your changes that were stashed before checking out a pull request could not be restored: {0}. They are still in the stash list.', formatError(e)));
			return;
		}
		untrack(key, entry);
		Logger.appendLine(`Restored auto-stash "${entry.message}" on ${branch}`, LOG_ID);
	}
}

function untrack(key: string, entry: AutoStashEntry): void {
	const remaining = (autoStashes.get(key) ?? []).filter(e => e !== entry);
	if (remaining.length > 0) {
		autoStashes.set(key, remaining);
	} else {
		autoStashes.delete(key);
	}
}
