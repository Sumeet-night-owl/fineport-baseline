---
id: BASE-0008
title: The fine-tuning job lookup never stops the run, and never replaces an earlier result with a worse one
status: accepted
date: 2026-11-27
area: recorder
linear: FIN-16
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

After the answers and the repeat sample, the recorder looks up the fine-tuning job that created `--model` and saves it (base model, training settings, file ids). The lookup is useful, but optional: the answers are what the customer paid for.

BASE-0004 makes a 401 fatal on every request. That's right for chat, but a lookup can get a 401 even when the key works: restricted keys can be allowed to call chat but not to read fine-tuning jobs, and community reports show OpenAI answering that with 401 "Missing scopes". Treating that as fatal would end a successful run with "Your OpenAI key was rejected", which is wrong.

A run can also skip the lookup (`--skip-files`), stop before it (Ctrl-C, fatal error), or run it and get a worse answer than an earlier run did (a 403 today after the job was found yesterday, or a key from a different project).

## Decision

- **Lookup problems are warnings, never stops.** 401, 403, 404, "not found", the 50-page cap, a list that doesn't move forward, and even a billing error on a lookup request are recorded in `fine_tune.error` (where they apply) with a warning. They never change the exit code. Only Ctrl-C stops the lookup (exit 130).
- **401 is non-fatal on lookups only.** `getJson` and `getStream` take `authFatal: false`; chat keeps 401 fatal (BASE-0004).
- **Never lose an earlier result.** `fine_tune` is `null` until a lookup has run in the folder. A run with `--skip-files`, or one that stops before or during the lookup, keeps the previous manifest's `fine_tune`. A lookup that fails, or doesn't find the job, after an earlier run found it also keeps the earlier result, with a warning.
- **Order:** answers, then repeats, then the manifest is written, then the lookup, then the manifest again. A crash during the lookup loses only the lookup.
- **Paging** stops at 50 pages, at the end of the list, or when a page's last id doesn't change (in case `after` is ignored).

## Alternatives considered

- **Keep 401 fatal everywhere:** rejected for the reason above.
- **Let a later lookup always overwrite:** rejected. A key from another project, or a permission removed later, would erase a job that was really found.
- **Run the lookup before the repeats:** rejected. The repeats are paid for and can only be measured before the old model is retired; the lookup can be redone any time.

## Consequences

- A genuinely wrong key that only reaches the lookup (every prompt already answered, `--repeat 0`) gives a lookup warning, not a fatal error. The warning says the key can't read fine-tuning jobs.
- Folder results only get better across runs: found stays found.

## Assumptions

- Restricted keys missing a scope get 401 (community reports; FIN-25 checks).
- Fine-tuning jobs may be project-scoped (unconfirmed); the not-found warning suggests `OPENAI_PROJECT_ID`.

## Revisit when

- FIN-25 or a real run shows a different status for missing scopes, or that jobs are not project-scoped.

## References

- src/fine-tune.js, src/openai-client.js (`authFatal`), src/run.js (moved from bin/fineport-baseline.js in FIN-18)
- test/fine-tune.test.js, test/key-safety.test.js
- FORMAT.md, "manifest.json" (`fine_tune`) and "OpenAI API fields used"
- BASE-0004

## Revisions
