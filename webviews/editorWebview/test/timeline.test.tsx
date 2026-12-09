/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { default as assert } from 'assert';
import { readFileSync } from 'fs';
import * as path from 'path';
import * as React from 'react';
import { cleanup, render } from 'react-testing-library';
import { createSandbox, SinonSandbox } from 'sinon';

import { AccountBuilder } from './builder/account';
import { PullRequestBuilder } from './builder/pullRequest';
import { AssignEvent, EventType, ReviewEvent, TimelineEvent } from '../../../src/common/timelineEvent';
import { ITeam } from '../../../src/github/interface';
import { PRContext, default as PullRequestContext } from '../../common/context';
import { Timeline } from '../../components/timeline';

const alice = new AccountBuilder().login('alice').id('alice-id').url('https://github.com/alice').build();
const bob = new AccountBuilder().login('bob').id('bob-id').url('https://github.com/bob').build();
const carol = new AccountBuilder().login('carol').id('carol-id').url('https://github.com/carol').build();
const team: ITeam = {
	id: 'team-id',
	name: 'Reviewers',
	slug: 'reviewers',
	org: 'octo',
	url: 'https://github.com/orgs/octo/teams/reviewers',
};

const start = '2026-01-01T10:00:00Z';
const oneMinuteLater = '2026-01-01T10:01:00Z';
const anHourLater = '2026-01-01T11:00:00Z';

function label(name: string) {
	return { name, color: 'd73a4a', displayName: name };
}

function renderTimeline(events: TimelineEvent[]) {
	const pr = new PullRequestBuilder().build();
	pr.events = events;
	const context = new PRContext(pr);
	return render(
		<PullRequestContext.Provider value={context}>
			<div id="main"><Timeline events={events} isIssue={false} /></div>
		</PullRequestContext.Provider>
	);
}

function messages(container: HTMLElement): string[] {
	return Array.from(container.querySelectorAll('.commit-message .message')).map(element => element.textContent!.replace(/\s+/g, ' ').trim());
}

function details(container: HTMLElement): string[] {
	return Array.from(container.querySelectorAll('.timeline-event-detail')).map(element => element.textContent!);
}

