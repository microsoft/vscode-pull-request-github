/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { Octokit } from '@octokit/rest';
import { ApolloClient, InMemoryCache } from 'apollo-boost';
import { setContext } from 'apollo-link-context';
import { createHttpLink } from 'apollo-link-http';
import fetch from 'cross-fetch';
import * as vscode from 'vscode';
import { IAccount } from './interface';
import { LoggingApolloClient, LoggingOctokit, RateLogger } from './loggingOctokit';
import { convertRESTUserToAccount, isEnterprise } from './utils';
import { AuthenticationError, AuthProvider, getSessionGitHubUri } from '../common/authentication';
import { commands } from '../common/executeCommands';
import { Disposable } from '../common/lifecycle';
import Logger from '../common/logger';
import * as PersistentState from '../common/persistentState';
import { ITelemetry } from '../common/telemetry';
import { formatError, isObject } from '../common/utils';
import { EXTENSION_ID } from '../constants';
import { agent } from '../env/node/net';

const TRY_AGAIN = vscode.l10n.t('Try again?');
const CANCEL = vscode.l10n.t('Cancel');
const SIGNIN_COMMAND = vscode.l10n.t('Sign In');
const IGNORE_COMMAND = vscode.l10n.t('Don\'t Show Again');

const PROMPT_FOR_SIGN_IN_SCOPE = vscode.l10n.t('prompt for sign in');
const PROMPT_FOR_SIGN_IN_STORAGE_KEY = 'login';

// If the scopes are changed, make sure to notify all interested parties to make sure this won't cause problems.
const SCOPES_OLDEST = ['read:user', 'user:email', 'repo'];
const SCOPES_OLD = ['read:user', 'user:email', 'repo', 'workflow'];
const SCOPES_WITH_ADDITIONAL = ['read:user', 'user:email', 'repo', 'workflow', 'project', 'read:org'];

const LAST_USED_SCOPES_GITHUB_KEY = 'githubPullRequest.lastUsedScopes';
const LAST_USED_SCOPES_ENTERPRISE_KEY = 'githubPullRequest.lastUsedScopesEnterprise';

type AuthenticationSessionGetter = (
	authProviderId: string,
	scopes: readonly string[],
	options: vscode.AuthenticationGetSessionOptions,
) => Thenable<vscode.AuthenticationSession | undefined>;

interface ExistingSession {
	session: vscode.AuthenticationSession;
	scopes: string[];
}

export function hasAccountChanged(currentAccountId: string | undefined, newSession: vscode.AuthenticationSession | undefined): boolean {
	return currentAccountId !== newSession?.account.id;
}

function sessionAccountOptions(session: vscode.AuthenticationSession): vscode.AuthenticationGetSessionOptions {
	return {
		account: session.account,
		...(session.authorizationServer ? { authorizationServer: session.authorizationServer } : {}),
	};
}

function isSameSessionAccount(first: vscode.AuthenticationSession, second: vscode.AuthenticationSession): boolean {
	return first.account.id === second.account.id
		&& first.authorizationServer?.toString() === second.authorizationServer?.toString();
}

function isSameSession(first: vscode.AuthenticationSession | undefined, second: vscode.AuthenticationSession | undefined): boolean {
	return first === second || (!!first && !!second && isSameSessionAccount(first, second)
		&& first.id === second.id && first.accessToken === second.accessToken
		&& first.scopes.length === second.scopes.length && first.scopes.every(scope => second.scopes.includes(scope)));
}

export async function findExistingSession(
	authProviderId: AuthProvider,
	getSession: AuthenticationSessionGetter = (providerId, scopes, options) => vscode.authentication.getSession(providerId, scopes, options),
): Promise<ExistingSession | undefined> {
	// Establish the preferred account across all scopes before looking for its best session.
	// A scope-specific lookup can otherwise fall back to the only account with those scopes.
	const preferredSession = await getSession(authProviderId, [], { silent: true });
	if (preferredSession) {
		const scopesInPreferenceOrder = [SCOPES_WITH_ADDITIONAL, SCOPES_OLD, SCOPES_OLDEST];
		for (const scopes of scopesInPreferenceOrder) {
			const session = await getSession(authProviderId, scopes, { silent: true, ...sessionAccountOptions(preferredSession) });
			if (session && isSameSessionAccount(preferredSession, session)) {
				return { session, scopes };
			}
		}
		return { session: preferredSession, scopes: [...preferredSession.scopes] };
	}

	const scopePreferences = [
		{ scopes: SCOPES_OLD, broaderScopes: [SCOPES_WITH_ADDITIONAL] },
		{ scopes: SCOPES_OLDEST, broaderScopes: [SCOPES_WITH_ADDITIONAL, SCOPES_OLD] },
		{ scopes: SCOPES_WITH_ADDITIONAL, broaderScopes: [] },
	];

	for (const preference of scopePreferences) {
		const session = await getSession(authProviderId, preference.scopes, { silent: true });
		if (!session) {
			continue;
		}

		for (const broaderScopes of preference.broaderScopes) {
			const broaderSession = await getSession(authProviderId, broaderScopes, { silent: true, ...sessionAccountOptions(session) });
			if (broaderSession && isSameSessionAccount(session, broaderSession)) {
				return { session: broaderSession, scopes: broaderScopes };
			}
		}
		return { session, scopes: preference.scopes };
	}
}

