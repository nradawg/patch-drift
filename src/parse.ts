/**
 * Unified diff parser.
 *
 * The parser is strict on purpose. A hunk header declares how many old-side
 * and new-side lines the body contains, and the apply stage trusts those
 * numbers to slice the pre-image and post-image. A parser that shrugs at a
 * mismatch hands the apply stage a hunk whose declared shape and actual shape
 * disagree, and the damage surfaces later as a splice at the wrong width,
 * which is far harder to diagnose than a parse error with a line number.
 */

import { PatchParseError } from './errors.js';

export type HunkLineKind = 'context' | 'add' | 'del';

export interface HunkLine {
  kind: HunkLineKind;
  /** Line content without the leading marker character and without a newline. */
  text: string;
}

export interface Hunk {
  /** 1-based first old-side line, exactly as recorded in the @@ header. */
  oldStart: number;
  oldCount: number;
  /** 1-based first new-side line, exactly as recorded in the @@ header. */
  newStart: number;
  newCount: number;
  /** Optional section heading after the closing @@, e.g. a function name. */
  section: string;
  lines: HunkLine[];
  /** True when the old side of this hunk ends the file without a newline. */
  noNewlineOld: boolean;
  /** True when the new side of this hunk ends the file without a newline. */
  noNewlineNew: boolean;
}

export interface FilePatch {
  /** Path from the "---" header, or null when the old side is /dev/null (file creation). */
  oldPath: string | null;
  /** Path from the "+++" header, or null when the new side is /dev/null (file deletion). */
  newPath: string | null;
  hunks: Hunk[];
}

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: (.*))?$/;

/**
 * Strip "a/" or "b/" prefixes that git puts on paths, and map /dev/null to
 * null so creation and deletion are visible in the types instead of being a
 * magic string the caller has to know about.
 */
function parsePath(raw: string): string | null {
  // "--- a/foo.txt\t2024-01-01" style timestamps are separated by a tab.
  const tab = raw.indexOf('\t');
  const path = (tab >= 0 ? raw.slice(0, tab) : raw).trim();
  if (path === '/dev/null') return null;
  if (path.startsWith('a/') || path.startsWith('b/')) return path.slice(2);
  return path;
}

/**
 * Parse a unified diff into one FilePatch per file.
 *
 * Accepts plain unified diffs and git-style diffs. Lines that carry no
 * structural information ("diff --git", "index", mode lines) are skipped.
 * Everything inside a hunk body is validated against the declared counts.
 */
