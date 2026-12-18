/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import {
	GithubItemStateEnum,
	IAccount,
	ILabel,
	IMilestone,
	IProjectItem,
	IssueReference,
	MergeMethod,
	MergeMethodsAvailability,
	MergeQueueState,
	PullRequestChecks,
	PullRequestMergeability,
	PullRequestReviewRequirement,
	PullRequestStack,
	PullRequestStackRecommendation,
	Reaction,
	ReviewState,
	StackAutoMerge,
	StateReason,
	SubIssueReference,
} from './interface';
import type { StackMergeOutcome } from './pullRequestModel';
import { IComment } from '../common/comment';
import { CommentEvent, ReviewEvent, SessionLinkInfo, TimelineEvent } from '../common/timelineEvent';

export enum ReviewType {
	Comment = 'comment',
	Approve = 'approve',
	RequestChanges = 'requestChanges',
}

export interface DisplayLabel extends ILabel {
	displayName: string;
}

export interface Issue {
	owner: string;
	repo: string;
	number: number;
	title: string;
	titleHTML: string;
	url: string;
	createdAt: string;
	body: string;
	bodyHTML?: string;
	author: IAccount;
	state: GithubItemStateEnum; // TODO: don't allow merged
	stateReason?: StateReason;
	events: TimelineEvent[];
	labels: DisplayLabel[];
	assignees: IAccount[];
	projectItems: IProjectItem[] | undefined;
	milestone: IMilestone | undefined;
	/**
	 * User can edit PR title and description (author or user with push access)
	 */
	canEdit: boolean;
	/**
	 * Users with push access to repo have rights to merge/close PRs,
	 * edit title/description, assign reviewers/labels etc.
	 */
	hasWritePermission: boolean;
	pendingCommentText?: string;
	pendingCommentDrafts?: { [key: string]: string };
	isIssue: boolean;
	isAuthor: boolean;
	continueOnGitHub: boolean;
	isDarkTheme: boolean;
	isEnterprise: boolean;
	canAssignCopilot: boolean;
	canRequestCopilotReview: boolean;
	reactions: Reaction[];
	busy?: boolean;
	/**
	 * Whether the description is collapsed. Pull requests and issues open the way that the last one of their kind was left,
	 * and an open overview keeps its own state when it is reloaded.
	 */
	isDescriptionCollapsed?: boolean;
	subIssues?: SubIssueReference[];
	parentIssue?: SubIssueReference;
}

/** Read-only content shown during a cold load; never persisted as a complete issue. */
export type IssuePreview = Pick<Issue, 'number' | 'title' | 'titleHTML' | 'url' | 'body' | 'bodyHTML'
	| 'author' | 'createdAt' | 'state' | 'stateReason' | 'isDescriptionCollapsed'> & { isIssue: true };

/** Read-only content shown during a cold load; never persisted as a complete PR. */
export type PullRequestPreview = Pick<PullRequest, 'number' | 'title' | 'titleHTML' | 'url' | 'body' | 'bodyHTML'
	| 'author' | 'createdAt' | 'state' | 'isDraft' | 'base' | 'head' | 'isDescriptionCollapsed'> & { isIssue?: false; stateReason?: undefined };

export type OverviewItemPreview = IssuePreview | PullRequestPreview;