export interface GitHub {
	readonly serverUri: vscode.Uri;
	readonly session?: vscode.AuthenticationSession;
	octokit: LoggingOctokit;
	graphql: LoggingApolloClient;
	currentUser?: IAccount;
	isEmu?: boolean;
}

interface AuthResult {
	canceled: boolean;
	unavailable?: boolean;
}

export interface CredentialStoreSessionsChangeEvent extends vscode.AuthenticationSessionsChangeEvent {
	accountChanged: boolean;
	serverChanged: boolean;
}

// Thrown by `vscode.authentication.getSession` when the enterprise provider is not registered. Some hosts
// contribute the provider but only register it once an enterprise URI is configured, which surfaces as the timeout.
const ENTERPRISE_PROVIDER_UNAVAILABLE_MESSAGES = [
	`No authentication provider '${AuthProvider.githubEnterprise}' is currently registered.`,
	`Timed out waiting for authentication provider '${AuthProvider.githubEnterprise}' to register.`,
];

export class CredentialStore extends Disposable {
	private static readonly ID = 'Authentication';
	private _githubAPI: GitHub | undefined;
	private _githubEnterpriseAPI: GitHub | undefined;
	private _isInitialized: boolean = false;
	private _onDidInitialize: vscode.EventEmitter<void> = new vscode.EventEmitter();
	public readonly onDidInitialize: vscode.Event<void> = this._onDidInitialize.event;
	private _scopes: string[] = SCOPES_OLD;
	private _scopesEnterprise: string[] = SCOPES_OLD;
	private _isSamling: boolean = false;
	private _handlingAuthError: Map<AuthProvider, Promise<AuthResult>> = new Map();
	private _lastAuthErrorHandledAt: Map<AuthProvider, number> = new Map();
	private _currentUserRequests: WeakMap<GitHub, Promise<void>> = new WeakMap();
	private _warnedEnterpriseServers = new Set<string>();
	private _hasOfferedAccountPreferences: boolean = false;
	// Cooldown long enough to absorb retries from in-flight requests that were
	// issued with the now-invalid token, but short enough that a token that
	// is invalidated again soon after re-auth will still trigger another prompt.
	private static readonly AUTH_ERROR_COOLDOWN_MS = 60_000;

	private _onDidChangeSessions: vscode.EventEmitter<CredentialStoreSessionsChangeEvent> = new vscode.EventEmitter();
	public readonly onDidChangeSessions = this._onDidChangeSessions.event;

	private _onDidGetSession: vscode.EventEmitter<void> = new vscode.EventEmitter();
	public readonly onDidGetSession = this._onDidGetSession.event;

	private _onDidUpgradeSession: vscode.EventEmitter<void> = new vscode.EventEmitter();
	public readonly onDidUpgradeSession = this._onDidUpgradeSession.event;

	constructor(private readonly _telemetry: ITelemetry, private readonly context: vscode.ExtensionContext) {
		super();
		this.setScopesFromState();

		this._register(vscode.authentication.onDidChangeSessions((e) => this.handlOnDidChangeSessions(e)));
	}

	private async handlOnDidChangeSessions(e: vscode.AuthenticationSessionsChangeEvent) {
		const currentProvider = e.provider.id;
		if (currentProvider !== AuthProvider.github && currentProvider !== AuthProvider.githubEnterprise) {
			return;
		}
		const previousHub = this.getHub(currentProvider);
		const newSession = await this.getSession(currentProvider, { silent: true }, currentProvider === AuthProvider.github ? this._scopes : this._scopesEnterprise, false);
		if (this.getHub(currentProvider) !== previousHub || isSameSession(previousHub?.session, newSession.session)) {
			return;
		}
		if (currentProvider === AuthProvider.github) {
			this._githubAPI = undefined;
		} else {
			this._githubEnterpriseAPI = undefined;
		}
		await this.initialize(currentProvider, { silent: true });
		const github = this.getHub(currentProvider);
		if (this.isAnyAuthenticated()) {
			this._onDidGetSession.fire();
		}
		if (!this._isSamling) {
			this._onDidChangeSessions.fire({
				...e,
				accountChanged: hasAccountChanged(previousHub?.session?.account.id, github?.session),
				serverChanged: isEnterprise(currentProvider) && previousHub?.serverUri.toString() !== github?.serverUri.toString(),
			});
		}
	}

