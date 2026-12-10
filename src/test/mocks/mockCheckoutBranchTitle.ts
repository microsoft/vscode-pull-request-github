/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import * as vscode from 'vscode';
import { SinonSandbox } from 'sinon';
import { PR_SETTINGS_NAMESPACE, PULL_REQUEST_CHECKOUT_BRANCH_TITLE } from '../../common/settingKeys';

/**
 * Sets the checkout branch name template as the settings of the workspace folder `folder` would, so only
 * configuration read with that folder as its scope sees it.
 */
export function mockCheckoutBranchTitle(sandbox: SinonSandbox, template: string, folder: vscode.Uri): void {
	const getConfiguration = vscode.workspace.getConfiguration.bind(vscode.workspace);
	sandbox.stub(vscode.workspace, 'getConfiguration').callsFake((section?: string, scope?: vscode.ConfigurationScope | null) => {
		const configuration = getConfiguration(section, scope);
		if (section !== PR_SETTINGS_NAMESPACE || !(scope instanceof vscode.Uri) || scope.toString() !== folder.toString()) {
			return configuration;
		}
		const mock = Object.create(configuration) as vscode.WorkspaceConfiguration;
		Object.defineProperty(mock, 'get', {
			value: (key: string, defaultValue?: unknown) => key === PULL_REQUEST_CHECKOUT_BRANCH_TITLE ? template : configuration.get(key, defaultValue),
		});
		Object.defineProperty(mock, 'inspect', {
			value: (key: string) => key === PULL_REQUEST_CHECKOUT_BRANCH_TITLE
				? { key: `${PR_SETTINGS_NAMESPACE}.${key}`, defaultValue: 'pr/${owner}/${number}', workspaceFolderValue: template }
				: configuration.inspect(key),
		});
		return mock;
	});
}
