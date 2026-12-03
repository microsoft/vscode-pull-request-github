/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/
'use strict';

import { Buffer } from 'buffer';
import * as vscode from 'vscode';
import { FolderRepositoryManager } from './folderRepositoryManager';
import { GitHubRepository, TeamReviewerRefreshKind } from './githubRepository';
import { IAccount, ILabel, IMilestone, IProject, isISuggestedReviewer, isITeam, ISuggestedReviewer, ITeam, reviewerId, ReviewState } from './interface';
import { IssueModel } from './issueModel';
import { DisplayLabel } from './views';
import { RemoteInfo } from '../../common/types';
import { Ref } from '../api/api';
import { COPILOT_ACCOUNTS } from '../common/comment';
import { COPILOT_REVIEWER, COPILOT_REVIEWER_ACCOUNT, COPILOT_SWE_AGENT } from '../common/copilot';
import { emojify, ensureEmojis } from '../common/emoji';
import Logger from '../common/logger';
import { DataUri } from '../common/uri';
import { asPromise, formatError } from '../common/utils';
import { RECENTLY_USED_BRANCHES, RecentlyUsedBranchesState } from '../extensionState';

export async function chooseItem<T>(
	itemsToChooseFrom: T[],
	propertyGetter: (itemValue: T) => { label: string; description?: string; },
	options?: vscode.QuickPickOptions,
): Promise<T | undefined> {
	if (itemsToChooseFrom.length === 0) {
		return undefined;
	}
	if (itemsToChooseFrom.length === 1) {
		return itemsToChooseFrom[0];
	}
	interface Item extends vscode.QuickPickItem {
		itemValue: T;
	}
	const items: Item[] = itemsToChooseFrom.map(currentItem => {
		return {
			...propertyGetter(currentItem),
			itemValue: currentItem,
		};
	});
	return (await vscode.window.showQuickPick(items, options))?.itemValue;
}

async function getItems<T extends IAccount | ITeam | ISuggestedReviewer>(context: vscode.ExtensionContext, skipList: Set<string>, users: T[], picked: boolean, tooManyAssignable: boolean = false): Promise<(vscode.QuickPickItem & { user?: T })[]> {
	const alreadyAssignedItems: (vscode.QuickPickItem & { user?: T })[] = [];
	// Address skip list before first await
	const filteredUsers: T[] = [];
	for (const user of users) {
		const id = reviewerId(user);
		if (!skipList.has(id)) {
			filteredUsers.push(user);
			skipList.add(id);
		}
	}

	const avatars = await DataUri.avatarCirclesAsImageDataUris(context, filteredUsers, 16, 16, tooManyAssignable);
	for (let i = 0; i < filteredUsers.length; i++) {
		const user = filteredUsers[i];

		let detail: string | undefined;
		if (isISuggestedReviewer(user)) {
			detail = user.isAuthor && user.isCommenter
				? vscode.l10n.t('Recently edited and reviewed changes to these files')
				: user.isAuthor
					? vscode.l10n.t('Recently edited these files')
					: user.isCommenter
						? vscode.l10n.t('Recently reviewed changes to these files')
						: vscode.l10n.t('Suggested reviewer');
		}

		alreadyAssignedItems.push({
			label: isITeam(user) ? `${user.org}/${user.slug}` : COPILOT_ACCOUNTS[user.login] ? COPILOT_ACCOUNTS[user.login].name : user.login,
			description: user.name,
			user,
			picked,
			detail,
			iconPath: avatars[i] ?? userThemeIcon(user)
		});
	}
	return alreadyAssignedItems;
}

