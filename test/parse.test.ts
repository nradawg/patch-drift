import { describe, expect, it } from 'vitest';
import { parsePatch, PatchParseError } from '../src/index.js';

/** Build diff text from lines with an exact trailing newline. */
const d = (...lines: string[]) => lines.join('\n') + '\n';

describe('parsePatch: structure', () => {
  it('parses a simple single-hunk diff', () => {
    const patches = parsePatch(
      d('--- a/file.txt', '+++ b/file.txt', '@@ -1,3 +1,3 @@', ' alpha', '-bravo', '+BRAVO', ' charlie'),
    );
    expect(patches).toHaveLength(1);
    const p = patches[0]!;
    expect(p.oldPath).toBe('file.txt');
    expect(p.newPath).toBe('file.txt');
    expect(p.hunks).toHaveLength(1);
    const h = p.hunks[0]!;
    expect(h.oldStart).toBe(1);
    expect(h.oldCount).toBe(3);
    expect(h.newStart).toBe(1);
    expect(h.newCount).toBe(3);
    expect(h.lines).toEqual([
      { kind: 'context', text: 'alpha' },
      { kind: 'del', text: 'bravo' },
      { kind: 'add', text: 'BRAVO' },
      { kind: 'context', text: 'charlie' },
    ]);
  });

  it('keeps paths without a/ b/ prefixes untouched', () => {
    const patches = parsePatch(d('--- src/deep/x.ts', '+++ src/deep/x.ts', '@@ -1,1 +1,1 @@', '-a', '+b'));
    expect(patches[0]!.oldPath).toBe('src/deep/x.ts');
  });

  it('maps /dev/null on the old side to null (file creation)', () => {
    const patches = parsePatch(d('--- /dev/null', '+++ b/new.txt', '@@ -0,0 +1,2 @@', '+first', '+second'));
    expect(patches[0]!.oldPath).toBeNull();
    expect(patches[0]!.newPath).toBe('new.txt');
    expect(patches[0]!.hunks[0]!.oldCount).toBe(0);
  });

  it('maps /dev/null on the new side to null (file deletion)', () => {
    const patches = parsePatch(d('--- a/gone.txt', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b'));
    expect(patches[0]!.newPath).toBeNull();
  });

  it('defaults an omitted count to 1', () => {
    const patches = parsePatch(d('--- a/f', '+++ b/f', '@@ -5 +5 @@', '-x', '+y'));
    const h = patches[0]!.hunks[0]!;
    expect(h.oldCount).toBe(1);
    expect(h.newCount).toBe(1);
  });

  it('captures the section heading after the closing @@', () => {
    const patches = parsePatch(d('--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@ function greet()', ' a', '-b', '+c', ' d'));
    expect(patches[0]!.hunks[0]!.section).toBe('function greet()');
  });

  it('treats a completely empty body line as an empty context line', () => {
    const patches = parsePatch(d('--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@', ' a', '', '-b', '+c'));
    expect(patches[0]!.hunks[0]!.lines[1]).toEqual({ kind: 'context', text: '' });
  });

  it('skips git noise lines between file sections', () => {
    const patches = parsePatch(
      d(
        'diff --git a/f b/f',
        'index 0123abc..0456def 100644',
        '--- a/f',
        '+++ b/f',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
      ),
    );
    expect(patches).toHaveLength(1);
  });

  it('parses multiple file sections into multiple FilePatch objects', () => {
    const patches = parsePatch(
      d(
        '--- a/one.txt',
        '+++ b/one.txt',
        '@@ -1,1 +1,1 @@',
        '-a',
        '+b',
        '--- a/two.txt',
        '+++ b/two.txt',
        '@@ -1,1 +1,1 @@',
        '-c',
        '+d',
      ),
    );
    expect(patches.map((p) => p.newPath)).toEqual(['one.txt', 'two.txt']);
  });

  it('strips tab-separated timestamps from header paths', () => {
    const patches = parsePatch(
      d('--- a/f.txt\t2024-01-01 10:00:00', '+++ b/f.txt\t2024-01-02 10:00:00', '@@ -1,1 +1,1 @@', '-a', '+b'),
    );
    expect(patches[0]!.oldPath).toBe('f.txt');
    expect(patches[0]!.newPath).toBe('f.txt');
  });

  it('parses several hunks for one file in order', () => {
    const patches = parsePatch(
      d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-a', '+A', '@@ -9,1 +9,1 @@', '-z', '+Z'),
    );
    expect(patches[0]!.hunks.map((h) => h.oldStart)).toEqual([1, 9]);
  });
});

describe('parsePatch: no-newline markers', () => {
  it('marks the old side when the marker follows a deletion', () => {
    const h = parsePatch(d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-end', '\\ No newline at end of file', '+end'))[0]!
      .hunks[0]!;
    expect(h.noNewlineOld).toBe(true);
    expect(h.noNewlineNew).toBe(false);
  });

  it('marks the new side when the marker follows an addition', () => {
    const h = parsePatch(d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-end', '+end', '\\ No newline at end of file'))[0]!
      .hunks[0]!;
    expect(h.noNewlineOld).toBe(false);
    expect(h.noNewlineNew).toBe(true);
  });

  it('marks both sides when both carry a marker', () => {
    const h = parsePatch(
      d(
        '--- a/f',
        '+++ b/f',
        '@@ -1,2 +1,2 @@',
        ' keep',
        '-end',
        '\\ No newline at end of file',
        '+end!',
        '\\ No newline at end of file',
      ),
    )[0]!.hunks[0]!;
    expect(h.noNewlineOld).toBe(true);
    expect(h.noNewlineNew).toBe(true);
  });

  it('marks both sides when the marker follows a trailing context line', () => {
    const h = parsePatch(
      d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', '-a', '+A', ' end', '\\ No newline at end of file'),
    )[0]!.hunks[0]!;
    expect(h.noNewlineOld).toBe(true);
    expect(h.noNewlineNew).toBe(true);
  });
});

describe('parsePatch: refusals', () => {
  const codeOf = (text: string): string => {
    try {
      parsePatch(text);
    } catch (e) {
      if (e instanceof PatchParseError) return e.code;
      throw e;
    }
    return 'no error';
  };

  it('refuses empty patch text', () => {
    expect(codeOf('')).toBe('empty');
    expect(codeOf('   \n  \n')).toBe('empty');
  });

  it('refuses text with no file headers at all', () => {
    expect(codeOf('hello, this is not a diff\n')).toBe('badHeader');
  });

  it('refuses a hunk header with no file headers before it', () => {
    expect(codeOf(d('@@ -1,1 +1,1 @@', '-a', '+b'))).toBe('badHeader');
  });

  it('refuses a +++ header with no preceding ---', () => {
    expect(codeOf(d('+++ b/f', '@@ -1,1 +1,1 @@', '-a', '+b'))).toBe('badHeader');
  });

  it('refuses a malformed @@ header', () => {
    expect(codeOf(d('--- a/f', '+++ b/f', '@@ -x,3 +1,3 @@', ' a'))).toBe('badHeader');
  });

  it('refuses a hunk whose body disagrees with its declared counts', () => {
    expect(codeOf(d('--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@', ' a', '-b', '+c'))).toBe('countMismatch');
  });

  it('refuses a body line with an unknown marker character', () => {
    expect(codeOf(d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', ' a', '*b'))).toBe('badHunkLine');
  });

  it('refuses a no-newline marker with no line above it', () => {
    expect(codeOf(d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '\\ No newline at end of file', '-a', '+b'))).toBe(
      'badMarker',
    );
  });

  it('refuses a no-newline marker that is not on the last line of its side', () => {
    expect(
      codeOf(
        d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', '-a', '\\ No newline at end of file', '-b', '+x', '+y'),
      ),
    ).toBe('badMarker');
  });

  it('refuses a file section with headers but no hunks', () => {
    expect(codeOf(d('--- a/f', '+++ b/f'))).toBe('badHeader');
  });

  it('does not invent a hunk line from the trailing newline of the patch text', () => {
    // The diff text ends with "\n". A split that keeps the final empty
    // string would see one context line too many and fail the count check.
    const patches = parsePatch(d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', ' a', '-b', '+c'));
    expect(patches[0]!.hunks[0]!.lines).toHaveLength(3);
  });
});
