/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

export const PR_SETTINGS_NAMESPACE = 'githubPullRequests';
export const TERMINAL_LINK_HANDLER = 'terminalLinksHandler';
export const OPEN_PULL_LINKS = 'openPullLinks';
export const BRANCH_PUBLISH = 'createOnPublishBranch';
export const BRANCH_LIST_TIMEOUT = 'branchListTimeout';
export const USE_REVIEW_MODE = 'useReviewMode';
export const FILE_LIST_LAYOUT = 'fileListLayout';
export const HIDE_VIEWED_FILES = 'hideViewedFiles';
export const FILE_AUTO_REVEAL = 'fileAutoReveal';
export const ASSIGN_TO = 'assignCreated';
export const PUSH_BRANCH = 'pushBranch';
export const IGNORE_PR_BRANCHES = 'ignoredPullRequestBranches';
export const IGNORE_SUBMODULES = 'ignoreSubmodules';
export const NEVER_IGNORE_DEFAULT_BRANCH = 'neverIgnoreDefaultBranch';
export const OVERRIDE_DEFAULT_BRANCH = 'overrideDefaultBranch';
export const PULL_BRANCH = 'pullBranch';
export const PULL_REQUEST_DESCRIPTION = 'pullRequestDescription';
export const PULL_REQUEST_CHECKOUT_BRANCH_TITLE = 'pullRequestCheckoutBranchTitle';
export const NOTIFICATION_SETTING = 'notifications';
export type NotificationVariants = 'off' | 'pullRequests';
export const POST_CREATE = 'postCreate';
export const POST_DONE = 'postDone';
export const CHECKOUT_PULL_REQUEST_BASE_BRANCH = 'checkoutPullRequestBaseBranch';
export const CHECKOUT_DEFAULT_BRANCH = 'checkoutDefaultBranch';
export const QUERIES = 'queries';
export const AUTO_REFRESH_QUERIES = 'autoRefreshQueries';
export const PULL_REQUEST_LABELS = 'labelCreated';
export const FOCUSED_MODE = 'focusedMode';
export const CREATE_DRAFT = 'createDraft';
export const SHOW_CREATE_PULL_REQUEST_CANCEL_CONFIRMATION = 'showCreatePullRequestCancelConfirmation';
export const QUICK_DIFF = 'quickDiff';
export const SET_AUTO_MERGE = 'setAutoMerge';
export const SHOW_PULL_REQUEST_NUMBER_IN_TREE = 'showPullRequestNumberInTree';
export const DEFAULT_MERGE_METHOD = 'defaultMergeMethod';
export const DEFAULT_DELETION_METHOD = 'defaultDeletionMethod';
export const SELECT_LOCAL_BRANCH = 'selectLocalBranch';
export const SELECT_REMOTE = 'selectRemote';
export const SELECT_WORKTREE = 'selectWorktree';
export const DELETE_BRANCH_AFTER_MERGE = 'deleteBranchAfterMerge';
export const ENABLE_ATTESTATION_COMMITS = 'enableAttestationCommits';
export const REMOTES = 'remotes';
export const PULL_PR_BRANCH_BEFORE_CHECKOUT = 'pullPullRequestBranchBeforeCheckout';
export type PullPRBranchVariants = 'never' | 'pull' | 'pullAndMergeBase' | 'pullAndUpdateBase' | true | false;
export const UPSTREAM_REMOTE = 'upstreamRemote';
export const DEFAULT_CREATE_OPTION = 'defaultCreateOption';
export const CREATE_BASE_BRANCH = 'createDefaultBaseBranch';
export const AUTO_STASH_ON_CHECKOUT = 'autoStashOnCheckout';
export const AUTO_REPO_DETECTION = 'autoRepositoryDetection';
export type AutoRepoDetectionVariants = 'workspace' | true;