	private allScopesIncluded(actualScopes: string[], requiredScopes: string[]) {
		return requiredScopes.every(scope => actualScopes.includes(scope));
	}

	private setScopesFromState() {
		this._scopes = this.context.globalState.get(LAST_USED_SCOPES_GITHUB_KEY, SCOPES_OLD);
		this._scopesEnterprise = this.context.globalState.get(LAST_USED_SCOPES_ENTERPRISE_KEY, SCOPES_OLD);
	}

	get scopes() {
		return this._scopes;
	}

	private async saveScopesInState() {
		await this.context.globalState.update(LAST_USED_SCOPES_GITHUB_KEY, this._scopes);
		await this.context.globalState.update(LAST_USED_SCOPES_ENTERPRISE_KEY, this._scopesEnterprise);
	}

	private async tryInitializeFromEnvironmentToken(authProviderId: AuthProvider): Promise<AuthResult | undefined> {
		if (isEnterprise(authProviderId)) {
			return undefined;
		}
		const token = process.env.GITHUB_OAUTH_TOKEN;
		if (!token) {
			return undefined;
		}
		Logger.debug('Attempting authentication using GITHUB_OAUTH_TOKEN environment variable.', CredentialStore.ID);
		try {
			const github = this.createHub(token, authProviderId);
			this._githubAPI = github;
			if (!this._isInitialized) {
				this._isInitialized = true;
				this._onDidInitialize.fire();
			}
			Logger.appendLine('Successfully authenticated using GITHUB_OAUTH_TOKEN environment variable.', CredentialStore.ID);
			return { canceled: false };
		} catch (e) {
			Logger.error(`Failed to authenticate using GITHUB_OAUTH_TOKEN: ${e.message}`, CredentialStore.ID);
			return undefined;
		}
	}

	private async initialize(authProviderId: AuthProvider, getAuthSessionOptions: vscode.AuthenticationGetSessionOptions = {}, scopes: string[] = (!isEnterprise(authProviderId) ? this._scopes : this._scopesEnterprise), requireScopes?: boolean): Promise<AuthResult> {
		Logger.debug(`Initializing GitHub${getGitHubSuffix(authProviderId)} authentication provider.`, 'Authentication');
		const envResult = await this.tryInitializeFromEnvironmentToken(authProviderId);
		if (envResult) {
			return envResult;
		}
		const previousHub = this.getHub(authProviderId);
		if (previousHub?.session && (requireScopes || getAuthSessionOptions.forceNewSession)) {
			getAuthSessionOptions = { ...sessionAccountOptions(previousHub.session), ...getAuthSessionOptions };
		}
		if (getAuthSessionOptions.createIfNone === undefined && getAuthSessionOptions.forceNewSession === undefined) {
			getAuthSessionOptions.createIfNone = false;
		}

		let session: vscode.AuthenticationSession | undefined = undefined;
		let isNew: boolean = false;
		let usedScopes: string[] | undefined = SCOPES_OLD;
		const oldScopes = this._scopes;
		const oldEnterpriseScopes = this._scopesEnterprise;
		const authResult: AuthResult = { canceled: false };
		try {
			// Set scopes before getting the session to prevent new session events from using the old scopes.
			if (!isEnterprise(authProviderId)) {
				this._scopes = scopes;
			} else {
				this._scopesEnterprise = scopes;
			}
			const result = await this.getSession(authProviderId, getAuthSessionOptions, scopes, !!requireScopes);
			if (this.getHub(authProviderId) !== previousHub && !isSameSession(this.getHub(authProviderId)?.session, result.session)) {
				Logger.debug('Authentication changed while looking up a session.', CredentialStore.ID);
				return { canceled: true };
			}
			usedScopes = result.scopes;
			session = result.session;
			isNew = result.isNew;
		} catch (e) {
			if (this.getHub(authProviderId) !== previousHub) {
				Logger.debug('Authentication changed while looking up a session.', CredentialStore.ID);
				return { canceled: true };
			}
			this._scopes = oldScopes;
			this._scopesEnterprise = oldEnterpriseScopes;
			const userCanceld = (e.message === 'User did not consent to login.');
			if (userCanceld) {
				authResult.canceled = true;
			}
			if (getAuthSessionOptions.forceNewSession && userCanceld) {
				// There are cases where a forced login may not be 100% needed, so just continue as usual if
				// the user didn't consent to the login prompt.
			} else {
				throw e;
			}
		}

		if (session) {
			let github: GitHub | undefined;
			try {
				if ((getAuthSessionOptions.account && getAuthSessionOptions.account.id !== session.account.id)
					|| (getAuthSessionOptions.authorizationServer && getAuthSessionOptions.authorizationServer.toString() !== session.authorizationServer?.toString())) {
					throw new AuthenticationError(vscode.l10n.t('The authentication session no longer matches the requested GitHub account or server. Please sign in again.'));
				}
				const currentHub = this.getHub(authProviderId);
				github = currentHub && isSameSession(currentHub.session, session) ? currentHub : this.createHub(session, authProviderId);
			} catch (e) {
				if ((e.message === 'Bad credentials') && !getAuthSessionOptions.forceNewSession) {
					Logger.debug(`Creating hub failed ${e.message}`, CredentialStore.ID);
					getAuthSessionOptions.forceNewSession = true;
					getAuthSessionOptions.silent = false;
					return this.initialize(authProviderId, getAuthSessionOptions, scopes, requireScopes);
				} else {
					Logger.error(`Creating hub failed ${e.message}`, CredentialStore.ID);
					vscode.window.showErrorMessage(e instanceof AuthenticationError ? e.message : vscode.l10n.t('Unable to sign in with the provided credentials'));
					authResult.unavailable = true;
				}
			}
			if (!github && requireScopes) {
				this._scopes = oldScopes;
				this._scopesEnterprise = oldEnterpriseScopes;
				return authResult;
			}
			if (!isEnterprise(authProviderId)) {
				Logger.debug('Setting hub and scopes', CredentialStore.ID);
				this._githubAPI = github;
				this._scopes = usedScopes;
			} else {
				Logger.debug('Setting enterprise hub and scopes', CredentialStore.ID);
				this._githubEnterpriseAPI = github;
				this._scopesEnterprise = usedScopes;
			}
			if (github && previousHub !== github) {
				this._onDidGetSession.fire();
			}
			if (previousHub && previousHub !== github && !this._isSamling) {
				this._onDidChangeSessions.fire({
					provider: { id: authProviderId, label: `GitHub${getGitHubSuffix(authProviderId)}` },
					accountChanged: hasAccountChanged(previousHub.session?.account.id, github?.session),
					serverChanged: isEnterprise(authProviderId) && previousHub.serverUri.toString() !== github?.serverUri.toString(),
				});
			}
			await this.saveScopesInState();

			if (!this._isInitialized || (isNew && !this._isSamling)) {
				this._isInitialized = true;
				this._onDidInitialize.fire();
			}
			if (isNew) {
				/* __GDPR__
					"auth.session" : {}
				*/
				this._telemetry.sendTelemetryEvent('auth.session');
			}
			return authResult;
		} else {
			this._scopes = oldScopes;
			this._scopesEnterprise = oldEnterpriseScopes;
			Logger.debug(`No GitHub${getGitHubSuffix(authProviderId)} token found.`, CredentialStore.ID);
			return authResult;
		}
	}

