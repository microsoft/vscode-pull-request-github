/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { ForkDetails } from './githubRepository';
import { GithubItemStateEnum } from './interface';
import { DiffSide, SubjectType, ViewedState } from '../common/comment';

interface PageInfo {
	hasNextPage: boolean;
	endCursor: string;
}

export interface MergedEvent {
	__typename: string;
	id: string;
	actor: Actor | null;
	createdAt: string;
	mergeRef: {
		name: string;
	} | null;
	mergeRefName: string;
	commit: {
		oid: string;
		commitUrl: string;
	};
	url: string;
}

export interface HeadRefDeletedEvent {
	__typename: string;
	id: string;
	actor: Actor;
	createdAt: string;
	headRefName: string;
}

export interface CrossReferencedEvent {
	__typename: string;
	id: string;
	actor: Actor;
	createdAt: string;
	source?: {
		__typename: string;
		number: number;
		url: string;
		title: string;
		repository: {
			name: string;
			owner: {
				login: string;
			};
		}
	};
	willCloseTarget: boolean;
}

export interface ClosedEvent {
	__typename: string;
	id: string;
	actor: Actor;
	createdAt: string;
}

export interface ReopenedEvent {
	__typename: string;
	id: string;
	actor: Actor;
	createdAt: string;
}

export interface BaseRefChangedEvent {
	__typename: string;
	id: string;
	actor: Actor;
	createdAt: string;
	currentRefName: string;
	previousRefName: string;
}

export interface ActorTimelineEvent {
	__typename: string;
	id: string;
	actor: Actor | null;
	createdAt: string;
}

export interface LabeledEvent extends ActorTimelineEvent {
	label: {
		name: string;
		color: string;
	};
}

export type UnlabeledEvent = LabeledEvent;

export interface MilestonedEvent extends ActorTimelineEvent {
	milestoneTitle: string;
}

export type DemilestonedEvent = MilestonedEvent;

export interface RenamedTitleEvent extends ActorTimelineEvent {
	previousTitle: string;
	currentTitle: string;
}

export interface ReviewRequestedEvent extends ActorTimelineEvent {
	/**
	 * Teams only include their details when queried with additional scopes.
	 */
	requestedReviewer: Actor | Account | Team | Node | null;
}

export type ReviewRequestRemovedEvent = ReviewRequestedEvent;

export type ReadyForReviewEvent = ActorTimelineEvent;

export type ConvertToDraftEvent = ActorTimelineEvent;

export interface HeadRefForcePushedEvent extends ActorTimelineEvent {
	pullRequest: {
		headRefName: string;
	};
	beforeCommit: {
		oid: string;
		commitUrl: string;
	} | null;
	afterCommit: {
		oid: string;
		commitUrl: string;
	} | null;
}

export interface HeadRefRestoredEvent extends ActorTimelineEvent {
	pullRequest: {
		headRefName: string;
	};
}

export interface ReviewDismissedEvent extends ActorTimelineEvent {
	dismissalMessage: string | null;
	previousReviewState: Exclude<Review['state'], 'DISMISSED'>;
	review: {
		id: string;
		author: Actor | Account | null;
	} | null;
}

/**
 * Also used for AutoSquashEnabledEvent and AutoRebaseEnabledEvent, which have the same shape.
 */
export type AutoMergeEnabledEvent = ActorTimelineEvent;

export interface AutoMergeDisabledEvent extends ActorTimelineEvent {
	reason: string | null;
}

export type AddedToMergeQueueEvent = ActorTimelineEvent;

export interface RemovedFromMergeQueueEvent extends ActorTimelineEvent {
	reason: string | null;
}

/**
 * A timeline item whose type the query doesn't select, such as a label event in the lightweight activity query.
 * GraphQL returns only its `__typename`.
 */
export interface UnselectedTimelineItem {
	__typename: string;
	id?: undefined;
}

