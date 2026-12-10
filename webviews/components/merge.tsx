/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import React, {
	ChangeEventHandler,
	useCallback,
	useContext,
	useEffect,
	useReducer,
	useState,
} from 'react';
import { AutoMerge, QueuedToMerge, StackAutoMerge } from './automergeSelect';
import { ContextDropdown } from './contextDropdown';
import { Dropdown } from './dropdown';
import { checkIcon, chevronDownIcon, circleFilledIcon, closeIcon, gitMergeIcon, gitPullRequestDraftIcon, layersIcon, loadingIcon, outputIcon, requestChangesIcon, skipIcon, syncIcon, warningIcon } from './icon';
import { canUpdatePullRequestStack, isStackMembershipKnown, StackActions, StackSection, StackUpdateButton, useStackActions } from './pullRequestStack';
import { Avatar } from './user';
import { EventType, ReviewEvent } from '../../src/common/timelineEvent';
import { groupBy } from '../../src/common/utils';
import {
	CheckState,
	getStackMergeAllTarget,
	GithubItemStateEnum,
	hasConflictingStackEntry,
	isStackMergeable,
	MergeMethod,
	PullRequestCheckStatus,
	PullRequestMergeability,
	PullRequestReviewRequirement,
	PullRequestStack,
	reviewerId,
	ReviewState,
} from '../../src/github/interface';
import { MergeMethodMenuContext, PullRequest, ReadyForReviewAndMergeContext, ReadyForReviewContext, StackMergeResult } from '../../src/github/views';
import { MERGE_NOW_EVENT, SELECT_MERGE_METHOD_EVENT } from '../common/constants';
import PullRequestContext from '../common/context';
import emitter from '../common/events';
import { useBusyAction, usePendingAction } from '../common/hooks';
import { Reviewer } from '../components/reviewer';

/** How a requirement for merging stands. Each state has its own icon and color, so rows can be told apart at a glance. */
type StatusState = 'success' | 'failure' | 'pending' | 'warning' | 'neutral' | 'info';

const STATUS_ICONS: Record<StatusState, JSX.Element> = {
	success: checkIcon,
	failure: closeIcon,
	pending: circleFilledIcon,
	warning: warningIcon,
	neutral: skipIcon,
	info: syncIcon,
};

const StatusIcon = ({ state }: { state: StatusState }) => <span className={`status-icon ${state}`}>{STATUS_ICONS[state]}</span>;

/** A requirement for merging, which leads with its state and offers the action that helps meet it. */
const StatusRow = ({ state, heading, detail, action, trailing, children }: {
	state: StatusState;
	heading: React.ReactNode;
	detail?: React.ReactNode;
	action?: React.ReactNode;
	/** Shown after the action, outside of its button container, such as a disclosure button. */
	trailing?: React.ReactNode;
	children?: React.ReactNode;
}) => (
	<div className="status-section">
		<div className="status-item">
			<StatusIcon state={state} />
			<div className="status-text">
				<div className="status-heading">{heading}</div>
				{detail ? <div className="status-detail">{detail}</div> : null}
			</div>
			{action ? <div className="button-container">{action}</div> : null}
			{trailing}
		</div>
		{children}
	</div>
);

const BaseBranch = ({ pr }: { pr: PullRequest }) => <code className="branch-tag">{pr.base}</code>;

