/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import React, { useContext, useEffect, useRef, useState } from 'react';
import { closeIcon, copilotIcon, issuescon, loadingIcon, passIcon, settingsIcon } from './icon';
import { Reviewer } from './reviewer';
import { COPILOT_LOGINS } from '../../src/common/copilot';
import { gitHubLabelColor } from '../../src/common/utils';
import { GithubItemStateEnum, IAccount, IMilestone, IProjectItem, isITeam, IssueReference, reviewerId, reviewerLabel, ReviewState } from '../../src/github/interface';
import { ChangeReviewersReply, PullRequest } from '../../src/github/views';
import PullRequestContext from '../common/context';
import { useBusyAction, usePendingAction } from '../common/hooks';
import { Label } from '../common/label';
import { AuthorLink, Avatar } from '../components/user';

function Section({
	id,
	title,
	hasWritePermission,
	onHeaderClick,
	children,
	iconButtonGroup,
}: {
	id: string,
	title: string,
	hasWritePermission: boolean,
	onHeaderClick?: (e?: React.MouseEvent) => void | Promise<void>,
	children: React.ReactNode,
	iconButtonGroup?: React.ReactNode,
}) {
	return (
		<div id={id} className="section">
			<div
				className={`section-header ${hasWritePermission ? 'clickable' : ''}`}
				onClick={hasWritePermission ? onHeaderClick : undefined}
			>
				<div className="section-title">{title}</div>
				{hasWritePermission ? (
					iconButtonGroup ? iconButtonGroup : (
						<button
							className="icon-button"
							title={`Add ${title}`}
							onClick={onHeaderClick}
						>
							{settingsIcon}
						</button>
					)
				) : null}
			</div>
			{children}
		</div>
	);
}

const collapsedPullRequestSections = 'Reviewers, Assignees, Labels, Project, and Milestone';

export function SidebarPreview({ isSingleColumnLayout, isIssue }: { isSingleColumnLayout: boolean, isIssue: boolean }) {
	const sectionTitles = isIssue ? ['Assignees', 'Labels', 'Project', 'Milestone'] : ['Reviewers', 'Assignees', 'Labels', 'Project', 'Milestone'];
	if (isSingleColumnLayout) {
		return <div className="collapsible-sidebar overview-preview-sidebar" aria-hidden="true">
			<div className="collapsible-sidebar-header">
				<span className="collapsible-sidebar-title"><span className="collapsed-label">{isIssue ? 'Assignees, Labels, Project, and Milestone' : collapsedPullRequestSections}</span></span>
			</div>
			<span className="collapsible-label-see-more"><span className="overview-placeholder" /></span>
		</div>;
	}
	return <div id="sidebar" className="overview-preview-sidebar" aria-hidden="true">
		{sectionTitles.map(title => (
			<Section key={title} id={`preview-${title.toLowerCase()}`} title={title} hasWritePermission={false}>
				<div className="section-placeholder"><span className="overview-placeholder" /></div>
			</Section>
		))}
	</div>;
}

