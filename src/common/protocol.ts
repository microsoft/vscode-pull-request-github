/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { GITHUB_DOT_COM_HOSTS } from './authentication';
import Logger from './logger';
import { resolve } from '../env/node/ssh';


export enum ProtocolType {
	Local,
	HTTP,
	SSH,
	GIT,
	OTHER,
}

export class Protocol {
	private static readonly ID = 'Protocol';
	public type: ProtocolType = ProtocolType.OTHER;
	public host: string = '';

	public owner: string = '';

	public repositoryName: string = '';

	public get nameWithOwner(): string {
		return this.owner ? `${this.owner}/${this.repositoryName}` : this.repositoryName;
	}

	public get normalizedHost(): string {
		const host = this.host.toLowerCase();
		if (!host) {
			return '';
		}
		if (GITHUB_DOT_COM_HOSTS.has(host)) {
			return 'https://github.com';
		}
		if (this.url?.scheme !== 'http' && this.url?.scheme !== 'https') {
			return `https://${host}`;
		}

		// A server can host multiple Enterprise deployments. Only the final two segments identify the repository.
		const path = this.url.path.replace(/\/$/, '').split('/').slice(0, -2).join('/');
		const port = this.url.authority.match(/:\d+$/)?.[0] ?? '';
		return this.url.with({ authority: host + port, path, query: '', fragment: '' }).toString().replace(/\/$/, '');
	}

	public readonly url: vscode.Uri;
	constructor(uriString: string) {
		if (this.parseSshProtocol(uriString)) {
			this.url = vscode.Uri.from({ scheme: 'ssh', authority: this.host, path: `/${this.nameWithOwner}` });
			return;
		}

		try {
			this.url = vscode.Uri.parse(uriString);
			this.type = this.getType(this.url.scheme);

			this.host = this.getHostName(this.url.authority);
			if (this.host) {
				this.repositoryName = this.getRepositoryName(this.url.path) || '';
				this.owner = this.getOwnerName(this.url.path) || '';
			}
		} catch (e) {
			Logger.error(`Failed to parse '${uriString}'`, Protocol.ID);
			vscode.window.showWarningMessage(
				vscode.l10n.t('Unable to parse remote \'{0}\'. Please check that it is correctly formatted.', uriString)
			);
		}
	}

	private getType(scheme: string): ProtocolType {
		switch (scheme) {
			case 'file':
				return ProtocolType.Local;
			case 'http':
			case 'https':
				return ProtocolType.HTTP;
			case 'git':
				return ProtocolType.GIT;
			case 'ssh':
				return ProtocolType.SSH;
			default:
				return ProtocolType.OTHER;
		}
	}

	private parseSshProtocol(uriString: string): boolean {
		const sshConfig = resolve(uriString);
		if (!sshConfig) {
			return false;
		}
		const { Hostname, HostName, path } = sshConfig;
		this.host = HostName || Hostname;
		this.owner = this.getOwnerName(path) || '';
		this.repositoryName = this.getRepositoryName(path) || '';
		this.type = ProtocolType.SSH;
		return true;
	}

	getHostName(authority: string) {
		// <username>:<password>@<authority>:<port>
		const matches = /^(?:.*:?@)?([^:]*)(?::.*)?$/.exec(authority);

		if (matches && matches.length >= 2) {
			// normalize to fix #903.
			// www.github.com will redirect anyways, so this is safe in this specific case, but potentially not in others.
			return matches[1].toLocaleLowerCase() === 'www.github.com' ? 'github.com' : matches[1];
		}

		return '';
	}

	getRepositoryName(path: string) {
		let normalized = path.replace(/\\/g, '/');
		if (normalized.endsWith('/')) {
			normalized = normalized.substr(0, normalized.length - 1);
		}
		const lastIndex = normalized.lastIndexOf('/');
		const lastSegment = normalized.substr(lastIndex + 1);
		if (lastSegment === '' || lastSegment === '/') {
			return;
		}

		return lastSegment.replace(/\/$/, '').replace(/\.git$/, '');
	}

	getOwnerName(path: string) {
		let normalized = path.replace(/\\/g, '/');
		if (normalized.endsWith('/')) {
			normalized = normalized.substr(0, normalized.length - 1);
		}

		const fragments = normalized.split('/');
		if (fragments.length > 1) {
			return fragments[fragments.length - 2];
		}

		return;
	}

	normalizeUri(): vscode.Uri | undefined {
		if (this.type === ProtocolType.OTHER && !this.url) {
			return;
		}

		if (this.type === ProtocolType.Local) {
			return this.url;
		}

		const normalizedHost = this.normalizedHost;
		if (!normalizedHost) {
			return;
		}

		try {
			return vscode.Uri.parse(
				`${normalizedHost}/${this.nameWithOwner.toLowerCase()}`,
			);
		} catch (e) {
			return;
		}
	}

	toString(type = this.type): string | undefined {
		// based on Uri scheme for SSH https://tools.ietf.org/id/draft-salowey-secsh-uri-00.html#anchor1 and heuristics of how GitHub handles ssh url
		// sshUri        = `ssh:`
		//    - omitted
		// hier-part     =  "//" authority path-abempty
		//    - // is omitted
		// authority     = [ [ ssh-info ] "@" host ] [ ":" port]
		//   - ssh-info: git
		//   - host: ${this.host}
		//   - port: omitted
		// path-abempty  = <as specified in [RFC3986]>
		//   - we use relative path here `${this.owner}/${this.repositoryName}`
		if (type === ProtocolType.SSH) {
			return `git@${this.host}:${this.owner}/${this.repositoryName}`;
		}

		if (type === ProtocolType.GIT) {
			return `git://git@${this.host}:${this.owner}/${this.repositoryName}`;
		}

		const normalizedUri = this.normalizeUri();
		if (normalizedUri) {
			return normalizedUri.toString();
		}

		return;
	}

	update(change: { type?: ProtocolType; host?: string; owner?: string; repositoryName?: string }): Protocol {
		if (change.type) {
			this.type = change.type;
		}

		if (change.host) {
			this.host = change.host;
		}

		if (change.owner) {
			this.owner = change.owner;
		}

		if (change.repositoryName) {
			this.repositoryName = change.repositoryName;
		}

		return this;
	}

	equals(other: Protocol) {
		const normalizeUri = this.normalizeUri();
		if (!normalizeUri) {
			return false;
		}

		const otherNormalizeUri = other.normalizeUri();
		if (!otherNormalizeUri) {
			return false;
		}

		return normalizeUri.toString().toLowerCase() === otherNormalizeUri.toString().toLowerCase();
	}
}