export interface AbbreviatedIssueComment {
	author: Account;
	body: string;
	databaseId: number;
	reactions: {
		totalCount: number;
	};
	reactionGroups: ReactionGroup[]
	createdAt: string;
}

export interface IssueComment extends AbbreviatedIssueComment {
	__typename: string;
	authorAssociation: string;
	id: string;
	url: string;
	bodyHTML: string;
	updatedAt: string;
	createdAt: string;
	viewerCanUpdate: boolean;
	viewerCanReact: boolean;
	viewerCanDelete: boolean;
}

export interface ReactionGroup {
	content: string;
	viewerHasReacted: boolean;
	reactors: {
		nodes: {
			login: string;
		}[]
		totalCount: number;
	};
}

export interface Node {
	id: string;
}

export interface Actor {
	__typename: string;
	id: string;
	login: string;
	avatarUrl: string;
	url: string;
}

export interface Account extends Actor {
	name: string;
	email: string;
}

export function isAccount(x: Actor | Team | Node | undefined | null): x is Account {
	const asAccount = x as Partial<Account>;
	return !!asAccount && (asAccount?.name !== undefined) && (asAccount?.email !== undefined);
}

export function isTeam(x: Actor | Team | Node | undefined | null): x is Team {
	const asTeam = x as Partial<Team>;
	return !!asTeam && (asTeam?.slug !== undefined);
}

export function isBot(x: Actor | Team | Node | undefined | null): x is Actor {
	const asBot = x as Partial<Actor>;
	return !!asBot && !!asBot.id?.startsWith('BOT_');
}

export interface Team {
	avatarUrl: string;
	name: string;
	url: string;
	repositories: {
		nodes: {
			name: string
		}[];
	};
	slug: string;
	id: string;
}

export interface ReviewComment {
	__typename: string;
	id: string;
	databaseId: number;
	url: string;
	author?: Actor | Account;
	path: string;
	originalPosition: number;
	body: string;
	bodyHTML: string;
	diffHunk: string;
	position: number;
	state: string;
	pullRequestReview: {
		databaseId: number;
	};
	commit?: {
		oid: string;
	} | null;
	originalCommit?: {
		oid: string;
	} | null;
	createdAt: string;
	replyTo: {
		databaseId: number;
	};
	reactionGroups: ReactionGroup[];
	viewerCanUpdate: boolean;
	viewerCanDelete: boolean;
}

export interface Commit {
	__typename: string;
	id: string;
	commit: {
		author: {
			user: Account | null;
		} | null;
		committer: {
			avatarUrl: string;
			name: string;
		} | null;
		oid: string;
		message: string;
		committedDate: Date;
		signature?: {
			isValid: boolean;
			state: string;
			wasSignedByGitHub?: boolean;
			signer?: {
				login: string;
				name?: string | null;
				avatarUrl?: string;
			} | null;
			keyId?: string | null;
			keyFingerprint?: string | null;
			email?: string | null;
		} | null;
		statusCheckRollup?: {
			state: 'EXPECTED' | 'ERROR' | 'FAILURE' | 'PENDING' | 'SUCCESS';
		};
	};

	url: string;
}

export interface AssignedEvent {
	__typename: string;
	id: number;
	actor: Actor;
	user: Account;
	createdAt: string;
}

export interface UnassignedEvent {
	__typename: string;
	id: number;
	actor: Actor;
	user: Account;
	createdAt: string;
}

export interface MergeQueueEntry {
	position: number;
	state: MergeQueueState;
	mergeQueue: {
		url: string;
	}
}

export interface Review {
	__typename: string;
	id: string;
	databaseId: number | null;
	authorAssociation: string;
	url: string;
	author: Actor | Account;
	state: 'COMMENTED' | 'APPROVED' | 'CHANGES_REQUESTED' | 'PENDING' | 'DISMISSED';
	body: string;
	bodyHTML?: string;
	submittedAt: string;
	updatedAt: string;
	createdAt: string;
	reactionGroups: ReactionGroup[];
}

