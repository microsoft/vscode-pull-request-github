/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/*
 * Inspired by and includes code from GitHub/VisualStudio project, obtained from https://github.com/github/VisualStudio/blob/165a97bdcab7559e0c4393a571b9ff2aed4ba8a7/src/GitHub.App/Services/PullRequestService.cs
 */
import * as vscode from 'vscode';
import { IResolvedPullRequestModel, PullRequestModel } from './pullRequestModel';
import { isForkTrustRevoked, isPullRequestTrusted } from './pullRequestTrust';
import { sanitizeIssueTitle } from './utils';
import { Branch, Repository } from '../api/api';
import Logger from '../common/logger';
import { Protocol } from '../common/protocol';
import { parseRemote, Remote, resolveGitUrl } from '../common/remote';
import { PR_SETTINGS_NAMESPACE, PULL_PR_BRANCH_BEFORE_CHECKOUT, PULL_REQUEST_CHECKOUT_BRANCH_TITLE, PullPRBranchVariants } from '../common/settingKeys';
import { formatError } from '../common/utils';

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

	private static async ensurePullRequestTrusted(
		repository: Repository,
		pullRequest: PullRequestModel & IResolvedPullRequestModel,
	): Promise<void> {
		if (await isPullRequestTrusted(pullRequest)) {
			return;
		}
		if (!pullRequest.head.repositoryCloneUrl.equals(pullRequest.base.repositoryCloneUrl)) {
			await PullRequestGitHelper.removePullRequestRemotes(
				repository,
				pullRequest.head.repositoryCloneUrl,
				() => isForkTrustRevoked(pullRequest),
			);
		}
		throw new Error(vscode.l10n.t('Pull request #{0} is no longer trusted.', pullRequest.number));
	}

	private static async checkoutFromFork(
		repository: Repository,
		pullRequest: PullRequestModel & IResolvedPullRequestModel,
		progress: vscode.Progress<{ message?: string; increment?: number }>
	) {
		await PullRequestGitHelper.ensurePullRequestTrusted(repository, pullRequest);
		const head = pullRequest.head;
		const localBranchName = await PullRequestGitHelper.calculateUniqueBranchNameForPR(repository, pullRequest);
		progress.report({ message: vscode.l10n.t('Preparing git remote for {0}', head.repositoryCloneUrl.nameWithOwner) });
		const remoteName = await PullRequestGitHelper.createRemote(repository, pullRequest.remote, head.repositoryCloneUrl);

		// fetch the branch
		const ref = `${head.ref}:${localBranchName}`;
		Logger.debug(`Fetch ${remoteName}/${ref} - start`, PullRequestGitHelper.ID);
		progress.report({ message: vscode.l10n.t('Fetching branch {0}', ref) });
		await repository.fetch(remoteName, ref);
		Logger.debug(`Fetch ${remoteName}/${ref} - done`, PullRequestGitHelper.ID);

		try {
			await PullRequestGitHelper.ensurePullRequestTrusted(repository, pullRequest);
		} catch (error) {
			try {
				await repository.deleteBranch(localBranchName, true);
			} catch {
				// Ignore cleanup errors when removing the unchecked-out branch.
			}
			throw error;
		}

		// Associate the PR before checkout so a setBranchUpstream failure still leaves the branch recognizable for trust watching.
		await PullRequestGitHelper.associateBranchWithPullRequest(repository, pullRequest, localBranchName);
		progress.report({ message: vscode.l10n.t('Checking out {0}', ref) });
		await repository.checkout(localBranchName);
		// set remote tracking branch for the local branch
		await repository.setBranchUpstream(localBranchName, `refs/remotes/${remoteName}/${head.ref}`);
	}

	static async fetchAndCheckout(
		repository: Repository,
		remotes: Remote[],
		pullRequest: PullRequestModel,
		progress: vscode.Progress<{ message?: string; increment?: number }>
	): Promise<void> {
		if (!pullRequest.validatePullRequestModel() || await PullRequestGitHelper.checkoutExistingPullRequestBranch(repository, pullRequest, progress)) {
			return;
		}

		const head = pullRequest.head;
		const remote = head.repositoryCloneUrl.equals(pullRequest.base.repositoryCloneUrl)
			&& remotes.find(remote => remote.matchesRepository(head.repositoryCloneUrl));
		if (!remote) {
			return PullRequestGitHelper.checkoutFromFork(repository, pullRequest, progress);
		}

		const originalBranchName = head.ref;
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

	private static async checkoutExistingPullRequestBranch(repository: Repository, pullRequest: PullRequestModel & IResolvedPullRequestModel, progress: vscode.Progress<{ message?: string; increment?: number }>) {
		const key = PullRequestGitHelper.buildPullRequestMetadata(pullRequest);
		const configs = await repository.getConfigs();

		for (const config of configs) {
			const branchName = config.value === key && PullRequestBranchRegex.exec(config.key)?.[1];
			if (!branchName) {
				continue;
			}
			const remote = configs.find(c => c.key === `branch.${branchName}.remote`)?.value;
			const ref = configs.find(c => c.key === `branch.${branchName}.merge`)?.value;
			if (!remote || !ref) {
				// Removing a fork remote clears upstream settings but leaves the PR association and local commits.
				const head = pullRequest.head;
				if (head.repositoryCloneUrl.equals(pullRequest.base.repositoryCloneUrl)) {
					continue;
				}
				await PullRequestGitHelper.ensurePullRequestTrusted(repository, pullRequest);
				const fork = await PullRequestGitHelper.createRemote(repository, pullRequest.remote, head.repositoryCloneUrl);
				const upstream = `refs/remotes/${fork}/${head.ref}`;
				progress.report({ message: vscode.l10n.t('Fetching branch {0}', head.ref) });
				await repository.fetch(fork, `+refs/heads/${head.ref}:${upstream}`);
				await PullRequestGitHelper.ensurePullRequestTrusted(repository, pullRequest);
				await repository.setBranchUpstream(branchName, upstream);
			}

			await PullRequestGitHelper.ensurePullRequestTrusted(repository, pullRequest);
			progress.report({ message: vscode.l10n.t('Checking out branch {0}', branchName) });
			await repository.checkout(branchName);

			const settingValue = vscode.workspace.getConfiguration(PR_SETTINGS_NAMESPACE).get<PullPRBranchVariants>(PULL_PR_BRANCH_BEFORE_CHECKOUT, 'pull');
			const shouldPull = settingValue === 'pull' || settingValue === 'pullAndMergeBase' || settingValue === 'pullAndUpdateBase' || settingValue === true;
			if (shouldPull && remote && ref && await PullRequestGitHelper.matchesUpstreamRemote(repository, remote, pullRequest.head.repositoryCloneUrl)) {
				progress.report({ message: vscode.l10n.t('Fetching branch {0}', branchName) });
				await repository.fetch(remote, ref);
			}

			const branchStatus = await repository.getBranch(branchName);
			if (branchStatus.upstream === undefined) {
				return false;
			}

			if (shouldPull && branchStatus.behind !== undefined && branchStatus.behind > 0 && branchStatus.ahead === 0) {
				if (!await PullRequestGitHelper.matchesUpstreamRemote(repository, branchStatus.upstream.remote, pullRequest.head.repositoryCloneUrl)) {
					return true;
				}
				await PullRequestGitHelper.ensurePullRequestTrusted(repository, pullRequest);
				if (repository.state.HEAD?.name !== branchName) {
					return true;
				}
				Logger.debug(`Pull from upstream`, PullRequestGitHelper.ID);
				progress.report({ message: vscode.l10n.t('Pulling branch {0}', branchName) });
				await repository.pull();
			}

			return true;
		}
		return false;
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

	static getUpstreamFetchUrl(repository: Repository, upstreamRemote: string | undefined): string | undefined {
		if (!upstreamRemote) {
			return undefined;
		}
		const configuredRemote = repository.state.remotes.find(remote => remote.name === upstreamRemote);
		return configuredRemote ? configuredRemote.fetchUrl : upstreamRemote;
	}

	static async matchesUpstreamRemote(repository: Repository, upstreamRemote: string | undefined, source: Protocol): Promise<boolean> {
		const fetchUrl = PullRequestGitHelper.getUpstreamFetchUrl(repository, upstreamRemote);
		return !!fetchUrl && PullRequestGitHelper.matchesFetchUrl(repository, fetchUrl, source);
	}

	static async matchesFetchUrl(repository: Repository, fetchUrl: string, source: Protocol): Promise<boolean> {
		const resolved = await resolveGitUrl(fetchUrl, repository);
		return parseRemote('', resolved)?.matchesRepository(source) ?? false;
	}

	static async createRemote(repository: Repository, baseRemote: Remote, cloneUrl: Protocol) {
		Logger.appendLine(`create remote for ${cloneUrl}.`, PullRequestGitHelper.ID);

		// A matching push URL does not mean this remote fetches from the approved repository.
		for (const remote of repository.state.remotes) {
			if (remote.fetchUrl && await PullRequestGitHelper.matchesFetchUrl(repository, remote.fetchUrl, cloneUrl)) {
				return remote.name;
			}
		}

		const remoteName = PullRequestGitHelper.getUniqueRemoteName(repository, cloneUrl.owner);
		const transport = baseRemote.matchesServerUri(vscode.Uri.parse(cloneUrl.normalizedHost)) ? baseRemote.gitProtocol.type : cloneUrl.type;
		const url = cloneUrl.toString(transport);
		if (!url) {
			throw new Error(vscode.l10n.t('Unable to determine the remote URL for {0}.', cloneUrl.nameWithOwner));
		}
		await repository.addRemote(remoteName, url);
		await repository.setConfig(`remote.${remoteName}.${PullRequestRemoteMetadataKey}`, 'true');
		return remoteName;
	}

	static async removePullRequestRemotes(repository: Repository, cloneUrl: Protocol, isRevoked: () => Promise<boolean>): Promise<void> {
		for (const remote of [...repository.state.remotes]) {
			const url = remote.fetchUrl ?? remote.pushUrl;
			if (!url) {
				continue;
			}
			try {
				if (!await PullRequestGitHelper.matchesFetchUrl(repository, url, cloneUrl)
					|| !await PullRequestGitHelper.isRemoteCreatedForPullRequest(repository, remote.name)) {
					continue;
				}
				if (!await isRevoked()) {
					return;
				}
				Logger.appendLine(`Removing pull request remote '${remote.name}'.`, PullRequestGitHelper.ID);
				await repository.removeRemote(remote.name);
			} catch (error) {
				Logger.error(`Failed to remove pull request remote '${remote.name}': ${formatError(error)}`, PullRequestGitHelper.ID);
			}
		}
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

	private static getUniqueRemoteName(repository: Repository, name: string) {
		let uniqueName = name;
		let number = 1;
		const remotes = repository.state.remotes;

		// eslint-disable-next-line no-loop-func
		while (remotes.some(e => e.name === uniqueName)) {
			uniqueName = `${name}${number++}`;
		}

		return uniqueName;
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
