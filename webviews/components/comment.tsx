/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import React, { useCallback, useContext, useEffect, useRef, useState } from 'react';
import { ContextDropdown } from './contextDropdown';
import { CopyButton } from './copyButton';
import { chevronDownIcon, cloudUploadIcon, editIcon, loadingIcon, quoteIcon, sparkleIcon, stopCircleIcon, trashIcon } from './icon';
import { nbsp, Spaced } from './space';
import { Timestamp } from './timestamp';
import { AuthorLink, Avatar } from './user';
import { IComment } from '../../src/common/comment';
import { CommentEvent, EventType, ReviewEvent, ReviewStateValue } from '../../src/common/timelineEvent';
import { GithubItemStateEnum } from '../../src/github/interface';
import { OverviewItemPreview, PullRequest, ReviewCommentContext, ReviewType } from '../../src/github/views';
import { ariaAnnouncementForReview } from '../common/aria';
import { COMMENT_TEXTAREA_ID } from '../common/constants';
import PullRequestContext from '../common/context';
import emitter from '../common/events';
import { useBusyAction, usePendingAction, useStateProp } from '../common/hooks';

export type Props = {
	headerInEditMode?: boolean;
	isPRDescription?: boolean;
	children?: React.ReactNode;
	comment: IComment | ReviewEvent | PullRequest | CommentEvent;
	allowEmpty?: boolean;
};

const association = ({ authorAssociation }: ReviewEvent, format = (assoc: string) => `(${assoc.toLowerCase()})`) =>
	authorAssociation.toLowerCase() === 'user'
		? format('you')
		: authorAssociation && authorAssociation !== 'NONE'
			? format(authorAssociation)
			: null;

function filesFromClipboard(e: React.ClipboardEvent): File[] {
	return Array.from(e.clipboardData?.files ?? []);
}

function onPasteUploadFiles(uploader: (files: readonly File[]) => Promise<void>) {
	return (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
		const files = filesFromClipboard(e);
		if (files.length === 0) {
			return;
		}
		e.preventDefault();
		void uploader(files);
	};
}

function insertEditPlaceholders(
	form: { current: HTMLFormElement | null | undefined },
	draftComment: { current: { body: string; dirty: boolean } },
	placeholders: string,
) {
	const ta = form.current?.elements.namedItem('markdown') as HTMLTextAreaElement | null;
	if (!ta) {
		return;
	}
	const current = ta.value;
	const separator = current.length > 0 && !current.endsWith('\n') ? '\n' : '';
	ta.value = `${current}${separator}${placeholders}\n`;
	draftComment.current.body = ta.value;
	draftComment.current.dirty = true;
}

function replaceEditPlaceholder(
	form: { current: HTMLFormElement | null | undefined },
	draftComment: { current: { body: string; dirty: boolean } },
	placeholder: string,
	markdown: string,
) {
	const ta = form.current?.elements.namedItem('markdown') as HTMLTextAreaElement | null;
	if (!ta) {
		return;
	}
	ta.value = ta.value.replace(placeholder, markdown);
	draftComment.current.body = ta.value;
	draftComment.current.dirty = true;
}

const DESCRIPTION_CONTENT_ID = 'description-content';

