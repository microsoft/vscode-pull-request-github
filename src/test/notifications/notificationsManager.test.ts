/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { createSandbox, SinonSandbox, SinonStub } from 'sinon';
import * as vscode from 'vscode';
import { CredentialStore, GitHub } from '../../github/credentials';
import { FolderRepositoryManager } from '../../github/folderRepositoryManager';
import { Notification, NotificationSubjectType } from '../../github/interface';
import { IssueModel } from '../../github/issueModel';
import { RepositoriesManager } from '../../github/repositoriesManager';
import { NotificationTreeItem } from '../../notifications/notificationItem';
import { NotificationsManager } from '../../notifications/notificationsManager';
import { INotifications, NotificationsProvider } from '../../notifications/notificationsProvider';
import { MockCommandRegistry } from '../mocks/mockCommandRegistry';
import { MockExtensionContext } from '../mocks/mockExtensionContext';

describe('NotificationsManager', function () {
	const github = { serverUri: vscode.Uri.parse('https://github.com') } as GitHub;
	const enterprise = { serverUri: vscode.Uri.parse('https://octo.ghe.com') } as GitHub;

	let sinon: SinonSandbox;
	let manager: NotificationsManager;
	let source: GitHub | undefined;
	let getNotifications: SinonStub;
	let markAsRead: SinonStub;
	let onDidChangeAnyGitHubRepository: vscode.EventEmitter<FolderRepositoryManager>;

	beforeEach(function () {
		sinon = createSandbox();
		MockCommandRegistry.install(sinon);
		source = github;
		getNotifications = sinon.stub();
		markAsRead = sinon.stub().resolves();
		const provider: Pick<NotificationsProvider, 'getSource' | 'getNotifications' | 'getNotificationModel' | 'markAsRead'> = {
			getSource: () => source,
			getNotifications,
			getNotificationModel: async () => ({} as IssueModel),
			markAsRead,
		};
		onDidChangeAnyGitHubRepository = new vscode.EventEmitter<FolderRepositoryManager>();
		const repositoriesManager: Pick<RepositoriesManager, 'onDidChangeAnyGitHubRepository' | 'onDidChangeFolderRepositories'> = {
			onDidChangeAnyGitHubRepository: onDidChangeAnyGitHubRepository.event,
			onDidChangeFolderRepositories: new vscode.EventEmitter<{ added?: FolderRepositoryManager }>().event,
		};
		manager = new NotificationsManager(
			provider as NotificationsProvider,
			{} as CredentialStore,
			repositoriesManager as RepositoriesManager,
			new MockExtensionContext(),
		);
	});

	afterEach(function () {
		manager.dispose();
		onDidChangeAnyGitHubRepository.dispose();
		sinon.restore();
	});

	function notificationsResult(...keys: string[]): INotifications {
		return {
			notifications: keys.map(key => ({
				key,
				id: key,
				updatedAt: new Date(),
				subject: { title: key, type: NotificationSubjectType.PullRequest, url: 'https://api.github.com/repos/o/r/pulls/1' },
			} as Notification)),
			hasNextPage: true,
			pollInterval: 60,
			lastModified: '',
		};
	}

	function cachedKeys(): string[] {
		return manager.getAllNotifications().map(item => item.notification.key);
	}

	it('clears cached notifications without fetching', function () {
		const notification = {} as NotificationTreeItem;
		const internal = manager as unknown as {
			_notifications: Map<string, NotificationTreeItem>;
			_fetchNotifications: boolean;
		};
		internal._notifications.set('notification', notification);
		internal._fetchNotifications = true;
		const onDidChangeNotifications = sinon.spy();
		const onDidChangeTreeData = sinon.spy();
		manager.onDidChangeNotifications(onDidChangeNotifications);
		manager.onDidChangeTreeData(onDidChangeTreeData);

		manager.clear();

		assert.strictEqual(internal._notifications.size, 0);
		assert.strictEqual(internal._fetchNotifications, false);
		assert.deepStrictEqual(onDidChangeNotifications.firstCall.args[0], [notification]);
		assert.strictEqual(onDidChangeTreeData.calledOnce, true);
	});

	it('does not publish notifications into a replacement cache', async function () {
		let resolveNotifications: (notifications: INotifications) => void;
		getNotifications.returns(new Promise<INotifications>(resolve => resolveNotifications = resolve));
		const internal = manager as unknown as {
			_fetchNotifications: boolean;
		};
		internal._fetchNotifications = true;

		const pendingNotifications = manager.getNotifications();
		manager.clear();
		resolveNotifications!({
			notifications: [],
			hasNextPage: false,
			pollInterval: 60,
			lastModified: '',
		});

		assert.strictEqual(await pendingNotifications, undefined);
		assert.deepStrictEqual(manager.getAllNotifications(), []);
		assert.strictEqual(internal._fetchNotifications, false);
	});

	it('restarts pagination and drops in-flight results when the account changes', async function () {
		let resolveGitHubNotifications: (notifications: INotifications) => void;
		getNotifications.withArgs(github).returns(new Promise<INotifications>(resolve => resolveGitHubNotifications = resolve));
		getNotifications.withArgs(enterprise).resolves(notificationsResult('enterprise'));
		manager.refresh();
		const pendingGitHubNotifications = manager.getNotifications();

		source = enterprise;
		manager.loadMore();
		await manager.getNotifications();
		resolveGitHubNotifications!(notificationsResult('github'));

		assert.strictEqual(await pendingGitHubNotifications, undefined);
		assert.strictEqual(getNotifications.withArgs(enterprise).firstCall.args[2], 1);
		assert.deepStrictEqual(cachedKeys(), ['enterprise']);
	});

	it('marks notifications on the account they were fetched from', async function () {
		getNotifications.resolves(notificationsResult('github'));
		manager.refresh();
		await manager.getNotifications();

		source = enterprise;
		await manager.markAsRead({ threadId: 'github', notificationKey: 'github' });

		assert.strictEqual(markAsRead.calledOnceWith(github, 'github'), true);
	});

	it('refreshes when a repository change selects a different account', async function () {
		getNotifications.resolves(notificationsResult('github'));
		manager.refresh();
		await manager.getNotifications();

		onDidChangeAnyGitHubRepository.fire({} as FolderRepositoryManager);
		assert.deepStrictEqual(cachedKeys(), ['github']);

		source = enterprise;
		onDidChangeAnyGitHubRepository.fire({} as FolderRepositoryManager);
		assert.deepStrictEqual(cachedKeys(), []);
	});
});
