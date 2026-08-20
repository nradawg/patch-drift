/**
 * Applying hunks to a file that has drifted since the diff was generated.
 *
 * The trap this module exists for: hunk headers record pre-image line
 * numbers, which are stale the moment anything moves. After hunk 1 inserts
 * three lines, every later hunk's recorded start points three lines too
 * high. If the target file also gained five unrelated lines at the top,
 * the recorded numbers are eight lines off. Splicing at the recorded
 * number anyway still "succeeds", because writing lines into an array
 * cannot fail. The file is now corrupted and nothing reported an error.
 *
 * So recorded line numbers are treated as hints, never as answers. Each
 * hunk is located by matching its pre-image (context plus deleted lines)
 * against the actual file, searching outward from the expected position:
 * recorded start, plus the net lines added or removed by hunks already
 * applied, plus the drift observed while placing them. Exact matching is
 * tried across the whole allowed range first. Only when that fails is the
 * match relaxed with fuzz, dropping outermost context lines one ring at a
 * time, because a weaker pattern must never win while a stronger one still
 * has somewhere to match. And when a pattern matches at two positions the
 * same distance from the expectation, the hunk is refused instead of
 * applied at the first one: the two positions produce different files, and
 * picking one silently is exactly the corruption this module refuses.
 */

import { PatchApplyError } from './errors.js';
import type { FilePatch, Hunk, HunkLine } from './parse.js';

export interface ApplyOptions {
  /**
   * Highest fuzz level to try, default 2 (the GNU patch default). Fuzz N
   * ignores up to N leading and N trailing context lines when matching.
   * Set 0 to require every context line to match exactly.
   */
  maxFuzz?: number;
  /**
   * Furthest distance in lines from the expected position that a hunk may
   * match, default unlimited (the whole file). Set a bound when applying
   * generated patches to files where a far-away match is more likely to be
   * a coincidence than the intended target.
   */
  maxOffset?: number;
}

export interface HunkResult {
  hunkIndex: number;
  /** 1-based line in the patched file where the hunk was applied. */
  appliedAt: number;
  /**
   * Lines between where the recorded numbers predicted the hunk and where
   * its context actually matched. Zero means the file had not drifted.
   */
  offset: number;
  /** Fuzz level that was needed. Zero means every context line matched. */
  fuzz: number;
}

export interface ApplyResult {
  content: string;
  hunks: HunkResult[];
}

interface SplitFile {
  lines: string[];
  /** False when the last line is not terminated by a newline. */
  trailingNewline: boolean;
}

/**
 * Split keeping the end-of-file newline as a separate fact instead of an
 * artifact. content.split('\n') turns "a\n" into ["a", ""], inventing a
 * phantom empty line, and turns "a" into ["a"], indistinguishable from it
 * after a careless join. The trailing newline has to survive as data,
 * because "\ No newline at end of file" is an assertion about exactly it.
 */
function splitFile(content: string): SplitFile {
  if (content === '') return { lines: [], trailingNewline: true };
  if (content.endsWith('\n')) {
    return { lines: content.slice(0, -1).split('\n'), trailingNewline: true };
  }
  return { lines: content.split('\n'), trailingNewline: false };
}

function joinFile(file: SplitFile): string {
  if (file.lines.length === 0) return '';
  return file.lines.join('\n') + (file.trailingNewline ? '\n' : '');
}

/** The old-side lines of a hunk: what must exist in the file for it to apply. */
function preImage(lines: HunkLine[]): HunkLine[] {
  return lines.filter((l) => l.kind === 'context' || l.kind === 'del');
}

/** The new-side lines of a hunk: what replaces the matched region. */
function postImage(lines: HunkLine[]): HunkLine[] {
  return lines.filter((l) => l.kind === 'context' || l.kind === 'add');
}

/** Number of leading lines of `lines` that are context. */
function leadingContext(lines: HunkLine[]): number {
  let n = 0;
  while (n < lines.length && lines[n]?.kind === 'context') n += 1;
  return n;
}

