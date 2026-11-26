---
id: BASE-0007
title: Repeat sample defaults to 100 prompts, ranked per prompt so the sample stays stable
status: accepted
date: 2026-11-26
area: recorder
linear: FIN-26
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

After the main run, the recorder re-asks a sample of answered prompts with exactly the same request (`--repeat`). The scorer uses the result as the old model's noise floor: how often it disagrees with itself. A comparison verdict that uses a threshold of about 2 percentage points needs that noise floor measured at least that finely. It can only be measured while the old model still exists.

The first design defaulted `--repeat` to 20, and chose the sample by shuffling the `ok` records.

## Decision

**Default `--repeat 100`**, capped at the number of `ok` prompts (range still 0-500).

If every repeat comes back identical, the 95% upper bound on the disagreement rate is roughly 3/n (the "rule of three"):

| Repeats, all identical | Disagreement rate is below (95%) |
| -- | -- |
| 20 | about 15% |
| 100 | about 3% |
| 200 | about 1.5% |

20 is too coarse to separate a 0% noise floor from a 15% one. 100 gets to about 3%, close to the threshold, for one extra request per sampled prompt.

**Stable sample.** Each `ok` prompt is ranked by SHA-256 of `<seed>:<id>`, with the seed stored in the manifest and reused on resume. Prompts that already have a counting repeat come first, then the rest by rank, up to `n`.

**A repeat counts only when its `request_sha256` matches the original record.** Repeat records are never deleted; one that no longer counts stays in `repeats.jsonl` and is ignored.

**Exit codes:** a failed repeat doesn't change the exit code. A fatal error during repeats stops the run (exit 2) and is recorded in the manifest.

## Alternatives considered

- **Keep 20:** rejected for the reason above. A report built on it could only call the result "a quick check", not a measured noise floor.
- **200 or more by default:** a tighter bound (about 1.5%), but it doubles the extra cost again for a modest gain. Users can raise `--repeat` up to 500.
- **Seeded shuffle of the ok records** (the first design): rejected. Retrying a failed prompt changes the set being shuffled, so the sample changes and repeats already paid for drop out.
- **Seeded shuffle of all prompt ids, then the first n that are ok:** better, but adding or removing any prompt still reshuffles everything, and a prompt that becomes ok later can push out one that was already repeated. Ranking each prompt independently and keeping already-repeated prompts first fixes both.

## Consequences

- A run makes up to 100 more requests than before. For a 100-prompt check that's double the requests; for 1,000 prompts it's 10% more. Structured tasks give short answers, so the cost is small.
- `repeats.jsonl` can hold records that don't count (edited or removed prompts). Readers must check `request_sha256` against `answers.jsonl` (FORMAT.md, "repeats.jsonl").
- `identical_output` in the manifest is exact-text only; the scorer computes field-level agreement.

## Assumptions

- The verdict threshold is about 2 percentage points (fineport-core's scorer design).
- Each repeat is about as expensive as one original request.

## Revisit when

- The scorer's verdict threshold changes, or real runs show noise floors well above or below a few percent.

## References

- src/repeat.js (`pickSample`, `runRepeats`), src/config.js (`--repeat` default), src/help.js
- test/repeat.test.js
- FORMAT.md, "repeats.jsonl" and "manifest.json"

## Revisions
