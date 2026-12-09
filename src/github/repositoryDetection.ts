/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { RepositoriesManager } from './repositoriesManager';
import { Repository } from '../api/api';
import { GitApiImpl } from '../api/api1';
import Logger from '../common/logger';
import { AUTO_REPO_DETECTION, AutoRepoDetectionVariants, PR_SETTINGS_NAMESPACE } from '../common/settingKeys';
import { isDescendant } from '../common/utils';

const ACTIVATION = 'Activation';

function isRepositoryInFolders(repo: Repository, folders: readonly vscode.WorkspaceFolder[]): boolean {
	return folders.some(folder => isDescendant(folder.uri.fsPath, repo.rootUri.fsPath, true) || isDescendant(repo.rootUri.fsPath, folder.uri.fsPath, true));
}

/**
 * Calls `addRepository` for the repositories that git opens, which the `autoRepoDetection` setting limits to those in
 * the workspace folders by default. The workspace folders can change, such as in the agents window, where they follow
 * the active session, so a repository that git opened before its folder was added is added with its folder.
 */
export function detectRepositories(git: GitApiImpl, reposManager: RepositoriesManager, addRepository: (repo: Repository) => void): vscode.Disposable {
	const onRepositoryOpened = (repo: Repository) => {
		const detectionMode = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<AutoRepoDetectionVariants>(AUTO_REPO_DETECTION, 'workspace');
		if (detectionMode === 'workspace') {
			const workspaceFolders = vscode.workspace.workspaceFolders;
			Logger.debug(`Checking if repo ${repo.rootUri.fsPath} is in a workspace folder.`, ACTIVATION);
			Logger.debug(`Workspace folders: ${workspaceFolders?.map(folder => folder.uri.fsPath).join(', ')}`, ACTIVATION);
			if (workspaceFolders && !isRepositoryInFolders(repo, workspaceFolders)) {
				Logger.appendLine(`Repo ${repo.rootUri} is not in a workspace folder, ignoring.`, ACTIVATION);
				return;
			}
		} else {
			Logger.debug(`Auto-detection is enabled for all Git repositories.`, ACTIVATION);
		}

		addRepository(repo);
		const disposable = repo.state.onDidChange(() => {
			Logger.appendLine(`Repo state for ${repo.rootUri} changed.`, ACTIVATION);
			addRepository(repo);
			disposable.dispose();
		});
	};

	return vscode.Disposable.from(
		git.onDidOpenRepository(onRepositoryOpened),
		// Git doesn't open a repository again when its folder is added.
		vscode.workspace.onDidChangeWorkspaceFolders(e => {
			for (const repo of git.repositories) {
				const isManaged = reposManager.folderManagers.some(manager => manager.repository.rootUri.toString() === repo.rootUri.toString());
				if (!isManaged && isRepositoryInFolders(repo, e.added)) {
					onRepositoryOpened(repo);
				}
			}
		}),
	);
}