	private async doCreate(options: vscode.AuthenticationGetSessionOptions, additionalScopes: boolean = false): Promise<AuthResult> {
		const enterpriseOptions = this.isAuthenticated(AuthProvider.githubEnterprise) ? { ...options } : { silent: true };
		const enterprise = await this.initialize(AuthProvider.githubEnterprise, enterpriseOptions, additionalScopes ? SCOPES_WITH_ADDITIONAL : undefined, additionalScopes);
		const keepPublicSilent = this.isAuthenticated(AuthProvider.githubEnterprise) && !enterprise.canceled
			&& (!options.forceNewSession || !this.isAuthenticated(AuthProvider.github));
		const githubOptions = keepPublicSilent ? { silent: true } : { ...options };
		const github = await this.initialize(AuthProvider.github, githubOptions, additionalScopes ? SCOPES_WITH_ADDITIONAL : undefined, additionalScopes);
		return {
			canceled: github.canceled || enterprise.canceled,
			unavailable: !this.isAnyAuthenticated() && (github.unavailable || enterprise.unavailable),
		};
	}

	public async create(options: vscode.AuthenticationGetSessionOptions = {}, additionalScopes: boolean = false) {
		return this.doCreate(options, additionalScopes);
	}

	public async recreate(reason?: string): Promise<AuthResult> {
		return this.doCreate({ forceNewSession: reason ? { detail: reason } : true });
	}