export function CommentView(commentProps: Props) {
	const { isPRDescription, children, comment, headerInEditMode } = commentProps;
	const { bodyHTML, body } = comment;

	const id = (comment as Partial<IComment | ReviewEvent | CommentEvent>).id ?? -1;
	const canEdit: boolean = !!(comment as Partial<IComment | PullRequest | CommentEvent>).canEdit;
	const canDelete: boolean = !!(comment as Partial<IComment | CommentEvent>).canDelete;

	const pullRequestReviewId = (comment as IComment).pullRequestReviewId;
	const [bodyMd, setBodyMd] = useStateProp(body);
	const [bodyHTMLState, setBodyHtml] = useStateProp(bodyHTML);
	const { deleteComment, editComment, setDescription, setDescriptionCollapsed, updatePR, pr } = useContext(PullRequestContext);
	const currentDraft = pr?.pendingCommentDrafts && pr.pendingCommentDrafts[id];
	const [inEditMode, setEditMode] = useState(!!currentDraft);
	const [collapsed, setCollapsed] = useStateProp(!!isPRDescription && !!(comment as PullRequest).isDescriptionCollapsed);
	const [showActionBar, setShowActionBar] = useState(false);
	const [isDeleting, runDelete] = useBusyAction();
	const commentUrl = (comment as Partial<IComment | ReviewEvent | CommentEvent>).htmlUrl || (comment as PullRequest).url;

	if (inEditMode) {
		return React.cloneElement(headerInEditMode ? <CommentBox for={comment} /> : <></>, {}, [
			<EditComment
				id={id}
				key={`editComment${id}`}
				body={currentDraft || bodyMd}
				isPRDescription={isPRDescription}
				onCancel={() => {
					if (pr?.pendingCommentDrafts) {
						delete pr.pendingCommentDrafts[id];
					}
					setEditMode(false);
				}}
				onSave={async text => {
					try {
						const result = isPRDescription
							? await setDescription(text)
							: await editComment({ comment: comment as IComment, text });

						setBodyHtml(result.bodyHTML);
						setBodyMd(text);
					} finally {
						setEditMode(false);
					}
				}}
			/>,
		]);
	}

	const ariaAnnouncement = ((comment as CommentEvent | ReviewEvent).event === EventType.Commented || (comment as CommentEvent | ReviewEvent).event === EventType.Reviewed)
		? ariaAnnouncementForReview(comment as (CommentEvent | ReviewEvent)) : undefined;

	const content = <>
		<CommentBody
			comment={comment as IComment}
			bodyHTML={bodyHTMLState}
			body={bodyMd}
			canApplyPatch={!!pr?.isCurrentlyCheckedOut}
			allowEmpty={!!commentProps.allowEmpty}
			specialDisplayBodyPostfix={(comment as IComment).specialDisplayBodyPostfix}
		/>
		{children}
	</>;

	return (
		<CommentBox
			for={comment}
			onMouseEnter={() => setShowActionBar(true)}
			onMouseLeave={() => setShowActionBar(false)}
			onFocus={() => setShowActionBar(true)}
			collapsed={collapsed}
			collapseToggle={isPRDescription
				? {
					contentId: DESCRIPTION_CONTENT_ID,
					label: 'description',
					onToggle: () => {
						setCollapsed(!collapsed);
						void setDescriptionCollapsed(!collapsed);
					},
				}
				: undefined}
		>
			{ariaAnnouncement ? <div role='alert' aria-label={ariaAnnouncement} /> : null}
			{/* Kept visible while deleting, so the progress still shows once the mouse leaves for the confirmation. */}
			<div className="action-bar comment-actions" style={{ display: showActionBar || isDeleting ? 'flex' : 'none' }}>
				<button
					title="Quote reply"
					className="icon-button"
					onClick={() => emitter.emit('quoteReply', bodyMd)}
				>
					{quoteIcon}
				</button>
				{commentUrl ? (
					<CopyButton title="Copy Comment Link" copy={() => navigator.clipboard.writeText(commentUrl)} />
				) : null}
				{canEdit ? (
					<button title="Edit comment" className="icon-button" onClick={() => {
						if (collapsed) {
							// Shows the edited text once editing is done, without changing how the next description opens.
							setCollapsed(false);
							updatePR({ isDescriptionCollapsed: false });
						}
						setEditMode(true);
					}}>
						{editIcon}
					</button>
				) : null}
				{canDelete ? (
					<button
						title={isDeleting ? 'Deleting comment...' : 'Delete comment'}
						className="icon-button"
						disabled={isDeleting}
						onClick={() => runDelete(() => deleteComment({ id, pullRequestReviewId }))}
					>
						{isDeleting ? loadingIcon : trashIcon}
					</button>
				) : null}
			</div>
			{/* Kept in the DOM while collapsed, so the chevron always has a region to control. */}
			{isPRDescription ? <div id={DESCRIPTION_CONTENT_ID} hidden={collapsed}>{content}</div> : content}
		</CommentBox>
	);
}

export const CommentPreview = (preview: OverviewItemPreview | PullRequest) => (
	<CommentBox for={preview} collapsed={preview.isDescriptionCollapsed}>
		{preview.isDescriptionCollapsed
			? null
			: preview.bodyHTML === undefined && preview.body
				? <div className="comment-body" style={{ whiteSpace: 'pre-wrap' }}>{preview.body}</div>
				: <CommentBody body={preview.body} bodyHTML={preview.bodyHTML} canApplyPatch={false} allowEmpty={false} />}
	</CommentBox>
);