export default function Sidebar({ reviewers, labels, closingIssues = [], hasWritePermission, isIssue, projectItems: projects, milestone, assignees, canAssignCopilot, canRequestCopilotReview }: PullRequest) {
	const {
		addReviewers,
		addReviewerCopilot,
		addAssignees,
		addAssigneeYourself,
		addAssigneeCopilot,
		addLabels,
		removeLabel,
		changeProjects,
		addMilestone,
		updatePR,
		pr,
	} = useContext(PullRequestContext);

	const [assigningCopilot, runAssignCopilot] = useBusyAction();
	const [requestingCopilotReview, runRequestCopilotReview] = useBusyAction();
	const [assigningYourself, runAssignYourself] = useBusyAction();
	const [removingLabel, runRemoveLabel] = usePendingAction<string>();

	const shouldShowCopilotButton = canAssignCopilot && assignees.every(assignee => !COPILOT_LOGINS.includes(assignee.login));
	const shouldShowCopilotReviewButton = canRequestCopilotReview && reviewers.every(reviewer => !isITeam(reviewer.reviewer) && !COPILOT_LOGINS.includes(reviewer.reviewer.login));

	const updateProjects = async (event?: React.MouseEvent) => {
		event?.stopPropagation();
		const newProjects = await changeProjects();
		updatePR({ ...newProjects });
	};

	return (
		<div id="sidebar">
			{!isIssue && (
				<Section
					id="reviewers"
					title="Reviewers"
					hasWritePermission={hasWritePermission}
					onHeaderClick={async (e) => {
						const target = e?.target as HTMLElement;
						if (target?.closest && target.closest('#request-copilot-review-btn')) {
							return;
						}
						const newReviewers = await addReviewers();
						updatePR({ reviewers: newReviewers.reviewers });
					}}
					iconButtonGroup={hasWritePermission && (
						<div className="icon-button-group">
							{shouldShowCopilotReviewButton ? (
								<button
									id="request-copilot-review-btn"
									className="icon-button"
									title={requestingCopilotReview ? 'Requesting review from Copilot...' : 'Request review from Copilot'}
									disabled={requestingCopilotReview}
									onClick={(e) => {
										e.stopPropagation();
										return runRequestCopilotReview(async () => {
											const newReviewers: ChangeReviewersReply = await addReviewerCopilot();
											updatePR({ reviewers: newReviewers.reviewers });
										});
									}}>
									{requestingCopilotReview ? loadingIcon : copilotIcon}
								</button>
							) : null}
							<button
								className="icon-button"
								title="Add Reviewers"
							>
								{settingsIcon}
							</button>
						</div>
					)}
				>
					{reviewers && reviewers.length ? (
						reviewers.map(state => (
							<Reviewer key={reviewerId(state.reviewer)} {...{ reviewState: state }} />
						))
					) : (
						<div className="section-placeholder">None yet</div>
					)}
					{!pr!.isDraft && (hasWritePermission || pr!.isAuthor) && (
						<ConvertToDraft />
					)}
				</Section>
			)}

			<Section
				id="assignees"
				title="Assignees"
				hasWritePermission={hasWritePermission}
				onHeaderClick={async (e) => {
					const target = e?.target as HTMLElement;
					if (target?.closest && target.closest('#assign-copilot-btn')) {
						return;
					}
					const newAssignees = await addAssignees();
					updatePR({ assignees: newAssignees.assignees, events: newAssignees.events });
				}}
				iconButtonGroup={hasWritePermission && (
					<div className="icon-button-group">
						{shouldShowCopilotButton ? (
							<button
								id="assign-copilot-btn"
								className="icon-button"
								title={assigningCopilot ? 'Assigning Copilot...' : 'Assign for Copilot to work on'}
								disabled={assigningCopilot}
								onClick={(e) => {
									e.stopPropagation();
									return runAssignCopilot(async () => {
										const newAssignees = await addAssigneeCopilot();
										updatePR({ assignees: newAssignees.assignees, events: newAssignees.events });
									});
								}}>
								{assigningCopilot ? loadingIcon : copilotIcon}
							</button>
						) : null}
						<button
							className="icon-button"
							title="Add Assignees"
						>
							{settingsIcon}
						</button>
					</div>
				)}
			>
				{assignees && assignees.length ? (
					assignees.map((x, i) => (
						<div key={i} className="section-item reviewer">
							<div className="avatar-with-author">
								<Avatar for={x} />
								<AuthorLink for={x} />
							</div>
						</div>
					))
				) : (
					<div className="section-placeholder">
						None yet
						{pr!.hasWritePermission ? (
							<>
								&mdash;
								<a
									className="assign-yourself"
									style={assigningYourself ? { pointerEvents: 'none', opacity: 0.5 } : undefined}
									aria-disabled={assigningYourself}
									onClick={() => runAssignYourself(async () => {
										const newAssignees = await addAssigneeYourself();
										updatePR({ assignees: newAssignees.assignees, events: newAssignees.events });
									})}
								>
									{assigningYourself ? 'assigning yourself...' : 'assign yourself'}
								</a>
							</>
						) : null}
					</div>
				)}
			</Section>

			<Section
				id="labels"
				title="Labels"
				hasWritePermission={hasWritePermission}
				onHeaderClick={async () => {
					const newLabels = await addLabels();
					updatePR({ labels: newLabels.added });
				}}
			>
				{labels.length ? (
					<div className="labels-list">
						{labels.map(label => (
							<Label key={label.name} {...label} canDelete={hasWritePermission} isDarkTheme={pr!.isDarkTheme}>
								{hasWritePermission ? (
									<button
										className="icon-button"
										title={removingLabel === label.name ? 'Removing label...' : 'Remove label'}
										disabled={removingLabel !== undefined}
										onClick={() => runRemoveLabel(label.name, () => removeLabel(label.name))}
									>
										{removingLabel === label.name ? loadingIcon : closeIcon}️
									</button>
								) : null}
							</Label>
						))}
					</div>
				) : (
					<div className="section-placeholder">None yet</div>
				)}
			</Section>

			<Section
				id="project"
				title="Project"
				hasWritePermission={hasWritePermission}
				onHeaderClick={updateProjects}
			>
				{!projects ?
					<a onClick={updateProjects}>Sign in with more permissions to see projects</a>
					: (projects.length > 0)
						? projects.map(project => (
							<Project key={project.project.title} {...project} canDelete={hasWritePermission} />
						)) :
						<div className="section-placeholder">None yet</div>
				}
			</Section>

			<Section
				id="milestone"
				title="Milestone"
				hasWritePermission={hasWritePermission}
				onHeaderClick={async () => {
					const newMilestone = await addMilestone();
					updatePR({ milestone: newMilestone.added });
				}}
			>
				{milestone ? (
					<Milestone key={milestone.title} {...milestone} canDelete={hasWritePermission} />
				) : (
					<div className="section-placeholder">No milestone</div>
				)}
			</Section>

			{closingIssues.length > 0 && (
				<Section
					id="closingIssues"
					title="Linked Issues"
					hasWritePermission={false}
				>
					{closingIssues.map(issue => (
						<IssueItem key={issue.url} issue={issue} />
					))}
				</Section>
			)}
		</div>
	);
}