describe('Timeline', function () {
	let sinon: SinonSandbox;

	beforeEach(function () {
		sinon = createSandbox();
	});

	afterEach(function () {
		cleanup();
		sinon.restore();
	});

	it('combines consecutive label changes by the same actor', function () {
		const view = renderTimeline([
			{ id: '1', event: EventType.Labeled, actor: alice, createdAt: start, label: label('bug') },
			{ id: '2', event: EventType.Labeled, actor: alice, createdAt: oneMinuteLater, label: label('feature') },
			{ id: '3', event: EventType.Unlabeled, actor: alice, createdAt: oneMinuteLater, label: label('question') },
			{ id: '4', event: EventType.Labeled, actor: bob, createdAt: oneMinuteLater, label: label('docs') },
		]);

		assert.deepStrictEqual(messages(view.container), [
			'added bug feature and removed question labels',
			'added the docs label',
		]);
		assert.strictEqual(view.container.querySelectorAll('.timeline-label').length, 4);
	});

	it('does not combine label changes that are far apart', function () {
		const view = renderTimeline([
			{ id: '1', event: EventType.Labeled, actor: alice, createdAt: start, label: label('bug') },
			{ id: '2', event: EventType.Unlabeled, actor: alice, createdAt: anHourLater, label: label('bug') },
		]);

		assert.deepStrictEqual(messages(view.container), [
			'added the bug label',
			'removed the bug label',
		]);
	});

	it('combines review request changes and shows teams', function () {
		const view = renderTimeline([
			{ id: '1', event: EventType.ReviewRequested, actor: alice, createdAt: start, reviewer: bob },
			{ id: '2', event: EventType.ReviewRequested, actor: alice, createdAt: start, reviewer: team },
			{ id: '3', event: EventType.ReviewRequestRemoved, actor: alice, createdAt: oneMinuteLater, reviewer: carol },
			{ id: '4', event: EventType.ReviewRequested, actor: alice, createdAt: anHourLater, reviewer: alice },
		]);

		assert.deepStrictEqual(messages(view.container), [
			'requested reviews from bob and Reviewers and removed the request for review from carol',
			'self-requested a review',
		]);
	});

	it('lists three or more reviewers without React key warnings', function () {
		const consoleError = sinon.spy(console, 'error');

		const view = renderTimeline([
			{ id: '1', event: EventType.ReviewRequested, actor: alice, createdAt: start, reviewer: bob },
			{ id: '2', event: EventType.ReviewRequested, actor: alice, createdAt: start, reviewer: carol },
			{ id: '3', event: EventType.ReviewRequested, actor: alice, createdAt: start, reviewer: team },
		]);

		assert.deepStrictEqual(messages(view.container), ['requested reviews from bob, carol, and Reviewers']);
		sinon.assert.notCalled(consoleError);
	});

	it('still combines assignment changes without mutating the events', function () {
		const firstAssignment: AssignEvent = { id: 1, event: EventType.Assigned, actor: alice, createdAt: start, assignees: [bob] };
		const view = renderTimeline([
			firstAssignment,
			{ id: 2, event: EventType.Assigned, actor: alice, createdAt: oneMinuteLater, assignees: [carol] },
		]);

		assert.deepStrictEqual(messages(view.container), ['assigned bob and carol']);
		assert.deepStrictEqual(firstAssignment.assignees.map(assignee => assignee.login), ['bob']);
	});

	it('renders title, milestone, draft, and branch events', function () {
		const view = renderTimeline([
			{ id: '1', event: EventType.RenamedTitle, actor: alice, createdAt: start, previousTitle: 'Old title', currentTitle: 'New title' },
			{ id: '2', event: EventType.Milestoned, actor: alice, createdAt: start, milestoneTitle: 'October 2026' },
			{ id: '3', event: EventType.Demilestoned, actor: alice, createdAt: start, milestoneTitle: 'September 2026' },
			{ id: '4', event: EventType.ConvertToDraft, actor: alice, createdAt: start },
			{ id: '5', event: EventType.ReadyForReview, actor: alice, createdAt: start },
			{
				id: '6',
				event: EventType.HeadRefForcePushed,
				actor: alice,
				createdAt: start,
				headRef: 'my-branch',
				beforeCommit: { sha: '1234567890', url: 'https://github.com/octo/repo/commit/1234567890' },
				afterCommit: { sha: 'abcdef0123', url: 'https://github.com/octo/repo/commit/abcdef0123' },
			},
			{ id: '7', event: EventType.HeadRefForcePushed, actor: alice, createdAt: start, headRef: 'my-branch' },
			{ id: '8', event: EventType.HeadRefRestored, actor: alice, createdAt: start, headRef: 'my-branch' },
		]);

		assert.deepStrictEqual(messages(view.container), [
			'changed the title Old title New title',
			'added this to the October 2026 milestone',
			'removed this from the September 2026 milestone',
			'marked this pull request as draft',
			'marked this pull request as ready for review',
			'force-pushed the my-branch branch from 1234567 to abcdef0',
			'force-pushed the my-branch branch',
			'restored the my-branch branch',
		]);
		assert.strictEqual(view.container.querySelector('.previous-title')!.textContent, 'Old title');
		assert.strictEqual(view.container.querySelector('.current-title')!.textContent, 'New title');
		const commitLinks = Array.from(view.container.querySelectorAll('.message a.sha')).map(link => link.getAttribute('href'));
		assert.deepStrictEqual(commitLinks, [
			'https://github.com/octo/repo/commit/1234567890',
			'https://github.com/octo/repo/commit/abcdef0123',
		]);
	});

	it('styles the headers of comments in a review like other comment headers', function () {
		const styles = ['common/common.css', 'editorWebview/index.css'].map(file => {
			const style = document.createElement('style');
			style.textContent = readFileSync(path.resolve('webviews', file), 'utf8');
			return document.head.appendChild(style);
		});
		try {
			const view = renderTimeline([{
				id: 1, event: EventType.Reviewed, submittedAt: start, body: '', htmlUrl: '', user: bob, authorAssociation: 'MEMBER', state: 'COMMENTED',
				comments: [{
					id: 2, pullRequestReviewId: 1, path: 'file.ts', position: 1, diffHunk: '', body: '### Heading', bodyHTML: '<h3>Heading</h3>',
					url: '', htmlUrl: '', graphNodeId: 'comment', createdAt: start, user: carol,
				}],
			}]);

			const [reviewHeader, commentHeader] = Array.from(view.container.querySelectorAll('.review-comment-header'), header => {
				const { fontSize, fontWeight, lineHeight, marginTop, marginBottom } = window.getComputedStyle(header);
				return { fontSize, fontWeight, lineHeight, marginTop, marginBottom };
			});
			assert(commentHeader);
			assert.deepStrictEqual(commentHeader, reviewHeader);
			const { fontSize, marginTop, marginBottom } = window.getComputedStyle(view.container.querySelector('.markdown-body h3')!);
			assert.deepStrictEqual({ fontSize, marginTop, marginBottom }, { fontSize: '1.25em', marginTop: '0px', marginBottom: '0px' });
		} finally {
			styles.forEach(style => style.remove());
		}
	});

	it('renders review dismissal, auto-merge, and merge queue events with their reasons', function () {
		const view = renderTimeline([
			{ id: '1', event: EventType.ReviewDismissed, actor: alice, createdAt: start, reviewAuthor: bob, dismissalMessage: 'Outdated feedback' },
			{ id: '2', event: EventType.ReviewDismissed, actor: alice, createdAt: start },
			{ id: '3', event: EventType.AutoMergeEnabled, actor: alice, createdAt: start, mergeMethod: 'squash' },
			{ id: '4', event: EventType.AutoMergeEnabled, actor: alice, createdAt: start },
			{ id: '5', event: EventType.AutoMergeDisabled, actor: alice, createdAt: start, reason: 'Pull request was converted to draft' },
			{ id: '6', event: EventType.AddedToMergeQueue, actor: alice, createdAt: start },
			{ id: '7', event: EventType.RemovedFromMergeQueue, actor: alice, createdAt: start, reason: 'Checks failed' },
		]);

		assert.deepStrictEqual(messages(view.container), [
			'dismissed bob\'s review',
			'dismissed a review',
			'enabled auto-merge (squash)',
			'enabled auto-merge',
			'disabled auto-merge',
			'added this pull request to the merge queue',
			'removed this pull request from the merge queue',
		]);
		assert.deepStrictEqual(details(view.container), [
			'Outdated feedback',
			'Pull request was converted to draft',
			'Checks failed',
		]);
	});

	it('describes dismissed reviews by their state before the dismissal', function () {
		const dismissedReview = (id: number, stateBeforeDismissal?: ReviewEvent['stateBeforeDismissal']): ReviewEvent => ({
			id, event: EventType.Reviewed, comments: [], submittedAt: start, body: '', htmlUrl: '', user: bob, authorAssociation: 'MEMBER',
			state: 'DISMISSED', stateBeforeDismissal,
		});
		const view = renderTimeline([dismissedReview(1, 'APPROVED'), dismissedReview(2, 'CHANGES_REQUESTED'), dismissedReview(3), dismissedReview(4, 'COMMENTED')]);

		const headers = Array.from(view.container.querySelectorAll('.review-comment-header'), header => header.textContent!.replace(/\s+/g, ' '));
		assert.strictEqual(headers.length, 4);
		assert(headers[0].includes('bob (member) previously approved'), headers[0]);
		assert(headers[1].includes('bob (member) previously requested changes'), headers[1]);
		assert(headers[2].includes('bob (member) previously reviewed'), headers[2]);
		assert(headers[3].includes('bob (member) previously reviewed'), headers[3]);
	});

	describe('review group corners', function () {
		let stylesheet: HTMLStyleElement;
		let stylesheetText: string;
		let dateSandbox: SinonSandbox;
		const review: ReviewEvent = {
			id: 1, event: EventType.Reviewed, comments: [], submittedAt: start, body: '', htmlUrl: '',
			user: alice, authorAssociation: 'MEMBER', state: 'APPROVED',
		};

		before(function () {
			stylesheetText = readFileSync(path.resolve('webviews', 'editorWebview', 'index.css'), 'utf8');
		});

		beforeEach(function () {
			// Only `Date` is faked: live announcements are limited to reviews submitted in the last minute.
			dateSandbox = createSandbox();
			dateSandbox.useFakeTimers({ now: new Date(anHourLater), toFake: ['Date'] });
			stylesheet = document.createElement('style');
			stylesheet.textContent = stylesheetText;
			document.head.appendChild(stylesheet);
		});

		afterEach(function () {
			stylesheet.remove();
			dateSandbox.restore();
		});

		// Review threads render their comments as nested `.review-comment` elements; keep only the review cards.
		function reviewCards(container: Element): Element[] {
			return Array.from(container.querySelectorAll('#main .review-comment')).filter(card => !card.parentElement?.closest('.review-comment'));
		}

		// jsdom neither expands the `border-radius` shorthand into per-corner longhands nor resolves `inherit`.
		function computedRadius(element: Element, corner: 'borderBottomLeftRadius' | 'borderBottomRightRadius'): string {
			const style = window.getComputedStyle(element);
			const radius = style[corner] || style.borderRadius;
			return radius === 'inherit' && element.parentElement ? computedRadius(element.parentElement, corner) : radius;
		}

		function bottomRadii(element: Element) {
			return [computedRadius(element, 'borderBottomLeftRadius'), computedRadius(element, 'borderBottomRightRadius')];
		}

		function isRounded(radius: string) {
			// A corner radius may be one or two lengths (horizontal and vertical, optionally slash-separated); all must be non-zero.
			const lengths = radius.split(/[\s/]+/).filter(Boolean).map(parseFloat);
			return lengths.length > 0 && lengths.every(length => length > 0);
		}

		function assertBottomCornersMatch(element: Element, container: Element) {
			const outer = bottomRadii(container);
			assert(outer.every(isRounded), `container should have rounded bottom corners, got ${outer}`);
			assert.deepStrictEqual(bottomRadii(element), outer);
		}

		it('rounds empty review headers, including when a live announcement is present', function () {
			const view = renderTimeline([
				{ ...review, submittedAt: start },
				{ ...review, id: 2, submittedAt: anHourLater },
				{ ...review, id: 3, submittedAt: oneMinuteLater, bodyHTML: '<p>Looks good</p>' },
				// `CommentBody` still renders a body box for whitespace-only content.
				{ ...review, id: 4, submittedAt: oneMinuteLater, body: '   ' },
			]);
			const cards = reviewCards(view.container);
			assert.strictEqual(cards.length, 4);
			const emptyCards = cards.filter(card => !card.querySelector('.comment-body'));
			const cardsWithBody = cards.filter(card => card.querySelector('.comment-body'));
			assert.strictEqual(emptyCards.length, 2);
			assert.strictEqual(cardsWithBody.length, 2);
			assert.strictEqual(emptyCards.filter(card => card.querySelector('[role="alert"]')).length, 1);

			const themes = ['vscode-light', 'vscode-dark', 'vscode-high-contrast'];
			const originalBodyClassName = document.body.className;
			for (const theme of themes) {
				document.body.classList.remove(...themes);
				document.body.classList.add(theme);
				try {
					for (const card of emptyCards) {
						assertBottomCornersMatch(card.querySelector('.review-comment-header')!, card);
					}
					for (const card of cardsWithBody) {
						const header = window.getComputedStyle(card.querySelector('.review-comment-header')!);
						assert.strictEqual(header.borderBottomLeftRadius, '0px');
						assert.strictEqual(header.borderBottomRightRadius, '0px');
					}
				} finally {
					document.body.className = originalBodyClassName;
				}
			}
		});

		it('rounds pending review forms and collapsed threads without rounding expanded thread headers', function () {
			const reviewWithThread: ReviewEvent = {
				...review, id: 2, state: 'COMMENTED',
				comments: [{
					id: 10, pullRequestReviewId: 2, threadId: 'thread', path: 'file.ts', position: 1, body: 'Please change this',
					bodyHTML: '<p>Please change this</p>', diffHunk: '', url: '', htmlUrl: '',
					graphNodeId: 'comment-10', createdAt: '', user: bob, isResolved: true,
				}],
			};
			const view = renderTimeline([
				{ ...review, submittedAt: start, state: 'PENDING' },
				{ ...reviewWithThread, submittedAt: oneMinuteLater },
				{ ...reviewWithThread, id: 3, submittedAt: anHourLater, comments: [{ ...reviewWithThread.comments[0], isResolved: false }] },
			]);
			const cards = reviewCards(view.container);
			assert.strictEqual(cards.length, 3);
			const pendingForms = cards.map(card => card.querySelector(':scope > .review-comment-container > form')).filter(form => form);
			assert.strictEqual(pendingForms.length, 1);
			assertBottomCornersMatch(pendingForms[0]!, pendingForms[0]!.closest('.review-comment')!);

			const threads = Array.from(view.container.querySelectorAll('#main .diff-container'));
			const collapsedThreads = threads.filter(thread => !thread.textContent!.includes('Please change this'));
			const expandedThreads = threads.filter(thread => thread.textContent!.includes('Please change this'));
			assert.strictEqual(collapsedThreads.length, 1);
			assert.strictEqual(expandedThreads.length, 1);
			const thread = collapsedThreads[0];
			assertBottomCornersMatch(thread.querySelector('.resolved-container')!, thread);
			const expandedThread = expandedThreads[0];
			const expandedHeader = window.getComputedStyle(expandedThread.querySelector('.resolved-container')!);
			const expandedRadius = window.getComputedStyle(expandedThread).borderRadius;
			assert.notStrictEqual(expandedHeader.borderBottomLeftRadius, expandedRadius);
			assert.notStrictEqual(expandedHeader.borderBottomRightRadius, expandedRadius);
		});
	});
});
