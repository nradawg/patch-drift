import { describe, expect, it } from 'vitest';
import { applyPatch, parsePatch, PatchApplyError } from '../src/index.js';
import type { FilePatch } from '../src/index.js';

const d = (...lines: string[]) => lines.join('\n') + '\n';
const file = (...lines: string[]) => lines.join('\n') + '\n';
const single = (text: string) => parsePatch(text)[0]!;

/**
 * The naive implementation this library exists to replace: splice each hunk
 * at its recorded line number and join with a newline. It is what most
 * quick patch appliers do, it passes every test that only patches pristine
 * files, and it corrupts silently the moment the target drifts, because
 * writing into an array at a wrong index cannot fail.
 */
function naiveApply(content: string, patch: FilePatch): string {
  const lines = content.split('\n');
  if (lines[lines.length - 1] === '') lines.pop();
  for (const hunk of patch.hunks) {
    const post = hunk.lines.filter((l) => l.kind !== 'del').map((l) => l.text);
    const at = hunk.newCount === 0 ? hunk.newStart : hunk.newStart - 1;
    lines.splice(at, hunk.oldCount, ...post);
  }
  return lines.join('\n') + '\n';
}

// The diff was generated against this file. Hunk 1 inserts three lines
// after "charlie", hunk 2 rewrites "india". Because hunk headers record
// pre-image numbers, hunk 2's recorded start is stale the moment hunk 1
// runs, and stale again when the target grows five unrelated header lines.
const pristine = file(
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
);

const diffText = d(
  '--- a/f',
  '+++ b/f',
  '@@ -2,4 +2,7 @@',
  ' bravo',
  ' charlie',
  '+one',
  '+two',
  '+three',
  ' delta',
  ' echo',
  '@@ -8,3 +11,3 @@',
  ' hotel',
  '-india',
  '+INDIA',
  ' juliet',
);

const pristineResult = file(
  'alpha',
  'bravo',
  'charlie',
  'one',
  'two',
  'three',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'INDIA',
  'juliet',
);

const drifted = file(
  'header 1',
  'header 2',
  'header 3',
  'header 4',
  'header 5',
  'alpha',
  'bravo',
  'charlie',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'india',
  'juliet',
);

const driftedResult = file(
  'header 1',
  'header 2',
  'header 3',
  'header 4',
  'header 5',
  'alpha',
  'bravo',
  'charlie',
  'one',
  'two',
  'three',
  'delta',
  'echo',
  'foxtrot',
  'golf',
  'hotel',
  'INDIA',
  'juliet',
);

describe('the hardest correctness problem: stale hunk positions', () => {
  it('naive splice and this library agree on the pristine file', () => {
    // This is why pristine-only test suites stay green over a broken
    // applier: on the exact pre-image the recorded numbers are still true.
    const patch = single(diffText);
    expect(naiveApply(pristine, patch)).toBe(pristineResult);
    expect(applyPatch(pristine, patch).content).toBe(pristineResult);
  });

  it('naive splice corrupts the drifted file while reporting nothing', () => {
    const patch = single(diffText);
    const naive = naiveApply(drifted, patch);
    // No exception was thrown, the output is simply the wrong file: the
    // hunks were spliced over the header lines instead of their targets.
    expect(naive).not.toBe(driftedResult);
    expect(naive).toContain('one');
    expect(naive.split('\n').indexOf('one')).not.toBe(driftedResult.split('\n').indexOf('one'));
  });

  it('context matching applies both hunks correctly to the drifted file', () => {
    const r = applyPatch(drifted, single(diffText));
    expect(r.content).toBe(driftedResult);
  });

  it('reports the observed drift as a per-hunk offset', () => {
    const r = applyPatch(drifted, single(diffText));
    expect(r.hunks).toEqual([
      { hunkIndex: 0, appliedAt: 7, offset: 5, fuzz: 0 },
      { hunkIndex: 1, appliedAt: 16, offset: 5, fuzz: 0 },
    ]);
  });

  it('accounts for lines earlier hunks inserted when placing later hunks', () => {
    // On the pristine file hunk 2 must land 3 lines below its recorded
    // position in the evolving buffer, purely because hunk 1 grew the file.
    // Offset stays 0: the file itself had not drifted.
    const r = applyPatch(pristine, single(diffText));
    expect(r.hunks[1]!.offset).toBe(0);
    expect(r.hunks[1]!.appliedAt).toBe(11);
  });

  it('handles drift introduced between the hunks', () => {
    const target = file(
      'alpha',
      'bravo',
      'charlie',
      'delta',
      'echo',
      'wedge 1',
      'wedge 2',
      'foxtrot',
      'golf',
      'hotel',
      'india',
      'juliet',
    );
    const r = applyPatch(target, single(diffText));
    expect(r.content).toBe(
      file(
        'alpha',
        'bravo',
        'charlie',
        'one',
        'two',
        'three',
        'delta',
        'echo',
        'wedge 1',
        'wedge 2',
        'foxtrot',
        'golf',
        'hotel',
        'INDIA',
        'juliet',
      ),
    );
    expect(r.hunks.map((h) => h.offset)).toEqual([0, 2]);
  });

  it('handles negative drift when the file lost lines above the hunks', () => {
    const target = file('bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel', 'india', 'juliet');
    const r = applyPatch(target, single(diffText));
    expect(r.hunks.map((h) => h.offset)).toEqual([-1, -1]);
    expect(r.content).toContain('INDIA');
  });
});

