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

// Match unchanged lines exactly. Within a replacement, keep the relative
// position up to the last replacement line. A pure deletion has no peer.
function mapPosition(patch: string, line: number, reverse: boolean, boundary?: 'start' | 'end'): number {
	let delta = 0;
	let start = 0;
	let targetStart = 0;
	let removed = 0;
	let added = 0;

	const replacementPosition = () => {
		if (added > 0) {
			return targetStart + Math.min(line - start, added - 1);
		}
		// Only existing threads can fall back to a neighbour. Trim new ranges
		// inward so their endpoints cross when the entire hunk disappeared.
		if (boundary) {
			return boundary === 'start' ? targetStart : targetStart - 1;
		}
		return Math.max(1, targetStart - 1);
	};

	for (const row of patchCoordinates(patch)) {
		const from = reverse ? row.newLine : row.oldLine;
		const to = reverse ? row.oldLine : row.newLine;
		// An insertion has no source coordinate. Undo the shift up to this row.
		const position = from ?? (to! - delta);
		if (row.type === 'context' || position !== start + removed) {
			if (line < start + removed) {
				return replacementPosition();
			}
			if (position > line) {
				return line + delta;
			}
			start = position;
			targetStart = position + delta;
			removed = added = 0;
		}
		if (row.type === 'context') {
			if (position === line) {
				return to!;
			}
		} else if (from === null) {
			added++;
			delta++;
		} else {
			removed++;
			delta--;
		}
	}
	if (line < start + removed) {
		return replacementPosition();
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

export function mapCommentRange(patch: string, firstLine: number, length: number, documentLineCount: number) {
	if (firstLine < 1 || length < 1) {
		return undefined;
	}
	const start = mapPosition(patch, firstLine, false, 'start');
	const end = Math.min(mapPosition(patch, firstLine + length - 1, false, 'end'), documentLineCount);
	return start <= end ? { start, end } : undefined;
}