	/**
	 * Handles authentication errors that surface from API calls made with `failedHub`
	 * (e.g. "Bad credentials" or 401 Unauthorized). Triggers a re-authentication prompt
	 * for the affected provider, deduplicating concurrent requests so we don't show
	 * multiple prompts when many in-flight calls fail at once.
	 */
	public async handleAuthError(authProviderId: AuthProvider, failedHub: GitHub): Promise<AuthResult> {
		// Only prompt if the hub that failed is still the one in use for this provider.
		// Otherwise the user signed out or the session was already replaced, and the
		// regular session change handling takes care of it.
		if (this.getHub(authProviderId) !== failedHub) {
			return { canceled: true };
		}
		const inFlight = this._handlingAuthError.get(authProviderId);
		if (inFlight) {
			return inFlight;
		}
		// In-flight requests that were issued with the now-invalid token may continue
		// to fail with auth errors for a short period after a successful re-auth.
		// Suppress re-prompting for a cooldown window to avoid repeatedly nagging the
		// user.
		const lastHandled = this._lastAuthErrorHandledAt.get(authProviderId);
		if (lastHandled !== undefined && (Date.now() - lastHandled) < CredentialStore.AUTH_ERROR_COOLDOWN_MS) {
			return { canceled: true };
		}
		const promise = (async () => {
			try {
				// Sign-out can invalidate in-flight requests before the session change
				// event clears our cached authentication state. Only prompt if the hub is
				// unchanged and the session for its account and server still exists.
				const existingSession = await findExistingSession(authProviderId);
				if (!existingSession
					|| this.getHub(authProviderId) !== failedHub
					|| !failedHub.session
					|| !isSameSessionAccount(failedHub.session, existingSession.session)) {
					return { canceled: true };
				}
				Logger.appendLine(`Detected invalid GitHub${getGitHubSuffix(authProviderId)} credentials; prompting for re-authentication.`, CredentialStore.ID);
				/* __GDPR__
					"auth.badCredentials" : {}
				*/
				this._telemetry.sendTelemetryEvent('auth.badCredentials');
				const reason = vscode.l10n.t('Your GitHub{0} authentication session is no longer valid. Please sign in again.', getGitHubSuffix(authProviderId));
				// Force re-auth only for the affected provider, not both. Going through
				// recreate()/doCreate() would prompt re-auth for both GitHub.com and
				// GitHub Enterprise when both are configured.
				return await this.initialize(authProviderId, { forceNewSession: { detail: reason } });
			} finally {
				this._handlingAuthError.delete(authProviderId);
				this._lastAuthErrorHandledAt.set(authProviderId, Date.now());
			}
		})();
		this._handlingAuthError.set(authProviderId, promise);
		return promise;
	}

	public async reset() {
		this._githubAPI = undefined;
		this._githubEnterpriseAPI = undefined;
		return this.create();
	}

	public isAnyAuthenticated() {
		return this.isAuthenticated(AuthProvider.github) || this.isAuthenticated(AuthProvider.githubEnterprise);
	}

	public isAuthenticated(authProviderId: AuthProvider): boolean {
		if (!isEnterprise(authProviderId)) {
			return !!this._githubAPI;
		}
		return !!this._githubEnterpriseAPI;
	}

	public isAuthenticatedWithAdditionalScopes(authProviderId: AuthProvider): boolean {
		if (!isEnterprise(authProviderId)) {
			return !!this._githubAPI && this.allScopesIncluded(this._scopes, SCOPES_WITH_ADDITIONAL);
		}
		return !!this._githubEnterpriseAPI && this.allScopesIncluded(this._scopesEnterprise, SCOPES_WITH_ADDITIONAL);
	}

	public getHub(authProviderId: AuthProvider): GitHub | undefined {
		if (!isEnterprise(authProviderId)) {
			return this._githubAPI;
		}
		return this._githubEnterpriseAPI;
	}

	public getAccountId(authProviderId: AuthProvider): string | undefined {
		return this.getHub(authProviderId)?.session?.account.id;
	}

	public areScopesOld(authProviderId: AuthProvider): boolean {
		if (!isEnterprise(authProviderId)) {
			return !this.allScopesIncluded(this._scopes, SCOPES_OLD);
		}
		return !this.allScopesIncluded(this._scopesEnterprise, SCOPES_OLD);
	}

	async tryPromptForCopilotAuth(): Promise<boolean> {
		if (this.isAnyAuthenticated()) {
			return true;
		}

		const chatSetupResult = await commands.executeCommand(commands.CHAT_SETUP_ACTION_ID, 'agent', { additionalScopes: this.scopes });
		if (!chatSetupResult) {
			return false;
		}

		const result = await this.create({ createIfNone: { detail: vscode.l10n.t('Sign in to start delegating tasks to the GitHub coding agent.') } });

		/* __GDPR__
			"remoteAgent.command.auth" : {
				"succeeded" : { "classification": "SystemMetaData", "purpose": "FeatureInsight" }
			}
		*/
		this._telemetry.sendTelemetryEvent('remoteAgent.command.auth', {
			succeeded: result.canceled || result.unavailable ? 'false' : 'true'
		});

		if (result.canceled || result.unavailable) {
			return false;
		}
		return true;
	}

	public areScopesExtra(authProviderId: AuthProvider): boolean {
		if (!isEnterprise(authProviderId)) {
			return this.allScopesIncluded(this._scopes, SCOPES_WITH_ADDITIONAL);
		}
		return this.allScopesIncluded(this._scopesEnterprise, SCOPES_WITH_ADDITIONAL);
	}

