/*---------------------------------------------------------------------------------------------
 *  Copyright (c) Microsoft Corporation. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

/**
 * ID for the main comment textarea element in the PR description page.
 */
export const COMMENT_TEXTAREA_ID = 'comment-textarea';

/**
 * ID for the edit title button in the PR/Issue header.
 */
export const EDIT_TITLE_BUTTON_ID = 'edit-title-button';

/**
 * Emitted before scrolling to something in the timeline, which can be in a hidden tab.
 */
export const REVEAL_TIMELINE_EVENT = 'revealTimeline';

/**
 * Emitted with a merge method when it is chosen from the merge button's menu, which VS Code shows outside of the page.
 */
export const SELECT_MERGE_METHOD_EVENT = 'selectMergeMethod';

/**
 * Emitted with a merge method when it is chosen from the menu of the button that merges right away, next to the overview's tabs.
 */
export const MERGE_NOW_EVENT = 'mergeNow';
