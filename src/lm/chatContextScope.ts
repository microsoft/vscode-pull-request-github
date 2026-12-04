/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { AuthProvider } from '../common/authentication';
import Logger from '../common/logger';
import { Protocol } from '../common/protocol';
import { formatError, isDescendant } from '../common/utils';
import { CredentialStore } from '../github/credentials';
import { FolderRepositoryManager } from '../github/folderRepositoryManager';
import { IssueModel } from '../github/issueModel';
import { RepositoriesManager } from '../github/repositoriesManager';

const ID = 'ChatContext';
const SEARCH_RESULT_LIMIT = 50;

/** An issue or pull request found by search, which is only fetched when it is attached. */
export interface IssueOrPullRequestReference {
	readonly owner: string;
	readonly repo: string;
	readonly number: number;
	readonly title: string;
}

/**
 * The folder managers whose GitHub issues and pull requests can be attached as context. The folders of an
 * agent-managed workspace follow the active session, or the folder chosen for a new session, so a repository
 * that was opened for another session isn't one the user is working in.
 */
export function getFolderManagersInScope(reposManager: RepositoriesManager): FolderRepositoryManager[] {
	const folderManagers = reposManager.folderManagers.filter(folderManager => folderManager.gitHubRepositories.length > 0);
	if (!vscode.workspace.isAgentManaged) {
		return folderManagers;
	}
	const workspaceFolders = vscode.workspace.workspaceFolders ?? [];
	return folderManagers.filter(folderManager => {
		const root = folderManager.repository.rootUri.fsPath;
		return workspaceFolders.some(folder => isDescendant(folder.uri.fsPath, root, true) || isDescendant(root, folder.uri.fsPath, true));
	});
}

/**
 * Whether no folder is open, such as for a chat without a folder in the agents window. Without a folder there is no
 * repository to list issues and pull requests of, so those involving the user are listed instead.
 */
export function hasNoWorkspaceFolder(): boolean {
	return !vscode.workspace.workspaceFolders?.length;
}

/** Identifies an issue or pull request, so that one listed by several folders or queries is offered once. */
export function getIssueOrPullRequestKey(item: IssueModel): string {
	// A repository on GitHub.com and one on GitHub Enterprise can have the same owner and name.
	return `${item.remote.normalizedHost}/${item.remote.owner}/${item.remote.repositoryName}#${item.number}`.toLowerCase();
}

/** Searches GitHub.com for the open issues or pull requests that involve the signed in user. */
export async function searchInvolvingCurrentUser(credentialStore: CredentialStore, type: 'issue' | 'pr'): Promise<IssueOrPullRequestReference[]> {
	const hub = credentialStore.getHub(AuthProvider.github);
	if (!hub) {
		// GitHub Enterprise isn't searched: its results would also need their server to be fetched.
		Logger.appendLine(`Not searching for ${type === 'pr' ? 'pull requests' : 'issues'} involving the current user: not signed in to GitHub.com.`, ID);
		return [];
	}
	try {
		const { data } = await hub.octokit.call(hub.octokit.api.search.issuesAndPullRequests, {
			q: `is:open is:${type} involves:@me archived:false`,
			sort: 'updated',
			order: 'desc',
			per_page: SEARCH_RESULT_LIMIT,
			advanced_search: 'true',
		});
		return data.items.map(item => {
			const repository = new Protocol(item.repository_url);
			return { owner: repository.owner, repo: repository.repositoryName, number: item.number, title: item.title };
		});
	} catch (e) {
		Logger.error(`Failed to search for ${type === 'pr' ? 'pull requests' : 'issues'} involving the current user: ${formatError(e)}`, ID);
		return [];
	}
}