export async function getAssigneesQuickPickItems(folderRepositoryManager: FolderRepositoryManager, gitHubRepository: GitHubRepository | undefined, remoteName: string, alreadyAssigned: IAccount[], item?: IssueModel, assignYourself?: boolean):
	Promise<(vscode.QuickPickItem & { user?: IAccount })[]> {

	const [allAssignableUsers, participantsAndViewer] = await Promise.all([
		folderRepositoryManager.getAssignableUsers(),
		item ? folderRepositoryManager.getPullRequestParticipants(item.githubRepository, item.number) : undefined
	]);
	const viewer = participantsAndViewer?.viewer;
	const participants = participantsAndViewer?.participants ?? [];

	let assignableUsers = allAssignableUsers[remoteName];

	assignableUsers = assignableUsers ?? [];
	// used to track logins that shouldn't be added to pick list
	// e.g. author, existing and already added reviewers
	const skipList: Set<string> = new Set();

	const assigneePromises: Promise<(vscode.QuickPickItem & { user?: IAccount })[]>[] = [];

	// Start with all currently assigned so they show at the top
	if (alreadyAssigned.length) {
		assigneePromises.push(getItems<IAccount>(folderRepositoryManager.context, skipList, alreadyAssigned ?? [], true));
	}

	// Check if the viewer is allowed to be assigned to the PR
	if (viewer && !skipList.has(viewer.login) && (assignableUsers.findIndex((assignableUser: IAccount) => assignableUser.login === viewer.login) !== -1)) {
		assigneePromises.push(getItems<IAccount>(folderRepositoryManager.context, skipList, [viewer], false));
	}

	// Suggested reviewers
	if (participants.length) {
		assigneePromises.push(getItems<IAccount>(folderRepositoryManager.context, skipList, participants, false));
	}

	if (assigneePromises.length !== 0) {
		assigneePromises.unshift(Promise.resolve([{
			kind: vscode.QuickPickItemKind.Separator,
			label: vscode.l10n.t('Suggestions')
		}]));
	}

	if (assignableUsers.length) {
		const tooManyAssignable = assignableUsers.length > 80;
		assigneePromises.push(getItems<IAccount>(folderRepositoryManager.context, skipList, assignableUsers, false, tooManyAssignable));
	}

	const assignees = (await Promise.all(assigneePromises)).flat();

	if (assignees.length === 0) {
		assignees.push({
			label: vscode.l10n.t('No assignees available for this repository')
		});
	}

	if (assignYourself) {
		const currentUser = viewer ?? await folderRepositoryManager.getCurrentUser(gitHubRepository);
		if (assignees.length !== 0) {
			assignees.unshift({ kind: vscode.QuickPickItemKind.Separator, label: vscode.l10n.t('Users') });
		}
		assignees.unshift({ label: vscode.l10n.t('Assign yourself'), user: currentUser });
	}

	return assignees;
}

function userThemeIcon(user: IAccount | ITeam) {
	return (isITeam(user) ? new vscode.ThemeIcon('organization') : new vscode.ThemeIcon('account'));
}

async function getReviewersQuickPickItems(folderRepositoryManager: FolderRepositoryManager, remoteName: string, isInOrganization: boolean, author: IAccount, existingReviewers: ReviewState[],
	suggestedReviewers: ISuggestedReviewer[] | undefined, refreshKind: TeamReviewerRefreshKind,
): Promise<(vscode.QuickPickItem & { user?: IAccount | ITeam })[]> {
	if (!suggestedReviewers) {
		return [];
	}

	const allAssignableUsers = await folderRepositoryManager.getAssignableUsers();
	const allTeamReviewers = isInOrganization ? await folderRepositoryManager.getTeamReviewers(refreshKind) : [];
	const teamReviewers: ITeam[] = allTeamReviewers[remoteName] ?? [];
	const assignableUsers: (IAccount | ITeam)[] = [...teamReviewers];

	// Remove the swe agent as it can't do reviews, but add the reviewer instead
	const originalAssignableUsers = allAssignableUsers[remoteName] ?? [];
	let hasCopilotSweAgent: boolean = false;
	const assignableUsersForRemote = originalAssignableUsers.filter(user => {
		if (user.login === COPILOT_SWE_AGENT) {
			hasCopilotSweAgent = true;
			return false;
		}
		return true;
	});

	if (assignableUsersForRemote) {
		assignableUsers.push(...assignableUsersForRemote);
	}

	// used to track logins that shouldn't be added to pick list
	// e.g. author, existing and already added reviewers
	const skipList: Set<string> = new Set([
		author.login
	]);

	const reviewersPromises: Promise<(vscode.QuickPickItem & { reviewer?: IAccount | ITeam })[]>[] = [];

	// Start with all existing reviewers so they show at the top
	if (existingReviewers.length) {
		reviewersPromises.push(getItems<IAccount | ITeam>(folderRepositoryManager.context, skipList, existingReviewers.map(reviewer => reviewer.reviewer), true));
	}

	// If we removed the coding agent, add the Copilot reviewer instead
	if (hasCopilotSweAgent && !existingReviewers.find(user => (user.reviewer as IAccount).login === COPILOT_REVIEWER)) {
		assignableUsers.push(COPILOT_REVIEWER_ACCOUNT);
	}

	// Suggested reviewers
	reviewersPromises.push(getItems<ISuggestedReviewer>(folderRepositoryManager.context, skipList, suggestedReviewers, false));

	const tooManyAssignable = assignableUsers.length > 60;
	reviewersPromises.push(getItems<IAccount | ITeam>(folderRepositoryManager.context, skipList, assignableUsers, false, tooManyAssignable));

	const reviewers = (await Promise.all(reviewersPromises)).flat();

	if (reviewers.length === 0) {
		reviewers.push({
			label: vscode.l10n.t('No reviewers available for this repository')
		});
	}

	return reviewers;
}

