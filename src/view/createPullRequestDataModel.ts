/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { ChangesContentProvider, GitContentProvider, GitHubContentProvider } from './gitHubContentProvider';
import { Change, Commit } from '../api/api';
import { Disposable } from '../common/lifecycle';
import Logger from '../common/logger';
import { OctokitCommon } from '../github/common';
import { FolderRepositoryManager } from '../github/folderRepositoryManager';
import { GitHubRepository } from '../github/githubRepository';
import { getIssueNumberLabelFromParsed, ISSUE_OR_URL_EXPRESSION, parseIssueExpressionOutput } from '../github/utils';

export interface CreateModelChangeEvent {
	baseOwner?: string;
	baseRepositoryName?: string;
	baseBranch?: string;
	compareOwner?: string;
	compareBranch?: string;
}

export class CreatePullRequestDataModel extends Disposable {
	private static ID = 'CreatePullRequestDataModel';
	private _baseOwner: string;
	private _baseRepositoryName: string;
	private _baseBranch: string;
	private _compareOwner: string;
	private _compareBranch: string;
	private _constructed: Promise<void>;
	private readonly _onDidChange: vscode.EventEmitter<CreateModelChangeEvent> = new vscode.EventEmitter<CreateModelChangeEvent>();
	public readonly onDidChange = this._onDidChange.event;
	private _compareGitHubRepository: GitHubRepository | undefined;

	private _gitLog: Promise<Commit[]> | undefined;
	private _gitFiles: Change[] | undefined;
	private _compareHasUpstream: boolean = false;

	private _gitHubMergeBase: string | undefined;
	private _gitHubLog: OctokitCommon.Commit[] | undefined;
	private _gitHubFiles: OctokitCommon.CommitFiles;

	private _gitHubcontentProvider: GitHubContentProvider;
	private _gitcontentProvider: GitContentProvider;

	constructor(private readonly folderRepositoryManager: FolderRepositoryManager, baseOwner: string, baseBranch: string, compareOwner: string, compareBranch: string, public readonly compareRepositoryName: string, baseRepositoryName: string = compareRepositoryName) {
		super();
		this._baseOwner = baseOwner;
		this._baseRepositoryName = baseRepositoryName;
		this._baseBranch = baseBranch;
		this._compareBranch = compareBranch;
		this._gitcontentProvider = new GitContentProvider(this.folderRepositoryManager);
		this._compareGitHubRepository = this.folderRepositoryManager.gitHubRepositories.find(githubRepo => githubRepo.remote.owner === compareOwner && githubRepo.remote.repositoryName === compareRepositoryName);
		this._gitHubcontentProvider = new GitHubContentProvider(this.folderRepositoryManager.gitHubRepositories);
		this._constructed = new Promise<void>(resolve => this.setCompareBranch(compareBranch).then(resolve));
		this.compareOwner = compareOwner;
		this._register(folderRepositoryManager.repository.state.onDidChange(() => {
			if (folderRepositoryManager.repository.state.HEAD?.name === this._compareBranch) {
				// We assume that the commit has changed.
				this.update({});
			}
		}));
	}

	get gitHubContentProvider(): GitHubContentProvider {
		return this._gitHubcontentProvider;
	}

	get gitContentProvider(): GitContentProvider {
		return this._gitcontentProvider;
	}

	private get baseRemoteName(): string {
		const findValue = `/${this._baseOwner.toLowerCase()}/`;
		return this.folderRepositoryManager.repository.state.remotes.find(remote => remote.fetchUrl?.toLowerCase().includes(findValue))?.name ?? 'origin';
	}

	public get baseOwner(): string {
		return this._baseOwner;
	}

	/**
	 * The name of the base repository. This can be different from `compareRepositoryName`
	 * when the compare repository is a fork with a different name.
	 */
	public get baseRepositoryName(): string {
		return this._baseRepositoryName;
	}

	/**
	 * Changes the base repository and branch with a single change event, so that listeners
	 * never see the owner of one repository combined with the name of another.
	 */
	public setBase(owner: string, repositoryName: string, branch: string): void {
		const change: CreateModelChangeEvent = {};
		if (owner !== this._baseOwner) {
			this._baseOwner = owner;
			change.baseOwner = owner;
		}
		if (repositoryName !== this._baseRepositoryName) {
			this._baseRepositoryName = repositoryName;
			change.baseRepositoryName = repositoryName;
		}
		if (branch !== this._baseBranch) {
			this._baseBranch = branch;
			change.baseBranch = branch;
		}
		if (Object.keys(change).length) {
			this.update(change);
		}
	}

