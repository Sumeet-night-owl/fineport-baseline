---
id: BASE-0001
title: Resume refuses when any setting that shapes the request differs
status: accepted
date: 2026-11-25
area: format
linear: FIN-6, FIN-13
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

Running the tool again with the same `--out` folder resumes: prompts that already have a matching `ok` record are skipped and the rest are sent. Every record in one folder must come from the same setup, or the baseline mixes two experiments.

`manifest.json` stores one value per setting in `settings`. `runs[]` records each invocation's times, counts and stop reason, but not its settings. So the manifest can only describe the folder truthfully if those settings never change between runs.

## Decision

Before sending anything, compare the new run with the existing manifest. If any of these six differ, stop with exit code 2 and send nothing:

- `model`
- `settings.temperature_mode`
- `settings.max_completion_tokens` (always `null` for now, see BASE-0002)
- `settings.system_prompt_sha256` (the `--system` file's content, not its path)
- `settings.seed` (no `--seed` vs a number counts as different)
- `settings.logprobs`

The message is one line naming the setting, its old and new value, and the fix: re-run with the same flag, or use a new `--out` folder. It never prints system prompt text.

Settings that only affect how the run is carried out (`concurrency`, `max_retries`, `timeout_sec`, `max_wait_sec`, `repeat`, `skip_files`) don't block a resume. A changed prompts file prints a warning; the per-prompt `request_sha256` check re-sends only the prompts that changed.

## Alternatives considered

- **The first four only (model, temperature mode, token limit, system prompt).** This was the first version (2026-11-24). Rejected on 2026-11-25:
  - A different seed can change the answers, so a folder that mixes seeds isn't one baseline.
  - Mixing `--logprobs` makes the manifest false. Example: record 500 prompts without `--logprobs`, 3 fail, resume with `--logprobs` to retry them. The manifest now says `logprobs: true`, but 497 records have no logprobs, and the user gets logprobs on 3 prompts with no warning.
- **Block on `--seed` only, since logprobs don't change the answers.** Rejected for the manifest reason above.
- **Block on neither seed nor logprobs.** Rejected for both reasons above.

## Consequences

- The files tell the truth about how every record was made, which the scorer and the parity report rely on.
- Changing one of these settings costs a new `--out` folder. That's cheap, and the error message says how.
- Each new setting that changes the request body must be added to this list, the FORMAT.md table and its test.

## Assumptions

- `settings` holds one value per setting for the whole folder, and `runs[]` doesn't record settings per run.
- A different `seed` can change model output.

## Revisit when

- `runs[]` starts recording per-run settings, which would make a mixed folder describable.

## References

- FORMAT.md, "Resuming into an existing folder" (the table between `<!-- resume-blocking -->` markers, FORMAT.md:417)
- test/format.test.js:233 checks the table lists exactly these six settings, each a manifest field
- Commits 439f72d (first four), 25d03f9 (seed and logprobs added)
- Runtime behaviour and its tests: FIN-13

## Revisions