export function parsePatch(text: string): FilePatch[] {
  if (text.trim() === '') {
    throw new PatchParseError(
      'The patch text is empty. Nothing can be applied from it. Check that the diff was captured correctly, a common cause is redirecting the wrong stream or diffing two identical files.',
      'empty',
    );
  }

  // Split without inventing a trailing entry: a diff ending in "\n" would
  // otherwise produce a final empty string that looks like an empty context
  // line inside the last hunk.
  const rawLines = text.split('\n');
  if (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

  const patches: FilePatch[] = [];
  let current: FilePatch | null = null;
  let pendingOldPath: string | null | undefined;
  let i = 0;

  while (i < rawLines.length) {
    const line = rawLines[i];
    if (line === undefined) break;

    if (line.startsWith('--- ')) {
      pendingOldPath = parsePath(line.slice(4));
      i += 1;
      continue;
    }

    if (line.startsWith('+++ ')) {
      if (pendingOldPath === undefined) {
        throw new PatchParseError(
          `Line ${i + 1} is a "+++" header with no preceding "---" header. A file section needs both so the old and new paths are known. The diff is likely truncated at the top, regenerate or re-copy it.`,
          'badHeader',
          i + 1,
        );
      }
      current = { oldPath: pendingOldPath, newPath: parsePath(line.slice(4)), hunks: [] };
      patches.push(current);
      pendingOldPath = undefined;
      i += 1;
      continue;
    }

    if (line.startsWith('@@')) {
      const m = HUNK_HEADER.exec(line);
      if (m === null) {
        throw new PatchParseError(
          `Line ${i + 1} starts with "@@" but is not a valid hunk header: "${line}". Expected the form "@@ -oldStart,oldCount +newStart,newCount @@". The diff may have been word wrapped or edited by hand, regenerate it.`,
          'badHeader',
          i + 1,
        );
      }
      if (current === null) {
        throw new PatchParseError(
          `Line ${i + 1} is a hunk header but no "---" and "+++" file headers came before it, so there is no file to attach the hunk to. The diff is likely truncated, include the file headers.`,
          'badHeader',
          i + 1,
        );
      }
      // A count may be omitted in the header, in which case it is 1. This is
      // part of the format, not a malformed diff: "@@ -5 +5 @@" is common.
      const oldStart = Number(m[1]);
      const oldCount = m[2] === undefined ? 1 : Number(m[2]);
      const newStart = Number(m[3]);
      const newCount = m[4] === undefined ? 1 : Number(m[4]);
      const section = m[5] ?? '';
      i = parseHunkBody(rawLines, i + 1, current, {
        oldStart,
        oldCount,
        newStart,
        newCount,
        section,
      });
      continue;
    }

    // Anything else between file sections (diff --git, index, mode changes,
    // commit message text) carries no information the apply stage needs.
    i += 1;
  }

  if (patches.length === 0) {
    throw new PatchParseError(
      'No file headers were found in the patch text. A unified diff needs "---" and "+++" lines before its hunks. If this text came from "git log" or a chat message, the headers may have been stripped, regenerate the diff with "git diff" or "diff -u".',
      'badHeader',
    );
  }
  for (const p of patches) {
    if (p.hunks.length === 0) {
      throw new PatchParseError(
        `The file section for "${p.newPath ?? p.oldPath ?? 'unknown'}" has headers but no hunks. There is nothing to apply for it, which usually means the diff was truncated after the headers. Regenerate the diff.`,
        'badHeader',
      );
    }
  }
  return patches;
}

interface HeaderFields {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  section: string;
}

/**
 * Parse one hunk body starting at rawLines[start]. Returns the index of the
 * first line after the hunk. Consumes exactly as many old-side and new-side
 * lines as the header declared, then stops: trailing context belonging to
 * the next hunk or file must not be swallowed.
 */
function parseHunkBody(rawLines: string[], start: number, file: FilePatch, h: HeaderFields): number {
  const lines: HunkLine[] = [];
  let oldSeen = 0;
  let newSeen = 0;
  let noNewlineOld = false;
  let noNewlineNew = false;
  let i = start;

  while (i < rawLines.length && (oldSeen < h.oldCount || newSeen < h.newCount)) {
    const raw = rawLines[i];
    if (raw === undefined) break;

    if (raw.startsWith('\\')) {
      // "\ No newline at end of file" annotates the line directly above it.
      // Which side it belongs to depends on that line's kind: a deletion
      // marks the old file, an addition marks the new file, and a context
      // line is present in both files so it marks both.
      const prev = lines[lines.length - 1];
      if (prev === undefined) {
        throw new PatchParseError(
          `Line ${i + 1} is a "\\ No newline at end of file" marker with no hunk line above it to attach to. The marker only means something as an annotation on the previous line. The diff is malformed, regenerate it.`,
          'badMarker',
          i + 1,
        );
      }
      if (prev.kind === 'del' || prev.kind === 'context') {
        if (oldSeen !== h.oldCount) {
          throw new PatchParseError(
            `Line ${i + 1} marks a missing newline on an old-side line that is not the last old-side line of the hunk. Only the final line of a file can lack a newline, so a marker in the middle means the hunk body and its header disagree. Regenerate the diff.`,
            'badMarker',
            i + 1,
          );
        }
        noNewlineOld = true;
      }
      if (prev.kind === 'add' || prev.kind === 'context') {
        if (newSeen !== h.newCount) {
          throw new PatchParseError(
            `Line ${i + 1} marks a missing newline on a new-side line that is not the last new-side line of the hunk. Only the final line of a file can lack a newline, so a marker in the middle means the hunk body and its header disagree. Regenerate the diff.`,
            'badMarker',
            i + 1,
          );
        }
        noNewlineNew = true;
      }
      i += 1;
      continue;
    }

    const marker = raw[0];
    if (marker === ' ' || raw === '') {
      // An entirely empty line inside a hunk is an empty context line whose
      // trailing space was stripped somewhere in transit (mail clients and
      // some editors do this). Rejecting it would refuse a large share of
      // real-world patches, so it is accepted here, exactly as GNU patch
      // accepts it.
      lines.push({ kind: 'context', text: raw === '' ? '' : raw.slice(1) });
      oldSeen += 1;
      newSeen += 1;
    } else if (marker === '-') {
      lines.push({ kind: 'del', text: raw.slice(1) });
      oldSeen += 1;
    } else if (marker === '+') {
      lines.push({ kind: 'add', text: raw.slice(1) });
      newSeen += 1;
    } else {
      throw new PatchParseError(
        `Line ${i + 1} inside a hunk starts with "${marker ?? ''}" but hunk lines must start with " ", "+", "-", or "\\". The hunk header declared more lines than the body provides, so either the diff was truncated or a line lost its marker character. Regenerate the diff rather than editing it by hand.`,
        'badHunkLine',
        i + 1,
      );
    }
    i += 1;
  }

  // A trailing marker can still follow after both counts are satisfied.
  const after = rawLines[i];
  if (after !== undefined && after.startsWith('\\')) {
    const prev = lines[lines.length - 1];
    if (prev !== undefined) {
      if (prev.kind === 'del' || prev.kind === 'context') noNewlineOld = true;
      if (prev.kind === 'add' || prev.kind === 'context') noNewlineNew = true;
    }
    i += 1;
  }

  if (oldSeen !== h.oldCount || newSeen !== h.newCount) {
    throw new PatchParseError(
      `The hunk at old line ${h.oldStart} declares ${h.oldCount} old and ${h.newCount} new lines but its body contains ${oldSeen} old and ${newSeen} new. Applying a hunk whose declared and actual shapes disagree would splice the wrong number of lines, so it is refused at parse time. The diff was likely truncated or word wrapped, regenerate it.`,
      'countMismatch',
    );
  }

  file.hunks.push({
    oldStart: h.oldStart,
    oldCount: h.oldCount,
    newStart: h.newStart,
    newCount: h.newCount,
    section: h.section,
    lines,
    noNewlineOld,
    noNewlineNew,
  });
  return i;
}
