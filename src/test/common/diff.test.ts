import { default as assert } from 'assert';
import { parseDiffHunk, DiffHunk, getModifiedContentFromDiffHunk } from '../../common/diffHunk';
import { DiffLine, DiffChangeType } from '../../common/diffHunk';
import {
	getDiffLineByPosition,
	mapCommentRanges,
	mapNewPositionToOld,
	mapOldPositionToNew,
} from '../../common/diffPositionMapping';

const diff_hunk_0 = [
	`@@ -1,5 +1,6 @@`,
	` {`,
	`     "appService.zipIgnorePattern": [`,
	`         "node_modules{,/**}"`,
	`-    ]`,
	`-}`,
	`\\ No newline at end of file`,
	`+    ],`,
	`+    "editor.insertSpaces": false`,
	`+}`,
].join('\n');

describe('diff hunk parsing', () => {
	it('diffhunk iterator', () => {
		const diffHunkReader = parseDiffHunk(diff_hunk_0);
		const diffHunkIter = diffHunkReader.next();
		const diffHunk = diffHunkIter.value;
		assert.strictEqual(diffHunk.diffLines.length, 9);

		assert.deepStrictEqual(diffHunk.diffLines[0], new DiffLine(DiffChangeType.Control, -1, -1, 0, `@@ -1,5 +1,6 @@`));
		assert.deepStrictEqual(diffHunk.diffLines[1], new DiffLine(DiffChangeType.Context, 1, 1, 1, ` {`));
		assert.deepStrictEqual(
			diffHunk.diffLines[2],
			new DiffLine(DiffChangeType.Context, 2, 2, 2, `     "appService.zipIgnorePattern": [`),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[3],
			new DiffLine(DiffChangeType.Context, 3, 3, 3, `         "node_modules{,/**}"`),
		);
		assert.deepStrictEqual(diffHunk.diffLines[4], new DiffLine(DiffChangeType.Delete, 4, -1, 4, `-    ]`));
		assert.deepStrictEqual(diffHunk.diffLines[5], new DiffLine(DiffChangeType.Delete, 5, -1, 5, `-}`, false));
		assert.deepStrictEqual(diffHunk.diffLines[6], new DiffLine(DiffChangeType.Add, -1, 4, 7, `+    ],`));
		assert.deepStrictEqual(
			diffHunk.diffLines[7],
			new DiffLine(DiffChangeType.Add, -1, 5, 8, `+    "editor.insertSpaces": false`),
		);
		assert.deepStrictEqual(diffHunk.diffLines[8], new DiffLine(DiffChangeType.Add, -1, 6, 9, `+}`));
	});

	// #GH-2000
	it('should handle parsing diffs of diff patches', () => {
		const diffDiffHunk = [
			'@@ -4,9 +4,9 @@ https://bugs.python.org/issue24844',
			" Compiling python fails in Xcode 4 (clang < 3.3) where existence of 'atomic'",
			' is detected by configure, but it is not fully functional.',
			' ',
			'---- configure.orig	2019-12-21 15:43:09.000000000 -0500',
			'-+++ configure	2019-12-21 15:45:31.000000000 -0500',
			'-@@ -16791,6 +16791,24 @@',
			'+--- configure.orig	2020-07-13 07:11:53.000000000 -0500',
			'++++ configure	2020-07-15 10:20:09.000000000 -0500',
			'+@@ -16837,6 +16837,24 @@',
			'     volatile int val = 1;',
			'     int main() {',
			"       __atomic_load_n(&val, __ATOMIC_SEQ_CST);'",
		].join('\n');

		const diffHunkReader = parseDiffHunk(diffDiffHunk);
		const diffHunkIter = diffHunkReader.next();
		const diffHunk = diffHunkIter.value;
		assert.strictEqual(diffHunk.diffLines.length, 13);
		assert.strictEqual(diffHunk.newLength, 9);
		assert.strictEqual(diffHunk.newLineNumber, 4);
		assert.strictEqual(diffHunk.oldLength, 9);
		assert.strictEqual(diffHunk.oldLineNumber, 4);

		assert.deepStrictEqual(
			diffHunk.diffLines[0],
			new DiffLine(DiffChangeType.Control, -1, -1, 0, '@@ -4,9 +4,9 @@ https://bugs.python.org/issue24844'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[1],
			new DiffLine(
				DiffChangeType.Context,
				4,
				4,
				1,
				" Compiling python fails in Xcode 4 (clang < 3.3) where existence of 'atomic'",
			),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[2],
			new DiffLine(DiffChangeType.Context, 5, 5, 2, ' is detected by configure, but it is not fully functional.'),
		);
		assert.deepStrictEqual(diffHunk.diffLines[3], new DiffLine(DiffChangeType.Context, 6, 6, 3, ' '));
		assert.deepStrictEqual(
			diffHunk.diffLines[4],
			new DiffLine(DiffChangeType.Delete, 7, -1, 4, '---- configure.orig\t2019-12-21 15:43:09.000000000 -0500'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[5],
			new DiffLine(DiffChangeType.Delete, 8, -1, 5, '-+++ configure\t2019-12-21 15:45:31.000000000 -0500'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[6],
			new DiffLine(DiffChangeType.Delete, 9, -1, 6, '-@@ -16791,6 +16791,24 @@'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[7],
			new DiffLine(DiffChangeType.Add, -1, 7, 7, '+--- configure.orig\t2020-07-13 07:11:53.000000000 -0500'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[8],
			new DiffLine(DiffChangeType.Add, -1, 8, 8, '++++ configure\t2020-07-15 10:20:09.000000000 -0500'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[9],
			new DiffLine(DiffChangeType.Add, -1, 9, 9, '+@@ -16837,6 +16837,24 @@'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[10],
			new DiffLine(DiffChangeType.Context, 10, 10, 10, '     volatile int val = 1;'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[11],
			new DiffLine(DiffChangeType.Context, 11, 11, 11, '     int main() {'),
		);
		assert.deepStrictEqual(
			diffHunk.diffLines[12],
			new DiffLine(DiffChangeType.Context, 12, 12, 12, "       __atomic_load_n(&val, __ATOMIC_SEQ_CST);'"),
		);
	});

	it('getDiffLineByPosition', () => {
		const diffHunkReader = parseDiffHunk(diff_hunk_0);
		const diffHunkIter = diffHunkReader.next();
		const diffHunk = diffHunkIter.value;

		for (let i = 0; i < diffHunk.diffLines.length; i++) {
			const diffLine = diffHunk.diffLines[i];
			assert.deepStrictEqual(getDiffLineByPosition([diffHunk], diffLine.positionInHunk), diffLine, `diff line ${i}`);
		}
	});

	it('#239. Diff hunk parsing fails when line count for added content is omitted', () => {
		const diffHunkReader = parseDiffHunk('@@ -0,0 +1 @@');
		const diffHunkIter = diffHunkReader.next();
		const diffHunk = diffHunkIter.value;
		assert.strictEqual(diffHunk.diffLines.length, 1);
	});

	it('', () => {
		const diffHunkReader = parseDiffHunk(`@@ -1 +1,5 @@
# README
+
+This is my readme
+
+Another line"`);
		const diffHunkIter = diffHunkReader.next();
		const diffHunk = diffHunkIter.value;
		assert.strictEqual(diffHunk.diffLines.length, 5);
	});

	describe('getModifiedContentFromDiffHunk', () => {
		it('applies an insertion to an empty file without adding an extra newline', () => {
			assert.strictEqual(getModifiedContentFromDiffHunk('', '@@ -0,0 +1 @@\n+hello'), 'hello\n');
		});

		it('inserts after the old anchor when a hunk consumes no lines', () => {
			const patch = '@@ -1,0 +2 @@\n+middle';
			assert.strictEqual(getModifiedContentFromDiffHunk('first\nlast\n', patch), 'first\nmiddle\nlast\n');
		});

		const originalContent = [
			`/*---------------------------------------------------------------------------------------------`,
			`*  Copyright (c) Microsoft Corporation. All rights reserved.`,
			`*  Licensed under the MIT License. See License.txt in the project root for license information.`,
			`*--------------------------------------------------------------------------------------------*/`,
			``,
			`'use strict';`,
			``,
			`import { window, commands, ExtensionContext } from 'vscode';`,
			`import { showQuickPick, showInputBox } from './basicInput';`,
			`import { multiStepInput } from './multiStepInput';`,
			`import { quickOpen } from './quickOpen';`,
			``,
			`export function activate(context: ExtensionContext) {`,
			`	context.subscriptions.push(commands.registerCommand('samples.quickInput', async () => {`,
			`		const options: { [key: string]: (context: ExtensionContext) => Promise<void> } = {`,
			`			showQuickPick,`,
			`			showInputBox,`,
			`			multiStepInput,`,
			`			quickOpen,`,
			`		};`,
			`		const quickPick = window.createQuickPick();`,
			`		quickPick.items = Object.keys(options).map(label => ({ label }));`,
			`		quickPick.onDidChangeSelection(selection => {`,
			`			if (selection[0]) {`,
			`				options[selection[0].label](context)`,
			`					.catch(console.error);`,
			`			}`,
			`		});`,
			`		quickPick.onDidHide(() => quickPick.dispose());`,
			`		quickPick.show();`,
			`	}));`,
			`}`,
		].join('\n');

		it('returns the original file when there is no patch', () => {
			assert.strictEqual(getModifiedContentFromDiffHunk(originalContent, ''), originalContent);
		});

		it('returns modified content for patch with multiple additions', () => {
			const patch = [
				`@@ -9,6 +9,7 @@ import { window, commands, ExtensionContext } from 'vscode';`,
				` import { showQuickPick, showInputBox } from './basicInput';`,
				` import { multiStepInput } from './multiStepInput';`,
				` import { quickOpen } from './quickOpen';`,
				`+import { promptCommand } from './promptCommandWithHistory';`,
				` `,
				` export function activate(context: ExtensionContext) {`,
				` 	context.subscriptions.push(commands.registerCommand('samples.quickInput', async () => {`,
				`@@ -17,6 +18,7 @@ export function activate(context: ExtensionContext) {`,
				` 			showInputBox,`,
				` 			multiStepInput,`,
				` 			quickOpen,`,
				`+			promptCommand`,
				` 		};`,
				` 		const quickPick = window.createQuickPick();`,
				` 		quickPick.items = Object.keys(options).map(label => ({ label }));`,
			].join('\n');

			const lines = originalContent.split('\n');
			lines.splice(11, 0, `import { promptCommand } from './promptCommandWithHistory';`);
			lines.splice(20, 0, `			promptCommand`);

			const expectedModifiedContent = lines.join('\n');

			const modifiedContent = getModifiedContentFromDiffHunk(originalContent, patch);
			assert.strictEqual(modifiedContent, expectedModifiedContent);
		});
	});
});

describe('review thread positions after local edits', () => {
	function commentRanges(patch: string, newLineNumber: number, newLength: number, lineCount: number) {
		return mapCommentRanges(patch, [{ newLineNumber, newLength }], lineCount);
	}

	it('does not offer locally inserted lines inside a PR hunk', () => {
		const patch = '@@ -1,2 +1,3 @@\n first\n+local\n second';
		assert.deepStrictEqual(commentRanges(patch, 1, 2, 3), [{ start: 1, end: 1 }, { start: 3, end: 3 }]);
	});

	it('keeps an existing thread but excludes the unpaired tail of a shorter replacement', () => {
		const patch = '@@ -2,2 +2 @@\n-x\n-y\n+z';
		assert.strictEqual(mapOldPositionToNew(patch, 3), 2);
		assert.deepStrictEqual(commentRanges(patch, 3, 1, 3), []);
		assert.deepStrictEqual(commentRanges(patch, 2, 2, 3), [{ start: 2, end: 2 }]);
	});

	it('preserves explicit zero counts while defaulting omitted counts to one', () => {
		const hunks = [...parseDiffHunk('@@ -3 +2,0 @@\n-gone\n@@ -5,0 +5 @@\n+new')];
		assert.deepStrictEqual(hunks.map(h => [h.oldLength, h.newLength]), [[1, 0], [0, 1]]);
		assert.deepStrictEqual(mapCommentRanges('', hunks, 5), [{ start: 5, end: 5 }]);
	});

	it('keeps the line before an insertion and maps the line after it', () => {
		const patch = '@@ -1,2 +1,3 @@\n first\n+local\n second';
		assert.strictEqual(mapOldPositionToNew(patch, 1), 1);
		assert.strictEqual(mapOldPositionToNew(patch, 1, 3), 1);
		assert.strictEqual(mapOldPositionToNew(patch, 2), 3);
		assert.strictEqual(mapNewPositionToOld(patch, 0), 0);
		assert.strictEqual(mapNewPositionToOld(patch, 2), 1);
	});

	it('round trips unchanged lines around zero-context insertions and deletions', () => {
		const patch = '@@ -2,0 +3,2 @@\n+a\n+b\n@@ -5 +6,0 @@\n-removed';
		for (const [oldLine, newLine] of [[1, 1], [2, 2], [3, 5], [4, 6], [6, 7]]) {
			assert.strictEqual(mapOldPositionToNew(patch, oldLine), newLine);
			assert.strictEqual(mapNewPositionToOld(patch, newLine - 1), oldLine - 1);
		}
	});

	it('anchors a deleted last line to the preceding line, not a trailing empty line', () => {
		const patch = '@@ -1,2 +1 @@\n keep\n-removed';
		assert.strictEqual(mapOldPositionToNew(patch, 2), 1);
		assert.strictEqual(mapOldPositionToNew(patch, 2, 2), 1);
		assert.strictEqual(mapOldPositionToNew('@@ -1 +0,0 @@\n-last', 1), 1);
	});

	it('never offers a fallback thread location as a new comment target', () => {
		const patch = '@@ -1,4 +1,2 @@\n keep\n-first\n-second\n tail';
		assert.deepStrictEqual(commentRanges(patch, 2, 2, 3), []);
		assert.deepStrictEqual(commentRanges('@@ -1 +0,0 @@\n-last', 1, 1, 1), []);
		assert.deepStrictEqual(commentRanges('', 2, 0, 3), []);
		assert.strictEqual(mapOldPositionToNew(patch, 2), 1);
	});

	it('limits partially deleted comment ranges to surviving lines', () => {
		const patch = '@@ -1,4 +1,2 @@\n keep\n-first\n-second\n tail';
		assert.deepStrictEqual(commentRanges(patch, 2, 3, 3), [{ start: 2, end: 2 }]);
		assert.deepStrictEqual(commentRanges(patch, 1, 3, 3), [{ start: 1, end: 1 }]);
	});

	it('keeps positions within a replacement block', () => {
		const patch = '@@ -1,3 +1,3 @@\n-a\n-b\n-c\n+x\n+y\n+z';
		assert.strictEqual(mapOldPositionToNew(patch, 2, 3), 2);
		assert.strictEqual(mapNewPositionToOld(patch, 1), 1);
	});
});