type CommentBoxProps = {
	for: IComment | ReviewEvent | PullRequest | CommentEvent | OverviewItemPreview;
	header?: React.ReactChild;
	onFocus?: React.FocusEventHandler;
	onMouseEnter?: React.MouseEventHandler;
	onMouseLeave?: React.MouseEventHandler;
	/** Hides everything below the header, which then has the bottom corners of the box. */
	collapsed?: boolean;
	/** Adds a chevron at the end of the header that collapses the element with `contentId`, which `label` names. */
	collapseToggle?: { contentId: string; label: string; onToggle: () => void };
	children?: React.ReactNode;
};

function isReviewEvent(comment: CommentBoxProps['for']): comment is ReviewEvent {
	return (comment as ReviewEvent).authorAssociation !== undefined;
}

function isIComment(comment: any): comment is IComment {
	return comment && typeof comment === 'object' &&
		typeof comment.body === 'string' && typeof comment.diffHunk === 'string';
}

const DESCRIPTORS: { [state in ReviewStateValue]: string } = {
	REQUESTED: 'will review',
	PENDING: 'will review',
	COMMENTED: 'reviewed',
	CHANGES_REQUESTED: 'requested changes',
	APPROVED: 'approved',
	DISMISSED: 'reviewed',
};

// Like github.com, a dismissed review is described by the state it had before it was dismissed.
const reviewDescriptor = ({ state, stateBeforeDismissal }: ReviewEvent) =>
	state === 'DISMISSED' ? `previously ${DESCRIPTORS[stateBeforeDismissal ?? state]}` : DESCRIPTORS[state];

/**
 * The anchor of a comment or review on GitHub, such as `issuecomment-1`, which is also the id of its element.
 */
export function commentAnchor(htmlUrl: string | undefined): string | undefined {
	return htmlUrl?.split('#')[1] || undefined;
}

function CommentBox({ for: comment, onFocus, onMouseEnter, onMouseLeave, collapsed, collapseToggle, children }: CommentBoxProps) {
	const asNotPullRequest = comment as Partial<IComment | ReviewEvent | CommentEvent>;
	const htmlUrl = asNotPullRequest.htmlUrl ?? (comment as PullRequest).url;
	const isDraft = (isIComment(comment) && comment.isDraft) ?? (isReviewEvent(comment) && (comment.state?.toLocaleUpperCase() === 'PENDING'));
	const isEmptyReview = isReviewEvent(comment) && comment.comments.length === 0 && !comment.body && !comment.bodyHTML;
	const author = asNotPullRequest.user ?? (comment as PullRequest).author;
	const createdAt = (comment as IComment | CommentEvent | PullRequest).createdAt ?? (comment as ReviewEvent).submittedAt;

	return (
		<div id={commentAnchor(htmlUrl)} className="comment-container comment review-comment" {...{ onFocus, onMouseEnter, onMouseLeave }}>
			<div className="review-comment-container">
				<h3 className={`review-comment-header${(isReviewEvent(comment) && comment.comments.length > 0) ? '' : ' no-details'}${isEmptyReview ? ' empty-review' : ''}${collapsed ? ' collapsed' : ''}`}>
					<Spaced>
						<Avatar for={author} />
						<AuthorLink for={author} />
						{isReviewEvent(comment) ? association(comment) : null}


						{createdAt ? (
							<>
								{(isReviewEvent(comment) && comment.state) ? reviewDescriptor(comment) : 'commented'}
								{nbsp}
								<Timestamp href={htmlUrl} date={createdAt} />
							</>
						) : (
							<em>pending</em>
						)}
						{isDraft ? (
							<>
								<span className="pending-label">Pending</span>
							</>
						) : null}
					</Spaced>
					{collapseToggle ? (
						<button
							className="icon-button comment-chevron"
							type="button"
							aria-expanded={!collapsed}
							aria-controls={collapseToggle.contentId}
							aria-label={`${collapsed ? 'Expand' : 'Collapse'} ${collapseToggle.label}`}
							title={`${collapsed ? 'Expand' : 'Collapse'} ${collapseToggle.label}`}
							onClick={collapseToggle.onToggle}
						>
							{chevronDownIcon}
						</button>
					) : null}
				</h3>
				{children}
			</div>
		</div>
	);
}

type FormInputSet = {
	[name: string]: HTMLInputElement | HTMLTextAreaElement;
};

type EditCommentProps = {
	id: number;
	body: string;
	isPRDescription?: boolean;
	onCancel: () => void;
	onSave: (body: string) => Promise<any>;
};

