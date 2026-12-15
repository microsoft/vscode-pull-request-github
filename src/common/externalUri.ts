/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';

export const GITHUB_PR_SCHEME = 'github-pr';
export const GITHUB_ISSUE_SCHEME = 'github-issue';

export interface GitHubIssueOrPullRequestUri {
	kind: 'issue' | 'pullRequest';
	owner: string;
	repo: string;
	number: number;
}

const GITHUB_PATH_PART = /^[A-Za-z0-9_.-]+$/;

export function parseGitHubIssueOrPullRequestUri(uri: vscode.Uri): GitHubIssueOrPullRequestUri | undefined {
	if ((uri.scheme !== 'http' && uri.scheme !== 'https') || uri.authority.toLowerCase() !== 'github.com') {
		return undefined;
	}

	const pathParts = uri.path.split('/').filter(Boolean);
	const kind = pathParts[2] === 'pull'
		? 'pullRequest'
		: pathParts[2] === 'issues'
			? 'issue'
			: undefined;
	if (pathParts.length < 4 || !kind || !GITHUB_PATH_PART.test(pathParts[0]) || !GITHUB_PATH_PART.test(pathParts[1])) {
		return undefined;
	}

	if (!/^[1-9][0-9]*$/.test(pathParts[3])) {
		return undefined;
	}

	const number = Number(pathParts[3]);
	if (!Number.isSafeInteger(number)) {
		return undefined;
	}

	return {
		kind,
		owner: pathParts[0],
		repo: pathParts[1],
		number,
	};
}

export function toGitHubResourceUri(identity: GitHubIssueOrPullRequestUri): vscode.Uri {
	return vscode.Uri.from({
		scheme: identity.kind === 'pullRequest' ? GITHUB_PR_SCHEME : GITHUB_ISSUE_SCHEME,
		authority: identity.owner,
		path: `/${identity.repo}/${identity.number}`,
	});
}

export function parseGitHubResourceUri(uri: vscode.Uri): GitHubIssueOrPullRequestUri | undefined {
	const kind = uri.scheme === GITHUB_PR_SCHEME
		? 'pullRequest'
		: uri.scheme === GITHUB_ISSUE_SCHEME
			? 'issue'
			: undefined;
	if (!kind || !GITHUB_PATH_PART.test(uri.authority)) {
		return undefined;
	}

	const pathParts = uri.path.split('/').filter(Boolean);
	if (pathParts.length !== 2 || !GITHUB_PATH_PART.test(pathParts[0]) || !/^[1-9][0-9]*$/.test(pathParts[1])) {
		return undefined;
	}

	const number = Number(pathParts[1]);
	if (!Number.isSafeInteger(number)) {
		return undefined;
	}

	return {
		kind,
		owner: uri.authority,
		repo: pathParts[0],
		number,
	};
}

export function toGitHubHttpsUri(identity: GitHubIssueOrPullRequestUri): vscode.Uri {
	const segment = identity.kind === 'pullRequest' ? 'pull' : 'issues';
	return vscode.Uri.parse(`https://github.com/${identity.owner}/${identity.repo}/${segment}/${identity.number}`);
}

export function getGitHubIssueOrPullRequestUriOpenerPriority(
	uri: vscode.Uri,
	enabled: boolean,
): vscode.ExternalUriOpenerPriority {
	return enabled && parseGitHubIssueOrPullRequestUri(uri)
		? vscode.ExternalUriOpenerPriority.Preferred
		: vscode.ExternalUriOpenerPriority.None;
}

export function openWithDefaultExternalOpener(uri: vscode.Uri): Thenable<boolean> {
	return vscode.env.openExternal(uri, { allowContributedOpeners: 'default' });
}