function trailingContext(lines: HunkLine[]): number {
  let n = 0;
  while (n < lines.length && lines[lines.length - 1 - n]?.kind === 'context') n += 1;
  return n;
}

/**
 * Does the hunk's (possibly fuzz-trimmed) pre-image match the file at 0-based
 * position `at`? Matching is exact string equality per line. When the hunk
 * asserts the old file ends without a newline, the match must sit at the end
 * of the file and the file must actually lack the newline: "foo" and "foo\n"
 * are different bytes, and treating them as equal is how a patch built
 * against a newline-less file appends a newline the post-image forbids.
 */
function matchesAt(
  fileLines: string[],
  trailingNewline: boolean,
  pattern: HunkLine[],
  at: number,
  assertsNoNewlineOld: boolean,
): boolean {
  if (at < 0 || at + pattern.length > fileLines.length) return false;
  for (let k = 0; k < pattern.length; k += 1) {
    if (fileLines[at + k] !== pattern[k]?.text) return false;
  }
  if (assertsNoNewlineOld) {
    if (at + pattern.length !== fileLines.length) return false;
    if (trailingNewline) return false;
  } else if (at + pattern.length === fileLines.length && !trailingNewline) {
    // The file's real last line has no newline but the hunk's old side does
    // not say so. The pre-image line "foo\n" and the file line "foo" are not
    // the same line, so this position is not a match. Without this check a
    // patch made against a newer version of the file (one that gained a
    // trailing newline) would apply here and silently change EOF semantics.
    return false;
  }
  return true;
}

/**
 * Search outward from `expected` for a position where the pattern matches,
 * within [minPos, maxPosInclusive]. Returns the match position, or throws
 * when two positions match at the same distance, because there is no
 * principled way to prefer one. Scanning top to bottom and taking the first
 * hit would hide the ambiguity and, worse, would systematically pick the
 * earlier duplicate even when the expectation points at the later one.
 */
function searchOutward(
  fileLines: string[],
  trailingNewline: boolean,
  pattern: HunkLine[],
  expected: number,
  minPos: number,
  maxDistance: number,
  assertsNoNewlineOld: boolean,
  hunkIndex: number,
  fuzz: number,
): number | null {
  const maxPos = fileLines.length - pattern.length;
  for (let d = 0; d <= maxDistance; d += 1) {
    const fwd = expected + d;
    const back = expected - d;
    const fwdOk =
      fwd >= minPos &&
      fwd <= maxPos &&
      matchesAt(fileLines, trailingNewline, pattern, fwd, assertsNoNewlineOld);
    const backOk =
      d > 0 &&
      back >= minPos &&
      back <= maxPos &&
      matchesAt(fileLines, trailingNewline, pattern, back, assertsNoNewlineOld);
    if (fwdOk && backOk) {
      throw new PatchApplyError(
        `Hunk ${hunkIndex + 1} matches the file at two positions, line ${back + 1} and line ${fwd + 1}, both ${d} lines from where it was expected${fuzz > 0 ? ` (at fuzz ${fuzz})` : ''}. The two placements produce different files, so applying at either one would be a guess. Add more surrounding context to the hunk (regenerate the diff with a larger -U value) so the match is unique, or edit the file at one of those positions to break the tie.`,
        'ambiguous',
        hunkIndex,
      );
    }
    if (fwdOk) return fwd;
    if (backOk) return back;
    // Once both directions are out of range nothing further can match.
    if (fwd > maxPos && back < minPos) return null;
  }
  return null;
}

/**
 * Apply one file's hunks to `content` and return the patched content plus a
 * per-hunk report of where each hunk landed, how far it drifted, and how
 * much fuzz was needed. Throws PatchApplyError instead of guessing: no
 * match, an ambiguous match, or a newline conflict at end of file all
 * refuse rather than produce a plausible-looking wrong file.
 */