export function CollapsibleSidebar(props: PullRequest) {
	const [expanded, setExpanded] = useState(false);
	const contentRef = useRef<HTMLDivElement>(null);

	return (
		<div className="collapsible-sidebar">
			<div
				className={`collapsible-sidebar-header ${expanded ? 'expanded' : ''}`}
				onClick={() => setExpanded(e => !e)}
				tabIndex={0}
				role="button"
				aria-expanded={expanded}
			>
				<span className="collapsible-sidebar-title">{expanded ? null : <CollapsedLabel {...props} />}</span>
			</div>
			<div
				className="collapsible-sidebar-content"
				ref={contentRef}
				style={{ display: expanded ? 'block' : 'none' }}
			>
				<Sidebar {...props} />
			</div>
			<a className='collapsible-label-see-more' onClick={() => setExpanded(e => !e)}>{expanded ? 'See less' : 'See more'}</a>
		</div>
	);
}

function CollapsedLabel(props: PullRequest) {
	const { reviewers, assignees, labels, projectItems, milestone, isIssue } = props;
	const [isNarrowViewport, setIsNarrowViewport] = useState(false);

	useEffect(() => {
		const checkViewportWidth = () => {
			setIsNarrowViewport(window.innerWidth <= 350);
		};

		checkViewportWidth();
		window.addEventListener('resize', checkViewportWidth);
		return () => window.removeEventListener('resize', checkViewportWidth);
	}, []);

	const AvatarStack = ({ users }: { users: { avatarUrl: string; name: string }[] }) => (
		<span className="avatar-stack" style={{
			width: `${Math.min(users.length, 10) * 10 + 10}px`
		}}>
			{users.slice(0, 10).map((u, i) => (
				<span className='stacked-avatar' style={{
					left: `${i * 10}px`,
				}}>
					<Avatar for={u} />
				</span>
			))}
		</span>
	);

	interface PillContainerProps<T> {
		items: T[];
		getKey: (item: T) => string;
		getColor: (item: T) => { backgroundColor: string; textColor: string; borderColor: string };
		getText: (item: T) => string;
	}

	const PillContainer = <T,>({ items, getKey, getColor, getText }: PillContainerProps<T>) => {
		const containerRef = useRef<HTMLSpanElement>(null);
		const [visibleCount, setVisibleCount] = useState(items.length);

		useEffect(() => {
			if (!containerRef.current || items.length === 0) return;

			const resizeObserver = new ResizeObserver(() => {
				const container = containerRef.current;
				if (!container) return;

				const containerWidth = container.offsetWidth;
				const overflowTextWidth = 60; // "+N more" text width estimate

				// Start with all items and reduce until they fit
				let testCount = items.length;
				let characterCount = items.reduce((acc, item) => acc + getText(item).length, 0);
				while (testCount > 0) {
					const testWidth = ((characterCount * 6) + (14 * testCount)) + (testCount < items.length ? overflowTextWidth : 0);
					if (testWidth <= containerWidth) {
						break;
					}
					characterCount -= getText(items[testCount - 1]).length;
					testCount--;
				}

				setVisibleCount(Math.max(1, testCount));
			});

			resizeObserver.observe(containerRef.current);
			return () => resizeObserver.disconnect();
		}, [items.length]);

		const visibleItems = items.slice(0, visibleCount);
		const hiddenCount = items.length - visibleCount;

		return <span className="pill-container" ref={containerRef}>
			{visibleItems.map((item) => {
				const color = getColor(item);
				return (
					<span
						key={getKey(item)}
						className="pill-item label"
						style={{
							backgroundColor: color.backgroundColor,
							color: color.textColor,
							borderRadius: '20px',
						}}
						title={getText(item)}
					>
						{getText(item)}
					</span>
				);
			})}
			{hiddenCount > 0 && (
				<span className="pill-overflow">+{hiddenCount} more</span>
			)}
		</span>;
	};

	// Collect non-empty sections in order, with custom rendering
	const sections: { label: string; value: React.ReactNode; count: number }[] = [];

	const reviewersWithAvatar = reviewers?.filter((r): r is ReviewState & { reviewer: { avatarUrl: string } } => !!r.reviewer.avatarUrl).map(r => ({ avatarUrl: r.reviewer.avatarUrl, name: reviewerLabel(r.reviewer) }));
	if (!isIssue && reviewersWithAvatar && reviewersWithAvatar.length) {
		sections.push({
			label: 'Reviewers',
			value: <AvatarStack users={reviewersWithAvatar} />,
			count: reviewersWithAvatar.length
		});
	}

	const assigneesWithAvatar = assignees?.filter((a): a is IAccount & { avatarUrl: string; login: string } => !!a.avatarUrl).map(a => ({ avatarUrl: a.avatarUrl, name: reviewerLabel(a) }));
	if (assigneesWithAvatar && assigneesWithAvatar.length) {
		sections.push({
			label: 'Assignees',
			value: <AvatarStack users={assigneesWithAvatar} />,
			count: assigneesWithAvatar.length
		});
	}
	if (labels && labels.length) {
		sections.push({
			label: 'Labels',
			value: (
				<PillContainer
					items={labels}
					getKey={l => l.name}
					getColor={l => gitHubLabelColor(l.color, props?.isDarkTheme, false)}
					getText={l => l.displayName}
				/>
			),
			count: labels.length
		});
	}
	if (projectItems && projectItems.length) {
		sections.push({
			label: 'Project',
			value: (
				<PillContainer
					items={projectItems}
					getKey={p => p.project.title}
					getColor={() => gitHubLabelColor('#ededed', props?.isDarkTheme, false)}
					getText={p => p.project.title}
				/>
			),
			count: projectItems.length
		});
	}
	if (milestone) {
		sections.push({
			label: 'Milestone',
			value: (
				<PillContainer
					items={[milestone]}
					getKey={m => m.title}
					getColor={() => gitHubLabelColor('#ededed', props?.isDarkTheme, false)}
					getText={m => m.title}
				/>
			),
			count: 1
		});
	}

	if (!sections.length) {
		return <span className="collapsed-label">{isIssue ? 'Assignees, Labels, Project, and Milestone' : collapsedPullRequestSections}</span>;
	}

	return (
		<span className="collapsed-label">
			{sections.map((s) => (
				<span className='collapsed-section' key={s.label}>
					<span className='collapsed-section-label'>{s.label}</span>
					{isNarrowViewport ? (
						<span className="collapsed-section-count">
							{s.count}
						</span>
					) : (
						s.value
					)}
				</span>
			))}
		</span>
	);
}