export interface ReviewThread {
	id: string;
	isResolved: boolean;
	viewerCanResolve: boolean;
	viewerCanUnresolve: boolean;
	path: string;
	diffSide: DiffSide;
	startLine: number | null;
	line: number;
	originalStartLine: number | null;
	originalLine: number;
	isOutdated: boolean;
	subjectType?: SubjectType;
	comments: {
		nodes: ReviewComment[];
		edges: [{
			node: {
				pullRequestReview?: {
					databaseId: number
				}
			}
		}]
	};
}

export type TimelineItem = MergedEvent | Review | IssueComment | Commit | AssignedEvent | UnassignedEvent | HeadRefDeletedEvent | CrossReferencedEvent
	| ClosedEvent | ReopenedEvent | BaseRefChangedEvent | LabeledEvent | UnlabeledEvent | MilestonedEvent | DemilestonedEvent | RenamedTitleEvent
	| ReviewRequestedEvent | ReviewRequestRemovedEvent | ReadyForReviewEvent | ConvertToDraftEvent | HeadRefForcePushedEvent | HeadRefRestoredEvent
	| ReviewDismissedEvent | AutoMergeEnabledEvent | AutoMergeDisabledEvent | AddedToMergeQueueEvent | RemovedFromMergeQueueEvent | UnselectedTimelineItem;

export interface TimelineEventsResponse {
	repository: {
		pullRequest: {
			timelineItems: {
				nodes: (TimelineItem | null)[];
			};
		};
	} | null;
	rateLimit: RateLimit;
}

export interface LatestCommit {
	commit: {
		committedDate: string;
	}
}

export interface LatestReviewThread {
	comments: {
		nodes: ({
			createdAt: string;
		} | null)[];
	}
}

export interface LatestUpdatesResponse {
	repository: {
		pullRequest: {
			reactions: {
				nodes: ({
					createdAt: string;
				} | null)[];
			}
			updatedAt: string;
			comments: {
				nodes: {
					updatedAt: string;
					reactions: {
						nodes: ({
							createdAt: string;
						} | null)[];
					}
				}[];
			}
			timelineItems: {
				nodes: ({
					createdAt: string;
				} | LatestCommit | LatestReviewThread | null)[];
			}
		}
	}
}

export interface LatestReviewCommitResponse {
	repository: {
		pullRequest: {
			reviews: {
				nodes: {
					commit: {
						oid: string;
					}
				}[];
			};
		};
	} | null;
}

export interface PendingReviewIdResponse {
	node: {
		reviews: {
			nodes: Review[];
		};
	};
	rateLimit: RateLimit;
}

export interface GetReviewRequestsResponse {
	repository: {
		pullRequest: {
			reviewRequests: {
				nodes: {
					requestedReviewer: Actor | Account | Team | Node | null;
				}[];
			};
		};
	} | null;
}

export interface AddReviewRequestResponse {
	requestReviews: {
		pullRequest: {
			id: string;
		};
	} | null;
}

export interface PullRequestState {
	repository: {
		pullRequest: {
			title: string;
			number: number;
			state: 'OPEN' | 'CLOSED' | 'MERGED';
		};
	} | null;
}

export interface PullRequestTemplatesResponse {
	repository: {
		pullRequestTemplates: {
			body: string;
		}[]
	}
}

export interface PullRequestCommentsResponse {
	repository: {
		pullRequest: {
			reviewThreads: {
				nodes: ReviewThread[];
				pageInfo: PageInfo;
			};
		};
	} | null;
}

export interface MentionableUsersResponse {
	repository: {
		mentionableUsers: {
			nodes: Account[];
			pageInfo: PageInfo;
		};
	} | null;
	rateLimit: RateLimit;
}

export interface AssignableUsersResponse {
	repository: {
		assignableUsers: {
			nodes: Account[];
			pageInfo: PageInfo;
		};
	} | null;
	rateLimit: RateLimit;
}