function EditComment({ id, body, isPRDescription, onCancel, onSave }: EditCommentProps) {
	const { updateDraft, pr, generateDescription, cancelGenerateDescription, uploadFiles, uploadPastedFiles } = useContext(PullRequestContext);
	const draftComment = useRef<{ body: string; dirty: boolean }>({ body, dirty: false });
	const form = useRef<HTMLFormElement>();
	const [isGenerating, setIsGenerating] = useState(false);
	const [isSaving, runSave] = useBusyAction();

	useEffect(() => {
		const interval = setInterval(() => {
			if (draftComment.current.dirty) {
				updateDraft(id, draftComment.current.body);
				draftComment.current.dirty = false;
			}
		}, 500);
		return () => clearInterval(interval);
	}, [draftComment]);

	const submit = useCallback(() => {
		const { markdown }: FormInputSet = form.current!;
		return runSave(() => onSave(markdown.value));
	}, [form, onSave, runSave]);

	const onSubmit = useCallback(
		event => {
			event.preventDefault();
			submit();
		},
		[submit],
	);

	const onKeyDown = useCallback(
		e => {
			if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
				e.preventDefault();
				if (!isSaving) {
					submit();
				}
			}
		},
		[submit, isSaving],
	);

	const onInput = useCallback(
		e => {
			draftComment.current.body = e.target.value;
			draftComment.current.dirty = true;
		},
		[draftComment],
	);

	const handleGenerateDescription = useCallback(async () => {
		if (!generateDescription) {
			return;
		}
		setIsGenerating(true);
		try {
			const generated = await generateDescription();
			if (generated?.description && form.current) {
				const textarea = form.current.markdown as HTMLTextAreaElement;
				textarea.value = generated.description;
				draftComment.current.body = generated.description;
				draftComment.current.dirty = true;
			}
		} finally {
			setIsGenerating(false);
		}
	}, [generateDescription]);

	const handleCancelGenerate = useCallback(() => {
		if (cancelGenerateDescription) {
			cancelGenerateDescription();
		}
		setIsGenerating(false);
	}, [cancelGenerateDescription]);

	const handleUpload = useCallback(() => {
		const textarea = form.current?.markdown as HTMLTextAreaElement | undefined;
		if (!textarea) {
			return;
		}
		uploadFiles(
			placeholders => insertEditPlaceholders(form, draftComment, placeholders),
			(placeholder, markdown) => replaceEditPlaceholder(form, draftComment, placeholder, markdown),
		);
	}, [uploadFiles, form, draftComment]);

	const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
		const files = filesFromClipboard(e);
		if (files.length === 0) {
			return;
		}
		e.preventDefault();
		void uploadPastedFiles(
			files,
			placeholders => insertEditPlaceholders(form, draftComment, placeholders),
			(placeholder, markdown) => replaceEditPlaceholder(form, draftComment, placeholder, markdown),
		);
	}, [uploadPastedFiles, form, draftComment]);

	return (
		<form ref={form as React.MutableRefObject<HTMLFormElement>} onSubmit={onSubmit}>
			<div className="textarea-wrapper">
				<textarea name="markdown" defaultValue={body} onKeyDown={onKeyDown} onInput={onInput} onPaste={handlePaste} disabled={isGenerating} />
				{isPRDescription ? (
					isGenerating ? (
						<button
							type="button"
							title="Cancel"
							className="title-action icon-button"
							onClick={handleCancelGenerate}
						>
							{stopCircleIcon}
						</button>
					) : (
						<button
							type="button"
							title={pr?.generateDescriptionTitle || 'Generate description'}
							className="title-action icon-button"
							onClick={handleGenerateDescription}
						>
							{sparkleIcon}
						</button>
					)
				) : null}
				<button
					type="button"
					title="Upload files"
					className="comment-upload-button icon-button"
					onClick={handleUpload}
					disabled={isGenerating}
				>
					{cloudUploadIcon}
				</button>
			</div>
			<div className="form-actions">
				<button type="button" className="secondary" disabled={isSaving} onClick={onCancel}>
					Cancel
				</button>
				<button type="submit" name="submitButton" disabled={isSaving}>{isSaving ? 'Saving...' : 'Save'}</button>
			</div>
		</form>
	);
}

export interface Embodied {
	comment?: IComment;
	bodyHTML?: string;
	body?: string;
	canApplyPatch: boolean;
	allowEmpty: boolean;
	specialDisplayBodyPostfix?: string;
}

