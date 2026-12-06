---
id: BASE-0011
title: inventory is a read-only subcommand; shutdown dates come from the job's base model; filenames stay off the terminal
status: accepted
date: 2026-12-06
area: cli
linear: FIN-28
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

`fineport-baseline inventory` lists every fine-tuned model a key can see, its base model, when it shuts down, and whether its training and validation files still exist. It needs only a key: it sends no chat requests and downloads nothing. Four choices shape how it behaves and what it writes.

## Decision

1. **A subcommand, not a flag.** `fineport-baseline inventory [--out <dir>] [--json]`. The recorder takes no positional arguments (`allowPositionals: false`), so a first argument of `inventory` can't be confused with anything the recorder accepts. `inventory` anywhere else is an error that says to put it first. It has its own options and its own `--help`.
2. **Read-only and non-fatal.** Only `GET /fine_tuning/jobs`, `GET /models` and `GET /files/{id}`, all with `authFatal: false`. A failed endpoint (401 "Missing scopes", 403, anything else) is a warning naming the missing permission, and the rest carries on. Exit codes: `0` finished (even with warnings, and when no fine-tunes are visible), `2` bad options, no key, or neither the job list nor the model list could be read, `130` Ctrl-C. Ctrl-C stops at once: there's no paid work to protect, and `inventory.json` is written atomically.
3. **The shutdown date comes from a built-in table keyed on the job's base model** (`job.model`), falling back to the `<base>` part of the `ft:` id when the job isn't visible. Nothing else is used to guess a date. Snapshots the deprecations page lists one by one are matched exactly; a family prefix (`gpt-4.1-nano-`, `gpt-3.5-turbo-`) covers unlisted snapshots. Anything else is `unknown`. The table records the date it was last checked.
4. **Filenames go in `inventory.json` only, never on the terminal.** The terminal shows each file's status (`exists`, `gone`, `unknown`, `none`). Filenames from OpenAI's file details can name customers or projects, and terminal output gets pasted into chats and tickets.
5. **`--json` prints the inventory object to stdout and still writes `inventory.json`**, so the folder means the same thing with or without the flag. Messages and warnings stay on stderr.
6. **Fewer retries than the recorder, and no options for them.** Each request is retried at most twice, and a server-requested wait longer than 60 s isn't honoured (the request fails and the rest carries on). The timeout stays 60 s. A failed GET costs nothing to repeat by running the command again, and with the recorder's six retries an unreachable network kept the command busy for about two minutes.

## Alternatives considered

- **A flag on the recorder (`--inventory`):** rejected. The recorder requires `--model` and `--prompts`; an option that makes both unnecessary would complicate validation and `--help`.
- **Stopping on the first failed endpoint:** rejected. A restricted key often lacks one permission; a partial list (for example models without file statuses) is still useful.
- **Using `shutdown_date` from `GET /models`:** not used. The field exists, but the base model's date is what OpenAI's deprecations page commits to, and the field's values for fine-tuned models haven't been checked against a real account.
- **Printing filenames:** rejected for the reason in decision 4. Printing file ids was also left out to keep the table narrow; they're in `inventory.json`.
- **Downloading files to check they're complete:** rejected. That's the recorder's job (BASE-0009); inventory is meant to be quick and free.

## Consequences

- `inventory.json` is its own format, `fineport.inventory.v1` (FORMAT.md, "inventory.json"), versioned separately from `fineport.baseline.v1`.
- The table in `src/shutdowns.js` must be re-checked before every release; OpenAI has moved dates before.
- `pageThrough` (src/fine-tune.js) and `prepareFolder` (src/answers-store.js) are shared with the recorder rather than copied.
- `test/inventory-cli.test.js` checks that no inventory run sends a chat request or a `/content` download.

## Assumptions

- The recorder keeps taking no positional arguments.
- A job's `model` field names the base model that sets the shutdown schedule.
- OpenAI answers a missing permission on these GETs with 401 "Missing scopes" (seen live in FIN-25 for jobs and files; assumed for models).

## Revisit when

- The recorder gains a positional argument.
- OpenAI's deprecations page changes, or `GET /models`' `shutdown_date` turns out to be reliable for fine-tuned models.
- A first real run with a customer's fine-tunes shows fields the table doesn't handle.

## References

- src/inventory.js, src/inventory-render.js, src/shutdowns.js, src/config.js (`parseInventoryConfig`)
- schema/inventory.v1.schema.json, FORMAT.md ("inventory.json", "OpenAI API fields used")
- test/inventory.test.js, test/inventory-cli.test.js, test/key-safety.test.js
- BASE-0008, BASE-0009, BASE-0010

## Revisions