export interface SuggestedActorsResponse {
	repository: {
		suggestedActors: {
			nodes: Actor[];
			pageInfo: PageInfo;
		};
	} | null;
	rateLimit: RateLimit;
}

export interface OrganizationTeamsCountResponse {
	organization: {
		teams: {
			totalCount: number;
		};
	};
}

export interface OrganizationTeamsResponse {
	organization: {
		teams: {
			nodes: Team[];
			totalCount: number;
			pageInfo: PageInfo;
		};
	};
	rateLimit: RateLimit;
}

export interface PullRequestParticipantsResponse {
	repository: {
		pullRequest: {
			participants: {
				nodes: Account[];
			};
		};
	} | null;
}

export interface CreatePullRequestResponse {
	createPullRequest: {
		pullRequest: PullRequest
	}
}

export interface RevertPullRequestResponse {
	revertPullRequest: {
		revertPullRequest: PullRequest
	}
}

export interface AddReviewThreadResponse {
	addPullRequestReviewThread: {
		thread: ReviewThread;
	}
}

export interface AddCommentResponse {
	addPullRequestReviewComment: {
		comment: ReviewComment;
	};
}

export interface AddIssueCommentResponse {
	addComment: {
		commentEdge: {
			node: IssueComment;
		};
	};
}

export interface EditCommentResponse {
	updatePullRequestReviewComment: {
		pullRequestReviewComment: ReviewComment;
	};
}

export interface EditIssueCommentResponse {
	updateIssueComment: {
		issueComment: IssueComment;
	};
}

export interface MarkPullRequestReadyForReviewResponse {
	markPullRequestReadyForReview: {
		pullRequest: {
			isDraft: boolean;
			mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
			mergeStateStatus: 'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE';
			viewerCanEnableAutoMerge: boolean;
			viewerCanDisableAutoMerge: boolean;
		};
	};
}

export interface ConvertPullRequestToDraftResponse {
	convertPullRequestToDraft: {
		pullRequest: {
			isDraft: boolean;
			mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
			mergeStateStatus: 'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE';
		};
	};
}

export interface MergeQueueForBranchResponse {
	repository: {
		mergeQueue?: {
			configuration?: {
				mergeMethod: MergeMethod;
			}
		}
	}
}

/** The response to a query built at runtime that compares the branches of a stack, with one aliased field per comparison. */
export interface StackBranchStatusResponse {
	repository: ({
		mergeQueue?: { configuration?: { mergeMethod: MergeMethod } | null } | null;
	} & {
		[comparison: `compare${number}`]: { compare: { behindBy: number } | null } | null;
	}) | null;
}

export interface DequeuePullRequestResponse {
	mergeQueueEntry: MergeQueueEntry;
}

export interface EnqueuePullRequestResponse {
	enqueuePullRequest: {
		mergeQueueEntry: MergeQueueEntry;
	}
}

export interface UpdatePullRequestBranchResponse {
	updatePullRequestBranch: {
		pullRequest: {
			id: string;
			headRefOid: string;
		}
	}
}

export interface SubmittedReview extends Review {
	comments: {
		nodes: ReviewComment[];
	};
}

export interface SubmitReviewResponse {
	submitPullRequestReview: {
		pullRequestReview: SubmittedReview;
	};
}

export interface DeleteReviewResponse {
	deletePullRequestReview: {
		pullRequestReview: {
			databaseId: number;
			comments: {
				nodes: ReviewComment[];
			};
		};
	};
}

export interface AddReactionResponse {
	addReaction: {
		reaction: {
			content: string;
		};
		subject: {
			reactionGroups: ReactionGroup[];
		};
	};
}

export interface DeleteReactionResponse {
	removeReaction: {
		reaction: {
			content: string;
		};
		subject: {
			reactionGroups: ReactionGroup[];
		};
	};
}

