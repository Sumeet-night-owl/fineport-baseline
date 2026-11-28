---
id: BASE-0010
title: Terminal output is plain ASCII, with no symbols option
status: accepted
date: 2026-11-27
area: recorder
linear: FIN-18
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

The end-of-run summary, the progress line and the training-file box are read in every kind of terminal, including Windows consoles that don't use UTF-8. The FIN-18 spec drew the summary with `✓`, `✗`, `·`, `→` and `•`, with an `ascii` fallback chosen from `NO_COLOR` or the platform.

## Decision

- Everything the recorder prints itself is printable ASCII: `->` for arrows, `-` for bullets, commas between counts, words (`saved`, `refused`, `failed`) for statuses, `+`, `-` and `|` for the box.
- There is no `ascii` option and no terminal detection.
- Text that comes from outside (file names, ids, OpenAI's messages) goes through `printable()`, which escapes control characters but keeps other Unicode.

## Alternatives considered

- **Symbols with an ASCII fallback:** rejected. Detecting whether a console shows UTF-8 is unreliable on Windows, and `NO_COLOR` is about ANSI colours, not characters. It would also add an option and code paths to test, for no gain in what the summary says.

## Consequences

- The summary looks the same everywhere, and tests can assert it byte for byte.
- `test/summary.test.js` checks that every summary is printable ASCII.

## Assumptions

- Customers read the summary for its content; the symbols added nothing the words don't say.

## Revisit when

- The recorder adds colour (that's what `NO_COLOR` would control).

## References

- src/summary.js, src/progress.js, src/downloads.js (`trainingFileWarning`)
- test/summary.test.js, test/progress.test.js
- BASE-0009

## Revisions