	public async getHubEnsureAdditionalScopes(authProviderId: AuthProvider): Promise<GitHub | undefined> {
		const hasScopesAlready = this.isAuthenticatedWithAdditionalScopes(authProviderId);
		const session = this.getHub(authProviderId)?.session;
		const result = await this.initialize(authProviderId, { createIfNone: !hasScopesAlready, ...(session ? sessionAccountOptions(session) : {}) }, SCOPES_WITH_ADDITIONAL, true);
		if (!result.canceled && !result.unavailable && !hasScopesAlready && this.isAuthenticatedWithAdditionalScopes(authProviderId)) {
			this._onDidUpgradeSession.fire();
		}
		return result.canceled || result.unavailable ? undefined : this.getHub(authProviderId);
	}

	public async getHubOrLogin(authProviderId: AuthProvider): Promise<GitHub | undefined> {
		if (!isEnterprise(authProviderId)) {
			return this._githubAPI ?? (await this.login(authProviderId));
		}
		return this._githubEnterpriseAPI ?? (await this.login(authProviderId));
	}

	public async showSignInNotification(authProviderId: AuthProvider): Promise<GitHub | undefined> {
		if (PersistentState.fetch(PROMPT_FOR_SIGN_IN_SCOPE, PROMPT_FOR_SIGN_IN_STORAGE_KEY) === false) {
			return;
		}

		const result = await vscode.window.showInformationMessage(
			vscode.l10n.t('In order to use the Pull Requests functionality, you must sign in to GitHub{0}', getGitHubSuffix(authProviderId)),
			SIGNIN_COMMAND,
			IGNORE_COMMAND,
		);

		if (result === SIGNIN_COMMAND) {
			return await this.login(authProviderId);
		} else {
			// user cancelled sign in, remember that and don't ask again
			PersistentState.store(PROMPT_FOR_SIGN_IN_SCOPE, PROMPT_FOR_SIGN_IN_STORAGE_KEY, false);

			/* __GDPR__
				"auth.cancel" : {}
			*/
			this._telemetry.sendTelemetryEvent('auth.cancel');
		}
	}

	public async login(authProviderId: AuthProvider): Promise<GitHub | undefined> {
		/* __GDPR__
			"auth.start" : {}
		*/
		this._telemetry.sendTelemetryEvent('auth.start');

		const errorPrefix = vscode.l10n.t('Error signing in to GitHub{0}', getGitHubSuffix(authProviderId));
		let retry: boolean = true;
		let octokit: GitHub | undefined = undefined;
		const sessionOptions: vscode.AuthenticationGetSessionOptions = { createIfNone: true };
		let isCanceled: boolean = false;
		while (retry) {
			try {
				const result = await this.initialize(authProviderId, sessionOptions);
				isCanceled = result.canceled || !!result.unavailable;
			} catch (e) {
				Logger.error(`Login error: ${errorPrefix}: ${e}`, CredentialStore.ID);
				if (e instanceof Error && e.stack) {
					Logger.error(e.stack, CredentialStore.ID);
				}
				if (e.message === 'Cancelled') {
					isCanceled = true;
				}
			}
			octokit = this.getHub(authProviderId);
			if (octokit || isCanceled) {
				retry = false;
			} else {
				retry = (await vscode.window.showErrorMessage(errorPrefix, TRY_AGAIN, CANCEL)) === TRY_AGAIN;
				if (retry) {
					sessionOptions.forceNewSession = true;
					sessionOptions.createIfNone = undefined;
				}
			}
		}

		if (octokit) {
			/* __GDPR__
				"auth.success" : {}
			*/
			this._telemetry.sendTelemetryEvent('auth.success');
		} else {
			/* __GDPR__
				"auth.fail" : {}
			*/
			this._telemetry.sendTelemetryEvent('auth.fail');
		}

		return octokit;
	}

	public async showSamlMessageAndAuth(organizations: string[]): Promise<AuthResult> {
		this._isSamling = true;
		const result = await this.recreate(vscode.l10n.t('GitHub Pull Requests requires that you provide SAML access to your organization ({0}) when you sign in.', organizations.join(', ')));
		this._isSamling = false;
		return result;
	}

	public async isCurrentUser(authProviderId: AuthProvider, username: string): Promise<boolean> {
		return (await this.getCurrentUser(authProviderId))?.login === username;
	}