export async function reviewersQuickPick(folderRepositoryManager: FolderRepositoryManager, remoteName: string, isInOrganization: boolean, teamsCount: number, author: IAccount, existingReviewers: ReviewState[],
	suggestedReviewers: ISuggestedReviewer[] | undefined): Promise<vscode.QuickPick<vscode.QuickPickItem & {
		user?: IAccount | ITeam | undefined;
	}>> {
	const quickPick = vscode.window.createQuickPick<vscode.QuickPickItem & { user?: IAccount | ITeam }>();
	// The quick-max is used to show the "update reviewers" button. If the number of teams is less than the quick-max, then they'll be automatically updated when the quick pick is opened.
	const quickMaxTeamReviewers = 100;
	const defaultPlaceholder = vscode.l10n.t('Add reviewers');
	quickPick.busy = true;
	quickPick.canSelectMany = true;
	quickPick.matchOnDescription = true;
	quickPick.placeholder = defaultPlaceholder;
	if (isInOrganization) {
		quickPick.buttons = [{ iconPath: new vscode.ThemeIcon('organization'), tooltip: vscode.l10n.t('Show or refresh team reviewers') }];
	}
	quickPick.show();
	const updateItems = async (refreshKind: TeamReviewerRefreshKind) => {
		const slowWarning = setTimeout(() => {
			quickPick.placeholder = vscode.l10n.t('Getting team reviewers can take several minutes. Results will be cached.');
		}, 3000);
		const start = performance.now();
		quickPick.items = await getReviewersQuickPickItems(folderRepositoryManager, remoteName, isInOrganization, author, existingReviewers, suggestedReviewers, refreshKind);
		Logger.appendLine(`Setting quick pick reviewers took ${performance.now() - start}ms`, 'QuickPicks');
		clearTimeout(slowWarning);
		quickPick.selectedItems = quickPick.items.filter(item => item.picked);
		quickPick.placeholder = defaultPlaceholder;
	};

	await updateItems((teamsCount !== 0 && teamsCount <= quickMaxTeamReviewers) ? TeamReviewerRefreshKind.Try : TeamReviewerRefreshKind.None);
	quickPick.onDidTriggerButton(() => {
		quickPick.busy = true;
		quickPick.ignoreFocusOut = true;
		updateItems(TeamReviewerRefreshKind.Force).then(() => {
			quickPick.ignoreFocusOut = false;
			quickPick.busy = false;
		});
	});
	return quickPick;
}

type ProjectQuickPickItem = vscode.QuickPickItem & { id: string; project: IProject };

function isProjectQuickPickItem(x: vscode.QuickPickItem | ProjectQuickPickItem): x is ProjectQuickPickItem {
	return !!(x as ProjectQuickPickItem).id && !!(x as ProjectQuickPickItem).project;
}

