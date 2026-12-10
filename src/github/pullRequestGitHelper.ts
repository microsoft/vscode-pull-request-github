/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Inspired by and includes code from GitHub/VisualStudio project, obtained from https://github.com/github/VisualStudio/blob/165a97bdcab7559e0c4393a571b9ff2aed4ba8a7/src/GitHub.App/Services/PullRequestService.cs
 */
import * as vscode from 'vscode';
import { IResolvedPullRequestModel, PullRequestModel } from './pullRequestModel';
import { sanitizeIssueTitle } from './utils';
import { Branch, Repository } from '../api/api';
import Logger from '../common/logger';
import { Protocol } from '../common/protocol';
import { parseRepositoryRemotesAsync, Remote } from '../common/remote';
import { PR_SETTINGS_NAMESPACE, PULL_PR_BRANCH_BEFORE_CHECKOUT, PULL_REQUEST_CHECKOUT_BRANCH_TITLE, PullPRBranchVariants } from '../common/settingKeys';

const PullRequestRemoteMetadataKey = 'github-pr-remote';
export const PullRequestMetadataKey = 'github-pr-owner-number';
const BaseBranchMetadataKey = 'github-pr-base-branch';
const VscodeBaseBranchMetadataKey = 'vscode-merge-base';
const PullRequestBranchRegex = /branch\.(.+)\.github-pr-owner-number/;
const PullRequestRemoteRegex = /branch\.(.+)\.remote/;

export interface PullRequestMetadata {
	owner: string;
	repositoryName: string;
	prNumber: number;
}

export interface BaseBranchMetadata {
	owner: string;
	repositoryName: string;
	branch: string;
}

export type BranchInfo = {
	branch: string;
	remote?: string;
	createdForPullRequest?: boolean;
	remoteInUse?: boolean;
};

export class PullRequestGitHelper {
	static ID = 'PullRequestGitHelper';
	private static readonly configUpdates = new WeakMap<Repository, Map<string, Promise<void>>>();

	static async checkoutFromFork(
		repository: Repository,
		pullRequest: PullRequestModel & IResolvedPullRequestModel,
		remoteName: string | undefined,
		progress: vscode.Progress<{ message?: string; increment?: number }>
	) {
		// the branch is from a fork
		const localBranchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);

		// create remote for this fork
		if (!remoteName) {
			Logger.appendLine(
				`Branch ${localBranchName} is from a fork. Create a remote first.`,
				PullRequestGitHelper.ID,
			);
			progress.report({ message: vscode.l10n.t('Creating git remote for {0}', `${pullRequest.remote.owner}/${pullRequest.remote.repositoryName}`) });
			remoteName = await PullRequestGitHelper.createRemote(
				repository,
				pullRequest.remote,
				pullRequest.head.repositoryCloneUrl,
			);
		}