export const CommentBody = ({ comment, bodyHTML, body, canApplyPatch, allowEmpty, specialDisplayBodyPostfix }: Embodied) => {
	if (!body && !bodyHTML) {
		if (allowEmpty) {
			return null;
		}
		return (
			<div className="comment-body">
				<em>No description provided.</em>
			</div>
		);
	}

	const { applyPatch } = useContext(PullRequestContext);
	const renderedBody = <div className="markdown-body" dangerouslySetInnerHTML={{ __html: bodyHTML ?? '' }} />;

	const containsSuggestion = ((body || bodyHTML)?.indexOf('```diff') ?? -1) > -1;
	const applyPatchButton =
		containsSuggestion && canApplyPatch && comment ? <ApplyPatchButton applyPatch={() => applyPatch(comment)} /> : <></>;

	return (
		<div className="comment-body">
			{renderedBody}
			{applyPatchButton}
			{specialDisplayBodyPostfix ? <br /> : null}
			{specialDisplayBodyPostfix ? <em>{specialDisplayBodyPostfix}</em> : null}
			<CommentReactions reactions={comment?.reactions} />
		</div>
	);
};

const ApplyPatchButton = ({ applyPatch }: { applyPatch: () => Promise<void> }) => {
	const [isBusy, run] = useBusyAction();
	return <button onClick={() => run(applyPatch)} disabled={isBusy}>{isBusy ? 'Applying Patch...' : 'Apply Patch'}</button>;
};

type CommentReactionsProps = {
	reactions?: { label: string; count: number; reactors: readonly string[] }[];
};

const CommentReactions = ({ reactions }: CommentReactionsProps) => {
	if (!Array.isArray(reactions) || reactions.length === 0) return null;
	const filtered = reactions.filter(r => r.count > 0);
	if (filtered.length === 0) return null;
	return (
		<div className="comment-reactions" style={{ marginTop: 6 }}>
			{filtered.map((reaction, idx) => {
				const maxReactors = 10;
				const reactors = reaction.reactors || [];
				const displayReactors = reactors.slice(0, maxReactors);
				const moreCount = reactors.length > maxReactors ? reactors.length - maxReactors : 0;
				let title: string = '';
				if (displayReactors.length > 0) {
					if (moreCount > 0) {
						title = `${joinWithAnd(displayReactors)} and ${moreCount} more reacted with ${reaction.label}`;
					} else {
						title = `${joinWithAnd(displayReactors)} reacted with ${reaction.label}`;
					}
				}
				return (
					<div
						key={reaction.label + idx}
						title={title}
					>
						<span className="reaction-label">{reaction.label}</span>{nbsp}{reaction.count > 1 ? <span className="reaction-count">{reaction.count}</span> : null}
					</div>
				);
			})}
		</div>
	);
};