	public async showAccountPreferencesForInaccessibleRepository(authProviderId: AuthProvider, repository: string): Promise<void> {
		// Enterprise accounts can belong to other hosts, and account information does not identify the host.
		// A GITHUB_OAUTH_TOKEN credential has no session, so account preferences cannot replace it.
		if (authProviderId !== AuthProvider.github || !this.getHub(AuthProvider.github)?.session || this.isDisposed || this._hasOfferedAccountPreferences) {
			return;
		}
		try {
			const accounts = await vscode.authentication.getAccounts(AuthProvider.github);
			if (this.isDisposed || accounts.length < 2 || this._hasOfferedAccountPreferences) {
				return;
			}
			this._hasOfferedAccountPreferences = true;
			const manageAccounts = { title: vscode.l10n.t('Manage Account Preferences') };
			const choice = await vscode.window.showWarningMessage(
				vscode.l10n.t('The account selected for GitHub Pull Requests may not have access to {0}. You are signed in with multiple GitHub accounts. Would you like to choose a different account for this workspace?', repository),
				manageAccounts,
			);
			if (!this.isDisposed && choice === manageAccounts) {
				await commands.executeCommand(commands.MANAGE_EXTENSION_ACCOUNT_PREFERENCES, EXTENSION_ID, AuthProvider.github);
			}
		} catch (error) {
			Logger.error(`Unable to show account preferences: ${error}`, CredentialStore.ID);
		}
	}

	public async getIsEmu(authProviderId: AuthProvider): Promise<boolean> {
		const github = this.getHub(authProviderId);
		await this.ensureCurrentUser(github, authProviderId);
		return !!github?.isEmu;
	}

	public async getCurrentUser(authProviderId: AuthProvider): Promise<IAccount> {
		const github = this.getHub(authProviderId);
		await this.ensureCurrentUser(github, authProviderId);
		return github?.currentUser!;
	}

	private ensureCurrentUser(github: GitHub | undefined, authProviderId: AuthProvider): Promise<void> {
		if (!github || (github.currentUser && github.isEmu !== undefined)) {
			return Promise.resolve();
		}

		const existingRequest = this._currentUserRequests.get(github);
		if (existingRequest) {
			return existingRequest;
		}

		const request = this.setCurrentUser(github, authProviderId);
		this._currentUserRequests.set(github, request);
		const clearRequest = () => {
			if (this._currentUserRequests.get(github) === request) {
				this._currentUserRequests.delete(github);
			}
		};
		void request.then(clearRequest, clearRequest);
		return request;
	}

	private warnUnsupportedEnterpriseVersion(serverUri: vscode.Uri, version: string): void {
		const match = /^(?:enterprise-server@)?(?<major>\d+)\.(?<minor>\d+)(?:\.\d+)?(?:[-+][\w.-]+)?$/i.exec(version);
		if (!match?.groups) {
			Logger.warn(`Unable to parse GitHub Enterprise version: ${version}`, CredentialStore.ID);
			return;
		}

		const major = Number(match.groups.major);
		const minor = Number(match.groups.minor);
		const server = serverUri.toString();
		if ((major > 3 || (major === 3 && minor >= 15)) || this._warnedEnterpriseServers.has(server)) {
			return;
		}

		this._warnedEnterpriseServers.add(server);
		void vscode.window.showWarningMessage(vscode.l10n.t(
			'GitHub Enterprise Server {0} at {1} is not supported by GitHub Pull Requests. Upgrade to a currently supported version (3.15 or later).',
			version.replace(/^enterprise-server@/i, ''),
			server,
		));
	}

	private async checkEnterpriseVersionFromMeta(github: GitHub): Promise<void> {
		try {
			const result = await github.octokit.call(github.octokit.api.meta.get, {});
			const data: unknown = result.data;
			if (isObject(data) && typeof data.installed_version === 'string') {
				this.warnUnsupportedEnterpriseVersion(github.serverUri, data.installed_version);
			}
		} catch (error) {
			Logger.warn(`Unable to determine GitHub Enterprise version: ${formatError(error)}`, CredentialStore.ID);
		}
	}

	private async setCurrentUser(github: GitHub, authProviderId: AuthProvider): Promise<void> {
		Logger.debug('Getting current user', CredentialStore.ID);
		try {
			const result = await github.octokit.call(github.octokit.api.users.getAuthenticated, {});
			Logger.debug(`Got current user ${result.data.login}`, CredentialStore.ID);
			const enterpriseVersion = result.headers?.['x-github-enterprise-version'];
			if (isEnterprise(authProviderId)) {
				if (typeof enterpriseVersion === 'string') {
					this.warnUnsupportedEnterpriseVersion(github.serverUri, enterpriseVersion);
				} else if (!isGheHost(github.serverUri)) {
					void this.checkEnterpriseVersionFromMeta(github);
				}
			}
			github.currentUser = convertRESTUserToAccount(result.data);
			github.isEmu = result.data.plan?.name === 'emu_user';
		} catch (e) {
			Logger.error(`Failed to get current user: ${e}, ${e.message}`, CredentialStore.ID);
			throw e;
		}
	}