export const ISSUES_SETTINGS_NAMESPACE = 'githubIssues';
export const ASSIGN_WHEN_WORKING = 'assignWhenWorking';
export const ISSUE_COMPLETIONS = 'issueCompletions';
export const USER_COMPLETIONS = 'userCompletions';
export const ENABLED = 'enabled';
export const IGNORE_USER_COMPLETION_TRIGGER = 'ignoreUserCompletionTrigger';
export const CREATE_INSERT_FORMAT = 'createInsertFormat';
export const ISSUE_BRANCH_TITLE = 'issueBranchTitle';
export const USE_BRANCH_FOR_ISSUES = 'useBranchForIssues';
export const WORKING_BASE_BRANCH = 'workingBaseBranch';
export const WORKING_ISSUE_FORMAT_SCM = 'workingIssueFormatScm';
export const IGNORE_COMPLETION_TRIGGER = 'ignoreCompletionTrigger';
export const ISSUE_COMPLETION_FORMAT_SCM = 'issueCompletionFormatScm';
export const ISSUE_COMPLETION_FORMAT_EDITOR = 'issueCompletionFormatEditor';
export const CREATE_ISSUE_TRIGGERS = 'createIssueTriggers';
export const DEFAULT = 'default';
export const IGNORE_MILESTONES = 'ignoreMilestones';
export const ALLOW_FETCH = 'allowFetch';
export const ALWAYS_PROMPT_FOR_NEW_ISSUE_REPO = 'alwaysPromptForNewIssueRepo';
export const ISSUE_AVATAR_DISPLAY = 'issueAvatarDisplay';
export const SHOW_ISSUE_NUMBER_IN_TREE = 'showIssueNumberInTree';
export const EXPERIMENTAL_CHAT = 'experimental.chat';
export const EXPERIMENTAL_USE_QUICK_CHAT = 'experimental.useQuickChat';
export const EXPERIMENTAL_NOTIFICATIONS_PAGE_SIZE = 'experimental.notificationsViewPageSize';
export const EXPERIMENTAL_NOTIFICATIONS_SCORE = 'experimental.notificationsScore';
export const EXPERIMENTAL_OVERVIEW_TABS = 'experimental.overviewTabs';
export const WEBVIEW_REFRESH_INTERVAL = 'webviewRefreshInterval';
export const DEV_MODE = 'devMode';

export const PULL_REQUEST_AVATAR_DISPLAY = 'pullRequestAvatarDisplay';
export type IssueAvatarDisplay = 'author' | 'assignee' | 'state' | 'generic';
export type PullRequestAvatarDisplay = 'author' | 'state' | 'generic';

// git
export const GIT = 'git';
export const PULL_BEFORE_CHECKOUT = 'pullBeforeCheckout';
export const OPEN_DIFF_ON_CLICK = 'openDiffOnClick';
export const SHOW_INLINE_OPEN_FILE_ACTION = 'showInlineOpenFileAction';
export const AUTO_STASH = 'autoStash';
export const BRANCH_WHITESPACE_CHAR = 'branchWhitespaceChar';
export const BRANCH_RANDOM_NAME_DICTIONARY = 'branchRandomName.dictionary';

// Source Control
export const SCM = 'scm';
export const STRUCTURAL_DIFF_ENABLED = 'structuralDiff.enabled';

// GitHub Enterprise
export const GITHUB_ENTERPRISE = 'github-enterprise';
export const URI = 'uri';
export const URIS = 'uris';

// Editor
export const EDITOR = 'editor';
export const WORD_WRAP = 'wordWrap';

// Comments
export const COMMENTS = 'comments';
export const OPEN_VIEW = 'openView';

// Workbench
export const WORKBENCH = 'workbench';
export const COLOR_THEME = 'colorTheme';
export const LIST_HORIZONTAL_SCROLLING = 'list.horizontalScrolling';

// Chat
export const CHAT_SETTINGS_NAMESPACE = 'chat';
export const DISABLE_AI_FEATURES = 'disableAIFeatures';

// Coding Agent

export const CODING_AGENT = `${PR_SETTINGS_NAMESPACE}.codingAgent`;
export const CODING_AGENT_ENABLED = 'enabled';
export const CODING_AGENT_AUTO_COMMIT_AND_PUSH = 'autoCommitAndPush';
export const CODING_AGENT_PROMPT_FOR_CONFIRMATION = 'promptForConfirmation';