		// fetch the branch
		const ref = `${pullRequest.head.ref}:${localBranchName}`;
		Logger.debug(`Fetch ${remoteName}/${pullRequest.head.ref}:${localBranchName} - start`, PullRequestGitHelper.ID);
		progress.report({ message: vscode.l10n.t('Fetching branch {0}', ref) });
		await repository.fetch(remoteName, ref);
		Logger.debug(`Fetch ${remoteName}/${pullRequest.head.ref}:${localBranchName} - done`, PullRequestGitHelper.ID);
		progress.report({ message: vscode.l10n.t('Checking out {0}', ref) });
		await repository.checkout(localBranchName);
		// set remote tracking branch for the local branch
		await repository.setBranchUpstream(localBranchName, `refs/remotes/${remoteName}/${pullRequest.head.ref}`);
		await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest, localBranchName);
	}

	static async fetchAndCheckout(
		repository: Repository,
		remotes: Remote[],
		pullRequest: PullRequestModel,
		progress: vscode.Progress<{ message?: string; increment?: number }>
	): Promise<void> {
		if (!pullRequest.validatePullRequestModel('Checkout pull request failed')) {
			return;
		}

		const remote = PullRequestGitHelper.getHeadRemoteForPullRequest(remotes, pullRequest);
		const isFork = pullRequest.head.repositoryCloneUrl.owner !== pullRequest.base.repositoryCloneUrl.owner;
		if (!remote || isFork) {
			return PullRequestGitHelper.checkoutFromFork(repository, pullRequest, remote && remote.remoteName, progress);
		}

		const originalBranchName = pullRequest.head.ref;
		const remoteName = remote.remoteName;
		let branch: Branch;
		let localBranchName = originalBranchName; // This will be the branch we actually checkout

		// Always fetch the remote branch first to ensure we have the latest commits
		const trackedBranchName = `refs/remotes/${remoteName}/${originalBranchName}`;
		Logger.appendLine(`Fetch tracked branch ${trackedBranchName}`, PullRequestGitHelper.ID);
		progress.report({ message: vscode.l10n.t('Fetching branch {0}', originalBranchName) });
		await repository.fetch(remoteName, originalBranchName);
		const trackedBranch = await repository.getBranch(trackedBranchName);

		try {
			branch = await repository.getBranch(localBranchName);
			const refsHeadsPrefix = 'refs/heads/';
			const isCheckedOutInAnotherWorktree = repository.state.worktrees?.some(worktree => {
				if (worktree.main || worktree.detached) {
					return false;
				}

				const worktreeBranch = worktree.ref.startsWith(refsHeadsPrefix)
					? worktree.ref.substring(refsHeadsPrefix.length)
					: worktree.ref;
				return worktreeBranch === localBranchName;
			}) ?? false;
			const canFastForward = !isCheckedOutInAnotherWorktree
				&& branch.behind !== undefined
				&& branch.behind > 0
				&& branch.ahead === 0
				&& branch.upstream?.remote === remoteName
				&& branch.upstream?.name === originalBranchName;
			// Check if local branch is pointing to the same commit as the remote
			if (branch.commit !== trackedBranch.commit && !canFastForward) {
				Logger.appendLine(`Local branch ${localBranchName} commit ${branch.commit} differs from remote commit ${trackedBranch.commit}. Creating new branch to avoid overwriting user's work.`, PullRequestGitHelper.ID);
				// Instead of deleting the user's branch, create a unique branch name to avoid conflicts
				const uniqueBranchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
				Logger.appendLine(`Creating branch ${uniqueBranchName} for PR checkout`, PullRequestGitHelper.ID);
				progress.report({ message: vscode.l10n.t('Creating branch {0} for pull request', uniqueBranchName) });
				await repository.createBranch(uniqueBranchName, false, trackedBranch.commit);
				await repository.setBranchUpstream(uniqueBranchName, trackedBranchName);
				// Use the unique branch name for checkout
				localBranchName = uniqueBranchName;
				branch = await repository.getBranch(localBranchName);
			}

			// Make sure we aren't already on this branch
			if (repository.state.HEAD?.name === branch.name) {
				Logger.appendLine(`Tried to checkout ${localBranchName}, but branch is already checked out.`, PullRequestGitHelper.ID);
			} else {
				Logger.debug(`Checkout ${localBranchName}`, PullRequestGitHelper.ID);
				progress.report({ message: vscode.l10n.t('Checking out {0}', localBranchName) });
				await repository.checkout(localBranchName);

				if (!branch.upstream) {
					// this branch is not associated with upstream yet
					await repository.setBranchUpstream(localBranchName, trackedBranchName);
				}
			}

			if (canFastForward) {
				Logger.debug(`Pull from upstream`, PullRequestGitHelper.ID);
				progress.report({ message: vscode.l10n.t('Pulling {0}', localBranchName) });
				await repository.pull();
			}
		} catch (err) {
			// there is no local branch with the same name, so we are good to create and checkout the remote branch.
			if (PullRequestGitHelper.isCheckoutBranchTitleConfigured(repository)) {
				localBranchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
			}
			Logger.appendLine(
				`Branch ${localBranchName} doesn't exist on local disk yet. Creating from remote.`,
				PullRequestGitHelper.ID,
			);
			// create branch
			progress.report({ message: vscode.l10n.t('Creating and checking out branch {0}', localBranchName) });
			await repository.createBranch(localBranchName, true, trackedBranch.commit);
			await repository.setBranchUpstream(localBranchName, trackedBranchName);
		}

		await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest, localBranchName);
	}

	static async checkoutExistingPullRequestBranch(repository: Repository, pullRequest: PullRequestModel, progress: vscode.Progress<{ message?: string; increment?: number }>) {
		const key = PullRequestGitHelper.buildPullRequestMetadata(pullRequest);
		const configs = await repository.getConfigs();

		const readConfig = (searchKey: string): string | undefined =>
			configs.filter(({ key: k }) => searchKey === k).map(({ value }) => value)[0];

		const branchInfos = configs
			.map(config => {
				const matches = PullRequestBranchRegex.exec(config.key);
				return {
					branch: matches && matches.length ? matches[1] : null,
					value: config.value,
				};
			})
			.filter(c => c.branch && c.value === key);

		if (branchInfos && branchInfos.length) {
			// let's immediately checkout to branchInfos[0].branch
			const branchName = branchInfos[0].branch!;
			progress.report({ message: vscode.l10n.t('Checking out branch {0}', branchName) });
			await repository.checkout(branchName);

			// respect the git setting to fetch before checkout
			const settingValue = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<PullPRBranchVariants>(PULL_PR_BRANCH_BEFORE_CHECKOUT, 'pull');
			if (settingValue === 'pull' || settingValue === 'pullAndMergeBase' || settingValue === 'pullAndUpdateBase' || settingValue === true) {
				const remote = readConfig(`branch.${branchName}.remote`);
				const ref = readConfig(`branch.${branchName}.merge`);
				progress.report({ message: vscode.l10n.t('Fetching branch {0}', branchName) });
				await repository.fetch(remote, ref);
			}

			const branchStatus = await repository.getBranch(branchInfos[0].branch!);
			if (branchStatus.upstream === undefined) {
				return false;
			}

			if (branchStatus.behind !== undefined && branchStatus.behind > 0 && branchStatus.ahead === 0) {
				Logger.debug(`Pull from upstream`, PullRequestGitHelper.ID);
				progress.report({ message: vscode.l10n.t('Pulling branch {0}', branchName) });
				await repository.pull();
			}

			return true;
		} else {
			return false;
		}
	}

	static async getBranchNRemoteForPullRequest(
		repository: Repository,
		pullRequest: PullRequestModel,
	): Promise<BranchInfo | null> {
		let branchName: string | null = null;
		try {
			const key = PullRequestGitHelper.buildPullRequestMetadata(pullRequest);
			const configs = await repository.getConfigs();

			const branchInfo = configs
				.map(config => {
					const matches = PullRequestBranchRegex.exec(config.key);
					return {
						branch: matches && matches.length ? matches[1] : null,
						value: config.value,
					};
				})
				.find(c => !!c.branch && c.value === key);

			if (branchInfo) {
				// we find the branch
				branchName = branchInfo.branch;

				const configKey = `branch.${branchName}.remote`;
				const branchRemotes = configs.filter(config => config.key === configKey).map(config => config.value);
				let remoteName: string | undefined = undefined;
				if (branchRemotes.length) {
					remoteName = branchRemotes[0];
				}

				let createdForPullRequest = false;
				if (remoteName) {
					const remoteCreatedForPullRequestKey = `remote.${remoteName}.github-pr-remote`;
					const remoteCreatedForPullRequest = configs.filter(
						config => config.key === remoteCreatedForPullRequestKey && config.value,
					);

					if (remoteCreatedForPullRequest.length) {
						// it's created for pull request
						createdForPullRequest = true;
					}
				}

				let remoteInUse: boolean | undefined;
				if (createdForPullRequest) {
					// try to find other branches under this remote
					remoteInUse = configs.some(config => {
						const matches = PullRequestRemoteRegex.exec(config.key);

						if (matches && config.key !== `branch.${branchName}.remote` && config.value === remoteName!) {
							return true;
						}

						return false;
					});
				}

				return {
					branch: branchName!,
					remote: remoteName,
					createdForPullRequest,
					remoteInUse,
				};
			}

		} catch (e) {
			if (branchName) {
				return {
					branch: branchName!,
				};
			} else {
				Logger.error(`getBranchNRemoteForPullRequest failed ${e}`, PullRequestGitHelper.ID);
				return null;
			}
		}
		return null;
	}

	static async getEmail(repository: Repository): Promise<string | undefined> {
		try {
			const email = await repository.getConfig('user.email');
			if (email) {
				return email;
			}
			const globalEmail = await repository.getGlobalConfig('user.email');
			return globalEmail;
		} catch (e) {
			// email config doesn't exist
			return undefined;
		}
	}

	private static buildPullRequestMetadata(pullRequest: PullRequestModel) {
		return `${pullRequest.base.repositoryCloneUrl.owner}#${pullRequest.base.repositoryCloneUrl.repositoryName}#${pullRequest.number}`;
	}

	private static buildBaseBranchMetadata(owner: string, repository: string, baseBranch: string) {
		return `${owner}#${repository}#${baseBranch}`;
	}

	private static async setConfig(repository: Repository, key: string, value: string): Promise<void> {
		let repositoryUpdates = PullRequestGitHelper.configUpdates.get(repository);
		if (!repositoryUpdates) {
			repositoryUpdates = new Map();
			PullRequestGitHelper.configUpdates.set(repository, repositoryUpdates);
		}

		const previousUpdate = repositoryUpdates.get(key);
		const update = (previousUpdate ? previousUpdate.catch(() => undefined) : Promise.resolve()).then(async () => {
			const existingConfigs = (await repository.getConfigs()).filter(config => config.key === key);
			if (existingConfigs.some(config => config.value === value)) {
				return;
			}
			if (existingConfigs.length === 1 && repository.unsetConfig) {
				await repository.unsetConfig(key);
			}
			await repository.setConfig(key, value);
		});
		repositoryUpdates.set(key, update);

		try {
			await update;
		} finally {
			if (repositoryUpdates.get(key) === update) {
				repositoryUpdates.delete(key);
				if (!repositoryUpdates.size) {
					PullRequestGitHelper.configUpdates.delete(repository);
				}
			}
		}
	}

	static parsePullRequestMetadata(value: string): PullRequestMetadata | undefined {
		if (value) {
			const matches = /(.*)#(.*)#(.*)/g.exec(value);
			if (matches && matches.length === 4) {
				const [, owner, repo, prNumber] = matches;
				return {
					owner: owner,
					repositoryName: repo,
					prNumber: Number(prNumber),
				};
			}
		}
		return undefined;
	}

	private static getMetadataKeyForBranch(branchName: string): string {
		return `branch.${branchName}.${PullRequestMetadataKey}`;
	}

	static async getMatchingPullRequestMetadataForBranches(
		repository: Repository,
		branchNames: readonly string[],
	): Promise<Map<string, PullRequestMetadata>> {
		const matchingMetadata = new Map<string, PullRequestMetadata>();
		if (!branchNames.length) {
			return matchingMetadata;
		}

		let configs: { key: string; value: string }[];
		try {
			configs = await repository.getConfigs();
		} catch (_) {
			return matchingMetadata;
		}

		const requestedBranches = new Map(branchNames.map(branchName => [this.getMetadataKeyForBranch(branchName), branchName]));
		for (const config of configs) {
			const branchName = requestedBranches.get(config.key);
			if (branchName === undefined) {
				continue;
			}

			const metadata = this.parsePullRequestMetadata(config.value);
			if (!metadata || !Number.isFinite(metadata.prNumber)) {
				continue;
			}

			// Prefer the highest PR number; retain the first entry for ties.
			const previous = matchingMetadata.get(branchName);
			if (!previous || metadata.prNumber > previous.prNumber) {
				matchingMetadata.set(branchName, metadata);
			}
		}
		return matchingMetadata;
	}

	static async createRemote(repository: Repository, baseRemote: Remote, cloneUrl: Protocol) {
		Logger.appendLine(`create remote for ${cloneUrl}.`, PullRequestGitHelper.ID);

		const remotes = await parseRepositoryRemotesAsync(repository);
		for (const remote of remotes) {
			if (new Protocol(remote.url).equals(cloneUrl)) {
				return remote.remoteName;
			}
		}

		const remoteName = await PullRequestGitHelper.getUniqueRemoteName(repository, cloneUrl.owner);
		cloneUrl.update({
			type: baseRemote.gitProtocol.type,
		});
		await repository.addRemote(remoteName, cloneUrl.toString()!);
		await repository.setConfig(`remote.${remoteName}.${PullRequestRemoteMetadataKey}`, 'true');
		return remoteName;
	}

	static async isRemoteCreatedForPullRequest(repository: Repository, remoteName: string) {
		try {
			Logger.debug(`Check if remote '${remoteName}' is created for pull request - start`, PullRequestGitHelper.ID);
			const isForPR = await repository.getConfig(`remote.${remoteName}.${PullRequestRemoteMetadataKey}`);
			Logger.debug(`Check if remote '${remoteName}' is created for pull request - end`, PullRequestGitHelper.ID);
			return isForPR === 'true';
		} catch (_) {
			return false;
		}
	}

	/**
	 * Performs variable substitution for PR checkout branch names.
	 * Note: This is separate from the variableSubstitution in utils.ts because
	 * the semantics differ - ${owner} refers to the PR author, not the repo owner.
	 */
	private static prBranchNameVariableSubstitution(
		template: string,
		pullRequest: PullRequestModel,
	): string {
		const VARIABLE_PATTERN = /\$\{([^-]*?)(-.*?)?\}/g;
		return template.replace(VARIABLE_PATTERN, (match: string, variable: string) => {
			switch (variable) {
				case 'owner':
					return pullRequest.author.login;
				case 'number':
					return `${pullRequest.number}`;
				case 'title':
				case 'sanitizedLowercaseTitle': {
					// Git rejects branch names that start with a dash or have an empty path segment.
					const title = sanitizeIssueTitle(pullRequest.title).replace(/^-+/, '') || `${pullRequest.number}`;
					return variable === 'title' ? title : title.toLowerCase();
				}
				default:
					return match;
			}
		});
	}

	/**
	 * Whether the user set the checkout branch name template themselves. Pull requests from the same
	 * repository keep their head branch name unless the template is configured.
	 */
	static isCheckoutBranchTitleConfigured(repository: Repository): boolean {
		const inspected = vscode.workspace
			.getConfiguration(PR_SETTINGS_NAMESPACE, repository.rootUri)
			.inspect<string>(PULL_REQUEST_CHECKOUT_BRANCH_TITLE);
		return inspected?.globalValue !== undefined
			|| inspected?.workspaceValue !== undefined
			|| inspected?.workspaceFolderValue !== undefined;
	}

	static async calculateUniqueBranchNameForPR(
		repository: Repository,
		pullRequest: PullRequestModel,
	): Promise<string> {
		const template = vscode.workspace
			.getConfiguration(PR_SETTINGS_NAMESPACE, repository.rootUri)
			.get<string>(PULL_REQUEST_CHECKOUT_BRANCH_TITLE)!;

		const branchName = PullRequestGitHelper.prBranchNameVariableSubstitution(template, pullRequest);
		let result = branchName;
		let number = 1;

		while (true) {
			try {
				await repository.getBranch(result);
				result = `${branchName}-${number++}`;
			} catch (err) {
				break;
			}
		}

		return result;
	}

	static async getUniqueRemoteName(repository: Repository, name: string) {
		let uniqueName = name;
		let number = 1;
		const remotes = await parseRepositoryRemotesAsync(repository);

		// eslint-disable-next-line no-loop-func
		while (remotes.find(e => e.remoteName === uniqueName)) {
			uniqueName = `${name}${number++}`;
		}

		return uniqueName;
	}

	static getHeadRemoteForPullRequest(
		remotes: Remote[],
		pullRequest: PullRequestModel & IResolvedPullRequestModel,
	): Remote | undefined {
		return remotes.find(
			remote => remote.gitProtocol && (remote.gitProtocol.owner.toLowerCase() === pullRequest.head.repositoryCloneUrl.owner.toLowerCase()) && (remote.gitProtocol.repositoryName.toLowerCase() === pullRequest.head.repositoryCloneUrl.repositoryName.toLowerCase())
		);
	}

	static async associateBranchWithPullRequest(
		repository: Repository,
		pullRequest: PullRequestModel | undefined,
		branchName: string,
	) {
		try {
			if (pullRequest) {
				Logger.appendLine(`associate ${branchName} with Pull Request #${pullRequest.number}`, PullRequestGitHelper.ID);
			}
			const prConfigKey = `branch.${branchName}.${PullRequestMetadataKey}`;
			if (pullRequest) {
				await PullRequestGitHelper.setConfig(repository, prConfigKey, PullRequestGitHelper.buildPullRequestMetadata(pullRequest));
			} else if (repository.unsetConfig) {
				await repository.unsetConfig(prConfigKey);
			}
		} catch (e) {
			if (pullRequest) {
				Logger.error(`associate ${branchName} with Pull Request #${pullRequest.number} failed`, PullRequestGitHelper.ID);
			}
		}
	}

	static async associateBaseBranchWithBranch(
		repository: Repository,
		branch: string,
		base: {
			owner: string,
			repo: string,
			branch: string
		} | undefined
	) {
		try {
			const prConfigKey = `branch.${branch}.${BaseBranchMetadataKey}`;
			if (base) {
				Logger.appendLine(`associate ${branch} with base branch ${base.owner}/${base.repo}#${base.branch}`, PullRequestGitHelper.ID);
				await PullRequestGitHelper.setConfig(repository, prConfigKey, PullRequestGitHelper.buildBaseBranchMetadata(base.owner, base.repo, base.branch));
			} else if (repository.unsetConfig) {
				await repository.unsetConfig(prConfigKey);
				const vscodeBaseBranchConfigKey = `branch.${branch}.${VscodeBaseBranchMetadataKey}`;
				await repository.unsetConfig(vscodeBaseBranchConfigKey);
			}
		} catch (e) {
			Logger.error(`associate ${branch} with base branch ${base?.owner}/${base?.repo}#${base?.branch} failed`, PullRequestGitHelper.ID);
		}
	}
}