export interface UpdateIssueResponse {
	updateIssue: {
		issue: {
			body: string;
			bodyHTML: string;
			title: string;
			titleHTML: string;
			milestone?: {
				title: string;
				dueOn?: string;
				id: string;
				createdAt: string;
				number: number;
			};
		};
	};
}

export interface AddPullRequestToProjectResponse {
	addProjectV2ItemById: {
		item: {
			id: string;
		};
	};
}

export interface GetBranchResponse {
	repository: {
		ref: {
			target: {
				oid: string;
			}
		} | null;
	} | null;
}

export interface ListBranchesResponse {
	repository: {
		refs: {
			nodes: {
				name: string;
			}[];
			pageInfo: PageInfo;
		};
	} | null;
}

export interface RefRepository {
	isInOrganization: boolean;
	owner: {
		login: string;
	};
	url: string;
}

export interface BaseRefRepository extends RefRepository {
	squashMergeCommitTitle?: DefaultCommitTitle;
	squashMergeCommitMessage?: DefaultCommitMessage;
	mergeCommitMessage?: DefaultCommitMessage;
	mergeCommitTitle?: DefaultCommitTitle;
}

export interface Ref {
	name: string;
	repository: RefRepository;
	target: {
		oid: string;
	};
}

export interface SuggestedReviewerResponse {
	isAuthor: boolean;
	isCommenter: boolean;
	reviewer: Actor | Account;
}

export type MergeMethod = 'MERGE' | 'REBASE' | 'SQUASH';
export type MergeQueueState = 'AWAITING_CHECKS' | 'LOCKED' | 'MERGEABLE' | 'QUEUED' | 'UNMERGEABLE';

export interface Issue {
	id: string;
	databaseId: number;
	number: number;
	url: string;
	state: 'OPEN' | 'CLOSED' | 'MERGED'; // TODO: don't allow merged in an issue
	stateReason?: 'REOPENED' | 'NOT_PLANNED' | 'COMPLETED' | 'DUPLICATE';
	body: string;
	bodyHTML: string;
	title: string;
	titleHTML: string;
	assignees?: {
		nodes: Account[];
	};
	author: Account;
	comments: {
		nodes?: AbbreviatedIssueComment[];
		totalCount: number;
	};
	createdAt: string;
	updatedAt: string;
	labels: {
		nodes: {
			name: string;
			color: string;
		}[];
	};
	viewerCanUpdate: boolean;
	projectItems?: {
		nodes: {
			project: {
				id: string;
				title: string;
			},
			id: string
		}[];
	};
	milestone?: {
		title: string;
		dueOn?: string;
		id: string;
		createdAt: string;
		number: number;
	};
	repository?: {
		name: string;
		owner: {
			login: string;
		};
		url: string;
	};
	reactions: {
		totalCount: number;
	}
	reactionGroups: ReactionGroup[];
	issueType?: {
		name: string;
	} | null;
	parent?: {
		databaseId: number;
		number: number;
		title: string;
		state: 'OPEN' | 'CLOSED';
		url: string;
		repository: {
			name: string;
			owner: {
				login: string;
			};
		};
	} | null;
	subIssuesSummary?: {
		total: number;
	};
}


export interface PullRequest extends Issue {
	commits: {
		nodes: {
			commit: {
				message: string;
			};
		}[];
	};
	headRef?: Ref;
	headRefName: string;
	headRefOid: string;
	headRepository?: RefRepository;
	baseRef?: Ref;
	baseRefName: string;
	baseRefOid: string;
	baseRepository: BaseRefRepository;
	merged: boolean;
	mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
	mergeQueueEntry?: MergeQueueEntry | null;
	mergeStateStatus: 'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE';
	reviewThreads: {
		totalCount: number;
	}
	autoMergeRequest?: {
		mergeMethod: MergeMethod;
	};
	viewerCanEnableAutoMerge: boolean;
	viewerCanDisableAutoMerge: boolean;
	isDraft?: boolean;
	suggestedReviewers: SuggestedReviewerResponse[];
	additions?: number;
	deletions?: number;
	closingIssuesReferences?: {
		nodes: {
			databaseId: number,
			title: string,
			number: number,
			state: 'CLOSED' | 'OPEN',
			url: string,
		}[];
	};
	/** Not selected on GitHub Enterprise. */
	stackEntry?: { position: number } | null;
	/** Not selected on GitHub Enterprise. */
	stack?: {
		size: number;
		baseRefName: string;
		entries: { nodes: StackEntryNode[] };
	} | null;
}

