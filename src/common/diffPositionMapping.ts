/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { patchCoordinates } from '@mattbusel/throng-review/coordinates';
import type { DiffHunk, DiffLine } from './diffHunk';

/**
 * Line position in a git diff is 1 based, except for the case when the original or changed file have
 * no content, in which case it is 0. Normalize the position to be zero based.
 * @param line The line in a file from the diff header
 */
export function getZeroBased(line: number): number {
	if (line === undefined || line === 0) {
		return 0;
	}

	return line - 1;
}

export function getDiffLineByPosition(diffHunks: DiffHunk[], diffLineNumber: number): DiffLine | undefined {
	for (let i = 0; i < diffHunks.length; i++) {
		const diffHunk = diffHunks[i];
		for (let j = 0; j < diffHunk.diffLines.length; j++) {
			if (diffHunk.diffLines[j].positionInHunk === diffLineNumber) {
				return diffHunk.diffLines[j];
			}
		}
	}

	return undefined;
}

// Git lists removed and added rows separately. Pair them by offset within each
// edit so existing thread anchors and new comment targets agree on shared rows.
function* editBlocks(patch: string) {
	let delta = 0;
	let block: { oldStart: number; newStart: number; removed: number; added: number } | undefined;
	for (const row of patchCoordinates(patch)) {
		const position = row.oldLine ?? (row.newLine! - delta);
		if (block && (row.type === 'context' || position !== block.oldStart + block.removed)) {
			yield block;
			block = undefined;
		}
		if (row.type === 'context') {
			continue;
		}
		block ??= { oldStart: position, newStart: position + delta, removed: 0, added: 0 };
		if (row.type === 'added') {
			block.added++;
			delta++;
		} else {
			block.removed++;
			delta--;
		}
	}
	if (block) {
		yield block;
	}
}

function mapPosition(patch: string, line: number, reverse: boolean): number {
	let delta = 0;
	for (const block of editBlocks(patch)) {
		const start = reverse ? block.newStart : block.oldStart;
		const removed = reverse ? block.added : block.removed;
		const added = reverse ? block.removed : block.added;
		if (line < start) {
			break;
		}
		if (line < start + removed) {
			// Existing threads can fall back to the last replacement or preceding line.
			return Math.max(1, start + delta + Math.min(line - start, added - 1));
		}
		delta += added - removed;
	}
	return line + delta;
}

export function mapOldPositionToNew(patch: string, line: number, documentLineCount?: number): number {
	const mapped = mapPosition(patch, line, false);
	return documentLineCount === undefined ? mapped : Math.min(mapped, documentLineCount);
}

// The editor passes and expects zero-based positions, unlike GitHub.
export function mapNewPositionToOld(patch: string, line: number): number {
	return mapPosition(patch, line + 1, true) - 1;
}

// Intersect ordered PR hunks with runs of lines that have a counterpart on
// both sides. A local insertion breaks a run, even inside a single PR hunk.
export function mapCommentRanges(
	patch: string,
	hunks: readonly Pick<DiffHunk, 'newLineNumber' | 'newLength'>[],
	documentLineCount: number,
) {
	const ranges: { start: number; end: number }[] = [];
	let index = 0;
	let first = 1;
	let delta = 0;

	function addThrough(last: number) {
		while (index < hunks.length) {
			const { newLineNumber, newLength } = hunks[index];
			if (newLineNumber > last) {
				break;
			}
			const hunkEnd = newLineNumber + newLength - 1;
			const start = Math.max(first, newLineNumber) + delta;
			const end = Math.min(documentLineCount, Math.min(last, hunkEnd) + delta);
			if (newLineNumber > 0 && start <= end) {
				ranges.push({ start, end });
			}
			if (hunkEnd > last) {
				break;
			}
			index++;
		}
	}

	for (const { oldStart, removed, added } of editBlocks(patch)) {
		if (removed === added) {
			continue;
		}
		addThrough(oldStart + Math.min(removed, added) - 1);
		if (index === hunks.length) {
			return ranges;
		}
		first = oldStart + removed;
		delta += added - removed;
	}
	addThrough(Infinity);
	return ranges;
}
