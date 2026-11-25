---
id: BASE-0003
title: The --system file is sent with a BOM and one final newline removed, nothing else changed
status: accepted
date: 2026-11-25
area: cli
linear: FIN-9
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

For `{"prompt": ...}` lines, the `--system` file's text becomes the system message. The goal is to send what production sends. Text editors add a final newline to files automatically, but an app's system prompt string almost never ends with one. Sending it adds a token that could nudge answers slightly. Some editors on Windows also save a UTF-8 BOM.

## Decision

Remove a UTF-8 BOM and one final newline (`\n` or `\r\n`) from the `--system` file's text. Change nothing else: other whitespace, inner newlines and a second trailing newline are kept.

If a production system prompt really does end with a newline, the user puts it in `{"messages": [...]}` lines, which are sent exactly as written. No flag is needed.

## Alternatives considered

- **Send the file byte-for-byte.** Rejected: an editor's final newline almost never belongs to the app's prompt, so this would usually send something production doesn't.
- **A flag to keep the newline.** Rejected: `{"messages": [...]}` lines already give an exact escape hatch.

## Consequences

- Nothing is hidden: every answer record stores the full request, so anyone can see exactly what was sent.
- `settings.system_prompt_sha256` stays the hash of the file's raw bytes, so the resume check (BASE-0001) compares the file's actual content.
- Documented in FORMAT.md ("What's in `request`", step 2) and in one line of `--help`.

## Assumptions

- App system prompt strings rarely end with a newline, and editor-added final newlines are common.

## Revisit when

- A user reports their production system prompt ends with a newline and the `messages` workaround is impractical.

## References

- src/prompts.js:184 (`readSystemPrompt`)
- FORMAT.md:91, and the `settings.system_prompt_sha256` row
- test/prompts.test.js ("readSystemPrompt removes a BOM and one trailing newline, nothing else")
- Commit b54a6aa

## Revisions