export type PullRequestStackSummary = Pick<PullRequest, 'stackEntry' | 'stack'>;

export interface PullRequestStackSummariesResponse {
	/** In the order of the requested IDs, and `null` for an ID that was not found. */
	nodes: (PullRequestStackSummary | null)[];
}

export enum DefaultCommitTitle {
	prTitle = 'PR_TITLE',
	commitOrPrTitle = 'COMMIT_OR_PR_TITLE',
	mergeMessage = 'MERGE_MESSAGE'
}

export enum DefaultCommitMessage {
	prBody = 'PR_BODY',
	commitMessages = 'COMMIT_MESSAGES',
	blank = 'BLANK',
	prTitle = 'PR_TITLE'
}

export interface PullRequestResponse {
	repository: {
		pullRequest: PullRequest;
	} | null;
	rateLimit: RateLimit;
}

/** A pull request in a stack, as selected by the `StackEntryPullRequest` fragment. */
export interface StackEntryPullRequest {
	number: number;
	title: string;
	url: string;
	state: GithubItemStateEnum;
	isDraft: boolean;
	headRefName: string;
}

export interface StackEntryNode<T extends StackEntryPullRequest = StackEntryPullRequest> {
	position: number;
	pullRequest: T;
}

export interface PullRequestStackResponse {
	repository: {
		pullRequest: {
			stackEntry: { position: number } | null;
			stack: {
				size: number;
				baseRefName: string;
				entries: {
					nodes: StackEntryNode<StackEntryPullRequest & {
						baseRefName: string;
						headRepository: { owner: { login: string } } | null;
						mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
						mergeStateStatus: 'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE';
						mergeQueueEntry?: { state: string } | null;
					}>[];
					pageInfo: { hasNextPage: boolean; endCursor: string | null };
				};
			} | null;
		} | null;
	} | null;
}

export interface PullRequestStackAutoMergeResponse {
	repository: {
		pullRequest: {
			autoMergeRequest: {
				mergeMethod: MergeMethod;
				pullRequest: { number: number };
			} | null;
			viewerCanEnableAutoMerge: boolean;
			viewerCanDisableAutoMerge: boolean;
		} | null;
	} | null;
}

export interface StackablePullRequestBranchesNode {
	number: number;
	baseRefName: string;
	baseRepository: { name: string; owner: { login: string } } | null;
	headRefName: string;
	headRepository: { name: string; owner: { login: string } } | null;
}

export interface StackablePullRequestNode extends StackablePullRequestBranchesNode {
	title: string;
	url: string;
	isDraft: boolean;
	mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
	mergeStateStatus: 'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE';
	mergeQueueEntry?: { state: string } | null;
	stackEntry: { position: number } | null;
	stack: { size: number } | null;
}

export interface StackablePullRequestConnection<T extends StackablePullRequestBranchesNode = StackablePullRequestNode> {
	nodes: T[];
	pageInfo: { hasNextPage: boolean };
}

export interface StackablePullRequestsResponse {
	repository: {
		below?: StackablePullRequestConnection;
		targetingBase?: StackablePullRequestConnection<StackablePullRequestBranchesNode>;
		above?: StackablePullRequestConnection;
	} | null;
}

export interface IssueResponse {
	repository: {
		issue: PullRequest;
	} | null;
	rateLimit: RateLimit;
}

