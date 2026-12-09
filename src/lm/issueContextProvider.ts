/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { getFolderManagersInScope, getIssueOrPullRequestKey, hasNoWorkspaceFolder, IssueOrPullRequestReference, searchInvolvingCurrentUser } from './chatContextScope';
import { CommentEvent, EventType } from '../common/timelineEvent';
import { CredentialStore } from '../github/credentials';
import { FolderRepositoryManagerResolver } from '../github/folderRepositoryManagerResolver';
import { IssueModel } from '../github/issueModel';
import { IssueOverviewPanel } from '../github/issueOverview';
import { issueMarkdown } from '../github/markdownUtils';
import { RepositoriesManager } from '../github/repositoriesManager';
import { IssueQueryResult, StateManager } from '../issues/stateManager';

export interface IssueChatContextItem extends vscode.ChatContextItem {
	issue?: IssueModel;
	/** An issue found by search, which is fetched when it is attached. */
	reference?: IssueOrPullRequestReference;
}

export namespace IssueChatContextItem {
	export function is(item: unknown): item is IssueChatContextItem {
		return (item as IssueChatContextItem).issue !== undefined;
	}
}

export class IssueContextProvider implements vscode.ChatAttachContextProvider<IssueChatContextItem>, vscode.ChatTabContextProvider<IssueChatContextItem> {
	constructor(private readonly _stateManager: StateManager,
		private readonly _reposManager: RepositoriesManager,
		private readonly _folderRepositoryManagerResolver: FolderRepositoryManagerResolver,
		private readonly _credentialStore: CredentialStore,
		private readonly _context: vscode.ExtensionContext
	) { }

	async provideChatTabContext(_options: { tab: vscode.Tab; }, _token: vscode.CancellationToken): Promise<IssueChatContextItem | undefined> {
		const item = IssueOverviewPanel.getActivePanel()?.getCurrentItem();
		if (item) {
			return this._issueToUnresolvedContext(item);
		}
	}

	resolveAttachChatContext(context: IssueChatContextItem, token: vscode.CancellationToken): vscode.ProviderResult<vscode.ChatContextItem> {
		return this._resolveChatContext(context, token);
	}

	resolveChatTabContext(context: IssueChatContextItem, token: vscode.CancellationToken): vscode.ProviderResult<vscode.ChatContextItem> {
		return this._resolveChatContext(context, token);
	}

	private async _resolveChatContext(context: IssueChatContextItem, _token: vscode.CancellationToken): Promise<vscode.ChatContextItem> {
		if (!context.issue && context.reference) {
			const { owner, repo, number } = context.reference;
			// The reference is from a search of GitHub.com. The remote-only manager only has GitHub.com repositories,
			// whereas an open repository with the same owner and name can be on GitHub Enterprise.
			context.issue = await this._folderRepositoryManagerResolver.getRemoteOnlyManager().resolveIssue(owner, repo, number);
			if (!context.issue) {
				// An attachment without a value isn't sent, so none is added. VS Code doesn't show why.
				const message = vscode.l10n.t('Could not load issue {0}/{1}#{2}.', owner, repo, number);
				void vscode.window.showErrorMessage(message);
				throw new Error(message);
			}
		}
		if (!context.issue) {
			return context;
		}
		context.value = await this._resolvedIssueValue(context.issue);
		context.modelDescription = 'All the information about the GitHub issue the user is viewing, including comments.';
		context.tooltip = await issueMarkdown(context.issue, this._context, this._reposManager);
		return context;
	}

	async provideAttachChatContext(_token: vscode.CancellationToken): Promise<IssueChatContextItem[]> {
		const folderManagers = getFolderManagersInScope(this._reposManager);
		if (folderManagers.length === 0) {
			if (!hasNoWorkspaceFolder()) {
				return [];
			}
			const references = await searchInvolvingCurrentUser(this._credentialStore, 'issue');
			return references.map(reference => this._referenceToUnresolvedContext(reference));
		}

		const contextItems: IssueChatContextItem[] = [];
		const seenIssues: Set<string> = new Set();
		for (const folderManager of folderManagers) {
			const issueData = this._stateManager.getIssueCollection(folderManager.repository.rootUri);

			for (const issueQuery of issueData) {
				const issuesOrMilestones: IssueQueryResult = await issueQuery[1];

				if ((issuesOrMilestones.issues ?? []).length === 0) {
					continue;
				}
				for (const issue of (issuesOrMilestones.issues ?? [])) {
					const issueKey = getIssueOrPullRequestKey(issue);
					// Only add the issue if we haven't seen it before (first query wins)
					if (seenIssues.has(issueKey)) {
						continue;
					}
					seenIssues.add(issueKey);
					contextItems.push(this._issueToUnresolvedContext(issue as IssueModel));

				}
			}
		}
		return contextItems;
	}

	private _issueToUnresolvedContext(issue: IssueModel): IssueChatContextItem {
		return {
			iconPath: new vscode.ThemeIcon('issues'),
			label: `#${issue.number} ${issue.title}`,
			modelDescription: 'The GitHub issue the user is viewing.',
			tooltip: new vscode.MarkdownString(`#${issue.number} ${issue.title}`),
			issue,
			command: {
				command: 'issue.openDescription',
				title: vscode.l10n.t('Open Issue')
			}
		};
	}

	private _referenceToUnresolvedContext(reference: IssueOrPullRequestReference): IssueChatContextItem {
		// Issues from search can be from any repository, so the repository is part of the label.
		const label = `${reference.owner}/${reference.repo}#${reference.number} ${reference.title}`;
		return {
			iconPath: new vscode.ThemeIcon('issues'),
			label,
			modelDescription: 'The GitHub issue the user is viewing.',
			tooltip: new vscode.MarkdownString().appendText(label),
			reference,
			command: {
				command: 'issue.openDescription',
				title: vscode.l10n.t('Open Issue')
			}
		};
	}

	private async _resolvedIssueValue(issue: IssueModel): Promise<string> {
		const timeline = issue.timelineEvents ?? await issue.getIssueTimelineEvents();
		return JSON.stringify({
			issueNumber: issue.number,
			owner: issue.remote.owner,
			repo: issue.remote.repositoryName,
			title: issue.title,
			body: issue.body,
			comments: timeline.filter(e => e.event === EventType.Commented).map((e: CommentEvent) => ({
				author: e.user?.login,
				body: e.body,
				createdAt: e.createdAt
			}))
		});
	}
}