describe('fuzz: relaxing context only after exact search fails', () => {
  const fuzzDiff = d(
    '--- a/f',
    '+++ b/f',
    '@@ -1,5 +1,5 @@',
    ' c1',
    ' c2',
    '-old',
    '+new',
    ' c3',
    ' c4',
  );

  it('applies with fuzz 1 when one outermost context line changed', () => {
    const r = applyPatch(file('CHANGED', 'c2', 'old', 'c3', 'c4'), single(fuzzDiff));
    expect(r.content).toBe(file('CHANGED', 'c2', 'new', 'c3', 'c4'));
    expect(r.hunks[0]!.fuzz).toBe(1);
  });

  it('applies with fuzz 2 when both outermost rings changed', () => {
    const r = applyPatch(file('X', 'Y', 'old', 'c3', 'Z'), single(fuzzDiff));
    expect(r.content).toBe(file('X', 'Y', 'new', 'c3', 'Z'));
    expect(r.hunks[0]!.fuzz).toBe(2);
  });

  it('leaves the file\'s own copies of ignored context lines in place', () => {
    // The trimmed context was never verified against the file, so the
    // file's own lines must survive, not be overwritten with what the
    // diff remembers them to be.
    const r = applyPatch(file('CHANGED', 'c2', 'old', 'c3', 'c4'), single(fuzzDiff));
    expect(r.content).toContain('CHANGED');
    expect(r.content).not.toContain('c1');
  });

  it('never relaxes deleted lines, only context', () => {
    // The deletion target itself changed. No amount of fuzz may match,
    // because fuzz drops context lines, and deleting a line that is not
    // the recorded one would remove content the diff never touched.
    expect(() => applyPatch(file('c1', 'c2', 'DIFFERENT', 'c3', 'c4'), single(fuzzDiff), { maxFuzz: 5 })).toThrow(
      PatchApplyError,
    );
  });

  it('respects maxFuzz 0 and refuses what only fuzz could place', () => {
    try {
      applyPatch(file('CHANGED', 'c2', 'old', 'c3', 'c4'), single(fuzzDiff), { maxFuzz: 0 });
      expect.unreachable('expected a PatchApplyError');
    } catch (e) {
      expect((e as PatchApplyError).code).toBe('noMatch');
    }
  });

  it('prefers an exact match far away over a fuzzy match nearby', () => {
    // Near the recorded position sits a decoy that fuzz 1 would accept.
    // The exact region sits nine lines below. Exact search must exhaust
    // the whole file before any fuzz level is allowed, so the far exact
    // match wins and the report shows fuzz 0.
    const target = file('DECOY', 'c2', 'old', 'c3', 'DECOY2', 'pad1', 'pad2', 'pad3', 'pad4', 'c1', 'c2', 'old', 'c3', 'c4');
    const r = applyPatch(target, single(fuzzDiff));
    expect(r.hunks[0]!.fuzz).toBe(0);
    expect(r.hunks[0]!.appliedAt).toBe(10);
    expect(r.content).toBe(
      file('DECOY', 'c2', 'old', 'c3', 'DECOY2', 'pad1', 'pad2', 'pad3', 'pad4', 'c1', 'c2', 'new', 'c3', 'c4'),
    );
  });

  it('refuses equidistant duplicates even at a fuzz level', () => {
    // At fuzz 1 the pattern shrinks to [c2, old, c3], which appears twice,
    // equidistant from the expectation. A weaker pattern must not also get
    // to guess between its matches.
    const target = file('A', 'c2', 'old', 'c3', 'B', 'mid', 'C', 'c2', 'old', 'c3', 'D');
    const patch = single(
      d('--- a/f', '+++ b/f', '@@ -4,5 +4,5 @@', ' c1', ' c2', '-old', '+new', ' c3', ' c4'),
    );
    try {
      applyPatch(target, patch);
      expect.unreachable('expected a PatchApplyError');
    } catch (e) {
      expect((e as PatchApplyError).code).toBe('ambiguous');
    }
  });
});