	public get baseBranch(): string {
		return this._baseBranch;
	}

	public set baseBranch(value: string) {
		if (value !== this._baseBranch) {
			this._baseBranch = value;
			this.update({ baseBranch: this._baseBranch });
		}
	}

	public get compareOwner(): string {
		return this._compareOwner;
	}

	public set compareOwner(value: string) {
		if (value !== this._compareOwner) {
			this._compareOwner = value;
			this._compareGitHubRepository = this.folderRepositoryManager.gitHubRepositories.find(
				repo => repo.remote.owner === this._compareOwner,
			);
			if (this._compareGitHubRepository) {
				this._gitHubcontentProvider.gitHubRepository = this._compareGitHubRepository;
			}
			this.update({ compareOwner: this._compareOwner });
		}
	}

	private async getContentProvider(): Promise<ChangesContentProvider> {
		if (await this.getCompareHasUpstream()) {
			return this.gitHubContentProvider;
		} else {
			return this.gitContentProvider;
		}
	}

	public async filesHaveChanges(): Promise<boolean> {
		return this.getContentProvider().then(provider => provider.hasChanges());
	}

	public async applyChanges(commitMessage: string): Promise<boolean> {
		if (await this.getCompareHasUpstream()) {
			return this.gitHubContentProvider.applyChanges(commitMessage, this._compareBranch);
		} else {
			return this.gitContentProvider.applyChanges(commitMessage);
		}
	}

	get compareBranch(): string {
		return this._compareBranch;
	}

	public async setCompareBranch(value: string | undefined): Promise<void> {
		const oldUpstreamValue = this._compareHasUpstream;
		let changed: boolean = false;
		if (value) {
			changed = (await this.updateHasUpstream(value)) !== oldUpstreamValue;
		}
		if (this._compareBranch !== value) {
			changed = true;
			if (value) {
				this._compareBranch = value;
			}
		}
		if (changed) {
			this.update({ compareBranch: this._compareBranch });
		}
	}

	private async updateHasUpstream(branch: string): Promise<boolean> {
		const compareBranch = await this.folderRepositoryManager.repository.getBranch(branch);
		this._compareHasUpstream = !!compareBranch.upstream;
		// Check that the upstream head matches the local head
		if (this._compareHasUpstream) {
			const upstream = await this.gitHubRepository?.hasBranch(branch);
			this._compareHasUpstream = upstream === compareBranch.commit;
		}
		return this._compareHasUpstream;
	}

	public async getCompareHasUpstream(): Promise<boolean> {
		await this._constructed;
		return this._compareHasUpstream;
	}

	public get gitHubRepository(): GitHubRepository | undefined {
		return this._compareGitHubRepository;
	}

	private update(changeEvent: CreateModelChangeEvent) {
		this._gitLog = undefined;
		this._gitFiles = undefined;
		this._gitHubLog = undefined;
		this._gitHubFiles = undefined;
		this.gitContentProvider.editableBranch = (this._compareBranch === this.folderRepositoryManager.repository.state.HEAD?.name) ? this._compareBranch : undefined;
		this.gitHubContentProvider.editableBranch = this._compareBranch;
		this._onDidChange.fire(changeEvent);
	}

	public async gitCommits(): Promise<Commit[]> {
		await this._constructed;
		if (this._gitLog === undefined) {
			const startBase = this._baseBranch;
			const startCompare = this._compareBranch;
			const result = this.folderRepositoryManager.repository.log({ range: `${this.baseRemoteName}/${this._baseBranch}..${this._compareBranch}` });
			if (startBase !== this._baseBranch || startCompare !== this._compareBranch) {
				// The branches have changed while we were waiting for the log. We can use the result, but we shouldn't save it
				return result;
			} else {
				this._gitLog = result;
			}
		}
		return this._gitLog;
	}

	public async gitFiles(): Promise<Change[]> {
		await this._constructed;
		if (this._gitFiles === undefined) {
			const startBase = this._baseBranch;
			const startCompare = this._compareBranch;
			const result = await this.folderRepositoryManager.repository.diffBetween(`${this.baseRemoteName}/${this._baseBranch}`, this._compareBranch);
			if (startBase !== this._baseBranch || startCompare !== this._compareBranch) {
				Logger.debug(`Branches have changed while getting git diff. Base: ${startBase} -> ${this._baseBranch}, Compare: ${startCompare} -> ${this._compareBranch}`, CreatePullRequestDataModel.ID);
				// The branches have changed while we were waiting for the diff. We can use the result, but we shouldn't save it
				return result;
			} else {
				Logger.debug(`Got ${result.length} git file diffs for merging ${this._compareOwner}/${this._compareBranch} in ${this._baseOwner}/${this._baseBranch}`, CreatePullRequestDataModel.ID);
				this._gitFiles = result;
			}
		}
		return this._gitFiles;
	}