export interface PullRequest extends Issue {
	/**
	 * `null` when the pull request is not in a stack, and `undefined` when that is not known yet.
	 * Until `stackLoaded`, the merge status of the pull requests in it is not known.
	 */
	stack?: PullRequestStack | null;
	canUpdateStack?: boolean;
	stackLoaded?: boolean;
	stackLoadError?: boolean;
	stackMergeStatus?: 'pending' | 'enqueued';
	/**
	 * Auto-merge for the pull request together with the unmerged pull requests below it in its stack. `null` when it is
	 * not in a stack, or that could not be loaded.
	 */
	stackAutoMerge?: StackAutoMerge | null;
	stackRecommendation?: PullRequestStackRecommendation | null;
	isCopilotOnMyBehalf: boolean;
	/** Whether the overview is shown in the agents window, where pull requests are not checked out. */
	isAgentSessionsWorkspace?: boolean;
	/** The experimental setting to split the overview into tabs everywhere when `true`, or only in the agents window when `'agents'`. */
	overviewTabs?: boolean | 'agents';
	isCurrentlyCheckedOut: boolean;
	isRemoteBaseDeleted?: boolean;
	base: string;
	isRemoteHeadDeleted?: boolean;
	isLocalHeadDeleted?: boolean;
	/**
	 * Whether the head branch is in a different repository than the base branch, such as a fork. GitHub's API can only
	 * approve the workflow runs of pull requests from forks.
	 */
	isCrossRepository?: boolean;
	head: string;
	/** The head branch with its owner and repository (`owner/repo:branch`), used in the default merge commit title. */
	qualifiedHead: string;
	commitsCount: number;
	projectItems: IProjectItem[] | undefined;
	repositoryDefaultBranch: string;
	doneCheckoutBranch: string;
	emailForCommit?: string;
	pendingReviewType?: ReviewType;
	pendingReviewSummaryText?: string;
	pendingAttestation?: boolean;
	status: PullRequestChecks | null;
	reviewRequirement: PullRequestReviewRequirement | null;
	canUpdateBranch: boolean;
	mergeable: PullRequestMergeability;
	defaultMergeMethod: MergeMethod;
	mergeMethodsAvailability: MergeMethodsAvailability;
	autoMerge?: boolean;
	allowAutoMerge: boolean;
	autoMergeMethod?: MergeMethod;
	/** Use null to clear a previous value in serialized webview updates. */
	mergeQueueMethod: MergeMethod | undefined | null;
	mergeQueueEntry?: {
		url: string;
		position: number;
		state: MergeQueueState;
	};
	mergeCommitMeta?: { title: string, description: string };
	squashCommitMeta?: { title: string, description: string };
	reviewers: ReviewState[];
	isDraft?: boolean;
	currentUserReviewState?: string;
	hasReviewDraft: boolean;
	lastReviewType?: ReviewType;
	revertable?: boolean;
	busy?: boolean;
	loadingCommit?: string;
	generateDescriptionTitle?: string;
	closingIssues?: IssueReference[];
	attestationCommitsEnabled?: boolean;
}

export interface ProjectItemsReply {
	projectItems: IProjectItem[] | undefined;
}

export interface ChangeAssigneesReply {
	assignees: IAccount[];
	events: TimelineEvent[];
}

export interface ChangeReviewersReply {
	reviewers: ReviewState[];
}

export interface SubmitReviewReply {
	events?: TimelineEvent[];
	/**
	 * Extra timeline events (e.g. a locally-constructed attestation commit) that the
	 * webview should append to its existing timeline immediately before the
	 * `reviewedEvent`. Lets callers avoid an extra `getTimelineEvents` round-trip when
	 * they already know what changed.
	 */
	additionalEvents?: TimelineEvent[];
	reviewedEvent: ReviewEvent | CommentEvent;
	reviewers?: ReviewState[];
}

export interface SubmitReviewArgs {
	body: string;
	addAttestation?: boolean;
}

export interface ReadyForReviewReply {
	isDraft: boolean;
	reviewEvent?: ReviewEvent;
	reviewers?: ReviewState[];
	autoMerge?: boolean;
}

export interface ConvertToDraftReply {
	isDraft: boolean;
}

export interface MergeArguments {
	title: string | undefined;
	description: string | undefined;
	method: MergeMethod;
	email?: string;
}

export interface MergeResult {
	state: GithubItemStateEnum;
	revertable: boolean;
	events?: TimelineEvent[];
}

export interface MergeStackArgs {
	method: MergeMethod;
	/**
	 * The pull request at or above this one to merge the stack up to, as the user confirmed it. Every open pull request
	 * below it is merged with it. Defaults to this pull request.
	 */
	upTo?: number;
}

export interface StackMergeResult {
	status: StackMergeOutcome;
	state?: GithubItemStateEnum;
}