export async function getProjectFromQuickPick(folderRepoManager: FolderRepositoryManager, githubRepository: GitHubRepository, currentProjects: IProject[] | undefined): Promise<IProject[] | undefined> {
	const selectedItems: vscode.QuickPickItem[] = [];
	async function getProjectOptions(): Promise<(ProjectQuickPickItem | vscode.QuickPickItem)[]> {
		const projects = await folderRepoManager.getAllProjects(githubRepository);
		if (!projects || !projects.length) {
			return [
				{
					label: vscode.l10n.t('No projects created for this repository.'),
				},
			];
		}

		return projects.map(result => {
			const item = {
				iconPath: new vscode.ThemeIcon('github-project'),
				label: result.title,
				id: result.id,
				project: result
			};
			if (currentProjects?.find(project => project.id === result.id)) {
				selectedItems.push(item);
			}
			return item;
		});
	}

	const quickPick = vscode.window.createQuickPick();
	try {
		quickPick.busy = true;
		quickPick.canSelectMany = true;
		quickPick.title = vscode.l10n.t('Set projects');
		quickPick.ignoreFocusOut = true;
		const hidePromise = asPromise(quickPick.onDidHide).then(() => undefined);
		quickPick.show();
		const projectOptionsPromise = getProjectOptions();
		const items = await Promise.race([projectOptionsPromise, hidePromise]);
		if (!items) {
			void projectOptionsPromise.catch(error => Logger.warn(`Loading projects after picker closed failed: ${formatError(error)}`, 'QuickPicks'));
			return undefined;
		}
		quickPick.items = items;
		quickPick.ignoreFocusOut = false;
		if (quickPick.items.length === 1) {
			quickPick.canSelectMany = false;
		}
		quickPick.selectedItems = selectedItems;
		quickPick.busy = false;

		// Kick off a cache refresh
		void Promise.resolve()
			.then(() => githubRepository.canGetProjectsNow())
			.then(canGetProjects => canGetProjects ? folderRepoManager.getOrgProjects(true) : undefined)
			.catch(error => Logger.warn(`Refreshing organization projects failed: ${formatError(error)}`, 'QuickPicks'));
		const acceptPromise = asPromise(quickPick.onDidAccept).then(() =>
			quickPick.selectedItems.filter(isProjectQuickPickItem).map(item => item.project));
		return await Promise.race([acceptPromise, hidePromise]);
	} finally {
		quickPick.dispose();
	}
}

type MilestoneQuickPickItem = vscode.QuickPickItem & { id: string; milestone: IMilestone };

function isMilestoneQuickPickItem(x: vscode.QuickPickItem | MilestoneQuickPickItem): x is MilestoneQuickPickItem {
	return !!(x as MilestoneQuickPickItem).id && !!(x as MilestoneQuickPickItem).milestone;
}

