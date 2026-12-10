/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { Repository } from '../api/api';
import { Status } from '../api/api1';
import Logger from '../common/logger';
import { formatError } from '../common/utils';

const LOG_ID = 'AutoStash';

/** How many stash entries are searched for an auto-stash when restoring it. */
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
const restoring = new Set<string>();

export function getAutoStashes(repository: Repository): AutoStashEntry[] {
	return [...(autoStashes.get(repository.rootUri.toString()) ?? [])];
}

export function resetAutoStashForTesting(): void {
	autoStashes.clear();
	restoring.clear();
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
	if (!hasChangesToStash(repository)) {
		return 'nothing';
	}
	if (!supportsStash(repository)) {
		return 'unsupported';
	}

	const branch = repository.state.HEAD?.name;
	const message = `vscode-pr: auto-stash before checking out #${prNumber} (${Date.now()})`;
	try {
		if (!branch) {
			throw new Error(vscode.l10n.t('The repository is not on a branch.'));
		}
		await repository.createStash({ message });
		if (!(await isStashAt(repository, 0, message))) {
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

/**
 * Finds the index of the stash created with `message`, or `undefined` when it is no longer in the stash list.
 */
async function findStash(repository: Repository, message: string): Promise<number | undefined> {
	for (let index = 0; index < MAX_STASH_SEARCH; index++) {
		try {
			if (await isStashAt(repository, index, message)) {
				return index;
			}
		} catch {
			// There are no more stash entries.
			return undefined;
		}
	}
	return undefined;
}

/**
 * Restores the changes that were auto-stashed on `branch`, newest first. Only stashes the extension created are popped.
 * A stash that can't be popped stays tracked, so it is tried again the next time the repository returns to `branch`.
 */
export async function restoreAutoStashes(repository: Repository, branch: string): Promise<void> {
	const key = repository.rootUri.toString();
	if (restoring.has(key) || !supportsStash(repository)) {
		return;
	}
	const entries = (autoStashes.get(key) ?? []).filter(entry => entry.branch === branch).reverse();
	if (entries.length === 0) {
		return;
	}

	restoring.add(key);
	try {
		for (const entry of entries) {
			const index = await findStash(repository, entry.message);
			if (index === undefined) {
				// The stash was popped or dropped outside of the extension.
				Logger.appendLine(`Auto-stash "${entry.message}" is no longer in the stash list`, LOG_ID);
				untrack(key, entry);
				continue;
			}
			try {
				await repository.popStash(index);
			} catch (e) {
				Logger.error(`Failed to restore auto-stash "${entry.message}": ${formatError(e)}`, LOG_ID);
				void vscode.window.showWarningMessage(vscode.l10n.t('Your changes that were stashed before checking out a pull request could not be restored: {0}. They are still in the stash list.', formatError(e)));
				return;
			}
			untrack(key, entry);
			Logger.appendLine(`Restored auto-stash "${entry.message}" on ${branch}`, LOG_ID);
		}
	} finally {
		restoring.delete(key);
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
