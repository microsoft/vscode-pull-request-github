/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { getFolderManagersInScope, getIssueOrPullRequestKey, hasNoWorkspaceFolder, IssueOrPullRequestReference, searchInvolvingCurrentUser } from './chatContextScope';
import { Disposable } from '../common/lifecycle';
import Logger from '../common/logger';
import { formatError } from '../common/utils';
import { CredentialStore } from '../github/credentials';
import { FolderRepositoryManagerResolver } from '../github/folderRepositoryManagerResolver';
import { issueMarkdown } from '../github/markdownUtils';
import { PullRequestModel } from '../github/pullRequestModel';
import { PullRequestOverviewPanel } from '../github/pullRequestOverview';
import { RepositoriesManager } from '../github/repositoriesManager';
import { PrsTreeModel } from '../view/prsTreeModel';

const ID = 'PullRequestContextProvider';

export interface PRChatContextItem extends vscode.ChatContextItem {
	pr?: PullRequestModel;
	/** A pull request found by search, which is fetched when it is attached. */
	reference?: IssueOrPullRequestReference;
}

export namespace PRChatContextItem {
	export function is(item: unknown): item is PRChatContextItem {
		return (item as PRChatContextItem).pr !== undefined;
	}
}

export class PullRequestContextProvider extends Disposable implements vscode.ChatAttachContextProvider<PRChatContextItem>, vscode.ChatTabContextProvider<PRChatContextItem> {
	constructor(private readonly _prsTreeModel: PrsTreeModel,
		private readonly _reposManager: RepositoriesManager,
		private readonly _folderRepositoryManagerResolver: FolderRepositoryManagerResolver,
		private readonly _credentialStore: CredentialStore,
		private readonly _context: vscode.ExtensionContext
	) {
		super();
	}

	async provideAttachChatContext(_token: vscode.CancellationToken): Promise<PRChatContextItem[]> {
		const folderManagers = getFolderManagersInScope(this._reposManager);
		if (folderManagers.length === 0) {
			if (!hasNoWorkspaceFolder()) {
				return [];
			}
			const references = await searchInvolvingCurrentUser(this._credentialStore, 'pr');
			return references.map(reference => this._referenceToUnresolvedContext(reference));
		}

		const results = await Promise.allSettled(folderManagers.map(folderManager => this._prsTreeModel.getAllPullRequests(folderManager, false)));
		const contextItems: PRChatContextItem[] = [];
		const seenPullRequests = new Set<string>();
		results.forEach((result, index) => {
			if (result.status === 'rejected') {
				Logger.error(`Failed to load the pull requests of ${folderManagers[index].repository.rootUri.fsPath}: ${formatError(result.reason)}`, ID);
				return;
			}
			for (const pr of result.value.items) {
				const key = getIssueOrPullRequestKey(pr);
				if (!seenPullRequests.has(key)) {
					seenPullRequests.add(key);
					contextItems.push(this._prToUnresolvedContext(pr));
				}
			}
		});
		return contextItems;
	}

	async provideChatTabContext(_options: { tab: vscode.Tab; }, _token: vscode.CancellationToken): Promise<PRChatContextItem | undefined> {
		const item = PullRequestOverviewPanel.getActivePanel()?.getCurrentItem();
		if (item) {
			return this._prToUnresolvedContext(item);
		}
	}

	async resolveAttachChatContext(context: PRChatContextItem, token: vscode.CancellationToken): Promise<vscode.ChatContextItem> {
		return this._resolveChatContext(context, token);
	}

	async resolveChatTabContext(context: PRChatContextItem, token: vscode.CancellationToken): Promise<vscode.ChatContextItem> {
		return this._resolveChatContext(context, token);
	}

	private async _resolveChatContext(context: PRChatContextItem, _token: vscode.CancellationToken): Promise<vscode.ChatContextItem> {
		if (!context.pr && context.reference) {
			const { owner, repo, number } = context.reference;
			// The reference is from a search of GitHub.com. The remote-only manager only has GitHub.com repositories,
			// whereas an open repository with the same owner and name can be on GitHub Enterprise.
			context.pr = await this._folderRepositoryManagerResolver.getRemoteOnlyManager().resolvePullRequest(owner, repo, number);
			if (!context.pr) {
				// An attachment without a value isn't sent, so none is added. VS Code doesn't show why.
				const message = vscode.l10n.t('Could not load pull request {0}/{1}#{2}.', owner, repo, number);
				void vscode.window.showErrorMessage(message);
				throw new Error(message);
			}
		}
		if (!context.pr) {
			return context;
		}
		context.value = await this._resolvedPrValue(context.pr);
		context.modelDescription = 'All the information about the GitHub pull request the user is viewing, including comments, review threads, and changes.';
		context.tooltip = await issueMarkdown(context.pr, this._context, this._reposManager);
		return context;
	}

	private _prToUnresolvedContext(pr: PullRequestModel): PRChatContextItem {
		return {
			iconPath: new vscode.ThemeIcon('git-pull-request'),
			label: `#${pr.number} ${pr.title}`,
			modelDescription: 'The GitHub pull request the user is viewing.',
			tooltip: new vscode.MarkdownString(`#${pr.number} ${pr.title}`),
			pr,
			command: {
				command: 'pr.openDescription',
				title: vscode.l10n.t('Open Pull Request')
			}
		};
	}

	private _referenceToUnresolvedContext(reference: IssueOrPullRequestReference): PRChatContextItem {
		// Pull requests from search can be from any repository, so the repository is part of the label.
		const label = `${reference.owner}/${reference.repo}#${reference.number} ${reference.title}`;
		return {
			iconPath: new vscode.ThemeIcon('git-pull-request'),
			label,
			modelDescription: 'The GitHub pull request the user is viewing.',
			tooltip: new vscode.MarkdownString().appendText(label),
			reference,
			command: {
				command: 'pr.openDescription',
				title: vscode.l10n.t('Open Pull Request')
			}
		};
	}

	private async _resolvedPrValue(pr: PullRequestModel): Promise<string> {
		return JSON.stringify({
			prNumber: pr.number,
			owner: pr.remote.owner,
			repo: pr.remote.repositoryName,
			title: pr.title,
			body: pr.body,
			comments: pr.comments.map(comment => ({
				author: comment.user?.login,
				body: comment.body,
				createdAt: comment.createdAt
			})),
			threads: (pr.reviewThreadsCache ?? await pr.getReviewThreads()).map(thread => ({
				comments: thread.comments.map(comment => ({
					author: comment.user?.login,
					body: comment.body,
					createdAt: comment.createdAt
				})),
				isResolved: thread.isResolved
			})),
			changes: (pr.rawFileChanges ?? await pr.getRawFileChangesInfo()).map(change => {
				return change.patch;
			})
		});
	}
}