export async function getMilestoneFromQuickPick(folderRepositoryManager: FolderRepositoryManager, githubRepository: GitHubRepository, currentMilestone: IMilestone | undefined, callback: (milestone: IMilestone | undefined) => Promise<void>): Promise<void> {
	try {
		const removeMilestoneItem: vscode.QuickPickItem = {
			label: vscode.l10n.t('Remove Milestone')
		};
		let selectedItem: vscode.QuickPickItem | undefined;
		async function getMilestoneOptions(): Promise<(MilestoneQuickPickItem | vscode.QuickPickItem)[]> {
			const milestones = (await githubRepository.getMilestones())?.sort((a, b) => {
				// Milestones with a date should be first, and sorted by due date
				if (a.dueOn && b.dueOn) {
					return new Date(a.dueOn).getTime() - new Date(b.dueOn).getTime();
				} else if (a.dueOn) {
					return -1;
				} else if (b.dueOn) {
					return 1;
				} else {
					return a.title.localeCompare(b.title);
				}
			});
			if (!milestones || !milestones.length) {
				return [
					{
						label: vscode.l10n.t('No milestones created for this repository.'),
					},
				];
			}

			const milestonesItems: (MilestoneQuickPickItem | vscode.QuickPickItem)[] = milestones.map(result => {
				const item = {
					iconPath: new vscode.ThemeIcon('milestone'),
					label: result.title,
					id: result.id,
					milestone: result
				};
				if (currentMilestone && currentMilestone.id === result.id) {
					selectedItem = item;
				}
				return item;
			});
			if (currentMilestone) {
				milestonesItems.unshift({ label: 'Milestones', kind: vscode.QuickPickItemKind.Separator });
				milestonesItems.unshift(removeMilestoneItem);
			}
			return milestonesItems;
		}

		const quickPick = vscode.window.createQuickPick();
		quickPick.busy = true;
		quickPick.canSelectMany = false;
		quickPick.title = vscode.l10n.t('Set milestone');
		quickPick.buttons = [{
			iconPath: new vscode.ThemeIcon('add'),
			tooltip: 'Create',
		}];
		quickPick.onDidTriggerButton((_) => {
			quickPick.hide();

			const inputBox = vscode.window.createInputBox();
			inputBox.title = vscode.l10n.t('Create new milestone');
			inputBox.placeholder = vscode.l10n.t('New milestone title');
			if (quickPick.value !== '') {
				inputBox.value = quickPick.value;
			}
			inputBox.show();
			inputBox.onDidAccept(async () => {
				inputBox.hide();
				if (inputBox.value === '') {
					return;
				}
				if (inputBox.value.length > 255) {
					vscode.window.showErrorMessage(vscode.l10n.t(`Failed to create milestone: The title can contain a maximum of 255 characters`));
					return;
				}
				// Check if milestone already exists (only check open ones)
				for (const existingMilestone of quickPick.items) {
					if (existingMilestone.label === inputBox.value) {
						vscode.window.showErrorMessage(vscode.l10n.t('Failed to create milestone: The milestone \'{0}\' already exists', inputBox.value));
						return;
					}
				}
				try {
					const milestone = await folderRepositoryManager.createMilestone(githubRepository, inputBox.value);
					if (milestone !== undefined) {
						await callback(milestone);
					}
				} catch (e) {
					vscode.window.showErrorMessage(`Failed to create milestone: ${formatError(e)}`);
				}
			});
		});

		quickPick.show();
		quickPick.items = await getMilestoneOptions();
		quickPick.activeItems = selectedItem ? [selectedItem] : (currentMilestone ? [quickPick.items[1]] : [quickPick.items[0]]);
		quickPick.busy = false;

		quickPick.onDidAccept(async () => {
			quickPick.hide();
			const milestoneToAdd = quickPick.selectedItems[0];
			if (milestoneToAdd && isMilestoneQuickPickItem(milestoneToAdd)) {
				await callback(milestoneToAdd.milestone);
			} else if (milestoneToAdd && milestoneToAdd === removeMilestoneItem) {
				await callback(undefined);
			}
		});
	} catch (e) {
		vscode.window.showErrorMessage(`Failed to add milestone: ${formatError(e)}`);
	}
}

export async function getLabelOptions(
	folderRepoManager: FolderRepositoryManager,
	labels: ILabel[],
	baseOwner: string,
	repositoryName: string
): Promise<{ newLabels: DisplayLabel[], labelPicks: (vscode.QuickPickItem & { name: string })[] }> {
	await ensureEmojis(folderRepoManager.context);
	const newLabels = (await folderRepoManager.getLabels(undefined, { owner: baseOwner, repo: repositoryName })).map(label => ({ ...label, displayName: emojify(label.name) }));

	const labelPicks = newLabels.map(label => {
		return {
			label: label.displayName,
			name: label.name,
			description: label.description ?? undefined,
			picked: labels.some(existingLabel => existingLabel.name === label.name),
			iconPath: DataUri.asImageDataURI(Buffer.from(`<svg width="16" height="16" viewBox="0 0 16 16" fill="none" xmlns="http://www.w3.org/2000/svg">
				<rect x="2" y="2" width="12" height="12" rx="6" fill="#${label.color}"/>
				</svg>`, 'utf8'))
		};
	}).sort((a, b) => {
		// Sort so that already picked labels are at the top
		if (a.picked === b.picked) {
			return a.label.localeCompare(b.label);
		}
		return a.picked ? -1 : 1;
	});
	return { newLabels, labelPicks };
}

export async function pickEmail(githubRepository: GitHubRepository, current: string): Promise<string | undefined> {
	async function getEmails(): Promise<(vscode.QuickPickItem)[]> {
		const emails = await githubRepository.getAuthenticatedUserEmails();
		return emails.map(email => {
			return {
				label: email,
				picked: email.toLowerCase() === current.toLowerCase()
			};
		});
	}

	const result = await vscode.window.showQuickPick(getEmails(), { canPickMany: false, title: vscode.l10n.t('Choose an email') });
	return result ? result.label : undefined;
}

