---
id: BASE-0006
title: Paid answers are never lost; a half-written last line is repaired, and answers for removed prompts are moved aside
status: accepted
date: 2026-11-26
area: recorder
linear: FIN-13
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

`answers.jsonl` is appended to as answers arrive, and compacted at the end of every run. Each answer costs money, and once a fine-tuned model is retired it can never be recorded again. Two cases in the first design of the store could lose answers:

1. **A half-written last line.** A crash or a forced exit (a second Ctrl-C) mid-write leaves the file ending in part of a line with no newline. Skipping that line when reading isn't enough: the next run appends its first record onto the same line. The two become one invalid line, and the new answer is lost.
2. **A shorter prompts file.** Compaction kept only records whose `id` is in the current prompts file. A customer who records 1,000 prompts, then re-runs with a 10-line file to retry a few failures, would lose 990 paid answers.

## Decision

1. **Repair the tail before appending.** When the store opens and `answers.jsonl` doesn't end with `\n`: if the last line is a complete record that only lacks its newline, the newline is added and the record is kept. Otherwise the partial line is cut off, with a warning that gives its line number (never its content), and that prompt is sent again.
2. **Move, don't delete.** At compaction, records whose `id` isn't in the current prompts file move to `answers.removed.jsonl`, with a warning giving the count. The file is read back on every run: a prompt that comes back is restored to `answers.jsonl` without being sent again. It's rewritten at compaction with one record per `id`, using the same temp-file, fsync and rename as `answers.jsonl`, and removed when empty. When an `id` is in both files, `answers.jsonl` wins. It's a side file outside the v1 format contract (FORMAT.md, "Output folder").

   **Write order at compaction:** every record must be in at least one file at every moment. So (a) the side file is written first, gaining the moved records and keeping the ones being restored; (b) `answers.jsonl` is rewritten; (c) only then do restored records leave the side file. A crash between any two steps can only leave a record in both files, never in neither.

Also, saved answers whose `request.model` differs from `--model` stop the run with exit 2 before anything is changed. This works even when `manifest.json` is missing, for example after a crash before it was written.

## Alternatives considered

- **Skip the partial line only on read** (the first design): rejected for the reason above.
- **Always cut the partial line:** rejected. A record missing only its newline is a complete, paid answer.
- **Delete records for removed prompts** (the first design): rejected; it destroys paid answers.
- **Keep them in `answers.jsonl`:** rejected. The scorer would see answers for prompts that aren't in the test set, and `answers.jsonl` would no longer match the prompts file.
- **Append-only `answers.removed.jsonl` that is never read:** rejected. Re-adding the prompts would pay for them again, and the file would collect duplicates on every shrink and regrow.

## Consequences

- Deleting a prompt line never costs money to undo.
- A run can print a "moved" or "restored" message after compaction.
- Up to three writes at compaction. A crash between them can leave an `id` in both files, which is harmless because `answers.jsonl` wins. test/answers-store.test.js forces a failure at the first and second writes and checks nothing is lost; a failure at the third only leaves a duplicate.

## Assumptions

- Records are appended as one `JSON.stringify(record) + "\n"` write each, so a crash damages at most the last line.
- `request.model` in saved records is always the `--model` they were sent with (FIN-11).

## Revisit when

- `answers.removed.jsonl` needs to be part of the format (for example, if the scorer should report removed prompts).

## References

- src/answers-store.js, src/run.js (moved from bin/fineport-baseline.js in FIN-18)
- test/answers-store.test.js, test/cli-run.test.js
- FORMAT.md, "Output folder" and "answers.jsonl"

## Revisions

- 2026-11-26: write order at compaction spelled out (side file first, restored records removed last), from the PR #15 review.
