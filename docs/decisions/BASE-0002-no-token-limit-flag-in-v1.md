---
id: BASE-0002
title: No token-limit flag in v1; each prompt line's own limit is sent unchanged
status: accepted
date: 2026-11-24
area: cli
linear: FIN-8
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

The baseline has to match production calls. Each prompt line can carry its own `max_tokens` or `max_completion_tokens`, exactly as the user's app sends it, and the recorder passes every extra field through unchanged.

FORMAT.md already has a `settings.max_completion_tokens` field and a resume rule for it, from when a tool-wide limit was still possible.

## Decision

There is no token-limit flag. Each prompt line's own limit, if any, is sent unchanged. `settings.max_completion_tokens` stays in the format and is always `null` in this version, reserved for a future flag. Adding that flag later doesn't change the format, since the field already exists.

## Alternatives considered

- **`--max-tokens` as a default:** set a limit only on lines that don't have one. Rejected: it could still cut off answers the production model would have finished on those lines.
- **`--max-tokens` overriding every line:** rejected for the same reason, more strongly: it replaces limits the app really uses.

For both, two more reasons:
- A cut-off answer differs from what production would have returned, and the scorer counts it as a disagreement. That makes the old model look worse than it is.
- Whether fine-tuned GPT-4o/4.1 models accept `max_tokens` or `max_completion_tokens` is unverified (FIN-25). A flag would force a choice before it's checked.

## Consequences

- No cap on output length beyond what each line sets. Structured tasks give short answers, and a user who wants a cap can set one in their prompt lines.
- The `settings.max_completion_tokens` resume rule (BASE-0001) never triggers until a flag exists.
- `--help` has no `--max-tokens`, and test/config.test.js checks that.

## Assumptions

- Prompt lines reproduce the app's real requests, including any token limit.
- The accepted token-limit parameter name for fine-tuned 4o/4.1 is unverified.

## Revisit when

- FIN-25's live test confirms which parameter name these models accept, and a real need for a tool-wide cap appears.

## References

- FORMAT.md:249 (`settings.max_completion_tokens` row)
- src/config.js (no such option), src/help.js
- Commit 25d03f9

## Revisions
