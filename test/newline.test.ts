import { describe, expect, it } from 'vitest';
import { applyPatch, parsePatch, PatchApplyError } from '../src/index.js';
import type { FilePatch } from '../src/index.js';

const d = (...lines: string[]) => lines.join('\n') + '\n';
const single = (text: string) => parsePatch(text)[0]!;

/** Same naive applier as in drift.test.ts, for the newline trap. */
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

describe('end-of-file newline handling', () => {
  const eofDiff = d(
    '--- a/f',
    '+++ b/f',
    '@@ -2,2 +2,2 @@',
    ' bravo',
    '-charlie',
    '\\ No newline at end of file',
    '+charlie!',
    '\\ No newline at end of file',
  );

  it('does not emit a trailing newline the post-image forbids', () => {
    const r = applyPatch('alpha\nbravo\ncharlie', single(eofDiff));
    expect(r.content).toBe('alpha\nbravo\ncharlie!');
  });

  it('naive split-and-join invents the forbidden trailing newline', () => {
    // The classic trap: split('\n') and join('\n') plus a blanket final
    // newline. The naive result differs from the post-image by exactly one
    // byte, and nothing about the apply step reported a problem.
    const naive = naiveApply('alpha\nbravo\ncharlie', single(eofDiff));
    expect(naive).toBe('alpha\nbravo\ncharlie!\n');
    expect(naive).not.toBe(applyPatch('alpha\nbravo\ncharlie', single(eofDiff)).content);
  });

  it('adds a final newline when the new side has one and the old did not', () => {
    const patch = single(
      d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-end', '\\ No newline at end of file', '+end'),
    );
    expect(applyPatch('end', patch).content).toBe('end\n');
  });

  it('removes the final newline when the new side lacks one', () => {
    const patch = single(
      d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-end', '+end', '\\ No newline at end of file'),
    );
    expect(applyPatch('end\n', patch).content).toBe('end');
  });

  it('refuses when the patch asserts no final newline but the file has one', () => {
    // "charlie" and "charlie\n" are different bytes. Matching them as equal
    // would apply the hunk and silently flip the file's EOF convention.
    try {
      applyPatch('alpha\nbravo\ncharlie\n', single(eofDiff));
      expect.unreachable('expected a PatchApplyError');
    } catch (e) {
      expect(e).toBeInstanceOf(PatchApplyError);
      expect((e as PatchApplyError).code).toBe('noMatch');
    }
  });

  it('refuses when the file lacks a final newline the patch believes is there', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', ' alpha', '-bravo', '+BRAVO'));
    try {
      applyPatch('alpha\nbravo', patch);
      expect.unreachable('expected a PatchApplyError');
    } catch (e) {
      expect((e as PatchApplyError).code).toBe('noMatch');
    }
  });

  it('preserves a missing final newline when the patch never touches the end', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,2 +1,2 @@', '-top', '+TOP', ' mid'));
    const r = applyPatch('top\nmid\nbot', patch);
    expect(r.content).toBe('TOP\nmid\nbot');
    // The naive join appends a newline the file never had.
    expect(naiveApply('top\nmid\nbot', patch)).toBe('TOP\nmid\nbot\n');
  });

  it('refuses when the new side claims to end the file but lines follow the match', () => {
    // The diff removed the trailing newline of what used to be the last
    // line, but the target gained lines below it. Honoring the marker
    // would strip the newline from a line that is no longer last.
    const patch = single(
      d('--- a/f', '+++ b/f', '@@ -1,1 +1,1 @@', '-end', '+end', '\\ No newline at end of file'),
    );
    try {
      applyPatch('end\nmore\n', patch);
      expect.unreachable('expected a PatchApplyError');
    } catch (e) {
      expect((e as PatchApplyError).code).toBe('newlineConflict');
    }
  });

  it('locates a no-newline hunk correctly after the file drifted', () => {
    const r = applyPatch('h1\nh2\nh3\nalpha\nbravo\ncharlie', single(eofDiff));
    expect(r.content).toBe('h1\nh2\nh3\nalpha\nbravo\ncharlie!');
    expect(r.hunks[0]!.offset).toBe(3);
  });

  it('creates a file whose content ends without a newline', () => {
    const patch = single(
      d('--- /dev/null', '+++ b/f', '@@ -0,0 +1,2 @@', '+first', '+second', '\\ No newline at end of file'),
    );
    expect(applyPatch('', patch).content).toBe('first\nsecond');
  });

  it('creates a file whose content ends with a newline', () => {
    const patch = single(d('--- /dev/null', '+++ b/f', '@@ -0,0 +1,1 @@', '+only'));
    expect(applyPatch('', patch).content).toBe('only\n');
  });

  it('carries blank lines through matching and application', () => {
    const patch = single(d('--- a/f', '+++ b/f', '@@ -1,3 +1,3 @@', ' a', '', '-b', '+B'));
    expect(applyPatch('a\n\nb\n', patch).content).toBe('a\n\nB\n');
  });

  it('deletes a newline-terminated file down to truly empty content', () => {
    const patch = single(d('--- a/f', '+++ /dev/null', '@@ -1,1 +0,0 @@', '-solo'));
    expect(applyPatch('solo\n', patch).content).toBe('');
  });
});
