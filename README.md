# patch-drift

Apply unified diff patches to files that have changed since the diff was generated. Hunks are located by their context, with GNU-patch-style offsets and fuzz, and the library refuses to apply anything it would have to guess about.

```ts
import { parsePatch, applyPatch } from 'patch-drift';

const [filePatch] = parsePatch(diffText);
const { content, hunks } = applyPatch(currentFileContent, filePatch);
// hunks[i] reports where each hunk landed: { appliedAt, offset, fuzz }
```

Zero runtime dependencies. Node 18 or newer.

## The bug the naive version has

A hunk header records pre-image line numbers:

```
@@ -8,3 +11,3 @@
 hotel
-india
+INDIA
 juliet
```

Those numbers are stale the moment anything moves. After hunk 1 inserts three lines, every later hunk's recorded start points three lines too high. If the target file also gained five unrelated lines at the top, the recorded numbers are eight lines off. And here is the vicious part: splicing lines into an array at a wrong index cannot fail. The naive applier writes the hunk over the wrong region, joins the lines back together, and returns success. The file is corrupted and nothing reported an error.

Test suites rarely catch this, because most suites apply patches to the exact file the diff was made from. On the pristine pre-image the recorded numbers are still true, so the naive applier and a correct one produce identical output. The suite stays green while the bug waits for the first target that drifted. The test suite in this repo contains that naive applier and demonstrates both halves: it agrees with `applyPatch` on pristine input and silently corrupts drifted input.

## How this library places a hunk

Recorded line numbers are treated as hints, never as answers.

**Context matching.** Each hunk's pre-image (its context lines plus its deleted lines) is matched against the actual file, line for line, by exact string equality. A hunk only applies where its pre-image actually exists.

**Expected position, then outward.** The search starts from the recorded start corrected by two running quantities: the net lines added or removed by hunks already applied (hunk 1 grew the file, so hunk 2's target moved), and the drift observed while placing the previous hunk (five pasted header lines shift every hunk by the same five lines, so the last observed offset is the best guess for the next one). From that expectation the search widens one line at a time, checking the position above and below at each distance, so the nearest match wins. A scan from the top of the file would systematically patch the first copy of any repeated block even when the diff meant the second; the outward search finds the copy the expectation points at.

**Fuzz only after exact fails everywhere.** If the exact pre-image matches nowhere in the allowed range, the match is relaxed one ring at a time: fuzz 1 ignores the outermost context line at each edge, fuzz 2 ignores two (the GNU patch default cap). Each fuzz level searches the whole range before the next level is allowed, because a weaker pattern must never win while a stronger one still has somewhere to match. Fuzz drops context lines only, never additions or deletions, and the file's own copies of the ignored context lines are left standing rather than overwritten with what the diff remembers them to be. The per-hunk report says how much fuzz was needed, so a caller can treat fuzzed applications with suspicion.

**Ambiguity is refused.** When the pattern matches at two positions the same distance from the expectation, the hunk is not applied at either one. The two placements produce different files, and picking one silently is exactly the corruption this library exists to prevent. The error names both line numbers and suggests regenerating the diff with more context. The same rule kills unanchored hunks: an insertion with no context and no deletions matches everywhere, so on a non-empty file it is refused instead of being dropped at the recorded number.

**Order is enforced.** Hunks describe disjoint regions in file order. A later hunk is never allowed to match above the region an earlier hunk replaced, even if that is the only place its context appears.

## The newline trap

`"\ No newline at end of file"` is an assertion about one byte, and naive split-and-join gets it wrong in both directions. `content.split('\n')` followed by `join('\n') + '\n'` emits a trailing newline the post-image forbids, and it also appends a newline to a file that never had one even when the patch never touched the end of the file.

Here the end-of-file newline is carried as data through the whole pipeline. A hunk that asserts the old file ends without a newline only matches at the end of a file that actually lacks one: `"charlie"` and `"charlie\n"` are different bytes, and treating them as equal would apply the hunk and silently flip the file's EOF convention. The reverse holds too: a pre-image that believes the last line has a newline does not match a file where it does not. And a hunk whose new side claims to end the file is refused with a clear error when drifted lines now follow the match, because honoring the marker would strip the newline from a line that is no longer last.

## Errors

Everything refuses loudly through two classes, `PatchParseError` and `PatchApplyError`, each carrying a stable `code` (`noMatch`, `ambiguous`, `unanchored`, `newlineConflict`, `countMismatch`, and so on) plus a message that says what went wrong, why it matters, and what to do. Branch on `code`; the messages are written for humans.

Parsing is strict for the same reason applying is: a hunk whose declared counts disagree with its body would splice the wrong number of lines later, so it is rejected up front with the patch line number.

## Known limitations

- **Line endings are bytes, not conventions.** A patch with LF lines will not match a file with CRLF lines, because `"foo\r"` and `"foo"` are different strings. Normalize before applying if you need to cross that boundary.
- **No reverse application and no already-applied detection.** GNU patch can notice a hunk was applied previously and offer to skip or reverse it; this library reports `noMatch` instead.
- **Equidistant ambiguity is detected; asymmetric coincidence is not.** If the context genuinely occurs at two places and one happens to be nearer the expectation, the nearer one wins, exactly as GNU patch behaves. More surrounding context in the diff is the real fix.
- **`applyPatch` works on one file's patch at a time.** `parsePatch` returns every file section in the diff; routing each `FilePatch` to its file's content is the caller's job, as is creating or deleting files on disk.
- **Zero-context insertion hunks (`diff -U0` output) are refused on non-empty files.** There is nothing to match, so applying at the recorded number would be a guess. Regenerate with context.

## Test

```bash
npm install
npm test   # 72 tests: drift, offsets, fuzz, ambiguity refusal, EOF newlines, parser strictness
```

The drift and newline suites include the naive splice-at-recorded-numbers applier and assert that it agrees with this library on pristine files and visibly corrupts drifted ones.

## License

MIT