	public async gitHubCommits(): Promise<OctokitCommon.Commit[]> {
		await this._constructed;
		if (!this._compareGitHubRepository) {
			return [];
		}

		if (this._gitHubLog === undefined) {
			const { octokit, remote } = await this._compareGitHubRepository.ensure();
			const { data } = await octokit.call(octokit.api.repos.compareCommits, {
				repo: remote.repositoryName,
				owner: remote.owner,
				base: `${this._baseOwner}:${this._baseBranch}`,
				head: `${this._compareOwner}:${this._compareBranch}`,
			});
			this._gitHubLog = data.commits;
			this._gitHubFiles = data.files ?? [];
			this._gitHubMergeBase = data.merge_base_commit.sha;
		}
		return this._gitHubLog;
	}

	public async gitHubFiles(): Promise<OctokitCommon.CommitFiles> {
		await this._constructed;
		if (this._gitHubFiles === undefined) {
			await this.gitHubCommits();
		}
		return this._gitHubFiles!;
	}

	public async gitHubMergeBase(): Promise<string> {
		await this._constructed;
		if (this._gitHubMergeBase === undefined) {
			await this.gitHubCommits();
		}
		return this._gitHubMergeBase!;
	}

	public async getCommitsAndPatches(): Promise<{ commitMessages: string[]; patches: { patch: string; fileUri: string; previousFileUri?: string }[] }> {
		let commitMessages: string[];
		let patches: ({ patch: string; fileUri: string; previousFileUri?: string } | undefined)[] | undefined;
		if (await this.getCompareHasUpstream()) {
			[commitMessages, patches] = await Promise.all([
				this.gitHubCommits().then(rawCommits => rawCommits.map(commit => commit.commit.message)),
				this.gitHubFiles().then(rawPatches => rawPatches?.map(file => {
					if (!file.patch) {
						return;
					}
					const fileUri = vscode.Uri.joinPath(this.folderRepositoryManager.repository.rootUri, file.filename).toString();
					const previousFileUri = file.previous_filename ? vscode.Uri.joinPath(this.folderRepositoryManager.repository.rootUri, file.previous_filename).toString() : undefined;
					return { patch: file.patch, fileUri, previousFileUri };
				}))]);
		} else {
			[commitMessages, patches] = await Promise.all([
				this.gitCommits().then(rawCommits => rawCommits.filter(commit => commit.parents.length === 1).map(commit => commit.message)),
				Promise.all((await this.gitFiles()).map(async (file) => {
					return {
						patch: await this.folderRepositoryManager.repository.diffBetween(this._baseBranch, this._compareBranch, file.uri.fsPath),
						fileUri: file.uri.toString(),
					};
				}))]);
		}
		const filteredPatches: { patch: string; fileUri: string; previousFileUri?: string }[] =
			patches?.filter<{ patch: string; fileUri: string; previousFileUri?: string }>((patch): patch is { patch: string; fileUri: string; previousFileUri?: string } => !!patch) ?? [];
		return { commitMessages, patches: filteredPatches };
	}

	public async findIssueContext(commits: string[]): Promise<{ content: string; reference: string }[] | undefined> {
		const issues: Promise<{ content: string; reference: string } | undefined>[] = [];
		for (const commit of commits) {
			const tryParse = parseIssueExpressionOutput(commit.match(ISSUE_OR_URL_EXPRESSION));
			if (tryParse) {
				const owner = tryParse.owner ?? this._baseOwner;
				const name = tryParse.name ?? this._baseRepositoryName;
				issues.push(new Promise(resolve => {
					this.folderRepositoryManager.resolveIssue(owner, name, tryParse.issueNumber).then(issue => {
						if (issue) {
							resolve({ content: `${issue.title}\n${issue.body}`, reference: getIssueNumberLabelFromParsed(tryParse) });
						} else {
							resolve(undefined);
						}
					}).catch(() => resolve(undefined));
				}));
			}
		}
		if (issues.length) {
			return (await Promise.all(issues)).filter(issue => !!issue) as { content: string; reference: string }[];
		}
		return undefined;
	}
}