function getRecentlyUsedBranches(folderRepoManager: FolderRepositoryManager, owner: string, repositoryName: string): string[] {
	const repoKey = `${owner}/${repositoryName}`;
	const state = folderRepoManager.context.workspaceState.get<RecentlyUsedBranchesState>(RECENTLY_USED_BRANCHES, { branches: {} });
	return state.branches[repoKey] || [];
}

function buildBranchPickItems(branchNames: string[], githubRepository: GitHubRepository, folderRepoManager: FolderRepositoryManager, changeRepoMessage: string | undefined, isBase: boolean): (vscode.QuickPickItem & { remote?: RemoteInfo, branch?: string })[] {
	// Get recently used branches for base branches only
	let recentBranches: string[] = [];
	let otherBranches: string[] = branchNames;
	if (isBase) {
		const recentlyUsed = getRecentlyUsedBranches(folderRepoManager, githubRepository.remote.owner, githubRepository.remote.repositoryName);
		// Include all recently used branches, even if they're not in the current branch list
		// This allows showing branches that weren't fetched due to timeout
		recentBranches = recentlyUsed;
		// Remove recently used branches from the main list (if they exist there)
		otherBranches = branchNames.filter(name => !recentBranches.includes(name));
	}

	const branchPicks: (vscode.QuickPickItem & { remote?: RemoteInfo, branch?: string })[] = [];

	// Add recently used branches section
	if (recentBranches.length > 0) {
		branchPicks.push({
			kind: vscode.QuickPickItemKind.Separator,
			label: vscode.l10n.t('Recently Used')
		});
		recentBranches.forEach(branchName => {
			branchPicks.push({
				iconPath: new vscode.ThemeIcon('git-branch'),
				label: branchName,
				remote: {
					owner: githubRepository.remote.owner,
					repositoryName: githubRepository.remote.repositoryName
				},
				branch: branchName
			});
		});
	}

	// Add all other branches section
	if (otherBranches.length > 0) {
		branchPicks.push({
			kind: vscode.QuickPickItemKind.Separator,
			label: recentBranches.length > 0 ? vscode.l10n.t('All Branches') : `${githubRepository.remote.owner}/${githubRepository.remote.repositoryName}`
		});
		otherBranches.forEach(branchName => {
			branchPicks.push({
				iconPath: new vscode.ThemeIcon('git-branch'),
				label: branchName,
				remote: {
					owner: githubRepository.remote.owner,
					repositoryName: githubRepository.remote.repositoryName
				},
				branch: branchName
			});
		});
	}

	if (changeRepoMessage) {
		branchPicks.unshift({
			iconPath: new vscode.ThemeIcon('repo'),
			label: changeRepoMessage
		});
	}
	return branchPicks;
}

export function cachedBranchPicks(githubRepository: GitHubRepository, folderRepoManager: FolderRepositoryManager, changeRepoMessage: string | undefined, isBase: boolean): (vscode.QuickPickItem & { remote?: RemoteInfo, branch?: string })[] | undefined {
	if (!isBase) {
		return undefined;
	}
	const cached = githubRepository.getCachedBranches(githubRepository.remote.owner, githubRepository.remote.repositoryName);
	if (!cached) {
		return undefined;
	}
	return buildBranchPickItems(cached, githubRepository, folderRepoManager, changeRepoMessage, isBase);
}

export async function branchPicks(githubRepository: GitHubRepository, folderRepoManager: FolderRepositoryManager, changeRepoMessage: string | undefined, isBase: boolean, prefix: string | undefined): Promise<(vscode.QuickPickItem & { remote?: RemoteInfo, branch?: string })[]> {
	let branches: (string | Ref)[];
	if (isBase) {
		// For the base, we only want to show branches from GitHub.
		branches = await githubRepository.listBranches(githubRepository.remote.owner, githubRepository.remote.repositoryName, prefix);
	} else {
		// For the compare, we only want to show local branches.
		branches = (await folderRepoManager.repository.getBranches({ remote: false })).filter(branch => branch.name);
	}

	const branchNames = branches.map(branch => typeof branch === 'string' ? branch : branch.name!);
	return buildBranchPickItems(branchNames, githubRepository, folderRepoManager, changeRepoMessage, isBase);
}