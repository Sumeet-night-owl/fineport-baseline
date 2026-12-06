# Decisions (ADRs)

One file per decision: `BASE-NNNN-short-slug.md`, from [the template](../_templates/adr.md). Create one with `/adr <title>`.

Status values:
- `proposed`: not decided yet.
- `accepted`: in force.
- `needs-review`: an assumption no longer holds.
- `superseded`: replaced; see `superseded_by`.

Open and needs-review rows are listed first.

| ID | Title | Status | Area | Date |
|---|---|---|---|---|
| [BASE-0001](BASE-0001-resume-refuses-when-request-settings-differ.md) | Resume refuses when any setting that shapes the request differs | accepted | format | 2026-11-25 |
| [BASE-0002](BASE-0002-no-token-limit-flag-in-v1.md) | No token-limit flag in v1; each prompt line's own limit is sent unchanged | accepted | cli | 2026-11-24 |
| [BASE-0003](BASE-0003-system-file-bom-and-final-newline-removed.md) | The --system file is sent with a BOM and one final newline removed | accepted | cli | 2026-11-25 |
| [BASE-0004](BASE-0004-which-api-errors-stop-the-run.md) | Which API errors stop the run, which are retried, and which fail one prompt | accepted | openai | 2026-11-25 |
| [BASE-0005](BASE-0005-stopping-a-run-and-shared-rate-limit-pause.md) | Stopping a run abandons prompts waiting to retry without a record; a server wait pauses all requests to that endpoint | accepted | recorder | 2026-11-25 |
| [BASE-0006](BASE-0006-paid-answers-are-never-lost.md) | Paid answers are never lost; a half-written last line is repaired, and answers for removed prompts are moved aside | accepted | recorder | 2026-11-26 |
| [BASE-0007](BASE-0007-repeat-sample-default-100-and-stable-sample.md) | Repeat sample defaults to 100 prompts, ranked per prompt so the sample stays stable | accepted | recorder | 2026-11-26 |
| [BASE-0008](BASE-0008-fine-tuning-lookup-never-stops-the-run.md) | The fine-tuning job lookup never stops the run, and never replaces an earlier result with a worse one | accepted | recorder | 2026-11-27 |
| [BASE-0009](BASE-0009-file-downloads-are-checked-and-never-lost.md) | File downloads are checked before they count, and a saved file is never lost to a later run | accepted | recorder | 2026-11-27 |
| [BASE-0010](BASE-0010-terminal-output-is-plain-ascii.md) | Terminal output is plain ASCII, with no symbols option | accepted | recorder | 2026-11-27 |
| [BASE-0011](BASE-0011-inventory-is-a-read-only-subcommand.md) | inventory is a read-only subcommand; shutdown dates come from the job's base model; filenames stay off the terminal | accepted | cli | 2026-12-06 |

Dates are when the decision was made (from the code or commit), not when the record was written.
