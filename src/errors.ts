/**
 * Error types for patch-drift.
 *
 * Every refusal in this library goes through one of these two classes, and
 * every message says three things: what went wrong, why it matters, and what
 * to do about it. Callers should branch on `code`, never on message text,
 * because the messages are written for humans and may be reworded.
 */

export type ParseErrorCode =
  | 'empty'
  | 'badHeader'
  | 'badHunkLine'
  | 'countMismatch'
  | 'badMarker';

export class PatchParseError extends Error {
  constructor(
    message: string,
    readonly code: ParseErrorCode,
    /** 1-based line number in the patch text where parsing failed, when known. */
    readonly patchLine?: number,
  ) {
    super(message);
    this.name = 'PatchParseError';
  }
}

export type ApplyErrorCode =
  | 'badConfig'
  | 'noMatch'
  | 'ambiguous'
  | 'unanchored'
  | 'newlineConflict';

export class PatchApplyError extends Error {
  constructor(
    message: string,
    readonly code: ApplyErrorCode,
    /** 0-based index of the hunk that could not be applied, when one is at fault. */
    readonly hunkIndex?: number,
  ) {
    super(message);
    this.name = 'PatchApplyError';
  }
}