function pluralize(count: number, noun: string): string {
	return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

const PRStatusMessage = ({ pr, isSimple }: { pr: PullRequest; isSimple: boolean }) => {
	return pr.state === GithubItemStateEnum.Merged ? (
		<div className="branch-status-message">
			<div className="branch-status-icon">{isSimple ? gitMergeIcon : null}</div>{' '}
			{'Pull request successfully merged.'}
		</div>
	) : pr.state === GithubItemStateEnum.Closed ? (
		<div className="branch-status-message">{'This pull request is closed.'}</div>
	) : null;
};

const DeleteOption = ({ pr }: { pr: PullRequest }) => {
	return pr.state === GithubItemStateEnum.Open ? null : <DeleteBranch {...pr} />;
};

type CheckCounts = Record<'failure' | 'pending' | 'neutral' | 'success', number>;

function getCheckState(state: CheckState): keyof CheckCounts {
	switch (state) {
		case CheckState.Success:
			return 'success';
		case CheckState.Failure:
			return 'failure';
		case CheckState.Neutral:
			return 'neutral';
	}
	return 'pending';
}

function countChecks(statuses: PullRequestCheckStatus[]): CheckCounts {
	const counts: CheckCounts = { failure: 0, pending: 0, neutral: 0, success: 0 };
	for (const status of statuses) {
		counts[getCheckState(status.state)]++;
	}
	return counts;
}

/** Only required checks keep the pull request from being merged. The others are still shown with the checks. */
function countRequiredChecks(pr: PullRequest): CheckCounts {
	return countChecks((pr.status?.statuses ?? []).filter(status => status.isRequired));
}

/**
 * Whether merging only waits for required checks to finish or for approvals, with no failed required check and no
 * requested changes. GitHub reports such a pull request as not meeting the branch protection rules too.
 */
function isWaitingForRequirements(pr: PullRequest): boolean {
	const requiredChecks = countRequiredChecks(pr);
	const review = pr.reviewRequirement?.state;
	return !requiredChecks.failure && review !== CheckState.Pending && (!!requiredChecks.pending || review === CheckState.Failure);
}

function getChecksStatus(statuses: PullRequestCheckStatus[]): { state: StatusState; heading: string } {
	const counts = countChecks(statuses);
	if (counts.failure) {
		return { state: 'failure', heading: 'Some checks failed' };
	}
	if (counts.pending) {
		return { state: 'pending', heading: 'Some checks haven\'t completed yet' };
	}
	if (!counts.success) {
		return { state: 'neutral', heading: 'All checks were skipped' };
	}
	return { state: 'success', heading: 'All checks passed' };
}

const CHECK_COUNT_LABELS: [keyof CheckCounts, string][] = [
	['failure', 'failing'],
	['pending', 'pending'],
	['neutral', 'skipped'],
	['success', 'passing'],
];

const CheckCountSummary = ({ statuses }: { statuses: PullRequestCheckStatus[] }) => {
	const counts = countChecks(statuses);
	return (
		<span className="check-counts">
			{CHECK_COUNT_LABELS.filter(([state]) => counts[state]).map(([state, label]) =>
				<span key={state} className="check-count"><StatusIcon state={state} />{counts[state]} {label}</span>
			)}
		</span>
	);
};

const StatusChecks = ({ pr, isSimple }: { pr: PullRequest; isSimple: boolean }) => {
	const { state, status } = pr;
	const [showDetails, toggleDetails] = useReducer(
		show => !show,
		status?.statuses.some(s => s.state === CheckState.Failure) ?? false,
	) as [boolean, () => void];

	useEffect(() => {
		if (status?.statuses.some(s => s.state === CheckState.Failure) ?? false) {
			if (!showDetails) {
				toggleDetails();
			}
		} else {
			if (showDetails) {
				toggleDetails();
			}
		}
	}, [status?.statuses]);

	if (state !== GithubItemStateEnum.Open || !status?.statuses.length) {
		return null;
	}
	const toggle = (
		<button
			id="status-checks-display-button"
			className="icon-button"
			onClick={toggleDetails}
			aria-expanded={showDetails}
			aria-label={showDetails ? 'Hide status checks' : 'Show status checks'}
			title={showDetails ? 'Hide status checks' : 'Show status checks'}
		>
			{chevronDownIcon}
		</button>
	);
	const details = showDetails ? <StatusCheckDetails statuses={status.statuses} /> : null;
	if (isSimple) {
		return (
			<div className="status-section">
				<div className="status-item">
					<StateIcon state={status.state} />
					<p className="status-item-detail-text">{getSummaryLabel(status.statuses)}</p>
					{toggle}
				</div>
				{details}
			</div>
		);
	}
	const { state: checksState, heading } = getChecksStatus(status.statuses);
	return (
		<StatusRow
			state={checksState}
			heading={heading}
			// The list of checks shows each check's state, so the counts are only shown while it is hidden.
			detail={showDetails ? undefined : <CheckCountSummary statuses={status.statuses} />}
			trailing={toggle}
		>
			{details}
		</StatusRow>
	);
};

const WorkflowsAwaitingApproval = ({ pr, isSimple }: { pr: PullRequest; isSimple: boolean }) => {
	const { approveWorkflowRuns, openOnGitHub } = useContext(PullRequestContext);
	const [isBusy, run] = useBusyAction();
	const workflowRunIds = pr.status?.workflowRunIdsAwaitingApproval;
	if (pr.state !== GithubItemStateEnum.Open || !workflowRunIds?.length) {
		return null;
	}

	const approve = () => run(() => approveWorkflowRuns(workflowRunIds));
	const isPlural = workflowRunIds.length > 1;
	const heading = `${pluralize(workflowRunIds.length, 'workflow')} awaiting approval`;
	let approveButton: JSX.Element | undefined;
	if (pr.hasWritePermission) {
		// GitHub's API can't approve the workflow runs of a pull request from the same repository, such as one from Copilot.
		approveButton = pr.isCrossRepository
			? <button className="secondary" onClick={approve} disabled={isBusy}>{isBusy ? 'Approving...' : 'Approve Workflows'}</button>
			: <button className="secondary" onClick={() => void openOnGitHub()}>Approve on GitHub</button>;
	}
	if (isSimple) {
		return (
			<div className="status-section">
				<div className="status-item">
					<span className="workflow-approval-icon">{warningIcon}</span>
					<div>
						<p className="workflow-approval-heading">{heading}</p>
						<p className="workflow-approval-description">{isPlural ? 'These workflows require' : 'This workflow requires'} approval from a maintainer.</p>
					</div>
					{approveButton ? <div className="button-container">{approveButton}</div> : null}
				</div>
			</div>
		);
	}
	return (
		<StatusRow
			state="warning"
			heading={heading}
			detail={isPlural ? 'A maintainer must approve them before they run.' : 'A maintainer must approve it before it runs.'}
			action={approveButton}
		/>
	);
};

function getReviewStatus(requirement: PullRequestReviewRequirement): { state: StatusState; heading: string; detail: string } {
	switch (requirement.state) {
		case CheckState.Failure:
			return {
				state: 'warning',
				heading: 'Review required',
				detail: `Needs approval from at least ${pluralize(requirement.count, 'reviewer')} with write access.`,
			};
		case CheckState.Pending:
			return {
				state: 'failure',
				heading: 'Changes requested',
				detail: `${pluralize(requirement.requestedChanges.length, 'reviewer')} with write access requested changes.`,
			};
	}
	return {
		state: 'success',
		heading: 'Approved',
		detail: `Approved by ${pluralize(requirement.approvals.length, 'reviewer')} with write access.`,
	};
}

const RequiredReviewers = ({ pr, isSimple }: { pr: PullRequest; isSimple: boolean }) => {
	const { state, reviewRequirement } = pr;
	if (!reviewRequirement || state !== GithubItemStateEnum.Open) {
		return null;
	}
	if (isSimple) {
		return (
			<div className="status-section">
				<div className="status-item">
					<RequiredReviewStateIcon state={reviewRequirement.state} />
					<p className="status-item-detail-text">{getRequiredReviewSummary(reviewRequirement)}</p>
				</div>
			</div>
		);
	}
	return <StatusRow {...getReviewStatus(reviewRequirement)} />;
};

const InlineReviewers = ({ pr, isSimple }: { pr: PullRequest; isSimple: boolean }) => {
	if (!isSimple || pr.state !== GithubItemStateEnum.Open || pr.reviewers.length === 0) {
		return null;
	}

	// match an event to each reviewer
	// Use events as the outer loop as there are likely to be more events than reviewers
	const reviewInfos: {event: ReviewEvent, reviewState: ReviewState}[] = [];
	const remainingReviewers = new Set(pr.reviewers);
	let eventIndex = pr.events.length - 1;
	while (eventIndex >= 0 && remainingReviewers.size > 0) {
		const event = pr.events[eventIndex];
		if (event.event === EventType.Reviewed) {
			for (const reviewState of remainingReviewers) {
				if (event.user.id === reviewState.reviewer.id) {
					reviewInfos.push({event, reviewState});
					remainingReviewers.delete(reviewState);
					break;
				}
			}
		}
		eventIndex--;
	}

	return  (
			<div className="section">
				{' '}
				{reviewInfos.map(reviewerInfo => {

					return <Reviewer key={reviewerId(reviewerInfo.reviewState.reviewer)} {...reviewerInfo} />;
				})}
			</div>
	);
};

interface BranchStatusInfo {
	state: StatusState;
	heading: React.ReactNode;
	detail?: React.ReactNode;
	/** Updates the branch with a merge commit, which is also how its conflicts are resolved. */
	mergeCommitAction?: string;
	/** Updating the stack brings its branches up to date, which is also how their conflicts are resolved. */
	offerStackUpdate: boolean;
}

function getBranchStatus(pr: PullRequest): BranchStatusInfo {
	const base = <BaseBranch pr={pr} />;
	const canUpdateStack = canUpdatePullRequestStack(pr);
	// Stacked branches are updated by rebasing the whole stack, so they never get merge commits.
	const canMergeCommit = pr.canUpdateBranch && !pr.stack && isStackMembershipKnown(pr) && !pr.stackLoadError;
	if (pr.mergeable === PullRequestMergeability.Conflict) {
		return {
			state: 'failure',
			heading: <>Conflicts with {base}</>,
			detail: 'This branch has conflicts that must be resolved.',
			mergeCommitAction: canMergeCommit ? 'Resolve Conflicts' : undefined,
			offerStackUpdate: canUpdateStack,
		};
	}
	if (hasConflictingStackEntry(pr.stack)) {
		// This branch's own status would contradict the stack's conflicts, which block merging it.
		return {
			state: 'failure',
			heading: 'Conflicts in this stack',
			detail: 'A pull request in this stack has conflicts that must be resolved.',
			offerStackUpdate: canUpdateStack,
		};
	}

	switch (pr.mergeable) {
		case PullRequestMergeability.Behind:
			return {
				state: 'warning',
				heading: 'Branch is out of date',
				detail: <>This branch doesn't have the latest commits from {base}.</>,
				mergeCommitAction: canMergeCommit ? 'Update with Merge Commit' : undefined,
				offerStackUpdate: canUpdateStack,
			};
		case PullRequestMergeability.NotMergeable:
			return {
				state: isWaitingForRequirements(pr) ? 'warning' : 'failure',
				heading: 'Branch protection rules not met',
				detail: <>The rules for {base} must be met before merging.{canMergeCommit ? <> This branch is also behind {base}.</> : null}</>,
				mergeCommitAction: canMergeCommit ? 'Update with Merge Commit' : undefined,
				offerStackUpdate: canUpdateStack,
			};
		case PullRequestMergeability.Mergeable:
			if (canMergeCommit) {
				return {
					state: 'info',
					heading: <>Branch is behind {base}</>,
					detail: 'No conflicts, and updating isn\'t required to merge.',
					mergeCommitAction: 'Update with Merge Commit',
					offerStackUpdate: false,
				};
			}
			if (canUpdateStack) {
				return {
					state: 'info',
					heading: <>No conflicts with {base}</>,
					detail: 'Some pull requests in this stack are behind their bases.',
					offerStackUpdate: true,
				};
			}
			return { state: 'success', heading: <>No conflicts with {base}</>, offerStackUpdate: false };
	}
	return { state: 'pending', heading: 'Checking for conflicts...', offerStackUpdate: canUpdateStack };
}

const BranchStatus = ({ pr, stackActions }: { pr: PullRequest; stackActions: StackActions }) => {
	const { updateBranch } = useContext(PullRequestContext);
	const [busy, run] = useBusyAction();
	if (pr.state !== GithubItemStateEnum.Open) {
		return null;
	}

	const update = () => run(updateBranch);
	const { state, heading, detail, mergeCommitAction, offerStackUpdate } = getBranchStatus(pr);
	const progress = pr.mergeable === PullRequestMergeability.Conflict ? 'Resolving Conflicts...' : 'Updating...';
	const action = offerStackUpdate
		? <StackUpdateButton pr={pr} actions={stackActions} />
		: mergeCommitAction
			? <button className="secondary" onClick={update} disabled={busy}>{busy ? progress : mergeCommitAction}</button>
			: undefined;
	return <StatusRow state={state} heading={heading} detail={detail} action={action} />;
};

/**
 * The sidebar's status of the branch, with the actions that merge the pull request below it in the same item of the section.
 * Unlike the editor, the sidebar only offers to update the branch to resolve conflicts.
 */
const SimpleMergeStatusAndActions = ({ pr, stackActions }: { pr: PullRequest; stackActions: StackActions }) => {
	const { updateBranch } = useContext(PullRequestContext);
	const [busy, run] = useBusyAction();
	if (pr.state !== GithubItemStateEnum.Open) {
		return null;
	}

	const stackHasConflicts = hasConflictingStackEntry(pr.stack);
	let summary = 'Checking if this branch can be merged...';
	if (pr.mergeable === PullRequestMergeability.Conflict) {
		summary = 'This branch has conflicts that must be resolved.';
	} else if (stackHasConflicts) {
		// This branch's own status would contradict the stack's conflicts, which block merging it.
		summary = 'A pull request in this stack has conflicts that must be resolved.';
	} else if (pr.mergeable === PullRequestMergeability.Mergeable) {
		summary = 'This branch has no conflicts with the base branch.';
	} else if (pr.mergeable === PullRequestMergeability.NotMergeable) {
		summary = 'Branch protection policy must be fulfilled before merging.';
	} else if (pr.mergeable === PullRequestMergeability.Behind) {
		summary = 'This branch is out-of-date with the base branch.';
	}

	let button: React.ReactNode = null;
	if (canUpdatePullRequestStack(pr) && (pr.mergeable === PullRequestMergeability.Conflict || stackHasConflicts)) {
		button = <StackUpdateButton pr={pr} actions={stackActions} />;
	} else if (pr.mergeable === PullRequestMergeability.Conflict && pr.canUpdateBranch && !pr.stack && isStackMembershipKnown(pr) && !pr.stackLoadError) {
		button = <button className="secondary" onClick={() => run(updateBranch)} disabled={busy}>{busy ? 'Resolving Conflicts...' : 'Resolve Conflicts'}</button>;
	}
	return (
		<div>
			<div className="status-section">
				<div className="status-item">
					<p>{summary}</p>
					{button ? <div className="button-container">{button}</div> : null}
				</div>
			</div>
			{stackActions.updateError ? <div className="stack-action-error" role="alert">{stackActions.updateError}</div> : null}
			<PrActions pr={pr} isSimple={true} />
		</div>
	);
};

/** Like the badge of the overview's tab, merging that is blocked is only shown as failed once a check failed or changes were requested. */
type MergeSummaryKind = 'ready' | 'checks-failed' | 'changes-requested' | 'blocked' | 'draft' | 'checking';

/** What keeps an open pull request that is not a draft from being merged, from most to least likely to need the user. */
function getBlockingReasons(pr: PullRequest): string[] {
	const reasons: string[] = [];
	if (pr.reviewRequirement?.state === CheckState.Failure) {
		reasons.push('Review required');
	} else if (pr.reviewRequirement?.state === CheckState.Pending) {
		reasons.push('Changes requested');
	}
	const requiredChecks = countRequiredChecks(pr);
	// A workflow that is waiting for approval only blocks merging through the required checks that it hasn't reported yet.
	if (pr.status?.workflowRunIdsAwaitingApproval?.length && requiredChecks.pending) {
		reasons.push('Workflows awaiting approval');
	}
	if (requiredChecks.failure) {
		reasons.push(`${pluralize(requiredChecks.failure, 'required check')} failed`);
	}
	if (requiredChecks.pending) {
		reasons.push(`${pluralize(requiredChecks.pending, 'required check')} pending`);
	}
	if (pr.mergeable === PullRequestMergeability.Conflict) {
		reasons.push('Conflicts');
	} else if (hasConflictingStackEntry(pr.stack)) {
		reasons.push('Conflicts in the stack');
	} else if (pr.mergeable === PullRequestMergeability.Behind) {
		reasons.push('Branch out of date');
	}
	const stack = pr.stack;
	const notReadyBelow = stack?.pullRequests.filter(entry => entry.position < stack.position && entry.state !== GithubItemStateEnum.Merged
		&& (entry.state !== GithubItemStateEnum.Open || entry.isDraft || entry.mergeable !== PullRequestMergeability.Mergeable)).length ?? 0;
	if (notReadyBelow) {
		reasons.push(`${pluralize(notReadyBelow, 'pull request')} below can't be merged yet`);
	}
	if (!reasons.length) {
		reasons.push('Branch protection rules not met');
	}
	return reasons;
}

function getMergeSummary(pr: PullRequest): { kind: MergeSummaryKind; title: string; detail?: string } | undefined {
	if (pr.isIssue || pr.state !== GithubItemStateEnum.Open || pr.stackLoadError) {
		return undefined;
	}
	if (pr.isDraft) {
		return { kind: 'draft', title: 'This pull request is still a work in progress', detail: 'Draft pull requests can\'t be merged.' };
	}
	const readiness = getMergeReadiness(pr);
	switch (readiness) {
		case 'ready':
			return { kind: 'ready', title: 'Ready to merge', detail: 'All requirements are met.' };
		case 'blocked':
		case 'checks-failed':
		case 'changes-requested':
			return { kind: readiness, title: 'Merging is blocked', detail: getBlockingReasons(pr).join(' · ') };
	}
	return { kind: 'checking', title: 'Checking whether this pull request can be merged...' };
}

const MERGE_SUMMARY_ICONS: Record<MergeSummaryKind, JSX.Element> = {
	'ready': checkIcon,
	'checks-failed': closeIcon,
	'changes-requested': closeIcon,
	'blocked': warningIcon,
	'draft': gitPullRequestDraftIcon,
	'checking': circleFilledIcon,
};

/** Answers whether the pull request can be merged, and if not, why, before the details of each requirement. */
const MergeSummary = ({ pr }: { pr: PullRequest }) => {
	const summary = getMergeSummary(pr);
	if (!summary) {
		return null;
	}
	return (
		<div className={`merge-summary ${summary.kind}`}>
			<span className="merge-summary-icon">{MERGE_SUMMARY_ICONS[summary.kind]}</span>
			<div className="merge-summary-text">
				<div className="merge-summary-title">{summary.title}</div>
				{summary.detail ? <div className="merge-summary-detail">{summary.detail}</div> : null}
			</div>
		</div>
	);
};

/** Requirements that are met, summarized on one line so that the ones that need attention stand out. */
const PassingRequirements = ({ labels, expanded, toggle, children }: {
	labels: React.ReactNode[];
	expanded: boolean;
	toggle: () => void;
	children: React.ReactNode;
}) => (
	<div className="passing-requirements">
		{/* Like the stack's header, clicking anywhere in the summary that is not a button toggles the requirements. */}
		<div className="status-item passing-summary" onClick={event => {
			if (!(event.target instanceof Element && event.target.closest('button'))) {
				toggle();
			}
		}}>
			<span className="passing-labels">
				{labels.map((label, index) => <span key={index} className="passing-label"><StatusIcon state="success" />{label}</span>)}
			</span>
			<button className="icon-button passing-chevron" type="button" aria-expanded={expanded} aria-controls="passing-requirements-content"
				aria-label={expanded ? 'Hide requirements that are met' : 'Show requirements that are met'}
				title={expanded ? 'Hide requirements that are met' : 'Show requirements that are met'} onClick={toggle}>
				{chevronDownIcon}
			</button>
		</div>
		<div id="passing-requirements-content" hidden={!expanded}>
			{children}
		</div>
	</div>
);

/** Mergeability that GitHub is still computing is polled until it is known, with the auto-merge permission that depends on it. */
function usePolledMergeability(pr: PullRequest): PullRequestMergeability {
	const { checkMergeability, updatePR } = useContext(PullRequestContext);
	const [mergeable, setMergeability] = useState(pr.mergeable);
	if ((pr.mergeable !== mergeable) && (pr.mergeable !== PullRequestMergeability.Unknown)) {
		setMergeability(pr.mergeable);
	}

	const isOpen = !pr.isIssue && pr.state === GithubItemStateEnum.Open;
	useEffect(() => {
		if (!isOpen || mergeable !== PullRequestMergeability.Unknown) {
			return;
		}
		const handle = setInterval(async () => {
			const { mergeability: newMergeability, allowAutoMerge } = await checkMergeability();
			setMergeability(newMergeability);
			if (allowAutoMerge !== undefined) {
				updatePR({ allowAutoMerge });
			}
		}, 3000);
		return () => clearInterval(handle);
	}, [mergeable, isOpen]);
	return mergeable;
}

export const StatusChecksSection = ({ pr: initialPullRequest, isSimple }: { pr: PullRequest; isSimple: boolean }) => {
	const { create } = useContext(PullRequestContext);
	const stackActions = useStackActions();
	const mergeable = usePolledMergeability(initialPullRequest);
	const [showPassing, setShowPassing] = useState(false);
	if (initialPullRequest.isIssue) {
		return null;
	}

	const pr = mergeable === initialPullRequest.mergeable ? initialPullRequest : { ...initialPullRequest, mergeable };
	const isOpen = pr.state === GithubItemStateEnum.Open;
	const statuses = pr.status?.statuses ?? [];
	const checks = countChecks(statuses);
	const branchStatus = getBranchStatus(pr);
	// Once the pull request can be merged, the requirements that it meets are summarized on one line.
	const passing = {
		review: pr.reviewRequirement ? getReviewStatus(pr.reviewRequirement).state === 'success' : false,
		checks: statuses.length ? getChecksStatus(statuses).state === 'success' : false,
		branch: branchStatus.state === 'success',
	};
	const passingLabels = [
		passing.review ? 'Approved' : undefined,
		passing.checks ? `${pluralize(checks.success, 'check')} passed${checks.neutral ? `, ${checks.neutral} skipped` : ''}` : undefined,
		passing.branch ? branchStatus.heading : undefined,
	].filter(label => label !== undefined);
	// The sidebar keeps its plain list of statuses, without the summaries.
	const collapsePassing = !isSimple && isOpen && getMergeReadiness(pr) === 'ready' && passingLabels.length > 1;
	const show = (requirement: keyof typeof passing) => !collapsePassing || !passing[requirement];

	return (
		<div id="status-checks">
			<PRStatusMessage pr={pr} isSimple={isSimple} />
			{!isSimple ? <MergeSummary pr={pr} /> : null}
			{collapsePassing ? (
				<PassingRequirements labels={passingLabels} expanded={showPassing} toggle={() => setShowPassing(expanded => !expanded)}>
					{passing.review ? <RequiredReviewers pr={pr} isSimple={isSimple} /> : null}
					{passing.checks ? <StatusChecks pr={pr} isSimple={isSimple} /> : null}
					{passing.branch ? <BranchStatus pr={pr} stackActions={stackActions} /> : null}
				</PassingRequirements>
			) : null}
			{show('review') ? <RequiredReviewers pr={pr} isSimple={isSimple} /> : null}
			<WorkflowsAwaitingApproval pr={pr} isSimple={isSimple} />
			{show('checks') ? <StatusChecks pr={pr} isSimple={isSimple} /> : null}
			<InlineReviewers pr={pr} isSimple={isSimple} />
			{!isSimple ? <StackSection pr={pr} actions={stackActions} /> : null}
			{isSimple ? <SimpleMergeStatusAndActions pr={pr} stackActions={stackActions} /> : <>
				{/* Below the stack, since updating the stack is offered with the branch's status. */}
				{show('branch') ? <BranchStatus pr={pr} stackActions={stackActions} /> : null}
				{isOpen && stackActions.updateError ? <div className="stack-action-error" role="alert">{stackActions.updateError}</div> : null}
				{isOpen ? (
					<div className="merge-footer">
						<PrActions pr={pr} isSimple={isSimple} />
					</div>
				) : null}
			</>}
			{isSimple && !isOpen ? (
				<div className="branch-status-container">
					<form>
						<button type="submit" onClick={create}>Create New Pull Request...</button>
					</form>
				</div>
			) : null}
			<DeleteOption pr={pr} />
		</div>
	);
};

export default StatusChecksSection;

export const ReadyForReview = ({ isSimple, isCopilotOnMyBehalf, mergeMethod }: { isSimple: boolean; isCopilotOnMyBehalf?: boolean; mergeMethod: MergeMethod }) => {
	const { readyForReview, readyForReviewAndMerge, updatePR, pr } = useContext(PullRequestContext);
	const [isBusy, run] = useBusyAction();

	const markReadyForReview = useCallback(() => run(async () => {
		const result = await readyForReview();
		updatePR(result);
	}), [run, readyForReview, updatePR]);

	const markReadyAndMerge = useCallback(() => run(async () => {
		const result = await readyForReviewAndMerge({ mergeMethod: mergeMethod });
		updatePR(result);
	}), [run, readyForReviewAndMerge, updatePR, mergeMethod]);

	const allOptions = useCallback(() => {
		const actions: { label: string; value: string; action: (event: React.MouseEvent<HTMLButtonElement, MouseEvent>) => void }[] = [
			{
				label: 'Ready for Review',
				value: 'ready',
				action: markReadyForReview
			}
		];

		if (isCopilotOnMyBehalf) {
			actions.push({
				label: 'Ready, Approve, and Auto-Merge',
				value: 'readyAndMerge',
				action: markReadyAndMerge
			});
		}

		return actions;
	}, [isCopilotOnMyBehalf, markReadyForReview, markReadyAndMerge]);

	// In the editor, the merge summary explains that drafts can't be merged, so this only offers to mark it ready.
	return (
		<div className="ready-for-review-container">
			{isSimple ? (
				<div className='ready-for-review-text-wrapper'>
					<div className="ready-for-review-heading">This pull request is still a work in progress.</div>
					<div className="ready-for-review-meta">Draft pull requests cannot be merged.</div>
				</div>
			) : null}
			<div className='button-container'>
				<ContextDropdown
					optionsContext={() => {
						if (!pr) {
							throw new Error('PR context is required for ready for review options');
						}
						let ctx: ReadyForReviewContext | ReadyForReviewAndMergeContext = {
							'preventDefaultContextMenuItems': true,
							'github:readyForReviewMenu': true,
							owner: pr.owner,
							repo: pr.repo,
							number: pr.number,
						};
						if (isCopilotOnMyBehalf) {
							ctx = {
								...ctx,
								'github:readyForReviewMenuWithMerge': true,
								mergeMethod,
							};
						}
						return JSON.stringify(ctx);
					}}
					defaultAction={markReadyForReview}
					defaultOptionLabel={() => isBusy ? (
						<>
							<span className='loading-button'>{loadingIcon}</span>
							Marking Ready for Review...
						</>
					) : 'Ready for Review'}
					defaultOptionValue={() => 'ready'}
					allOptions={allOptions}
					optionsTitle='Ready for Review'
					disabled={isBusy || pr?.busy}
					hasSingleAction={!isCopilotOnMyBehalf}
					spreadable={false}
				/>
			</div>
		</div>
	);
};

const MERGE_METHOD_ORDER: MergeMethod[] = ['merge', 'squash', 'rebase'];

/** The merge button's label for each method, which names what the button does rather than the method. */
const MERGE_BUTTON_LABELS: Record<MergeMethod, string> = {
	merge: 'Merge Pull Request',
	squash: 'Squash and Merge',
	rebase: 'Rebase and Merge',
};

/** Adds the pull request to the merge queue of its base branch. */
const EnqueueButton = () => {
	const { enqueue } = useContext(PullRequestContext);
	const [isBusy, run] = useBusyAction();

	return <button onClick={() => run(enqueue)} disabled={isBusy}>{isBusy ? 'Adding to Merge Queue...' : 'Add to Merge Queue'}</button>;
};

function getAvailableMergeMethods(pr: PullRequest): MergeMethod[] {
	return MERGE_METHOD_ORDER.filter(method => pr.mergeMethodsAvailability[method]);
}

/** The repository's default merge method, or the first one that it allows when it doesn't allow its default. */
function getDefaultMergeMethod(pr: PullRequest): MergeMethod {
	return pr.mergeMethodsAvailability[pr.defaultMergeMethod] ? pr.defaultMergeMethod : getAvailableMergeMethods(pr)[0] ?? pr.defaultMergeMethod;
}

function getMergeMethodMenuContext(pr: PullRequest, mergeNow: boolean): string {
	return JSON.stringify({
		'preventDefaultContextMenuItems': true,
		'github:mergeMenu': true,
		'github:mergeMenuMerge': !!pr.mergeMethodsAvailability.merge,
		'github:mergeMenuSquash': !!pr.mergeMethodsAvailability.squash,
		'github:mergeMenuRebase': !!pr.mergeMethodsAvailability.rebase,
		owner: pr.owner,
		repo: pr.repo,
		number: pr.number,
		mergeNow,
	} satisfies MergeMethodMenuContext);
}

export const Merge = (pr: PullRequest) => {
	const [selectedMethod, selectMethod] = useState<MergeMethod | null>(null);

	useEffect(() => {
		const onSelect = (method: MergeMethod) => selectMethod(method);
		emitter.addListener(SELECT_MERGE_METHOD_EVENT, onSelect);
		return () => {
			emitter.removeListener(SELECT_MERGE_METHOD_EVENT, onSelect);
		};
	}, []);

	if (pr.mergeQueueMethod) {
		return (
			<div className="automerge-section merge-actions">
				<EnqueueButton />
			</div>
		);
	}

	if (selectedMethod) {
		return <ConfirmMerge pr={pr} method={selectedMethod} cancel={() => selectMethod(null)} />;
	}

	const defaultMethod = getDefaultMergeMethod(pr);
	return (
		<div className="automerge-section merge-actions">
			<ContextDropdown
				optionsContext={() => getMergeMethodMenuContext(pr, false)}
				defaultAction={() => selectMethod(defaultMethod)}
				defaultOptionLabel={() => MERGE_BUTTON_LABELS[defaultMethod]}
				defaultOptionValue={() => defaultMethod}
				optionsTitle='Choose Merge Method'
				hasSingleAction={getAvailableMergeMethods(pr).length < 2}
				spreadable={false}
			/>
		</div>
	);
};

/** Whether the user can merge the pull request, or add it to the merge queue, right away. */
function canMergeNow(pr: PullRequest): boolean {
	return getMergeReadiness(pr) === 'ready' && pr.hasWritePermission && !pr.mergeQueueEntry && !pr.stackMergeStatus;
}

/**
 * Merges a pull request that is ready right away, with the default commit message of the method that is chosen, from
 * right after the tabs of the overview. The merge actions in the checks tab are the ones that ask to confirm the commit message.
 */
export const MergeNow = ({ pr }: { pr: PullRequest }) => {
	const { merge, mergeStack, enqueue, updatePR } = useContext(PullRequestContext);
	const [busy, run] = useBusyAction();
	const queue = !!pr.mergeQueueMethod;

	const mergeWith = (method: MergeMethod) => {
		// The menu can still be open when the pull request stops being ready to merge.
		if (!canMergeNow(pr)) {
			return;
		}
		run(async () => {
			if (pr.stack) {
				const result = await mergeStack(method);
				if (result.status !== 'cancelled') {
					updatePR(getStackMergeChange(pr, result));
				}
			} else if (queue) {
				await enqueue();
			} else {
				updatePR(await merge({
					title: getDefaultTitleText(method, pr),
					description: getDefaultDescriptionText(method, pr),
					method,
					email: pr.emailForCommit,
				}));
			}
		}).catch(() => {
			// The extension shows why the merge failed.
		});
	};

	useEffect(() => {
		emitter.addListener(MERGE_NOW_EVENT, mergeWith);
		return () => {
			emitter.removeListener(MERGE_NOW_EVENT, mergeWith);
		};
	});

	if (!canMergeNow(pr)) {
		return null;
	}

	const method = getDefaultMergeMethod(pr);
	const stack = pr.stack && getStackMergeScope(pr.stack, queue);
	const label = stack?.label ?? (queue ? 'Add to Merge Queue' : MERGE_BUTTON_LABELS[method]);
	const progress = stack?.progress ?? (queue ? 'Adding to Merge Queue...' : 'Merging...');
	return (
		<div className="merge-now">
			<ContextDropdown
				optionsContext={() => getMergeMethodMenuContext(pr, true)}
				defaultAction={() => mergeWith(method)}
				defaultOptionLabel={() => <>
					{busy ? <span className="loading-button">{loadingIcon}</span> : gitMergeIcon}
					<span className="merge-now-label">{busy ? progress : label}</span>
				</>}
				// The label of a stack's merge doesn't say which method it uses.
				defaultOptionTitle={stack && !queue ? `${label} using ${MERGE_METHODS[method]}` : label}
				defaultOptionValue={() => method}
				optionsTitle='Choose Merge Method'
				disabled={busy}
				// A merge queue merges with its own method.
				hasSingleAction={queue || getAvailableMergeMethods(pr).length < 2}
				spreadable={false}
			/>
		</div>
	);
};

export const PrActions = ({ pr, isSimple }: { pr: PullRequest; isSimple: boolean }) => {
	const { hasWritePermission, canEdit, isDraft, mergeable, isCopilotOnMyBehalf, defaultMergeMethod } = pr;
	if (pr.stackLoadError) {
		return <div className="merge-footer-message">Unable to load pull request stack details. Refresh to retry merging.</div>;
	}
	if (!isStackMembershipKnown(pr)) {
		return <div className="merge-footer-message">Checking pull request stack membership...</div>;
	}
	if (isDraft) {
		// Only PR author and users with push rights can mark draft as ready for review
		if (!canEdit) {
			return null;
		}

		return <ReadyForReview isSimple={isSimple} isCopilotOnMyBehalf={isCopilotOnMyBehalf && !pr.stack} mergeMethod={defaultMergeMethod} />;
	}

	if (pr.stackMergeStatus === 'pending') {
		return <div className="merge-footer-message">Stack merge is still processing on GitHub. Refresh to check its status.</div>;
	}
	if (pr.stackMergeStatus === 'enqueued') {
		return <div className="merge-footer-message">Pull request stack added to the merge queue.</div>;
	}
	if (pr.stack) {
		if (!hasWritePermission || pr.mergeQueueEntry) {
			return null;
		}
		// Merging a stack depends on every pull request in it, which may not be loaded yet.
		if (pr.stackLoaded === false) {
			return <div className="merge-footer-message">Checking whether the stack can be merged...</div>;
		}
		const ready = isReadyToMerge(pr);
		// A pull request that is ready is merged rather than given a new request, but a request that already covers it,
		// which may have been enabled through a pull request above that is not ready, is still shown so it can be disabled.
		const showAutoMerge = !isSimple && (!ready || pr.stackAutoMerge?.enabledThrough !== undefined);
		return <>
			{ready ? <MergeStack pr={pr} /> : null}
			{showAutoMerge ? <StackAutoMerge pr={pr} /> : null}
		</>;
	}

	if (!pr.stack && mergeable === PullRequestMergeability.Mergeable && hasWritePermission && !pr.mergeQueueEntry) {
		return isSimple ? <MergeSimple {...pr} /> : <Merge {...pr} />;
	} else if (!pr.stack && !isSimple && hasWritePermission && !pr.mergeQueueEntry) {
		const ctx = useContext(PullRequestContext);
		return (
			<AutoMerge
				updateState={(params: Partial<{ autoMerge: boolean; autoMergeMethod: MergeMethod }>) => {
					return ctx.updateAutoMerge(params);
				}}
				{...pr}
				baseHasMergeQueue={!!pr.mergeQueueMethod}
				defaultMergeMethod={pr.autoMergeMethod ?? pr.defaultMergeMethod}
			/>
		);
	} else if (pr.mergeQueueEntry) {
		return <QueuedToMerge mergeQueueEntry={pr.mergeQueueEntry} />;
	}

	return null;
};

/** Whether the pull request can be merged now, whether or not the user is allowed to merge it. */
function isReadyToMerge(pr: PullRequest): boolean {
	if (pr.isDraft) {
		return false;
	}
	if (!pr.stack) {
		return pr.mergeable === PullRequestMergeability.Mergeable;
	}
	// The lowest open pull request can be merged while behind the stack's base, as long as it has no conflicts.
	const isBottom = !pr.stack.pullRequests.some(entry => entry.position < pr.stack!.position && entry.state === GithubItemStateEnum.Open);
	return (pr.mergeable === PullRequestMergeability.Mergeable || isBottom && pr.mergeable === PullRequestMergeability.Behind)
		&& isStackMergeable(pr.stack, pr.number);
}

export type MergeReadiness = 'ready' | 'checks-failed' | 'changes-requested' | 'blocked';

/** The pull request as it would be once it is marked ready for review. */
function asReadyForReview(pr: PullRequest): PullRequest {
	return {
		...pr,
		isDraft: false,
		stack: pr.stack && {
			...pr.stack,
			pullRequests: pr.stack.pullRequests.map(entry => entry.number === pr.number ? { ...entry, isDraft: false } : entry),
		},
	};
}

/**
 * Whether an open pull request can be merged and, if it cannot, whether a check failed or changes were requested rather
 * than it only waiting for checks or approvals. Undefined for pull requests that are not open, for drafts that could
 * otherwise be merged, and while it is not known whether it can be merged.
 */
export function getMergeReadiness(pr: PullRequest): MergeReadiness | undefined {
	if (pr.isIssue || pr.state !== GithubItemStateEnum.Open) {
		return undefined;
	}
	if (pr.mergeable === PullRequestMergeability.Unknown || pr.stackLoadError || !isStackMembershipKnown(pr)
		|| (pr.stack && pr.stackLoaded === false)) {
		return undefined;
	}
	// Merging a stack also merges the open pull requests below this one, so it depends on their mergeability too.
	const stack = pr.stack;
	if (stack?.pullRequests.some(entry => entry.position <= stack.position && entry.state === GithubItemStateEnum.Open
		&& entry.mergeable === PullRequestMergeability.Unknown)) {
		return undefined;
	}
	if (isReadyToMerge(pr.isDraft ? asReadyForReview(pr) : pr)) {
		return pr.isDraft ? undefined : 'ready';
	}
	if (pr.status?.statuses.some(status => status.state === CheckState.Failure)) {
		return 'checks-failed';
	}
	return pr.reviewRequirement?.state === CheckState.Pending ? 'changes-requested' : 'blocked';
}

/**
 * Merging a stack from a pull request merges it and the open pull requests below it, which is only part of the stack
 * while there are open pull requests above it.
 */
function getStackMergeScope(stack: PullRequestStack, queue: boolean) {
	const open = stack.pullRequests.filter(entry => entry.state === GithubItemStateEnum.Open);
	const count = 1 + open.filter(entry => entry.position < stack.position).length;
	const stackName = count < open.length ? 'Partial Stack' : 'Stack';
	return {
		open,
		count,
		label: queue ? `Add ${stackName} to Merge Queue` : `Merge ${stackName} (${pluralize(count, 'Pull Request')})`,
		progress: queue ? `Adding ${stackName} to Merge Queue...` : `Merging ${stackName}...`,
	};
}

/** How the pull request changes once a merge of its stack is done rather than cancelled. */
function getStackMergeChange(pr: PullRequest, result: StackMergeResult): Partial<PullRequest> {
	return {
		state: result.state ?? pr.state,
		revertable: result.status === 'merged',
		stackMergeStatus: result.status === 'pending' || result.status === 'enqueued' ? result.status : undefined,
	};
}

export const MergeStack = ({ pr }: { pr: PullRequest }) => {
	const { mergeStack, updatePR } = useContext(PullRequestContext);
	const [method, setMethod] = useState<MergeMethod>(pr.defaultMergeMethod);
	const [confirming, setConfirming] = useState<'stack' | 'all' | undefined>();
	const [busy, setBusy] = useState(false);
	const [error, setError] = useState<string | undefined>();
	if (!pr.stack) {
		throw new Error('A pull request stack is required for stack merge actions.');
	}
	const queue = !!pr.mergeQueueMethod;
	const { open, count, label, progress } = getStackMergeScope(pr.stack, queue);
	const downstack = count - 1;
	const downstackDescription = `${downstack} open pull request${downstack === 1 ? '' : 's'} below it`;
	// Merging the pull request at the top of the stack also merges every open pull request below it.
	const top = getStackMergeAllTarget(pr.stack, pr.number);
	const actions = {
		stack: {
			label,
			prompt: queue
				? downstack ? `Add this pull request and ${downstackDescription} to the merge queue?` : 'Add this pull request to the merge queue?'
				: downstack ? `Merge this pull request and ${downstackDescription}?` : 'Merge this pull request?',
			progress,
			upTo: undefined,
		},
		all: top && {
			label: queue ? 'Add All to Merge Queue' : `Merge All (${open.length} Pull Requests)`,
			// The icon button that offers this has no text, so this names it.
			description: queue
				? `Add all ${open.length} open pull requests in this stack to the merge queue`
				: `Merge all ${open.length} open pull requests in this stack`,
			prompt: queue
				? `Add all ${open.length} open pull requests in this stack to the merge queue?`
				: `Merge all ${open.length} open pull requests in this stack?`,
			progress: queue ? 'Adding All to Merge Queue...' : 'Merging All...',
			upTo: top.number,
		},
	};
	// The stack can change while the user confirms, so a merge that is no longer possible goes back to the choices.
	const confirmed = confirming && actions[confirming];

	const submit = async () => {
		try {
			setBusy(true);
			setError(undefined);
			const result = await (confirmed?.upTo === undefined ? mergeStack(method) : mergeStack(method, confirmed.upTo));
			if (result.status !== 'cancelled') {
				updatePR(getStackMergeChange(pr, result));
			}
			setConfirming(undefined);
		} catch (mergeError) {
			setError(mergeError instanceof Error ? mergeError.message || mergeError.name : String(mergeError));
		} finally {
			setBusy(false);
		}
	};

	return <div className="automerge-section wrapper stack-merge">
		{confirmed ? <>
			<p>{confirmed.prompt}</p>
			{error ? <p role="alert">Unable to merge stack: {error}</p> : null}
			<button disabled={busy} onClick={submit}>
				{busy ? <span className="loading-button">{loadingIcon}</span> : null}
				{busy ? confirmed.progress : confirmed.label}
			</button>
			<button className="secondary" disabled={busy} onClick={() => setConfirming(undefined)}>Cancel</button>
		</> : <>
			<div className="stack-merge-buttons">
				<button onClick={() => setConfirming('stack')}>{actions.stack.label}</button>
				{actions.all ? <button className="icon-button" type="button" title={actions.all.description} aria-label={actions.all.description}
					onClick={() => setConfirming('all')}>{layersIcon}</button> : null}
			</div>
			{!queue ? <div className="stack-merge-method">
				<span>using method</span>
				<MergeSelect {...pr} onChange={event => setMethod(event.target.value as MergeMethod)} />
			</div> : null}
		</>}
	</div>;
};

export const MergeSimple = (pr: PullRequest) => {
	const { merge, updatePR } = useContext(PullRequestContext);

	if (pr.mergeQueueMethod) {
		return <div className='button-container'>
			<EnqueueButton />
		</div>;
	}

	async function submitAction(selected: MergeMethod): Promise<void> {
		const newContext = await merge({
			title: '',
			description: '',
			method: selected,
		});
		updatePR(newContext);
	}

	const availableOptions = Object.keys(MERGE_METHODS)
		.filter(method => pr.mergeMethodsAvailability[method])
		.reduce((methods, key) => {
			methods[key] = MERGE_METHODS[key];
			return methods;
		}, {});

	return <Dropdown options={availableOptions} defaultOption={pr.defaultMergeMethod} submitAction={submitAction} busyLabel='Merging...' />;
};

export const DeleteBranch = (pr: PullRequest) => {
	const { deleteBranch } = useContext(PullRequestContext);
	const [isBusy, run] = useBusyAction();

	if (pr.isRemoteHeadDeleted !== false && pr.isLocalHeadDeleted !== false) {
		return <div />;
	} else {
		return (
			<div className={`branch-status-container${pr.stack ? ' stacked-delete-branch-container' : ''}`}>
				<form
					onSubmit={event => {
						event.preventDefault();
						return run(deleteBranch);
					}}
				>
					<button disabled={isBusy} className="secondary" type="submit">
						{isBusy ? 'Deleting Branch...' : 'Delete Branch...'}
					</button>
				</form>
			</div>
		);
	}
};

function ConfirmMerge({ pr, method, cancel }: { pr: PullRequest; method: MergeMethod; cancel: () => void }) {
	const { merge, updatePR, changeEmail } = useContext(PullRequestContext);
	const [pending, run] = usePendingAction<'merge' | 'changeEmail'>();
	const isBusy = !!pending;
	const emailForCommit = pr.emailForCommit;
	return (
		<div>
			<form id='merge-comment-form'
				onSubmit={event => {
					event.preventDefault();
					const { title, description }: any = event.target;
					return run('merge', async () => {
						const mergeResult = await merge({
							title: title?.value,
							description: description?.value,
							method,
							email: emailForCommit
						});
						updatePR(mergeResult);
					});
				}}
			>
				{method === 'rebase' ? null : (<input type="text" name="title" defaultValue={getDefaultTitleText(method, pr)} />)}
				{method === 'rebase' ? null : (<textarea name="description" defaultValue={getDefaultDescriptionText(method, pr)} />)}
				{(method === 'rebase' || !emailForCommit) ? null : (
					<div className='commit-association'>
						<span>
							Commit will be associated with <button type='button' className='input-box' title='Change email' aria-label='Change email' disabled={isBusy}
								onClick={() => run('changeEmail', () => changeEmail(emailForCommit))}>
								{pending === 'changeEmail' ? 'Changing email...' : emailForCommit}
							</button>
						</span>
					</div>
				)}
				<div className="form-actions" id={method === 'rebase' ? 'rebase-actions' : ''}>
					<button type="button" className="secondary" disabled={isBusy} onClick={cancel}>Cancel</button>
					<button disabled={isBusy} type="submit" id="confirm-merge">
						{pending === 'merge' ? 'Merging...' : `${method === 'rebase' ? 'Confirm ' : ''}${MERGE_METHODS[method]}`}
					</button>
				</div>
			</form>
		</div>
	);
}

function getDefaultTitleText(mergeMethod: string, pr: PullRequest) {
	switch (mergeMethod) {
		case 'merge':
			return pr.mergeCommitMeta?.title ?? `Merge pull request #${pr.number} from ${pr.qualifiedHead}`;
		case 'squash':
			return pr.squashCommitMeta?.title ?? `${pr.title} (#${pr.number})`;
		default:
			return '';
	}
}

function getDefaultDescriptionText(mergeMethod: string, pr: PullRequest) {
	switch (mergeMethod) {
		case 'merge':
			return pr.mergeCommitMeta?.description ?? pr.title;
		case 'squash':
			return pr.squashCommitMeta?.description ?? '';
		default:
			return '';
	}
}

const MERGE_METHODS = {
	merge: 'Create Merge Commit',
	squash: 'Squash and Merge',
	rebase: 'Rebase and Merge',
};

type MergeSelectProps = Pick<PullRequest, 'mergeMethodsAvailability'> &
	Pick<PullRequest, 'defaultMergeMethod'> & { onChange?: ChangeEventHandler<HTMLSelectElement>, name?: string, title?: string, ariaLabel?: string, disabled?: boolean };

export const MergeSelect = React.forwardRef<HTMLSelectElement, MergeSelectProps>(
	({ defaultMergeMethod, mergeMethodsAvailability: avail, onChange, ariaLabel, name, title, disabled }: MergeSelectProps, ref) => {
		return <select ref={ref} defaultValue={defaultMergeMethod} onChange={onChange} disabled={disabled} aria-label={ariaLabel ?? 'Select merge method'} name={name} title={title}>
			{Object.entries(MERGE_METHODS).map(([method, text]) => (
				<option key={method} value={method} disabled={!avail[method]}>
					{text}
					{!avail[method] ? ' (not enabled)' : null}
				</option>
			))}
		</select>;
	},
);

// State order for sorting status checks: failure first, then pending, unknown, neutral, and success
const CHECK_STATE_ORDER: Record<CheckState, number> = {
	[CheckState.Failure]: 0,
	[CheckState.Pending]: 1,
	[CheckState.Unknown]: 2,
	[CheckState.Neutral]: 3,
	[CheckState.Success]: 4,

};

/** Opens the details of a check in the browser. */
const CheckDetailsLink = ({ url }: { url: string }) => {
	const { openCheckDetails } = useContext(PullRequestContext);
	return <a href={url} title={url} onClick={event => {
		// The webview host opens any anchor with an href and ignores defaultPrevented. It would open a link to this
		// pull request, which checks without details of their own have, in this overview, so the click must not reach it.
		event.preventDefault();
		event.stopPropagation();
		void openCheckDetails(url);
	}}>
		Details
	</a>;
};

/** Opens the logs of a failed check run. */
const ViewCheckLogsButton = ({ status }: { status: PullRequestCheckStatus }) => {
	const { viewCheckLogs } = useContext(PullRequestContext);
	const [isOpening, run] = useBusyAction();
	return (
		<button className="icon-button" title={isOpening ? 'Opening Logs...' : 'View Logs'} disabled={isOpening} onClick={() => run(() => viewCheckLogs(status))}>
			{isOpening ? loadingIcon : outputIcon}
		</button>
	);
};

const StatusCheckDetails = ({ statuses }: { statuses: PullRequestCheckStatus[] }) => {
	// Required checks come first, then each group is ordered by state.
	// Use slice() to avoid mutating the original array
	const sortedStatuses = statuses.slice().sort((a, b) => {
		if (a.isRequired !== b.isRequired) {
			return a.isRequired ? -1 : 1;
		}
		return CHECK_STATE_ORDER[a.state] - CHECK_STATE_ORDER[b.state];
	});

	return (
		<div className='status-scroll'>
			{sortedStatuses.map(s => (
				<div key={s.id} className="status-check">
					<div className="status-check-details">
						<StateIcon state={s.state} />
						<Avatar for={{ avatarUrl: s.avatarUrl, url: s.url }} />
						<span className="status-check-detail-text">
							{/* allow-any-unicode-next-line */}
							{s.workflowName ? `${s.workflowName} / ` : null}{s.context}{s.event ? ` (${s.event})` : null} {s.description ? `— ${s.description}` : null}
						</span>
					</div>
					<div>
						{s.isRequired ? (
							<span className="label">Required</span>
						) : null}
						{s.targetUrl ? <CheckDetailsLink url={s.targetUrl} />
							: <span className="status-check-link-placeholder" aria-hidden="true">Details</span>}
						{s.isCheckRun && s.databaseId && s.state === CheckState.Failure ? <ViewCheckLogsButton status={s} />
							: <span className="view-check-logs-placeholder" aria-hidden="true" />}
					</div>
				</div>
			))}
		</div>
	);
};

function StateIcon({ state }: { state: CheckState }) {
	switch (state) {
		case CheckState.Neutral:
			return skipIcon;
		case CheckState.Success:
			return checkIcon;
		case CheckState.Failure:
			return closeIcon;
	}
	return circleFilledIcon;
}

function getSummaryLabel(statuses: PullRequestCheckStatus[]) {
	const statusTypes = groupBy(statuses, (status: PullRequestCheckStatus) => {
		switch (status.state) {
			case CheckState.Success:
			case CheckState.Failure:
			case CheckState.Neutral:
				return status.state;
			default:
				return CheckState.Pending;
		}
	});
	const statusPhrases: string[] = [];
	for (const statusType of Object.keys(statusTypes)) {
		const numOfType = statusTypes[statusType].length;
		let statusAdjective = '';
		switch (statusType) {
			case CheckState.Success:
				statusAdjective = 'successful';
				break;
			case CheckState.Failure:
				statusAdjective = 'failed';
				break;
			case CheckState.Neutral:
				statusAdjective = 'skipped';
				break;
			default:
				statusAdjective = 'pending';
		}

		const status =
			numOfType > 1 ? `${numOfType} ${statusAdjective} checks` : `${numOfType} ${statusAdjective} check`;

		statusPhrases.push(status);
	}

	return statusPhrases.join(' and ');
}

function RequiredReviewStateIcon({ state }: { state: CheckState }) {
	switch (state) {
		case CheckState.Pending:
			return requestChangesIcon;
		case CheckState.Failure:
			return closeIcon;
	}

	return checkIcon;
}

function getRequiredReviewSummary(requirement: PullRequestReviewRequirement) {
	const approvalCount = requirement.approvals.length;
	const requestedChangesCount = requirement.requestedChanges.length;
	const requiredCount = requirement.count;

	switch (requirement.state) {
		case CheckState.Failure:
			return `At least ${requiredCount} approving review${requiredCount > 1 ? 's' : ''} is required by reviewers with write access.`;
		case CheckState.Pending:
			return `${requestedChangesCount} review${requestedChangesCount > 1 ? 's' : ''} requesting changes by reviewers with write access.`;
	}

	return `${approvalCount} approving review${approvalCount > 1 ? 's' : ''} by reviewers with write access.`;
}