export function applyPatch(content: string, patch: FilePatch, options: ApplyOptions = {}): ApplyResult {
  const maxFuzz = options.maxFuzz ?? 2;
  const maxOffset = options.maxOffset ?? Number.POSITIVE_INFINITY;
  if (!Number.isInteger(maxFuzz) || maxFuzz < 0) {
    throw new PatchApplyError(
      `maxFuzz must be a non-negative integer, got ${String(options.maxFuzz)}. Fuzz is a count of context lines to ignore at each edge of a hunk, so fractional or negative values have no meaning. Use 0 to forbid fuzz entirely.`,
      'badConfig',
    );
  }
  if (!(maxOffset === Number.POSITIVE_INFINITY || (Number.isInteger(maxOffset) && maxOffset >= 0))) {
    throw new PatchApplyError(
      `maxOffset must be a non-negative integer or omitted for unlimited, got ${String(options.maxOffset)}. It bounds how far in lines a hunk may land from its recorded position. Omit it to search the whole file, the GNU patch behavior.`,
      'badConfig',
    );
  }

  const file = splitFile(content);
  const results: HunkResult[] = [];

  // Running corrections that turn stale recorded numbers into a live
  // expectation. `delta` is the net lines added minus removed by hunks
  // already applied: recorded starts are pre-image numbers, and the file in
  // hand is no longer the pre-image once hunk 1 has run. `drift` is where
  // the previous hunk actually matched relative to where these corrections
  // predicted it: unrelated edits above the hunks (the five lines pasted at
  // the top) shift every match by the same amount, so observed drift is the
  // best available guess for the next hunk. GNU patch tracks the same pair.
  let delta = 0;
  let drift = 0;
  // First line after the previous hunk's replacement. A later hunk matching
  // above this point would interleave with an earlier hunk's output, which
  // cannot be what the diff meant: hunks describe disjoint regions in order.
  let minPos = 0;

  for (let hi = 0; hi < patch.hunks.length; hi += 1) {
    const hunk = patch.hunks[hi];
    if (hunk === undefined) continue;

    const pre = preImage(hunk.lines);
    const post = postImage(hunk.lines);

    // GNU convention: a zero-length old side records the line BEFORE the
    // insertion point, so "@@ -5,0 ..." inserts after old line 5 and
    // "@@ -0,0 ..." inserts at the top. For a non-empty old side the header
    // records the first line itself, 1-based.
    const recordedPos = hunk.oldCount === 0 ? hunk.oldStart : hunk.oldStart - 1;
    const expected = recordedPos + delta + drift;

    if (pre.length === 0) {
      // Nothing to match against: the hunk is pure insertion with no
      // context at all. On an empty file there is exactly one place it can
      // go, so that case is safe. On a non-empty file every position is
      // equally plausible and the recorded number is only a hint, so
      // inserting there would be a guess dressed up as a match. Refuse and
      // say how to fix the patch.
      if (file.lines.length !== 0) {
        throw new PatchApplyError(
          `Hunk ${hi + 1} inserts lines but carries no context and no deletions, so there is nothing to match against the file and every position is as plausible as the recorded line ${hunk.oldStart}. Applying at the recorded number would be a guess, and the file has ${file.lines.length} lines that may have moved since the diff was made. Regenerate the diff with context (diff -u or git diff produce it by default).`,
          'unanchored',
          hi,
        );
      }
      const insertedEmpty = post.map((l) => l.text);
      file.lines.splice(0, 0, ...insertedEmpty);
      file.trailingNewline = !hunk.noNewlineNew;
      results.push({ hunkIndex: hi, appliedAt: 1, offset: 0 - recordedPos, fuzz: 0 });
      delta += post.length;
      minPos = post.length;
      continue;
    }

    // Try exact first, then widen fuzz one ring at a time. The whole range
    // is searched at each level before the next is allowed: a fuzzed match
    // near the expected position must not beat an exact match further away,
    // because the exact match carries strictly more evidence.
    let found: number | null = null;
    let usedFuzz = 0;
    let trimmedLead = 0;
    for (let fuzz = 0; fuzz <= maxFuzz; fuzz += 1) {
      const lead = Math.min(fuzz, leadingContext(hunk.lines));
      // Fuzz on the trailing edge is skipped when the hunk asserts anything
      // about the end-of-file newline: the assertion belongs to the hunk's
      // last old-side line, and trimming that line away would leave the
      // assertion attached to nothing.
      const trail = hunk.noNewlineOld || hunk.noNewlineNew ? 0 : Math.min(fuzz, trailingContext(hunk.lines));
      const trimmed = pre.slice(lead, pre.length - trail);
      // Trimming must never empty the pattern: an empty pattern matches at
      // every position, so "found it" would mean nothing. Higher fuzz only
      // trims more, so stop rather than continue.
      if (trimmed.length === 0) break;
      found = searchOutward(
        file.lines,
        file.trailingNewline,
        trimmed,
        expected + lead,
        minPos,
        maxOffset,
        hunk.noNewlineOld,
        hi,
        fuzz,
      );
      if (found !== null) {
        usedFuzz = fuzz;
        trimmedLead = lead;
        // Report the position of the full hunk, not of the trimmed pattern,
        // so offsets stay comparable across fuzz levels.
        found -= lead;
        break;
      }
    }

    if (found === null) {
      throw new PatchApplyError(
        `Hunk ${hi + 1}${hunk.section ? ` (${hunk.section})` : ''} does not match the file anywhere${maxOffset !== Number.POSITIVE_INFINITY ? ` within ${maxOffset} lines of the expected position` : ''}, even at fuzz ${maxFuzz}. It expected to find its context near line ${expected + 1} (recorded line ${hunk.oldStart}, adjusted by ${delta + drift} for earlier hunks and drift). The region this hunk edits has changed since the diff was generated, or the hunk asserts an end-of-file newline state the file does not have. Regenerate the diff against the current file, or resolve this hunk by hand.`,
        'noMatch',
        hi,
      );
    }

    const lead = trimmedLead;
    const effTrail =
      hunk.noNewlineOld || hunk.noNewlineNew ? 0 : Math.min(usedFuzz, trailingContext(hunk.lines));
    const matchStart = found + lead;
    const matchLen = pre.length - lead - effTrail;

    // The replacement drops the same trimmed context from the post-image
    // that was dropped from the pre-image: those lines were not verified
    // against the file, so the file's own copies must be left standing
    // rather than overwritten with what the diff remembers them to be.
    const replacement = post.slice(lead, post.length - effTrail).map((l) => l.text);

    // End-of-file newline bookkeeping happens before the splice while the
    // match position still refers to the current file.
    const reachesEof = matchStart + matchLen === file.lines.length;
    if (hunk.noNewlineNew && !reachesEof) {
      throw new PatchApplyError(
        `Hunk ${hi + 1} declares that the new file ends without a newline, but its match at line ${matchStart + 1} is not at the end of the file (${file.lines.length - matchStart - matchLen} lines follow). The file must have gained lines after this point since the diff was generated, so honoring the marker would truncate the newline of a line that is no longer last. Regenerate the diff against the current file.`,
        'newlineConflict',
        hi,
      );
    }

    file.lines.splice(matchStart, matchLen, ...replacement);
    if (reachesEof) {
      if (hunk.noNewlineNew) {
        file.trailingNewline = false;
      } else if (effTrail === 0) {
        // The hunk rewrote through end of file and its new side carries no
        // marker, so the post-image ends with a newline. When trailing fuzz
        // left the file's own last lines in place, the file's existing
        // newline state stands, since those lines were never matched.
        file.trailingNewline = true;
      }
    }

    results.push({
      hunkIndex: hi,
      // With fuzz the untrimmed hunk start can sit above the first verified
      // line (even above line 1 when fuzz applied at the top of the file),
      // so the reported position is the first line actually matched.
      appliedAt: matchStart + 1,
      offset: found - recordedPos - delta,
      fuzz: usedFuzz,
    });

    drift = found - (recordedPos + delta);
    delta += post.length - pre.length;
    minPos = matchStart + replacement.length;
  }

  return { content: joinFile(file), hunks: results };
}