export function AddComment({
	pendingCommentText,
	isCopilotOnMyBehalf,
	state,
	hasWritePermission,
	isIssue,
	isAuthor,
	continueOnGitHub,
	currentUserReviewState,
	lastReviewType,
	busy,
	hasReviewDraft,
	owner,
	repo,
	number,
	attestationCommitsEnabled,
	isCurrentlyCheckedOut,
	pendingAttestation,
	pendingReviewType,
}: PullRequest) {
	const { updatePR, submitReview, close, openOnGitHub, uploadFilesIntoPendingComment, uploadPastedFilesIntoPendingComment } = useContext(PullRequestContext);
	const [pending, run] = usePendingAction<ReviewType | 'close'>();
	const isBusy = !!pending;
	const addAttestation = !!pendingAttestation;
	const form = useRef<HTMLFormElement>();
	const textareaRef = useRef<HTMLTextAreaElement>();

	emitter.addListener('quoteReply', (message: string) => {
		const quoted = message.replace(/\n/g, '\n> ');
		updatePR({ pendingCommentText: `> ${quoted} \n\n` });
		textareaRef.current?.scrollIntoView();
		textareaRef.current?.focus();
	});

	const closeButton: React.MouseEventHandler<HTMLButtonElement> = e => {
		e.preventDefault();
		const { value } = textareaRef.current!;
		return run('close', () => close(value));
	};

	let currentSelection: ReviewType = lastReviewType ?? (currentUserReviewState === 'APPROVED' ? ReviewType.Approve : (currentUserReviewState === 'CHANGES_REQUESTED' ? ReviewType.RequestChanges : ReviewType.Comment));

	async function submitAction(action: ReviewType): Promise<void> {
		const { value } = textareaRef.current!;
		if (continueOnGitHub && action !== ReviewType.Comment) {
			await openOnGitHub();
			return;
		}
		// The attestation checkbox of the comment form is only for approvals.
		await run(action, () => submitReview(action, value, action === ReviewType.Approve && addAttestation));
	}

	const onKeyDown = e => {
		if ((e.metaKey || e.ctrlKey) && e.key === 'Enter' && !isBusy && !busy) {
			submitAction(currentSelection);
		}
	};

	async function defaultSubmitAction(): Promise<void> {
		await submitAction(currentSelection);
	}

	const availableActions: { [key in ReviewType]?: string } = isAuthor
		? { [ReviewType.Comment]: 'Comment' }
		: continueOnGitHub
			? {
				[ReviewType.Comment]: 'Comment',
				[ReviewType.Approve]: 'Approve on github.com',
				[ReviewType.RequestChanges]: 'Request changes on github.com',
			}
			: commentMethods(isIssue);
	const submitting = pending !== 'close' ? pending ?? pendingReviewType : undefined;

	// Disable buttons when summary comment is empty AND there are no review comments
	// Note: Approve button is allowed even with empty content and no pending review
	const shouldDisableNonApproveButtons = !pendingCommentText?.trim() && !hasReviewDraft;
	const shouldDisableApproveButton = false; // Approve is always allowed (when not busy)

	const showAttestationCheckbox = !!attestationCommitsEnabled && !!isCurrentlyCheckedOut && !!availableActions.approve && availableActions.approve === COMMENT_METHODS.approve;

	return (
		<form id="comment-form" ref={form as React.MutableRefObject<HTMLFormElement>} className="comment-form main-comment-form" >
			<div className="textarea-wrapper">
				<textarea
					id={COMMENT_TEXTAREA_ID}
					name="body"
					ref={textareaRef as React.MutableRefObject<HTMLTextAreaElement>}
					onInput={({ target }) => updatePR({ pendingCommentText: (target as HTMLTextAreaElement).value })}
					onKeyDown={onKeyDown}
					onPaste={onPasteUploadFiles(uploadPastedFilesIntoPendingComment)}
					value={pendingCommentText}
					placeholder="Leave a comment"
					onClick={() => {
						if (!pendingCommentText && isCopilotOnMyBehalf && !textareaRef.current?.textContent) {
							textareaRef.current!.textContent = '@copilot ';
							textareaRef.current!.setSelectionRange(9, 9);
						}
					}}
				/>
				<button
					type="button"
					title="Upload files"
					className="comment-upload-button icon-button"
					onClick={() => uploadFilesIntoPendingComment()}
					disabled={isBusy || busy}
				>
					{cloudUploadIcon}
				</button>
			</div>
			<div className="form-actions">
				{(hasWritePermission || isAuthor) ? (
					<button
						id="close"
						className="secondary"
						disabled={isBusy || state !== GithubItemStateEnum.Open}
						onClick={closeButton}
						data-command="close"
					>
						{pending === 'close' ? 'Closing...' : isIssue ? 'Close Issue' : 'Close Pull Request'}
					</button>
				) : null}


				<div className="comment-actions-right">
					{showAttestationCheckbox ? (
						<div className="attestation-checkbox-wrapper checkbox-wrapper" title="Add a signed attestation commit to the head of the pull request branch when approving.">
							<input
								id="attestation-checkbox"
								type="checkbox"
								name="add-attestation"
								checked={addAttestation}
								disabled={isBusy || busy}
								onChange={(e) => updatePR({ pendingAttestation: e.currentTarget.checked })}
							/>
							<label htmlFor="attestation-checkbox" className="attestation-checkbox-label">Add attestation</label>
						</div>
					) : null}

					<ContextDropdown
						optionsContext={() => makeCommentMenuContext(owner, repo, number, availableActions, pendingCommentText, shouldDisableNonApproveButtons, addAttestation)}
						defaultAction={defaultSubmitAction}
						defaultOptionLabel={() => reviewButtonLabel(currentSelection, availableActions, submitting)}
						defaultOptionValue={() => currentSelection}
						allOptions={() => reviewOptions(availableActions, submitting, submitAction, shouldDisableNonApproveButtons, shouldDisableApproveButton)}
						optionsTitle='Submit pull request review'
						disabled={isBusy || busy}
						hasSingleAction={Object.keys(availableActions).length === 1}
						spreadable={true}
						primaryOptionValue={ReviewType.Comment}
					/>
				</div>
			</div>
		</form>
	);
}

