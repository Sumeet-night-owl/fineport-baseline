---
id: BASE-0004
title: Which API errors stop the run, which are retried, and which fail one prompt
status: accepted
date: 2026-11-25
area: openai
linear: FIN-10
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

A run sends hundreds or thousands of requests. Some errors affect only one prompt, some go away on retry, and some mean every later request will fail the same way. Retrying or recording the last kind wastes time and leaves hundreds of identical failed records. Stopping on the first kind loses a whole run for one bad line.

Fetching fine-tuning job details and files is optional context: a key or organization without fine-tuning access must still be able to record a baseline.

## Decision

**Stop the run** (`FatalApiError`, from `src/openai-client.js`):
- 401 on chat requests, and on other requests unless the caller says otherwise: the key is wrong. (The fine-tuning lookup makes 401 non-fatal; see BASE-0008.)
- A billing error on any request: `error.type` is `insufficient_quota`, or `error.code` is in `BILLING_CODES` (`insufficient_quota`, `credit_balance_exhausted`, `organization_usage_limit_exceeded`, `organization_spend_limit_exceeded`, `project_spend_limit_exceeded`).
- On chat requests only: 403 (the key or project can't use the model), and a missing model (404, or `error.code` `model_not_found` with any status). The message names the `--model` value.
- On other requests: only the statuses the caller lists. Fine-tuning and file lookups list none, so a 403 there is a normal failure.

**Retry** with backoff: 408, 409, 429 (unless billing), 500, 502, 503, 504, network errors, timeouts, and a 2xx whose body isn't a JSON object. Backoff is `min(60s, 1s x 2^attempt)` plus 0-1s of jitter. When the server asks for a wait (`retry-after` in seconds or as an HTTP date, or `retry-after-ms`; the longer wins), the client waits that long plus jitter, never less. An unparseable value counts as absent. A wait longer than `--max-wait` is never shortened: the prompt fails with `retry_wait_too_long` and a later run resumes it.

**Fail one prompt**, no retry: every other 4xx. The record keeps OpenAI's raw `type` and `code`.

## Alternatives considered

- **403 fatal everywhere** (the first FIN-10 draft): rejected. Organizations without fine-tuning access get 403 on job and file lookups, and those lookups are optional.
- **Missing model as a per-prompt failure:** rejected. The model is the same for every prompt, so every prompt would fail and be recorded as failed.
- **Retry early when the server's wait is too long:** rejected. OpenAI's rate-limit guide says to defer, and early retries just collect more 429s.
- **Treat a non-numeric `retry-after` as absent, including HTTP dates:** rejected for dates. RFC 9110 allows them, and ignoring one could mean retrying before the server asked.

## Consequences

- A run stopped by a fatal error writes the summary and can be resumed after the fix.
- `retry-after-ms` and HTTP-date `retry-after` are handled though OpenAI documents neither; harmless if never sent.
- 409 stays on the retry list: OpenAI's Python and Ruby SDKs retry it as a lock timeout, though OpenAI's docs don't list it for chat completions.

## Assumptions

- OpenAI's error bodies use `{ error: { message, type, param, code } }` (FIN-25 checks live).
- The billing codes above are current (OpenAI help center and error-codes guide, checked 2026-11-23).
- A 404 from `/chat/completions` means the model, not the route: the route is fixed in the code.

## Revisit when

- FIN-25 shows different error shapes, codes or wait headers on real responses.
- OpenAI adds a billing code or changes how it reports a missing model.

## References

- src/openai-client.js (`BILLING_CODES`, `RETRY_STATUSES`, `serverWaitMs`), src/errors.js
- test/openai-client.test.js
- FORMAT.md, "error" (fineport types)

## Revisions

- 2026-11-27: 401 is non-fatal on the fine-tuning lookup (restricted keys); see BASE-0008.
