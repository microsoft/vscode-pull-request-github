/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ViewedState } from '../common/comment';
import Logger from '../common/logger';
import { MARK_AS_VIEWED_ON_OPEN, PR_SETTINGS_NAMESPACE } from '../common/settingKeys';
import { fromPRUri, fromReviewUri, PRUriParams, ReviewUriParams, Schemes } from '../common/uri';
import { FolderRepositoryManager } from '../github/folderRepositoryManager';
import { PullRequestModel } from '../github/pullRequestModel';
import { RepositoriesManager } from '../github/repositoriesManager';

const LOG_ID = 'MarkViewedOnOpen';

interface PullRequestFile {
	readonly manager: FolderRepositoryManager;
	readonly pullRequest: PullRequestModel;
	/** The path of the file relative to the root of the repository. */
	readonly fileName: string;
}

/**
 * Finds the pull request file that a document shows: a file of a pull request that is not checked out,
 * at the pull request's current head, or a file of the workspace when its pull request is checked out at its head commit,
 * including the modified side of a file that the pull request deletes.
 */
function getPullRequestFile(uri: vscode.Uri, reposManager: RepositoriesManager): PullRequestFile | undefined {
	if (uri.scheme === Schemes.Pr) {
		const params = fromPRUri(uri);
		if (!params || params.isBase) {
			return undefined;
		}
		return getPullRequestFileOfPRUri(uri, params, reposManager);
	}

	if (uri.scheme === Schemes.Review) {
		// The diff of a file that the checked out pull request deletes has a review URI on its modified side, with the path of the workspace file.
		let params: ReviewUriParams;
		try {
			params = fromReviewUri(uri.query);
		} catch {
			return undefined;
		}
		if (params.base || params.isOutdated) {
			return undefined;
		}
		return getWorkspaceFile(uri, reposManager);
	}

	// Remote Repositories opens the files of a repository with the vscode-vfs scheme.
	if (uri.scheme === Schemes.File || uri.scheme === Schemes.VscodeVfs) {
		return getWorkspaceFile(uri, reposManager);
	}

	return undefined;
}

function getPullRequestFileOfPRUri(uri: vscode.Uri, params: PRUriParams, reposManager: RepositoriesManager): PullRequestFile | undefined {
	// The path of a pr: URI is the path of the file in its repository's folder. When a repository holds that path, look only in it:
	// getManagerForFile finds the manager of a pr: URI by remote name only, and repositories of a multi-root workspace can share a remote name.
	// Otherwise, look in the repositories that have the URI's remote.
	const pathManager = reposManager.getManagerForFile(uri.with({ scheme: Schemes.File, query: '' }));
	const candidates = new Set<FolderRepositoryManager>();
	for (const manager of pathManager ? [pathManager] : [
		reposManager.getManagerForFile(uri),
		...(reposManager.folderManagers ?? []),
	]) {
		if (manager) {
			candidates.add(manager);
		}
	}
	for (const manager of candidates) {
		// Pull requests of different remotes, such as a fork and its upstream, can have the same number.
		const githubRepository = manager.gitHubRepositories.find(repository => repository.remote.remoteName === params.remoteName);
		const pullRequest = githubRepository?.getExistingPullRequestModel(Number(params.prNumber));
		// A tab can stay open after the pull request gets new commits: it then shows an older version of the file.
		if (pullRequest && params.headCommit === pullRequest.head?.sha) {
			return { manager, pullRequest, fileName: params.fileName };
		}
	}
	return undefined;
}

function getWorkspaceFile(uri: vscode.Uri, reposManager: RepositoriesManager): PullRequestFile | undefined {
	const manager = reposManager.getManagerForFile(uri);
	const pullRequest = manager?.activePullRequest;
	if (!manager || !pullRequest) {
		return undefined;
	}
	// The checked out branch can be behind the pull request, for example when pulling is off, and then the
	// workspace file is not the version that GitHub marks as viewed.
	if (!pullRequest.head || manager.repository.state.HEAD?.commit !== pullRequest.head.sha) {
		Logger.debug(`Not marking ${uri.toString()} as viewed: the checked out branch is not at the head commit of pull request #${pullRequest.number}`, LOG_ID);
		return undefined;
	}
	const fileName = manager.gitRelativeRootPath(uri.path);
	if (!fileName || fileName.startsWith('..')) {
		return undefined;
	}
	return { manager, pullRequest, fileName };
}

/**
 * Marks the pull request file that a document shows as viewed when `githubPullRequests.markAsViewedOnOpen` is on,
 * and when the file is changed in the pull request and not yet viewed.
 * @returns Whether the file was marked as viewed.
 */
export async function markFileViewedOnOpen(uri: vscode.Uri, reposManager: RepositoriesManager): Promise<boolean> {
	if (!vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<boolean>(MARK_AS_VIEWED_ON_OPEN, false)) {
		return false;
	}
	try {
		const file = getPullRequestFile(uri, reposManager);
		if (!file) {
			return false;
		}
		const { manager, pullRequest, fileName } = file;
		if (!pullRequest.fileChanges.has(fileName) || pullRequest.fileChangeViewedState[fileName] === ViewedState.VIEWED) {
			return false;
		}
		// Fire the change event so that the checkbox in the tree and "hide viewed files" follow.
		await pullRequest.markFiles([fileName], true, 'viewed');
		manager.setFileViewedContext();
		return true;
	} catch (e) {
		Logger.error(`Failed to mark ${uri.toString()} as viewed: ${e}`, LOG_ID);
		return false;
	}
}

/**
 * Marks the files of pull requests as viewed when they become the active editor.
 * The active editor is used rather than opened documents, because the comment controllers open every file of a pull request.
 */
export function registerMarkViewedOnOpen(reposManager: RepositoriesManager): vscode.Disposable {
	return vscode.window.onDidChangeActiveTextEditor(editor => {
		if (editor) {
			markFileViewedOnOpen(editor.document.uri, reposManager);
		}
	});
}
