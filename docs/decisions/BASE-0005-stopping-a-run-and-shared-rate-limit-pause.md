---
id: BASE-0005
title: Stopping a run abandons prompts waiting to retry without a record; a server wait pauses all requests to that endpoint
status: accepted
date: 2026-11-25
area: recorder
linear: FIN-12
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

Prompts run several at a time (`--concurrency`). A run stops on a fatal error (BASE-0004) or on Ctrl-C. At that moment some requests are on the wire, and some are waiting before a retry, which can take up to `--max-wait` (default 300 s).

Rate limits apply to the whole organization or project, not to one request. When OpenAI asks one request to wait, the other workers are hitting the same limit.

## Decision

**Stopping a run:**
- No new prompts start.
- Requests already sent finish. They are paid for, and `--timeout` bounds them. Their answers are saved.
- A prompt waiting before a retry, or waiting for a shared pause, gives up at once (`AbortedError`). It writes **no record**: nothing went wrong with the prompt, and the next run sends it again, because resume only skips prompts with an `ok` record.

**Shared rate-limit pause:** when OpenAI asks for a wait (`retry-after` / `retry-after-ms`, at most `--max-wait`), the client records "no request before time T" for that endpoint group (`chat`, `files`, `fine_tuning`, ...). Every attempt from every worker to that group waits until T, plus up to 1 s of jitter. Backoff after a 5xx or a network error stays per request. A wait longer than `--max-wait` sets no pause: that prompt fails with `retry_wait_too_long` (BASE-0004).

## Alternatives considered

- **Record an abandoned prompt as `failed`:** rejected. It wasn't a failure, and a `failed` record with a made-up error would show up in counts and reports.
- **Wait out every retry before stopping:** rejected. A stop could take minutes, and the waits exist only to send requests that are about to be discarded.
- **Cut off requests already sent:** rejected. OpenAI may already have charged for them, and the answer is useful.
- **Pause only the worker that got the 429:** rejected. The other workers keep sending, get 429s of their own and use up their retries.
- **One pause for all endpoints:** rejected. OpenAI rate-limits endpoints separately, so a chat limit shouldn't hold up file downloads.

## Consequences

- After an interrupted or fatal-stopped run, `answers.jsonl` can lack records for prompts that were started (FORMAT.md, "answers.jsonl").
- The client holds shared state (the pause per endpoint group). Use one client per run.
- A long pause also delays the first attempt of prompts that haven't started yet. That's intended.

## Assumptions

- OpenAI's rate limits are shared across concurrent requests from one key and project, and separate per endpoint.
- Resume skips only prompts with an `ok` record and a matching `request_sha256` (FORMAT.md, "request_sha256").

## Revisit when

- FIN-25 shows `retry-after` values that make a shared pause too coarse (for example, per-model limits within chat).

## References

- src/runner.js, src/openai-client.js (`pausedUntil`, `waitFor`), src/errors.js (`AbortedError`)
- test/runner.test.js, test/openai-client.test.js
- BASE-0004

## Revisions