const REVIEW_PROGRESS: Record<ReviewType, string> = {
	[ReviewType.Comment]: 'Commenting...',
	[ReviewType.Approve]: 'Approving...',
	[ReviewType.RequestChanges]: 'Requesting Changes...',
};

/** The label of the submit button, which says what is being submitted while it is. */
function reviewButtonLabel(selection: ReviewType, availableActions: { [key in ReviewType]?: string }, submitting: ReviewType | undefined): React.ReactNode {
	return submitting ? <>
		<span className='loading-button'>{loadingIcon}</span>
		{REVIEW_PROGRESS[submitting]}
	</> : availableActions[selection]!;
}

function reviewOptions(
	availableActions: { [key in ReviewType]?: string },
	submitting: ReviewType | undefined,
	submitAction: (action: ReviewType) => Promise<void>,
	shouldDisableNonApproveButtons: boolean,
	shouldDisableApproveButton: boolean,
): { label: string; value: string; optionDisabled: boolean; action: () => void }[] {
	const label = (action: ReviewType) => action === submitting ? REVIEW_PROGRESS[action] : availableActions[action]!;
	const actions: { label: string; value: string; optionDisabled: boolean; action: () => void }[] = [];
	if (availableActions.comment) {
		actions.push({ label: label(ReviewType.Comment), value: ReviewType.Comment, action: () => submitAction(ReviewType.Comment), optionDisabled: shouldDisableNonApproveButtons });
	}
	if (availableActions.approve) {
		actions.push({ label: label(ReviewType.Approve), value: ReviewType.Approve, action: () => submitAction(ReviewType.Approve), optionDisabled: shouldDisableApproveButton });
	}
	if (availableActions.requestChanges) {
		actions.push({ label: label(ReviewType.RequestChanges), value: ReviewType.RequestChanges, action: () => submitAction(ReviewType.RequestChanges), optionDisabled: shouldDisableNonApproveButtons });
	}
	return actions;
}

function commentMethods(isIssue: boolean) {
	return isIssue ? ISSUE_COMMENT_METHODS : COMMENT_METHODS;
}

const ISSUE_COMMENT_METHODS = {
	comment: 'Comment',
};

const COMMENT_METHODS = {
	...ISSUE_COMMENT_METHODS,
	approve: 'Approve',
	requestChanges: 'Request Changes',
};

const makeCommentMenuContext = (owner: string, repo: string, number: number, availableActions: { comment?: string, approve?: string, requestChanges?: string }, pendingCommentText: string | undefined, shouldDisableNonApproveButtons: boolean, addAttestation: boolean) => {
	const createMenuContexts: ReviewCommentContext = {
		'preventDefaultContextMenuItems': true,
		'github:reviewCommentMenu': true,
		owner,
		repo,
		number,
		body: pendingCommentText ?? '',
		addAttestation,
	};
	if (availableActions.approve) {
		if (availableActions.approve === COMMENT_METHODS.approve) {
			createMenuContexts['github:reviewCommentApprove'] = true;
		} else {
			createMenuContexts['github:reviewCommentApproveOnDotCom'] = true;
		}
	}
	if (availableActions.comment) {
		createMenuContexts['github:reviewCommentComment'] = true;
		if (!shouldDisableNonApproveButtons) {
			createMenuContexts['github:reviewCommentCommentEnabled'] = true;
		}
	}
	if (availableActions.requestChanges) {
		if (availableActions.requestChanges === COMMENT_METHODS.requestChanges) {
			createMenuContexts['github:reviewCommentRequestChanges'] = true;
			if (!shouldDisableNonApproveButtons) {
				createMenuContexts['github:reviewRequestChangesEnabled'] = true;
			}
		} else {
			createMenuContexts['github:reviewCommentRequestChangesOnDotCom'] = true;
		}
	}
	createMenuContexts['body'] = pendingCommentText ?? '';
	const stringified = JSON.stringify(createMenuContexts);
	return stringified;
};