function Milestone(milestone: IMilestone & { canDelete: boolean }) {
	const { removeMilestone, updatePR, pr } = useContext(PullRequestContext);
	const [isRemoving, run] = useBusyAction();
	const backgroundBadgeColor = getComputedStyle(document.documentElement).getPropertyValue(
		'--vscode-badge-foreground',
	);
	const labelColor = gitHubLabelColor(backgroundBadgeColor, pr!.isDarkTheme, false);
	const { canDelete, title } = milestone;
	return (
		<div className="labels-list">
			<div
				className="section-item label"
				style={{
					backgroundColor: labelColor.backgroundColor,
					color: labelColor.textColor,
					borderColor: `${labelColor.borderColor}`,
				}}
			>
				{title}
				{canDelete ? (
					<button
						className="icon-button"
						title={isRemoving ? 'Removing milestone...' : 'Remove milestone'}
						disabled={isRemoving}
						onClick={() => run(async () => {
							await removeMilestone();
							updatePR({ milestone: undefined });
						})}
					>
						{isRemoving ? loadingIcon : closeIcon}️
					</button>
				) : null}
			</div>
		</div>
	);
}

function Project(project: IProjectItem & { canDelete: boolean }) {
	const { removeProject, updatePR, pr } = useContext(PullRequestContext);
	const [isRemoving, run] = useBusyAction();
	const backgroundBadgeColor = getComputedStyle(document.documentElement).getPropertyValue(
		'--vscode-badge-foreground',
	);
	const labelColor = gitHubLabelColor(backgroundBadgeColor, pr!.isDarkTheme, false);
	const { canDelete } = project;
	return (
		<div className="labels-list">
			<div
				className="section-item label"
				style={{
					backgroundColor: labelColor.backgroundColor,
					color: labelColor.textColor,
					borderColor: `${labelColor.borderColor}`,
				}}
			>
				{project.project.title}
				{canDelete ? (
					<button
						className="icon-button"
						title={isRemoving ? 'Removing from project...' : 'Remove from project'}
						disabled={isRemoving}
						onClick={() => run(async () => {
							await removeProject(project);
							updatePR({ projectItems: pr!.projectItems?.filter(x => x.id !== project.id) });
						})}
					>
						{isRemoving ? loadingIcon : closeIcon}️
					</button>
				) : null}
			</div>
		</div>
	);
}

