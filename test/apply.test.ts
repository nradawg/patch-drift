import { describe, expect, it } from 'vitest';
import { applyPatch, parsePatch, PatchApplyError } from '../src/index.js';

const d = (...lines: string[]) => lines.join('\n') + '\n';
const file = (...lines: string[]) => lines.join('\n') + '\n';

const single = (text: string) => parsePatch(text)[0]!;

const codeOf = (fn: () => unknown): string => {
  try {
    fn();
  } catch (e) {
    if (e instanceof PatchApplyError) return e.code;
    throw e;
  }
  return 'no error';
};

describe('applyPatch: pristine files', () => {
  it('applies a single hunk exactly where recorded, offset 0 and fuzz 0', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@', ' alpha', '-bravo', '+BRAVO', ' charlie'));
    const r = applyPatch(file('alpha', 'bravo', 'charlie'), patch);
    expect(r.content).toBe(file('alpha', 'BRAVO', 'charlie'));
    expect(r.hunks).toEqual([{ hunkIndex: 0, appliedAt: 1, offset: 0, fuzz: 0 }]);
  });

  it('applies multiple hunks in order', () => {
    const patch = single(
      d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', '-a', '+A', ' b', '@@ -5,2 +5,2 @@', ' e', '-f', '+F'),
    );
    const r = applyPatch(file('a', 'b', 'c', 'd', 'e', 'f'), patch);
    expect(r.content).toBe(file('A', 'b', 'c', 'd', 'e', 'F'));
    expect(r.hunks.map((h) => h.offset)).toEqual([0, 0]);
  });

  it('applies an insertion hunk with context', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,2 +1,3 @@', ' a', '+new', ' b'));
    expect(applyPatch(file('a', 'b'), patch).content).toBe(file('a', 'new', 'b'));
  });

  it('applies a pure deletion hunk', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,3 +1,2 @@', ' a', '-b', ' c'));
    expect(applyPatch(file('a', 'b', 'c'), patch).content).toBe(file('a', 'c'));
  });

  it('replaces the first line of the file', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', '-a', '+A', ' b'));
    expect(applyPatch(file('a', 'b'), patch).content).toBe(file('A', 'b'));
  });

  it('replaces the last line of the file', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -2,2 +2,2 @@', ' b', '-c', '+C'));
    expect(applyPatch(file('a', 'b', 'c'), patch).content).toBe(file('a', 'b', 'C'));
  });

  it('deletes the whole file down to empty content', () => {
    const patch = single(d('--- a/f', '+++ /dev/null', '@@ -1,2 +0,0 @@', '-a', '-b'));
    expect(applyPatch(file('a', 'b'), patch).content).toBe('');
  });

  it('creates a file from empty content', () => {
    const patch = single(d('--- /dev/null', '+++ b/f', '@@ -0,0 +1,2 @@', '+first', '+second'));
    expect(applyPatch('', patch).content).toBe(file('first', 'second'));
  });

  it('reports appliedAt as a 1-based line number', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -3,2 +3,2 @@', ' c', '-x', '+X'));
    const r = applyPatch(file('a', 'b', 'c', 'x'), patch);
    expect(r.hunks[0]!.appliedAt).toBe(3);
  });
});