	private async getSession(authProviderId: AuthProvider, getAuthSessionOptions: vscode.AuthenticationGetSessionOptions, scopes: string[], requireScopes: boolean): Promise<{ session: vscode.AuthenticationSession | undefined, isNew: boolean, scopes: string[] }> {
		try {
			const existingSession = (getAuthSessionOptions.forceNewSession || requireScopes) ? undefined : await findExistingSession(authProviderId);
			if (existingSession?.session) {
				return { session: existingSession.session, isNew: false, scopes: existingSession.scopes };
			}

			const session = await vscode.authentication.getSession(authProviderId, requireScopes ? scopes : SCOPES_OLD, getAuthSessionOptions);
			return { session, isNew: !!session, scopes: requireScopes ? scopes : SCOPES_OLD };
		} catch (error) {
			if (authProviderId === AuthProvider.githubEnterprise && error instanceof Error
				&& ENTERPRISE_PROVIDER_UNAVAILABLE_MESSAGES.includes(error.message)) {
				Logger.appendLine('GitHub Enterprise authentication is unavailable. Set up GitHub Enterprise to sign in.', CredentialStore.ID);
				return { session: undefined, isNew: false, scopes };
			}
			throw error;
		}
	}

	private createHub(credentials: vscode.AuthenticationSession | string, authProviderId: AuthProvider): GitHub {
		const session = typeof credentials === 'string' ? undefined : credentials;
		const token = typeof credentials === 'string' ? credentials : credentials.accessToken;
		const serverUri = getSessionGitHubUri(authProviderId, session);
		let baseUrl = 'https://api.github.com';
		const enterpriseServerUri = isEnterprise(authProviderId) ? serverUri : undefined;
		const isGhe = isGheHost(serverUri);
		Logger.appendLine(`Creating hub for ${isEnterprise(authProviderId) ? 'enterprise' : '.com'}`, CredentialStore.ID);
		if (enterpriseServerUri) {
			Logger.appendLine(`Enterprise server authority ${enterpriseServerUri.authority}`, CredentialStore.ID);
			baseUrl = isGhe
				? enterpriseServerUri.with({ authority: `api.${enterpriseServerUri.authority}` }).toString().replace(/\/$/, '')
				: vscode.Uri.joinPath(enterpriseServerUri, 'api/v3').toString();
		}

		let fetchCore: ((url: string, options: { headers?: Record<string, string> }) => any) | undefined;
		if (vscode.env.uiKind === vscode.UIKind.Web) {
			fetchCore = (url: string, options: { headers?: Record<string, string> }) => {
				if (options.headers !== undefined) {
					const { 'user-agent': userAgent, ...headers } = options.headers;
					if (userAgent) {
						options.headers = headers;
					}
				}
				return fetch(url, options);
			};
		}

		const octokit = new Octokit({
			request: { agent, fetch: fetchCore },
			userAgent: 'GitHub VSCode Pull Requests',
			// `shadow-cat-preview` is required for Draft PR API access -- https://developer.github.com/v3/previews/#draft-pull-requests
			previews: ['shadow-cat-preview', 'merge-info-preview'],
			auth: `${token || ''}`,
			baseUrl: baseUrl,
		});

		const graphQLBaseUrl = enterpriseServerUri && !isGhe ? vscode.Uri.joinPath(enterpriseServerUri, 'api').toString() : baseUrl;
		const graphql = new ApolloClient({
			link: link(graphQLBaseUrl, token || ''),
			cache: new InMemoryCache(),
			defaultOptions: {
				query: {
					fetchPolicy: 'no-cache',
				},
			},
		});

		const rateLogger = new RateLogger(this._telemetry, isEnterprise(authProviderId), (_e) => {
			void this.handleAuthError(authProviderId, github);
		});
		const github: GitHub = {
			serverUri,
			session,
			octokit: new LoggingOctokit(octokit, rateLogger),
			graphql: new LoggingApolloClient(graphql, rateLogger),
		};
		void this.ensureCurrentUser(github, authProviderId).catch(() => undefined);
		return github;
	}
}

const link = (url: string, token: string) =>
	setContext((_, { headers }) => ({
		headers: {
			...headers,
			authorization: token ? `Bearer ${token}` : '',
			Accept: 'application/vnd.github.merge-info-preview'
		},
	})).concat(
		createHttpLink({
			uri: `${url}/graphql`,
			// https://github.com/apollographql/apollo-link/issues/513
			fetch: fetch as (((input: URL | string, init?: RequestInit) => Promise<Response>) | undefined),
		}),
	);

function isGheHost(serverUri: vscode.Uri): boolean {
	const hostname = new URL(serverUri.toString()).hostname.toLowerCase();
	return hostname === 'ghe.com' || hostname.endsWith('.ghe.com');
}

function getGitHubSuffix(authProviderId: AuthProvider) {
	return !isEnterprise(authProviderId) ? '' : ' Enterprise';
}