export interface PullRequestMergabilityResponse {
	repository: {
		pullRequest: {
			mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN';
			mergeStateStatus: 'BEHIND' | 'BLOCKED' | 'CLEAN' | 'DIRTY' | 'HAS_HOOKS' | 'UNKNOWN' | 'UNSTABLE';
			viewerCanUpdate?: boolean;
			viewerCanEnableAutoMerge?: boolean;
			viewerCanDisableAutoMerge?: boolean;
			mergeRequirements?: {
				conditions: {
					__typename: string | 'PullRequestMergeConflictStateCondition';
					result: 'PASSED' | 'FAILED';
					conflicts: string[];
				}[];
			}
		};
	} | null;
	rateLimit: RateLimit;
}

export interface IssuesSearchResponse {
	search: {
		issueCount: number;
		pageInfo: PageInfo;
		edges: {
			node: PullRequest;
		}[];
	};
	rateLimit: RateLimit;
}

export interface RepoProjectsResponse {
	repository: {
		projectsV2: {
			nodes: {
				title: string;
				id: string;
			}[];
		}
	} | null;
}

export interface OrgProjectsResponse {
	organization: {
		projectsV2: {
			nodes: {
				title: string;
				id: string;
			}[];
			pageInfo: PageInfo;
		}
	}
}

export interface MilestoneIssuesResponse {
	repository: {
		milestones: {
			nodes: {
				dueOn: string;
				createdAt: string;
				title: string;
				id: string;
				number: number
				issues: {
					edges: {
						node: PullRequest;
					}[];
				};
			}[];
			pageInfo: PageInfo;
		};
	} | null;
}

export interface IssuesResponse {
	repository: {
		issues: {
			edges: {
				node: PullRequest;
			}[];
			pageInfo: PageInfo;
		};
	} | null;
}

export interface PullRequestsResponse {
	repository: {
		openPullRequests: {
			nodes: PullRequest[]
		}
		pullRequests: {
			nodes: PullRequest[]
		}
	} | null;
}

export interface PullRequestNumbersResponse {
	repository: {
		pullRequests: {
			nodes: PullRequestNumberData[]
		}
	} | null;
	rateLimit: RateLimit;
}

export interface PullRequestNumberData {
	number: number;
	title: string;
	author: {
		login: string;
	};
}

export interface MaxIssueResponse {
	repository: {
		issues: {
			edges: {
				node: {
					number: number;
				};
			}[];
		};
	} | null;
}

export interface ViewerPermissionResponse {
	repository: {
		viewerPermission: string;
	} | null;
}

export interface ForkDetailsResponse {
	repository: ForkDetails;
}

export interface QueryWithRateLimit {
	rateLimit: RateLimit;
}
export interface RateLimit {
	limit: number;
	cost: number;
	remaining: number;
	resetAt: string;
}

export interface ContributionsCollection {
	commitContributionsByRepository: {
		contributions: {
			nodes: {
				occurredAt: string;
			}[];
		};
		repository: {
			nameWithOwner: string;
		};
	}[];
}

export interface UserResponse {
	user: {
		login: string;
		avatarUrl?: string;
		bio?: string;
		company?: string;
		location?: string;
		name: string;
		contributionsCollection: ContributionsCollection;
		url: string;
		id: string;
		__typename: string;
	};
}

export interface FileContentResponse {
	repository: {
		object: {
			text: string | undefined;
		}
	} | null;
}

export interface StartReviewResponse {
	addPullRequestReview: {
		pullRequestReview: {
			id: string;
		};
	};
}

export interface StatusContext {
	__typename: string;
	id: string;
	state: 'ERROR' | 'EXPECTED' | 'FAILURE' | 'PENDING' | 'SUCCESS';
	description: string | null;
	context: string;
	targetUrl: string | null;
	avatarUrl: string | null;
	isRequired: boolean;
}