export const AddCommentSimple = (pr: PullRequest) => {
	const { updatePR, submitReview, openOnGitHub, uploadFilesIntoPendingComment, uploadPastedFilesIntoPendingComment } = useContext(PullRequestContext);
	const [pending, run] = usePendingAction<ReviewType>();
	const isBusy = !!pending;
	const addAttestation = !!pr.pendingAttestation;
	const textareaRef = useRef<HTMLTextAreaElement>();
	let currentSelection: ReviewType = pr.lastReviewType ?? (pr.currentUserReviewState === 'APPROVED' ? ReviewType.Approve : (pr.currentUserReviewState === 'CHANGES_REQUESTED' ? ReviewType.RequestChanges : ReviewType.Comment));

	async function submitAction(action: ReviewType): Promise<void> {
		const { value } = textareaRef.current!;
		if (pr.continueOnGitHub && action !== ReviewType.Comment) {
			await openOnGitHub();
			return;
		}
		// The attestation checkbox of the comment form is only for approvals.
		await run(action, () => submitReview(action, value, action === ReviewType.Approve && addAttestation));
	}

	async function defaultSubmitAction(): Promise<void> {
		await submitAction(currentSelection);
	}

	const onChangeTextarea = (e: React.ChangeEvent<HTMLTextAreaElement>): void => {
		updatePR({ pendingCommentText: e.target.value });
	};

	const onKeyDown = e => {
		if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
			e.preventDefault();
			defaultSubmitAction();
		}
	};

	const availableActions: { comment?: string, approve?: string, requestChanges?: string } = pr.isAuthor
		? { comment: 'Comment' }
		: pr.continueOnGitHub
			? {
				comment: 'Comment',
				approve: 'Approve on github.com',
				requestChanges: 'Request changes on github.com',
			}
			: commentMethods(pr.isIssue);
	const submitting = pending ?? pr.pendingReviewType;

	// Disable buttons when summary comment is empty AND there are no review comments
	// Note: Approve button is allowed even with empty content and no pending review
	const shouldDisableNonApproveButtons = !pr.pendingCommentText?.trim() && !pr.hasReviewDraft;
	const shouldDisableApproveButton = false; // Approve is always allowed (when not busy)

	const showAttestationCheckbox = !!pr.attestationCommitsEnabled && !!pr.isCurrentlyCheckedOut && !!availableActions.approve && availableActions.approve === COMMENT_METHODS.approve;

	return (
		<span className="comment-form">
			<div className="textarea-wrapper">
				<textarea
					id={COMMENT_TEXTAREA_ID}
					name="body"
					placeholder="Leave a comment"
					ref={textareaRef as React.MutableRefObject<HTMLTextAreaElement>}
					value={pr.pendingCommentText ?? ''}
					onChange={onChangeTextarea}
					onKeyDown={onKeyDown}
					onPaste={onPasteUploadFiles(uploadPastedFilesIntoPendingComment)}
					disabled={isBusy || pr.busy}
				/>
				<button
					type="button"
					title="Upload files"
					className="comment-upload-button icon-button"
					onClick={() => uploadFilesIntoPendingComment()}
					disabled={isBusy || pr.busy}
				>
					{cloudUploadIcon}
				</button>
			</div>
			{showAttestationCheckbox ? (
				<div className="attestation-checkbox-wrapper checkbox-wrapper attestation-checkbox-row" title="Add a signed attestation commit to the head of the pull request branch when approving.">
					<input
						id="attestation-checkbox-simple"
						type="checkbox"
						name="add-attestation"
						checked={addAttestation}
						disabled={isBusy || pr.busy}
						onChange={(e) => updatePR({ pendingAttestation: e.currentTarget.checked })}
					/>
					<label htmlFor="attestation-checkbox-simple" className="attestation-checkbox-label">Add attestation</label>
				</div>
			) : null}
			<div className='comment-button'>
				<ContextDropdown
					optionsContext={() => makeCommentMenuContext(pr.owner, pr.repo, pr.number, availableActions, pr.pendingCommentText, shouldDisableNonApproveButtons, addAttestation)}
					defaultAction={defaultSubmitAction}
					defaultOptionLabel={() => reviewButtonLabel(currentSelection, availableActions, submitting)}
					defaultOptionValue={() => currentSelection}
					allOptions={() => reviewOptions(availableActions, submitting, submitAction, shouldDisableNonApproveButtons, shouldDisableApproveButton)}
					optionsTitle='Submit pull request review'
					disabled={isBusy || pr.busy}
					hasSingleAction={Object.keys(availableActions).length === 1}
					spreadable={true}
					primaryOptionValue={ReviewType.Comment}
				/>
			</div>
		</span>
	);
};

function joinWithAnd(arr: string[]): string {
	if (arr.length === 0) return '';
	if (arr.length === 1) return arr[0];
	if (arr.length === 2) return `${arr[0]} and ${arr[1]}`;
	return `${arr.slice(0, -1).join(', ')} and ${arr[arr.length - 1]}`;
}