function ConvertToDraft() {
	const { convertToDraft, updatePR, pr } = useContext(PullRequestContext);
	const [isBusy, run] = useBusyAction();

	const handleConvertToDraft = () => run(async () => {
		const result = await convertToDraft();
		updatePR({ isDraft: result.isDraft });
	});

	return (
		<div className="section-placeholder" style={{ marginTop: '8px' }}>
			Still in progress?{' '}
			<a
				onClick={handleConvertToDraft}
				style={{
					pointerEvents: (isBusy || pr?.busy) ? 'none' : 'auto',
					opacity: (isBusy || pr?.busy) ? 0.5 : 1,
					cursor: 'pointer'
				}}
				aria-disabled={isBusy || pr?.busy}
			>
				{isBusy ? 'Converting to draft...' : 'Convert to draft'}
			</a>
		</div>
	);
}

function IssueItem({ issue }: { issue: IssueReference }) {
	const isOpen = issue.state === GithubItemStateEnum.Open;
	return (
		<a className="issue-item" href={issue.url} title={`#${issue.number} ${issue.title}`}>
			<span className={`section-icon ${isOpen ? 'issue-open' : 'issue-closed'}`}>
				{isOpen ? issuescon : passIcon}
			</span>
			<span className="issue-item-text">#{issue.number} {issue.title}</span>
		</a>
	);
}