export interface CheckRun {
	__typename: string;
	id: string;
	databaseId: number | null;
	conclusion:
	| 'ACTION_REQUIRED'
	| 'CANCELLED'
	| 'FAILURE'
	| 'NEUTRAL'
	| 'SKIPPED'
	| 'STALE'
	| 'SUCCESS'
	| 'TIMED_OUT'
	| null;
	name: string;
	title: string | null;
	detailsUrl: string | null;
	checkSuite?: {
		app: {
			logoUrl: string;
			url: string;
		} | null;
		workflowRun?: {
			event: string;
			workflow: {
				name: string;
			};
		};
	};
	isRequired: boolean;
}

export function isCheckRun(x: CheckRun | StatusContext): x is CheckRun {
	return x.__typename === 'CheckRun';
}

export interface CheckSuiteForRollup {
	status: 'COMPLETED' | 'IN_PROGRESS' | 'PENDING' | 'QUEUED' | 'REQUESTED' | 'WAITING' | null;
	conclusion:
	| 'ACTION_REQUIRED'
	| 'CANCELLED'
	| 'FAILURE'
	| 'NEUTRAL'
	| 'SKIPPED'
	| 'STALE'
	| 'SUCCESS'
	| 'TIMED_OUT'
	| null;
	workflowRun?: {
		databaseId: number | null;
		event: string;
		workflow: {
			name: string;
		};
	} | null;
	app?: {
		logoUrl: string;
		url: string;
	} | null;
}

export interface ChecksReviewNode {
	authorAssociation: 'MEMBER' | 'OWNER' | 'MANNEQUIN' | 'COLLABORATOR' | 'CONTRIBUTOR' | 'FIRST_TIME_CONTRIBUTOR' | 'FIRST_TIMER' | 'NONE';
	authorCanPushToRepository: boolean
	state: 'PENDING' | 'COMMENTED' | 'APPROVED' | 'CHANGES_REQUESTED' | 'DISMISSED';
	author: {
		login: string;
	}
}

export interface GetChecksResponse {
	repository: {
		pullRequest: {
			url: string;
			latestReviews: {
				nodes: ChecksReviewNode[];
			};
			reviewsRequestingChanges: {
				nodes: ChecksReviewNode[];
			};
			baseRef: {
				refUpdateRule: {
					requiredApprovingReviewCount: number | null;
					requiredStatusCheckContexts: string[] | null;
					requiresCodeOwnerReviews: boolean;
					viewerCanPush: boolean;
				} | null;
			} | null;
			commits: {
				nodes: {
					commit: {
						statusCheckRollup?: {
							state: 'EXPECTED' | 'ERROR' | 'FAILURE' | 'PENDING' | 'SUCCESS';
							contexts: {
								nodes: (StatusContext | CheckRun)[];
							};
						};
						checkSuites?: {
							nodes: CheckSuiteForRollup[];
						} | null;
					};
				}[] | undefined;
			};
		};
	} | null;
}

export interface ResolveReviewThreadResponse {
	resolveReviewThread: {
		thread: ReviewThread;
	}
}

export interface UnresolveReviewThreadResponse {
	unresolveReviewThread: {
		thread: ReviewThread;
	}
}

export interface PullRequestFilesResponse {
	repository: {
		pullRequest: {
			files: {
				nodes: {
					path: string;
					viewerViewedState: ViewedState
				}[]
				pageInfo: {
					hasNextPage: boolean;
					endCursor: string;
				};
			}
		}
	} | null;
}

export interface MergePullRequestInput {
	pullRequestId: string;
	mergeMethod: MergeMethod;
	authorEmail?: string;
	commitBody?: string;
	commitHeadline?: string;
	expectedHeadOid?: string;
}

export interface MergePullRequestResponse {
	mergePullRequest: {
		pullRequest: PullRequest & {
			timelineItems: {
				nodes: (TimelineItem | null)[]
			}
		};
	}
}
