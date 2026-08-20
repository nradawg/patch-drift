/**
 * patch-drift: apply unified diffs to files that have changed since the
 * diff was generated.
 *
 * Two entry points:
 *
 *   parsePatch(diffText)              turns diff text into FilePatch objects
 *   applyPatch(content, filePatch)    applies one file's hunks to a string
 *
 * applyPatch locates each hunk by matching its context against the actual
 * file (recorded line numbers are hints, not answers), reports the offset
 * and fuzz it needed, and throws PatchApplyError instead of guessing when
 * a hunk matches nowhere, matches in two places, or asserts an end-of-file
 * newline state the file does not have.
 */

export { parsePatch } from './parse.js';
export type { FilePatch, Hunk, HunkLine, HunkLineKind } from './parse.js';

export { applyPatch } from './apply.js';
export type { ApplyOptions, ApplyResult, HunkResult } from './apply.js';

export { PatchParseError, PatchApplyError } from './errors.js';
export type { ParseErrorCode, ApplyErrorCode } from './errors.js';
