/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ViewedState } from '../common/comment';
import Logger from '../common/logger';
import { MARK_AS_VIEWED_ON_OPEN, PR_SETTINGS_NAMESPACE } from '../common/settingKeys';
import { fromPRUri, Schemes } from '../common/uri';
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
 * or a file of the workspace when its pull request is checked out.
 */
function getPullRequestFile(uri: vscode.Uri, reposManager: RepositoriesManager): PullRequestFile | undefined {
	if (uri.scheme === Schemes.Pr) {
		const params = fromPRUri(uri);
		if (!params || params.isBase) {
			return undefined;
		}
		const manager = reposManager.getManagerForFile(uri);
		if (!manager) {
			return undefined;
		}
		for (const githubRepository of manager.gitHubRepositories) {
			const pullRequest = githubRepository.getExistingPullRequestModel(Number(params.prNumber));
			if (pullRequest) {
				return { manager, pullRequest, fileName: params.fileName };
			}
		}
		return undefined;
	}

	if (uri.scheme === Schemes.File) {
		const manager = reposManager.getManagerForFile(uri);
		const pullRequest = manager?.activePullRequest;
		if (!manager || !pullRequest) {
			return undefined;
		}
		const fileName = manager.gitRelativeRootPath(uri.path);
		if (!fileName || fileName.startsWith('..')) {
			return undefined;
		}
		return { manager, pullRequest, fileName };
	}

	return undefined;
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
