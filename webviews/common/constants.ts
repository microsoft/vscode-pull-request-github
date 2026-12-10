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
 * Emitted with the anchor of a comment, such as `issuecomment-1`, before scrolling to it, so that the conversation that has it is shown.
 */
export const REVEAL_COMMENT_EVENT = 'revealComment';

/**
 * Emitted with a merge method when it is chosen from the merge button's menu, which VS Code shows outside of the page.
 */
export const SELECT_MERGE_METHOD_EVENT = 'selectMergeMethod';