/** Enables or disables auto-merge for a stacked pull request together with the unmerged pull requests below it. */
export interface UpdateStackAutoMergeArgs {
	autoMerge: boolean;
	autoMergeMethod: MergeMethod;
	/**
	 * The pull request that the request covering this one was enabled through when the user acted, if there was one.
	 * Disabling a request disables it for every pull request it covers, so a request that changed since then is not acted on.
	 */
	expectedEnabledThrough: number | undefined;
}

export interface UnstackAllResult {
	cancelled: boolean;
	remainingPullRequests?: number[];
}

export interface UpdateStackResult {
	updatedPullRequests: number[];
}

export interface CreateRecommendedStackArgs {
	/** The previewed stack's pull requests from bottom to top, so a stale preview is not confirmed. */
	pullRequests: number[];
}

export interface DeleteReviewResult {
	deletedReviewId: number;
	deletedReviewComments: IComment[];
}

export interface DeleteCommentReply {
	/** False when the user cancelled deleting the comment. */
	deleted: boolean;
}

export interface OpenCheckDetailsArgs {
	/** Where the check links to for its details. */
	url: string;
}

export enum PreReviewState {
	None = 0,
	Available,
	ReviewedWithComments,
	ReviewedWithoutComments
}

export interface ChangeTemplateReply {
	description: string;
}

export interface CancelCodingAgentReply {
	events: TimelineEvent[];
}

export interface ApproveWorkflowRunsArgs {
	workflowRunIds: number[];
}

export interface ApproveWorkflowRunsReply {
	status: PullRequestChecks | null;
	reviewRequirement: PullRequestReviewRequirement | null;
}

export interface FileUploadPlaceholder {
	name: string;
	placeholder: string;
}

export interface UploadFilesReply {
	uploads: FileUploadPlaceholder[];
}

export interface UploadPastedFilesArgs {
	files: { name: string; type: string; bytesBase64: string }[];
}

export interface FileUploadCompletedMessage {
	command: 'pr.file-upload-completed';
	name: string;
	placeholder: string;
	markdown?: string;
	error?: string;
}

export interface BaseContext {
	'preventDefaultContextMenuItems': true;
	owner: string;
	repo: string;
	number: number;
	url?: string;
	[key: string]: boolean | string | number | undefined;
}

export interface OverviewContext extends BaseContext {
	'github:checkoutMenu': true;
}

export interface ReadyForReviewContext extends BaseContext {
	'github:readyForReviewMenu': true;
}

export interface ReadyForReviewAndMergeContext extends ReadyForReviewContext {
	'github:readyForReviewMenuWithMerge': true;
	mergeMethod: MergeMethod;
}

/** The merge button's menu, which offers each merge method that the repository allows. */
export interface MergeMethodMenuContext extends BaseContext {
	'github:mergeMenu': true;
	'github:mergeMenuMerge': boolean;
	'github:mergeMenuSquash': boolean;
	'github:mergeMenuRebase': boolean;
	/** Whether choosing a method merges right away, rather than asking to confirm the commit message first. */
	mergeNow?: boolean;
}

export interface CodingAgentContext extends SessionLinkInfo {
	'preventDefaultContextMenuItems': true;
	'github:codingAgentMenu': true;
	[key: string]: boolean | string | number | undefined;
}

export interface ReviewCommentContext {
	'preventDefaultContextMenuItems': true;
	'github:reviewCommentMenu': true,
	owner: string;
	repo: string;
	number: number;
	body: string;
	addAttestation?: boolean;
	'github:reviewCommentApprove'?: boolean;
	'github:reviewCommentApproveOnDotCom'?: boolean;
	'github:reviewCommentComment'?: boolean;
	'github:reviewCommentCommentEnabled'?: boolean;
	'github:reviewCommentRequestChanges'?: boolean;
	'github:reviewRequestChangesEnabled'?: boolean;
	'github:reviewCommentRequestChangesOnDotCom'?: boolean;
}

export interface ChangeBaseReply {
	base: string;
	events: TimelineEvent[];
}

/**
 * Represents an unresolved PR or issue identity - just enough info to show the overview
 * panel before the full model is loaded.
 */
export interface UnresolvedIdentity {
	owner: string;
	repo: string;
	number: number;
}