describe('applyPatch: refusals', () => {
  it('refuses when the context matches nowhere, naming the hunk', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@', ' one', '-two', '+TWO', ' three'));
    try {
      applyPatch(file('completely', 'different', 'content'), patch);
      expect.unreachable('expected a PatchApplyError');
    } catch (e) {
      expect(e).toBeInstanceOf(PatchApplyError);
      expect((e as PatchApplyError).code).toBe('noMatch');
      expect((e as PatchApplyError).hunkIndex).toBe(0);
    }
  });

  it('refuses when the context matches at two equidistant positions', () => {
    // The block [x, y] appears at lines 1 and 7. The recorded position
    // points exactly between them, so neither candidate is nearer.
    const patch = single(d('--- a/f', '+++ b/f', '@@ -4,2 +4,2 @@', ' x', '-y', '+Y'));
    const target = file('x', 'y', 'a', 'b', 'c', 'd', 'x', 'y');
    expect(codeOf(() => applyPatch(target, patch))).toBe('ambiguous');
  });

  it('takes the nearer match when candidate distances differ', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -4,2 +4,2 @@', ' x', '-y', '+Y'));
    const target = file('a', 'x', 'y', 'b', 'c', 'd', 'x', 'y');
    const r = applyPatch(target, patch);
    // Recorded position is line 4, the occurrence at line 2 is distance 2,
    // the one at line 7 is distance 3.
    expect(r.content).toBe(file('a', 'x', 'Y', 'b', 'c', 'd', 'x', 'y'));
    expect(r.hunks[0]!.offset).toBe(-2);
  });

  it('prefers the intended later duplicate over the first one in the file', () => {
    // A scan from the top would always patch the first copy of a repeated
    // block. The recorded position points at the second copy, so the
    // outward search finds the second copy first.
    const patch = single(d('--- a/f', '+++ b/f', '@@ -7,2 +7,2 @@', ' x', '-y', '+Y'));
    const target = file('x', 'y', 'a', 'b', 'c', 'd', 'x', 'y');
    const r = applyPatch(target, patch);
    expect(r.content).toBe(file('x', 'y', 'a', 'b', 'c', 'd', 'x', 'Y'));
    expect(r.hunks[0]!.appliedAt).toBe(7);
  });

  it('refuses an insertion hunk with no context on a non-empty file', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -3,0 +4,1 @@', '+inserted'));
    expect(codeOf(() => applyPatch(file('a', 'b', 'c', 'd', 'e'), patch))).toBe('unanchored');
  });

  it('refuses when a later hunk only matches above an earlier hunk', () => {
    // In the target the two blocks swapped places. Hunk 1 lands on the
    // second block, and hunk 2's only match now sits above it. Applying it
    // there would invert the order the diff described, so it must refuse.
    const patch = single(
      d(
        '--- a/f',
        '+++ b/f',
        '@@ -1,3 +1,3 @@',
        ' aa',
        '-bb',
        '+BB',
        ' cc',
        '@@ -4,3 +4,3 @@',
        ' dd',
        '-ee',
        '+EE',
        ' ff',
      ),
    );
    const target = file('dd', 'ee', 'ff', 'aa', 'bb', 'cc');
    try {
      applyPatch(target, patch);
      expect.unreachable('expected a PatchApplyError');
    } catch (e) {
      expect((e as PatchApplyError).code).toBe('noMatch');
      expect((e as PatchApplyError).hunkIndex).toBe(1);
    }
  });

  it('respects maxOffset and refuses a match beyond it', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', ' x', '-y', '+Y'));
    const target = file('a', 'b', 'c', 'd', 'e', 'f', 'g', 'x', 'y');
    expect(applyPatch(target, patch).hunks[0]!.offset).toBe(7);
    expect(codeOf(() => applyPatch(target, patch, { maxOffset: 3 }))).toBe('noMatch');
  });

  it('refuses a fractional or negative maxFuzz', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-a', '+b'));
    expect(codeOf(() => applyPatch(file('a'), patch, { maxFuzz: -1 }))).toBe('badConfig');
    expect(codeOf(() => applyPatch(file('a'), patch, { maxFuzz: 1.5 }))).toBe('badConfig');
  });

  it('refuses a negative maxOffset', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-a', '+b'));
    expect(codeOf(() => applyPatch(file('a'), patch, { maxOffset: -2 }))).toBe('badConfig');
  });

  it('accepts maxOffset 0 as "recorded position only"', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', ' a', '-b', '+B'));
    expect(applyPatch(file('a', 'b'), patch, { maxOffset: 0 }).content).toBe(file('a', 'B'));
    expect(codeOf(() => applyPatch(file('pad', 'a', 'b'), patch, { maxOffset: 0 }))).toBe('noMatch');
  });
});
