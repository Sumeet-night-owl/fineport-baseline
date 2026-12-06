# fineport.baseline.v1 output format

This document defines what `fineport-baseline` writes to its output folder. It's the contract between this tool, the Fineport scorer and anything else that reads a baseline.

**The Fineport scorer reads `answers.jsonl` and ignores unknown fields.** It also reads `manifest.json` and, when present, `repeats.jsonl`.

The JSON Schemas in [`schema/`](schema/) define the same fields as the tables below. A test (`test/format.test.js`) checks that this document and the schemas agree field-for-field, and that the examples here validate.

| File | Schema |
| -- | -- |
| `answers.jsonl` (each line) | [`schema/answer.v1.schema.json`](schema/answer.v1.schema.json) |
| `repeats.jsonl` (each line) | [`schema/repeat.v1.schema.json`](schema/repeat.v1.schema.json) |
| `manifest.json` | [`schema/manifest.v1.schema.json`](schema/manifest.v1.schema.json) |
| `inventory.json` (from `fineport-baseline inventory`, its own format `fineport.inventory.v1`) | [`schema/inventory.v1.schema.json`](schema/inventory.v1.schema.json) |

The schemas use JSON Schema draft 2020-12.

## Validation

- **The recorder's tests validate strictly.** Every record and manifest in the test suite is checked against the schemas with unknown fields rejected, in every object whose fields this document defines. That way fineport-baseline can never write a field that isn't documented here.
- **The scorer validates leniently.** It checks required fields and types, and ignores unknown fields. That way a newer recorder can add v1 fields without breaking an older scorer. Any other reader should do the same.
- `request`, `response`, `reference`, `metadata` and `usage` are free-form (their contents come from the customer or from OpenAI), so they're open in both modes.

The schemas themselves are written for lenient reading (`additionalProperties: true`). Strict mode is an option of the test validator: `validate(schema, value, { strict: true })` in `test/helpers/validate.js`.

## Output folder

```
<out>/                          # default ./fineport-baseline
├── answers.jsonl               # one record per prompt
├── answers.removed.jsonl       # answers for prompts no longer in the prompts file, if any
├── manifest.json               # run info, settings, counts, checksums
├── fine-tune-job.json          # the OpenAI job that produced the model, if found
├── fine-tune-checkpoints.json  # the job's checkpoints, if available
├── files-list.json             # your fine-tune files, only if the job wasn't found
├── repeats.jsonl               # re-asked sample of prompts, if --repeat > 0
├── .gitignore                  # contains `*` so the folder is never committed
└── training-files/             # downloaded training / validation / result files
```

- `fine-tune-job.json`, `fine-tune-checkpoints.json` and `files-list.json` are the OpenAI API responses, saved unchanged and pretty-printed. This format doesn't define their contents. When the file list spans several pages, `files-list.json` is one list object (`{ "object": "list", "data": [...], "has_more": ... }`) with every page's `data` merged in order.
- Files in `training-files/` are named `<kind>-<file id>-<filename>`, where `kind` is `training`, `validation` or `result` and the file id and filename keep only `[A-Za-z0-9._-]` (other characters become `_`, max 100 characters each). The filename comes from the file's metadata (`file` if it has none).
- `training-files/` is created only when a download starts. Each file is written to `<name>.part`, checked against the size in its metadata, flushed to disk and then renamed, so a file with its final name is always complete. A `.part` file is deleted when its download fails or is stopped; one left behind means the process was killed.
- On POSIX systems the folder is created with mode `0700` and every file in it with mode `0600`. The folder holds production prompts and answers.
- `.gitignore` is only written if the folder doesn't already have one.
- `answers.removed.jsonl` is a side file **outside the v1 contract**: readers must not depend on it. When a prompt is no longer in the prompts file, its answer moves here instead of being deleted, so a run with a shorter prompts file never throws away paid answers. It has the same record format as `answers.jsonl`, one record per `id`. If the prompt comes back in a later run, its answer moves back to `answers.jsonl` without being sent again (see BASE-0006). The file is removed when it would be empty.

## answers.jsonl

- UTF-8, one JSON object per line, each line ending with `\n`.
- At most one record per prompt after compaction, ordered by `line`. A prompt has no record until a run finishes it: one not reached before Ctrl-C or a fatal error, or one that was waiting to retry when the run stopped (see BASE-0005), has none, and the next run sends it. While a run is in progress the file may hold several records for the same `id`. At the end of every run (including interrupted ones) it's compacted to the latest record per `id`. Readers that open a file mid-run should keep the last record per `id`.
- A truncated last line can only come from a crash mid-write. Readers should skip it. fineport-baseline itself repairs it before writing anything else: a complete record missing only its final newline is kept, anything else is cut off with a warning and that prompt is sent again (BASE-0006).
- A record's `line` is the prompt's line in the prompts file of the latest run. Compaction updates it when lines move.
- Every v1.0 field below is always present. Fields that don't apply are `null`, never missing. Fields added later in v1 are optional and marked as such (see [Compatibility rules](#compatibility-rules)).

### Answer record

<!-- fields:answer -->
| Field | Type | Notes |
| -- | -- | -- |
| `format` | `"fineport.baseline.v1"` | On every record. |
| `id` | string | The prompt line's `id` (converted with `String()`), or a content id `h-<12 hex>`. See [Prompt ids](#prompt-ids). |
| `request_sha256` | string | SHA-256 (64 lowercase hex characters) of the canonical input request. See [request_sha256](#request_sha256). |
| `line` | integer ≥ 1 | 1-based line number in the prompts file. Blank lines count. |
| `status` | `"ok"` or `"failed"` | `ok`: the API returned a completion. `failed`: it didn't; see `error`. |
| `request` | object | The exact Chat Completions request body sent, after fineport-baseline's overrides (see below). Never contains the API key. |
| `response` | object or null | The full response body of the last attempt. For a failed request this is OpenAI's error body, if one was received. `null` if no response arrived (network error, timeout). |
| `output_text` | string or null | `response.choices[0].message.content`. `null` when failed, or when the model returned no text content (for example only tool calls or a refusal). |
| `finish_reason` | string or null | `response.choices[0].finish_reason`: `stop`, `length`, `tool_calls`, `content_filter` (or the deprecated `function_call`). |
| `reference` | object or null | The trailing `assistant` message removed from the prompt line (training-file format), stored as given. Not sent to the API. |
| `metadata` | object or null | The prompt line's `metadata` object. Saved here, never sent to the API. |
| `usage` | object or null | `response.usage`: `prompt_tokens`, `completion_tokens`, `total_tokens` and the nested `*_details` objects. |
| `system_fingerprint` | string or null | `response.system_fingerprint`: the backend configuration the model ran with. |
| `error` | object or null | Why the prompt failed. `null` when `status` is `ok`. |
| `error.source` | `"openai"` or `"fineport"` | `openai`: OpenAI returned this error, and `type` and `code` are its raw values. `fineport`: fineport-baseline decided the prompt failed (no response, timeout, a successful status whose body isn't a JSON object, or OpenAI asked for a retry wait longer than `--max-wait`). |
| `error.type` | string or null | The raw error type, never rewritten. `source: "openai"`: OpenAI's `error.type` exactly as returned (`null` if the body had none, for example an HTML error page). `source: "fineport"`: currently `network_error`, `timeout`, `invalid_response` or `retry_wait_too_long`. This list may grow within v1; readers must treat an unknown `fineport` type as a generic failure (see [Compatibility rules](#compatibility-rules)). |
| `error.status` | integer or null | HTTP status of the last attempt. `null` if no response arrived. |
| `error.code` | string or null | `source: "openai"`: OpenAI's `error.code` exactly as returned, or `null`. `source: "fineport"`: `null`. |
| `error.message` | string | Human-readable message. Anything that looks like an API key is replaced with `sk-***`. |
| `attempts` | integer ≥ 1 | Number of HTTP attempts, including retries. |
| `started_at` | string | When the first attempt started. ISO-8601 UTC with milliseconds, as `Date.prototype.toISOString()` writes it. |
| `finished_at` | string | When the last attempt finished. Same format. |
| `latency_ms` | integer or null | Duration of the last attempt in milliseconds. `null` if it never got a response. |
<!-- /fields:answer -->

`status` and the other fields always agree:

- `status: "ok"`: `response` is an object, `error` is `null`.
- `status: "failed"`: `error` is an object. `output_text`, `finish_reason`, `usage` and `system_fingerprint` are `null`.

#### What's in `request`

`request` is the body as sent, which is the prompt line after these changes:

1. `id`, `metadata` and a trailing `assistant` message are removed. `metadata` and the assistant message are saved as `metadata` and `reference`.
2. A simple `{ "prompt": "..." }` line becomes `messages`: the `--system` prompt (if given) followed by a `user` message. The `--system` file's text is sent with a UTF-8 BOM and one final newline removed (editors add one automatically, and an app's system prompt string usually doesn't end with one); nothing else is changed. If your production system prompt really does end with a newline, put it in `{ "messages": [...] }` lines instead, which are sent exactly as written.
3. fineport-baseline's overrides are applied. Everything else in the line is sent unchanged.
   - `model` is set to `--model`, replacing any `model` in the line.
   - With `--temperature 0` (the default), `temperature` is set to `0` and `top_p` is removed. With `--temperature keep`, both are left as they are.
   - No token limit is added. The line's own `max_tokens` / `max_completion_tokens`, if any, are sent unchanged (`settings.max_completion_tokens` is always `null` in this version).
   - With `--seed`, `seed` is set to its value. Without it, the line's own `seed`, if any, is sent unchanged.
   - With `--logprobs`, `logprobs: true` and `top_logprobs: 5` are set. Without it, the line's own values, if any, are sent unchanged.
   - `stream` is always set to `false` and `stream_options` is removed. Streaming doesn't change the answer, and each answer is saved as one response.

A line whose `n` is anything other than `1` (or `null`, or left out) is rejected when the prompts file is read, before anything is sent: only one answer per prompt is recorded. `n` itself is sent unchanged.

With `--logprobs`, token log probabilities are in `response.choices[0].logprobs` (`content` and `refusal`, each an array of `{ token, logprob, bytes, top_logprobs }`). They aren't copied to a separate field.

### Prompt ids

- If the prompt line has an `id`, it's used, converted to a string with `String()`. Ids must be unique within the prompts file.
- If it doesn't, the id is `h-` followed by the first 12 hex characters of `request_sha256`, for example `h-2e6f3ff2dcc9`. If several lines have identical content, the second gets `-2`, the third `-3`, and so on, in file order (`h-2e6f3ff2dcc9-2`).
- Content ids stay the same when other lines are added, removed or reordered. Line numbers are never used as ids, because they shift when a line is deleted and would pair answers with the wrong prompts on resume.

### request_sha256

The SHA-256 of the canonical request body, computed from the prompt line **before** fineport-baseline's overrides (step 3 above). Resume uses it: a prompt is skipped only if its latest record is `ok` **and** its `request_sha256` matches. Editing a prompt's content re-sends it, even if its `id` is unchanged.

**What is hashed**

1. Parse the prompt line as JSON.
2. For a simple `{ "prompt": ... }` line, replace `prompt` with `messages` as in step 2 above (the `--system` prompt first, if given, then the `user` message).
3. Remove the top-level `id` and `metadata` keys and a trailing `assistant` message. Nothing else is removed, added or changed.

**How it's serialized: RFC 8785 (JSON Canonicalization Scheme)**

- **Key order:** object members are sorted by key at every depth, comparing keys as sequences of UTF-16 code units. That's JavaScript's default string sort. It is *not* Unicode code point order, and integer-like keys are *not* sorted as numbers: `"10"` sorts before `"9"`.
- **Arrays** keep their original order.
- **No whitespace:** no spaces, newlines or indentation between tokens. Separators are a bare `,` and `:`.
- **Strings:** in double quotes. Only `"` (as `\"`), `\` (as `\\`) and U+0000–U+001F are escaped. Five of those use their short forms `\b`, `\t`, `\n`, `\f`, `\r`; the rest use `\u00xx` with lowercase hex. Everything else is written as raw characters, including non-ASCII, `/`, U+007F and U+2028. A string containing an unpaired surrogate is rejected.
- **Numbers:** the ECMAScript Number-to-String form of the IEEE 754 double value, which is what `JSON.stringify` writes. `1.0` becomes `1`, `-0` becomes `0`, `1e21` becomes `1e+21`, `0.0000001` becomes `1e-7`. Integers larger than 2^53 lose precision, as they do in JavaScript.
- **Literals:** `true`, `false`, `null`.
- **Hash:** encode the text as UTF-8 (no BOM), take SHA-256, write it as 64 lowercase hex characters.

**Implementations**

- JavaScript: [`src/canonical-json.js`](src/canonical-json.js). `JSON.stringify` on a key-sorted copy is *not* enough: JavaScript objects always list integer-like keys first, in numeric order, which breaks the key order for `logit_bias` token ids.
- Python: `json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)` is close but not identical. It writes `1.0` as `1.0` and sorts keys by code point. Use an RFC 8785 implementation instead, and check it against the vectors below.

**Test vectors.** Any implementation must reproduce these exactly. The test suite checks them against `src/canonical-json.js`.

<!-- vectors:request_sha256 -->
Vector 1: the prompt behind the [example record](#example-record). `id`, `metadata` and the trailing `assistant` message are removed.

Input:
```json
{"id":"t-14","messages":[{"role":"system","content":"You are Acme support. Classify the ticket."},{"role":"user","content":"My order arrived broken. Can I get a refund?"},{"role":"assistant","content":"refund"}],"metadata":{"expected_label":"refund"}}
```
Canonical:
```json
{"messages":[{"content":"You are Acme support. Classify the ticket.","role":"system"},{"content":"My order arrived broken. Can I get a refund?","role":"user"}]}
```
SHA-256: `d60aff1d1c4f0e70ec55952f736bce5b9a0767c9a8bf674f931438fbf4f87e76`

Vector 2: integer-like keys, a float written as `1.0`, non-ASCII text and escapes.

Input:
```json
{"id":"v-2","temperature":1.0,"messages":[{"role":"user","content":"Café ☕ \"quoted\"\n😀"}],"logit_bias":{"9":5,"10":-100},"max_completion_tokens":256}
```
Canonical:
```json
{"logit_bias":{"10":-100,"9":5},"max_completion_tokens":256,"messages":[{"content":"Café ☕ \"quoted\"\n😀","role":"user"}],"temperature":1}
```
SHA-256: `cfe56a9bbbc8b01ceff5ecc61cb74e736bac7e267b54614efd9cf71ca45802fb`
<!-- /vectors:request_sha256 -->

### Example record

<!-- example:answer -->
```json
{
  "format": "fineport.baseline.v1",
  "id": "t-14",
  "request_sha256": "d60aff1d1c4f0e70ec55952f736bce5b9a0767c9a8bf674f931438fbf4f87e76",
  "line": 14,
  "status": "ok",
  "request": {
    "model": "ft:gpt-4o-mini-2024-07-18:acme::abc123",
    "messages": [
      { "role": "system", "content": "You are Acme support. Classify the ticket." },
      { "role": "user", "content": "My order arrived broken. Can I get a refund?" }
    ],
    "temperature": 0,
    "stream": false
  },
  "response": {
    "id": "chatcmpl-AbC123",
    "object": "chat.completion",
    "created": 1795461845,
    "model": "ft:gpt-4o-mini-2024-07-18:acme::abc123",
    "choices": [
      {
        "index": 0,
        "message": { "role": "assistant", "content": "refund", "refusal": null, "annotations": [] },
        "logprobs": null,
        "finish_reason": "stop"
      }
    ],
    "usage": {
      "prompt_tokens": 31,
      "completion_tokens": 1,
      "total_tokens": 32,
      "prompt_tokens_details": { "cached_tokens": 0, "audio_tokens": 0 },
      "completion_tokens_details": { "reasoning_tokens": 0, "audio_tokens": 0, "accepted_prediction_tokens": 0, "rejected_prediction_tokens": 0 }
    },
    "service_tier": "default",
    "system_fingerprint": "fp_0a1b2c3d4e"
  },
  "output_text": "refund",
  "finish_reason": "stop",
  "reference": { "role": "assistant", "content": "refund" },
  "metadata": { "expected_label": "refund" },
  "usage": {
    "prompt_tokens": 31,
    "completion_tokens": 1,
    "total_tokens": 32,
    "prompt_tokens_details": { "cached_tokens": 0, "audio_tokens": 0 },
    "completion_tokens_details": { "reasoning_tokens": 0, "audio_tokens": 0, "accepted_prediction_tokens": 0, "rejected_prediction_tokens": 0 }
  },
  "system_fingerprint": "fp_0a1b2c3d4e",
  "error": null,
  "attempts": 1,
  "started_at": "2026-11-23T18:04:05.120Z",
  "finished_at": "2026-11-23T18:04:05.734Z",
  "latency_ms": 614
}
```

## repeats.jsonl

OpenAI models aren't perfectly deterministic, even at temperature 0. After the main run, fineport-baseline re-sends a random sample of `ok` prompts (`--repeat n`, default 100, capped at the number of `ok` prompts) with exactly the same `request` body. The scorer uses the result to measure how often the model disagrees with itself (its noise floor). With 100 repeats that all come back identical, that rate is below about 3% (95% confidence); with 20 it could still be up to about 15% (see BASE-0007).

- **Which prompts:** each `ok` prompt is ranked by SHA-256 of `<seed>:<id>`, with the seed stored in `manifest.json` (`repeat.seed`) and reused on resume. Prompts that already have a repeat come first, then the rest by rank, up to `n`. So the sample doesn't change when prompts are added, removed or retried, and repeats already done stay in it.
- **When a repeat counts:** only when its `request_sha256` matches the original record in `answers.jsonl`. If a prompt was edited, its old repeat no longer counts, and the next run sends a new one. Repeat records are never deleted: one whose prompt was edited or removed stays in the file, and readers must ignore it.
- **Only after a main run that finished.** A run stopped by Ctrl-C or a fatal error sends no repeats, and the manifest keeps the earlier `repeat` summary.
- **Exit codes:** a failed repeat doesn't change the exit code (it isn't a missing answer); the next run retries it. A fatal error during repeats stops the run (exit 2) and is recorded in `repeat.stopped_reason` and that run's `runs[].stopped_reason`; `answers.jsonl` is left as it was.

Each line has the same shape as an answer record, with these differences:

<!-- fields:repeat -->
| Field | Type | Notes |
| -- | -- | -- |
| `id` | string | `<repeat_of_id>#r<repeat_index>`, for example `t-14#r1`. |
| `repeat_of_id` | string | `id` of the original record in `answers.jsonl`. |
| `repeat_index` | integer ≥ 1 | `1` for the first repeat of a prompt. |
<!-- /fields:repeat -->

`request`, `request_sha256`, `line`, `reference` and `metadata` are copied from the original record. The same compaction rules apply (latest record per `id`), and the same half-written-line repair as `answers.jsonl`. Records are ordered by `line`; records that no longer count come after the others.

## manifest.json

Written twice per run: once when the run starts, and again when it ends, including runs interrupted with Ctrl-C and runs stopped by a fatal error. A resumed run updates it and appends to `runs`. Pretty-printed with 2-space indentation, written atomically (temporary file, then rename). It never contains the API key. Every v1.0 field below is always present; fields that don't apply are `null`.

- **Never written when nothing ran.** Bad input, a missing key or a refused resume stop before the run starts, and leave an existing `manifest.json` untouched, so it keeps describing the runs that really happened.
- **In progress:** while a run is going, top-level `finished_at` and that run's `runs[].finished_at` are `null`. If they're still `null` when no run is going, that run never finished (a hard crash, for example the process was killed). While in progress, `answers_file` and `counts` describe the folder as it was when the run started; `fine_tune` and `repeat` keep the earlier run's values (or `null`) until this run's steps have run. `fine_tune` is also written once the job is found and after each file download, so a stop during the downloads loses only the file in progress.
- **Checksums detect changes to the files after the run.** They aren't proof against deliberate edits: anyone who edits a file can recompute its checksum.

<!-- fields:manifest -->
| Field | Type | Notes |
| -- | -- | -- |
| `format` | `"fineport.baseline.v1"` | |
| `tool` | object | |
| `tool.name` | `"fineport-baseline"` | |
| `tool.version` | string | Version that wrote this manifest (the latest run). |
| `node_version` | string | `process.version`, for example `v22.19.0`. |
| `platform` | string | `os.platform()` and `os.arch()` joined with `-`, for example `darwin-arm64`. |
| `model` | string | The `--model` id the answers came from. Resume refuses a different model (see [Resuming](#resuming-into-an-existing-folder)). |
| `base_url_host` | string | Hostname of the API base URL only: `api.openai.com` in real runs. |
| `settings` | object | The options this run used. |
| `settings.temperature_mode` | `"zero"` or `"keep"` | `zero`: `--temperature 0` (temperature forced to 0). `keep`: `--temperature keep` (each line's own value is sent). Resume refuses a change. |
| `settings.max_completion_tokens` | integer ≥ 1 or null | Always `null` in this version; reserved for a future flag. Each line's own limit is sent unchanged. Resume refuses a change. |
| `settings.seed` | integer or null | `--seed`, or `null`. Resume refuses a change. |
| `settings.logprobs` | boolean | `--logprobs`. Resume refuses a change. |
| `settings.concurrency` | integer ≥ 1 | `--concurrency`. |
| `settings.max_retries` | integer ≥ 0 | `--max-retries`. |
| `settings.timeout_sec` | integer ≥ 1 | `--timeout`, per request. |
| `settings.max_wait_sec` | integer ≥ 0 | `--max-wait`: the longest server-requested retry wait honoured. |
| `settings.repeat` | integer ≥ 0 | `--repeat`. `0` means the repeat sample is off. |
| `settings.skip_files` | boolean | `--skip-files`: job lookup and downloads skipped. |
| `settings.system_prompt_file` | string or null | `--system` path as given, or `null`. For information only. |
| `settings.system_prompt_sha256` | string or null | SHA-256 of the `--system` file's raw bytes (before the BOM and final newline are removed), or `null` if no `--system` was given. Resume refuses a change. |
| `prompts_file` | object | |
| `prompts_file.path` | string | `--prompts` path as given. Not made absolute, so home-directory names don't leak. |
| `prompts_file.sha256` | string | SHA-256 of the prompts file's raw bytes. |
| `prompts_file.lines` | integer ≥ 0 | Number of lines in the file, blank lines included. |
| `answers_file` | object | |
| `answers_file.sha256` | string | SHA-256 of `answers.jsonl` after compaction. Detects changes to the file after the run (not proof against deliberate edits). Covers `answers.jsonl` only, not `answers.removed.jsonl`. |
| `answers_file.records` | integer ≥ 0 | Number of records in `answers.jsonl`. |
| `counts` | object | |
| `counts.ok` | integer ≥ 0 | `ok` records in the final `answers.jsonl`. |
| `counts.failed` | integer ≥ 0 | `failed` records in the final `answers.jsonl`. |
| `counts.skipped_resumed` | integer ≥ 0 | Prompts the latest run skipped because they already had a matching `ok` record. |
| `fine_tune` | object or null | Fine-tuning job lookup and file downloads. `null` until a lookup has run in this folder. A later run with `--skip-files`, or one that stops before or during the lookup (Ctrl-C, fatal error), keeps the earlier result; so does a lookup that fails or doesn't find the job after an earlier run found it. A stop during the downloads keeps the lookup and the files finished so far. `settings.skip_files` records the latest run's flag. Lookup and download problems never change the exit code. |
| `fine_tune.job_found` | boolean | Whether the job that created `model` was found. |
| `fine_tune.job_id` | string or null | The job's id, if found. |
| `fine_tune.pages_scanned` | integer ≥ 0 | Pages of `GET /fine_tuning/jobs` read while looking. |
| `fine_tune.error` | object or null | Why the lookup failed (for example a 403, or a 401 from a restricted key that can call chat but can't read fine-tuning jobs), or `null`. Same shape as an answer record's `error`. |
| `fine_tune.error.source` | `"openai"` or `"fineport"` | |
| `fine_tune.error.type` | string or null | |
| `fine_tune.error.status` | integer or null | |
| `fine_tune.error.code` | string or null | |
| `fine_tune.error.message` | string | |
| `fine_tune.files` | array | Every file download attempted, in the job's order (training, validation, results). Merged across runs by `id`: a file an earlier run saved, still on disk with the same size and `sha256`, is kept and not downloaded again, so a saved file is never replaced by a later refusal or failure. A file no longer on disk (or changed) is downloaded again. Entries for files the job doesn't name are kept. A file stopped with Ctrl-C gets no new entry. Empty if the job was never found. |
| `fine_tune.files[].id` | string | OpenAI file id. |
| `fine_tune.files[].kind` | `"training"`, `"validation"` or `"result"` | |
| `fine_tune.files[].status` | `"saved"`, `"refused"` or `"failed"` | `refused`: OpenAI returned a 4xx that retrying won't fix, for the metadata or the content (a 404 means the file no longer exists at OpenAI). `failed`: anything a later run may fix: retries ran out (429, 5xx, network), the download stalled or broke off, fewer bytes arrived than the metadata says, or the file couldn't be written (a full disk, for example). |
| `fine_tune.files[].saved_as` | string or null | Path relative to the output folder, if saved. |
| `fine_tune.files[].bytes` | integer or null | Size of the saved file. |
| `fine_tune.files[].reason` | string or null | Why it wasn't saved: `"file no longer exists at OpenAI"`, `"incomplete download"`, or the HTTP status and OpenAI's message (for example `"400 Not allowed to download files of purpose: fine-tune"`), or fineport-baseline's message. |
| `fine_tune.files[].sha256` | string or null | SHA-256 of the saved file, computed while it downloaded, 64 lowercase hex characters. `null` if not saved. |
| `fine_tune.files[].error` | object or null | The error behind a refused or failed download, same shape as an answer record's `error`; `null` if saved. fineport errors here include `timeout` (stalled), `network_error` (connection dropped), `incomplete_download` and `write_error`. |
| `fine_tune.files[].error.source` | `"openai"` or `"fineport"` | |
| `fine_tune.files[].error.type` | string or null | |
| `fine_tune.files[].error.status` | integer or null | |
| `fine_tune.files[].error.code` | string or null | |
| `fine_tune.files[].error.message` | string | |
| `repeat` | object or null | Repeat-sample summary. `null` when `settings.repeat` is `0`, no prompt was `ok`, or the sample hasn't run (yet). |
| `repeat.requested` | integer ≥ 0 | `min(settings.repeat, ok prompts)`. |
| `repeat.sent` | integer ≥ 0 | Prompts in the sample with a counting repeat (`ok` or failed), including ones from earlier runs. |
| `repeat.ok` | integer ≥ 0 | Repeats with `status: "ok"`. |
| `repeat.identical_output` | integer ≥ 0 | `ok` repeats whose `output_text` exactly matched the original answer (both `null` counts as a match). A quick signal only; the scorer compares at field level. |
| `repeat.seed` | integer | Seed of the shuffle that picked the sample, so it can be reproduced. Reused on resume. |
| `repeat.stopped_reason` | string or null | Why the sample stopped early (for example `insufficient_quota`), or `null`. |
| `started_at` | string | Start of the first run. ISO-8601 UTC. |
| `finished_at` | string or null | End of the latest run. ISO-8601 UTC. `null` while a run is in progress, or if it never finished. |
| `runs` | array | One entry per invocation, oldest first. |
| `runs[].started_at` | string | |
| `runs[].finished_at` | string or null | `null` while this run is in progress, or if it never finished (a hard crash). |
| `runs[].interrupted` | boolean | `true` if the run was stopped with Ctrl-C. |
| `runs[].stopped_reason` | string or null | Why a fatal error stopped the run (for example `insufficient_quota`), or `null`. |
| `runs[].counts` | object | What this invocation did. |
| `runs[].counts.ok` | integer ≥ 0 | Prompts this run sent that came back `ok`. |
| `runs[].counts.failed` | integer ≥ 0 | Prompts this run sent that failed. |
| `runs[].counts.skipped_resumed` | integer ≥ 0 | Prompts this run skipped. |
<!-- /fields:manifest -->

### Example manifest

A run of 500 prompts where 3 failed, then a second run that re-sent only those 3. OpenAI refused the training file download and allowed the result file.

<!-- example:manifest -->
```json
{
  "format": "fineport.baseline.v1",
  "tool": {
    "name": "fineport-baseline",
    "version": "0.1.0"
  },
  "node_version": "v22.19.0",
  "platform": "darwin-arm64",
  "model": "ft:gpt-4o-mini-2024-07-18:acme::abc123",
  "base_url_host": "api.openai.com",
  "settings": {
    "temperature_mode": "zero",
    "max_completion_tokens": null,
    "seed": null,
    "logprobs": false,
    "concurrency": 4,
    "max_retries": 6,
    "timeout_sec": 60,
    "max_wait_sec": 300,
    "repeat": 20,
    "skip_files": false,
    "system_prompt_file": "system.txt",
    "system_prompt_sha256": "6c8d7edb0584475829892ecce0de704738a74af4c9daff843e3ef3de5599ea42"
  },
  "prompts_file": {
    "path": "prompts.jsonl",
    "sha256": "4f2a7c1d9e8b3a6f5c0d2e1b4a7f9c8e3d6b5a2f1e0c9d8b7a6f5e4d3c2b1a09",
    "lines": 501
  },
  "answers_file": {
    "sha256": "9c1e5b7a3d2f8e6c4b0a1d9f7e5c3b2a8d6f4e1c0b9a7d5e3f2c1b8a6d4e2f07",
    "records": 500
  },
  "counts": {
    "ok": 500,
    "failed": 0,
    "skipped_resumed": 497
  },
  "fine_tune": {
    "job_found": true,
    "job_id": "ftjob-AbC123dEf456",
    "pages_scanned": 1,
    "error": null,
    "files": [
      {
        "id": "file-Tr41n1ngF1l3",
        "kind": "training",
        "status": "refused",
        "saved_as": null,
        "bytes": null,
        "reason": "400 Not allowed to download files of purpose: fine-tune",
        "sha256": null,
        "error": {
          "source": "openai",
          "type": "invalid_request_error",
          "status": 400,
          "code": null,
          "message": "Not allowed to download files of purpose: fine-tune"
        }
      },
      {
        "id": "file-R3su1tF1l3",
        "kind": "result",
        "status": "saved",
        "saved_as": "training-files/result-file-R3su1tF1l3-step_metrics.csv",
        "bytes": 48213,
        "reason": null,
        "sha256": "3b7e1f0c9a2d4e6b8c5a7f1e3d9b2c4a6e8f0d1c3b5a7e9f2d4c6b8a0e1f3d5c",
        "error": null
      }
    ]
  },
  "repeat": {
    "requested": 20,
    "sent": 20,
    "ok": 20,
    "identical_output": 19,
    "seed": 2718281828,
    "stopped_reason": null
  },
  "started_at": "2026-11-23T18:04:01.003Z",
  "finished_at": "2026-11-23T18:31:47.552Z",
  "runs": [
    {
      "started_at": "2026-11-23T18:04:01.003Z",
      "finished_at": "2026-11-23T18:22:10.918Z",
      "interrupted": false,
      "stopped_reason": null,
      "counts": {
        "ok": 497,
        "failed": 3,
        "skipped_resumed": 0
      }
    },
    {
      "started_at": "2026-11-23T18:30:02.441Z",
      "finished_at": "2026-11-23T18:31:47.552Z",
      "interrupted": false,
      "stopped_reason": null,
      "counts": {
        "ok": 3,
        "failed": 0,
        "skipped_resumed": 497
      }
    }
  ]
}
```

## Resuming into an existing folder

Running again with the same `--out` resumes: prompts that already have a matching `ok` record are skipped, the rest are sent. Answers in one folder must all come from the same setup, otherwise the baseline mixes two experiments. So before sending anything, fineport-baseline compares the new run with the existing `manifest.json`. If any of these differ, it **stops with exit code 2 and sends nothing**:

<!-- resume-blocking -->
| What | Compared field | Notes |
| -- | -- | -- |
| Model | `model` | Exact string comparison. |
| Temperature mode | `settings.temperature_mode` | `--temperature 0` vs `--temperature keep`. |
| Token limit | `settings.max_completion_tokens` | `null` (no limit set) vs a number counts as different. |
| System prompt | `settings.system_prompt_sha256` | Compares the file's content, not its path. Adding or removing `--system` counts as different. Moving the file without changing it doesn't. |
| Seed | `settings.seed` | `null` (no `--seed`) vs a number counts as different. A different seed can change the answers. |
| Logprobs | `settings.logprobs` | `--logprobs` on vs off. The manifest stores one value for the whole folder, so mixing would make it wrong about some records. |
<!-- /resume-blocking -->

The message is one line naming the setting, its old and new value, and the fix. Examples:

```
Can't resume in ./fineport-baseline: --temperature was keep, this run uses 0. Re-run with the same --temperature, or use a new --out folder.
Can't resume in ./fineport-baseline: --logprobs was off, this run turns it on. Re-run with the same --logprobs, or use a new --out folder.
Can't resume in ./fineport-baseline: --seed was not set, this run uses 42. Re-run with the same --seed, or use a new --out folder.
```

For the system prompt, the message says the file's content changed. It never prints the prompt text.

It also stops with exit code 2 if `manifest.json` exists but can't be read, or its `format` isn't `fineport.baseline.v1`.

Other differences don't stop a resume:

- A changed prompts file (`prompts_file.sha256`) prints a warning. The per-prompt `request_sha256` check re-sends only the prompts that changed.
- `concurrency`, `max_retries`, `timeout_sec`, `max_wait_sec`, `repeat` and `skip_files` only affect how the run is carried out. The manifest records the latest run's values.

## inventory.json

`fineport-baseline inventory` (BASE-0011) writes one file, `inventory.json`, in its own folder. It's a separate format, **`fineport.inventory.v1`**, with its own version: a change to it never changes `fineport.baseline.v1`, and the other way round. The [Validation](#validation) and [Compatibility rules](#compatibility-rules) apply to it in the same way, with `fineport.inventory.v2` as its breaking-change version.

```
<inventory out>/                # default ./fineport-inventory
  inventory.json                # the list below
  .gitignore                    # contains `*` so the folder is never committed
```

- On POSIX systems the folder is created with mode `0700` and the files in it with mode `0600`. `.gitignore` is only written if the folder doesn't already have one.
- Written atomically (temporary file, then rename), pretty-printed with 2-space indentation, and replaced on every run. `--json` prints the same object to stdout and still writes the file.
- Never written when nothing could be read (both the job list and the model list failed); that run exits with `2`.
- **Never contains** file contents, the API key, or any job setting other than epochs, batch size and learning-rate multiplier. **Does contain** filenames from OpenAI's file details. They can name customers or projects, so the terminal never shows them.
- Every request is a GET: `GET /fine_tuning/jobs` (paged like the job lookup: `limit=100`, `after`, at most 50 pages, stops if a page doesn't move forward), `GET /models`, and `GET /files/{id}` for each succeeded job's training and validation file. No chat requests and no downloads.
- The shutdown date comes from a table built into the tool (`src/shutdowns.js`), keyed on the job's base model (`model`), or the `<base>` part of the `ft:` id when the job isn't visible. `shutdown_table` says when the table was last checked against OpenAI's deprecations page.

<!-- fields:inventory -->
| Field | Type | Notes |
| -- | -- | -- |
| `format` | `"fineport.inventory.v1"` |  |
| `tool` | object |  |
| `tool.name` | `"fineport-baseline"` |  |
| `tool.version` | string | fineport-baseline version that wrote this file. |
| `created_at` | string | When the file was written, ISO 8601 UTC. |
| `today` | string | The UTC date days_left counts from, YYYY-MM-DD. |
| `base_url_host` | string | Hostname of the API base URL: api.openai.com in real runs. |
| `shutdown_table` | object | Which version of the built-in shutdown table was used. |
| `shutdown_table.checked` | string | Date the table was last checked against the source, YYYY-MM-DD. |
| `shutdown_table.source` | string | URL of OpenAI's deprecations page. |
| `jobs_list_complete` | boolean | false when the job list couldn't be read, or was cut short (50-page cap, or OpenAI repeated a page). |
| `counts` | object |  |
| `counts.fine_tunes` | integer ≥ 0 | Entries in models. |
| `counts.failed_or_cancelled_jobs` | integer ≥ 0 | Jobs with status failed or cancelled. They aren't listed in models. |
| `counts.training_files_gone` | integer ≥ 0 | Entries whose training_file.status is gone. |
| `models` | array | One entry per fine-tuned model: first those from succeeded jobs (newest job first), then ft: models from GET /models that no visible job produced (newest first). |
| `models[].model` | string | The fine-tuned model id (starts with ft:). |
| `models[].base_model` | string or null | The base model: the job's model field, or the `<base>` part of the `ft:` id when the job isn't visible. `null` if neither gives one. |
| `models[].base_model_from` | `"job"`, `"model_id"` or null | Where base_model came from. |
| `models[].job_id` | string or null | The fine-tuning job that produced the model (for a checkpoint, its parent job), or null. |
| `models[].job_visible` | boolean | Whether this key can see the job. false usually means the model belongs to another project. |
| `models[].checkpoint_of` | string or null | For a checkpoint model (id ending :ckpt-step-N) of a visible job: the job's final model id. Otherwise null. |
| `models[].shutdown` | object |  |
| `models[].shutdown.date` | string or null | Shutdown date of the base model, YYYY-MM-DD, or null if the table doesn't list it. |
| `models[].shutdown.status` | `"scheduled"`, `"shut_down"` or `"unknown"` | scheduled: date is today or later. shut_down: date has passed. unknown: the base model isn't in the table. |
| `models[].shutdown.days_left` | integer ≥ 0 or null | Days from today to date (0 on the day and after it), or null when unknown. |
| `models[].hyperparameters` | object or null | Epochs, batch size and learning-rate multiplier from the job, or null when the job isn't visible or names none. Nothing else from the job's settings is kept. |
| `models[].hyperparameters.n_epochs` | number or string or null | Number, "auto", or null. |
| `models[].hyperparameters.batch_size` | number or string or null | Number, "auto", or null. |
| `models[].hyperparameters.learning_rate_multiplier` | number or string or null | Number, "auto", or null. |
| `models[].training_file` | object or null | The job's training file, or null when the job isn't visible or names none. |
| `models[].training_file.id` | string | OpenAI file id, from the job. |
| `models[].training_file.status` | `"exists"`, `"gone"` or `"unknown"` | exists: GET /files/{id} returned it. gone: 404, the file no longer exists at OpenAI. unknown: any other answer (see reason). |
| `models[].training_file.filename` | string or null | The file's name from its details, or null. Can name customers or projects, so it's never printed on the terminal. |
| `models[].training_file.bytes` | integer ≥ 0 or null | Size from the file's details, or null. |
| `models[].training_file.reason` | string or null | Why the status is unknown (HTTP status and OpenAI's message), or null. |
| `models[].validation_file` | object or null | The job's validation file, or null when the job isn't visible or names none. |
| `models[].validation_file.id` | string | OpenAI file id, from the job. |
| `models[].validation_file.status` | `"exists"`, `"gone"` or `"unknown"` | exists: GET /files/{id} returned it. gone: 404, the file no longer exists at OpenAI. unknown: any other answer (see reason). |
| `models[].validation_file.filename` | string or null | The file's name from its details, or null. Can name customers or projects, so it's never printed on the terminal. |
| `models[].validation_file.bytes` | integer ≥ 0 or null | Size from the file's details, or null. |
| `models[].validation_file.reason` | string or null | Why the status is unknown (HTTP status and OpenAI's message), or null. |
| `errors` | array | Requests that failed: at most one entry per endpoint. Same shape as an answer record's error, plus the endpoint. |
| `errors[].endpoint` | `"jobs"`, `"models"` or `"files"` | jobs (GET /fine_tuning/jobs), models (GET /models) or files (GET /files/{id}; the first failure of several). |
| `errors[].source` | `"openai"` or `"fineport"` |  |
| `errors[].type` | string or null |  |
| `errors[].status` | integer or null |  |
| `errors[].code` | string or null |  |
| `errors[].message` | string |  |
<!-- /fields:inventory -->

### Example inventory

A key that sees two fine-tunes from its own project, one from another project, and one failed job:

<!-- example:inventory -->
```json
{
  "format": "fineport.inventory.v1",
  "tool": {
    "name": "fineport-baseline",
    "version": "0.2.0"
  },
  "created_at": "2026-12-06T10:15:00.000Z",
  "today": "2026-12-06",
  "base_url_host": "api.openai.com",
  "shutdown_table": {
    "checked": "2026-12-06",
    "source": "https://developers.openai.com/docs/deprecations"
  },
  "jobs_list_complete": true,
  "counts": {
    "fine_tunes": 3,
    "failed_or_cancelled_jobs": 1,
    "training_files_gone": 1
  },
  "models": [
    {
      "model": "ft:gpt-4o-mini-2024-07-18:acme::abc123",
      "base_model": "gpt-4o-mini-2024-07-18",
      "base_model_from": "job",
      "job_id": "ftjob-abc123",
      "job_visible": true,
      "checkpoint_of": null,
      "shutdown": {
        "date": "2027-01-14",
        "status": "scheduled",
        "days_left": 39
      },
      "hyperparameters": {
        "n_epochs": 3,
        "batch_size": 1,
        "learning_rate_multiplier": 1.8
      },
      "training_file": {
        "id": "file-train1",
        "status": "exists",
        "filename": "support-train.jsonl",
        "bytes": 482113,
        "reason": null
      },
      "validation_file": {
        "id": "file-valid1",
        "status": "exists",
        "filename": "support-valid.jsonl",
        "bytes": 51200,
        "reason": null
      }
    },
    {
      "model": "ft:gpt-4.1-2025-04-14:acme:support:def456",
      "base_model": "gpt-4.1-2025-04-14",
      "base_model_from": "job",
      "job_id": "ftjob-def456",
      "job_visible": true,
      "checkpoint_of": null,
      "shutdown": {
        "date": "2027-01-14",
        "status": "scheduled",
        "days_left": 39
      },
      "hyperparameters": {
        "n_epochs": "auto",
        "batch_size": "auto",
        "learning_rate_multiplier": "auto"
      },
      "training_file": {
        "id": "file-train2",
        "status": "gone",
        "filename": null,
        "bytes": null,
        "reason": null
      },
      "validation_file": null
    },
    {
      "model": "ft:gpt-4o-2024-08-06:acme:legacy:xyz999",
      "base_model": "gpt-4o-2024-08-06",
      "base_model_from": "model_id",
      "job_id": null,
      "job_visible": false,
      "checkpoint_of": null,
      "shutdown": {
        "date": "2027-01-14",
        "status": "scheduled",
        "days_left": 39
      },
      "hyperparameters": null,
      "training_file": null,
      "validation_file": null
    }
  ],
  "errors": []
}
```

## Compatibility rules

- **Readers must ignore unknown fields**, in every object at every level. The schemas allow additional properties for this reason. See [Validation](#validation).
- **All v1.0 fields are required.** They're always present in every v1 file.
- **New fields in v1 must be optional.** A field added after v1.0 is missing from files written by older versions, so readers must handle it being absent. It's left out of the schema's `required` list, and marked "Optional, added in v1.x" in the tables here.
- **Making a field required means v2.** That includes making an optional v1 field required later.
- **Renaming or removing a field, changing its type or meaning, or adding a value to an enum is also a breaking change** and requires `fineport.baseline.v2`. Readers must check `format` and refuse values they don't support.
- **Exception: new `source: "fineport"` error types can be added within v1.** `error.type` is a plain string, not an enum, so the list of fineport types (`network_error`, `timeout`, `invalid_response`, `retry_wait_too_long`, and for downloads `incomplete_download` and `write_error`) may grow without a format change. Readers must treat an unknown fineport type as a generic failure. The same applies to `fine_tune.error.type` and `fine_tune.files[].error.type`, which have the same shape.
- `request`, `response`, `reference`, `metadata` and `usage` contain data from the customer or from OpenAI. Their inner fields aren't part of this format, and can change whenever OpenAI changes its API.
- This document, the schemas and their tests change together. Never change one without the others.

## OpenAI API fields used

Checked on **2026-11-23** against OpenAI's Chat Completions reference (<https://developers.openai.com/api/reference/resources/chat>; `platform.openai.com/docs/api-reference/chat/object` redirects there):

- `choices[].message.content`: string or null. Required.
- `choices[].finish_reason`: `stop`, `length`, `tool_calls`, `content_filter`, `function_call` (deprecated).
- `choices[].logprobs`: object `{ content, refusal }` or null. Each token entry has `token`, `logprob`, `bytes`, `top_logprobs`.
- `usage`: `prompt_tokens`, `completion_tokens`, `total_tokens`, plus `prompt_tokens_details` and `completion_tokens_details`.
- `system_fingerprint`: optional string, not marked deprecated.

The shared types (`usage`, `logprobs`, `finish_reason`, `system_fingerprint`) were read verbatim from the reference. The non-streaming `message` fields came from a summary of the page and should be re-checked before publishing. The reference didn't document an error response body for this endpoint. `error.type`, `error.code` and `error.message` above assume OpenAI's usual `{ "error": { "message", "type", "param", "code" } }` body; FIN-25's live smoke test confirms it against real responses.

Request parameters, checked on **2026-11-25** against the same reference (the create method page) and OpenAI's supervised fine-tuning guide and model pages for gpt-4o, gpt-4o-mini, gpt-4.1 and gpt-4.1-mini:

- `max_tokens` is "deprecated in favor of `max_completion_tokens`, and is not compatible with" o-series models. No other model restriction is stated. Both are passed through unchanged.
- `seed`: "This feature is in Beta"; determinism is best effort and "not guaranteed". Not marked deprecated.
- `logprobs` (boolean) and `top_logprobs` (0–20, requires `logprobs: true`; read from a summary of the page, not verbatim).
- `n`: integer or null, default 1. "Newer models reject an explicit `n`, even `n=1`", which is why `n` is passed through rather than added.
- `stream_options`: "Only set this when you set `stream: true`", which is why it's removed along with forcing `stream: false`.
- The page notes that "parameter support can differ depending on the model used".
- **Unconfirmed:** none of these pages says whether *fine-tuned* gpt-4o / gpt-4o-mini / gpt-4.1 / gpt-4.1-mini models support `logprobs`, `top_logprobs` and `seed`, or accept `max_tokens`, `max_completion_tokens` or both. FIN-25's live smoke test checks them on a base model; the first real run with a fine-tuned model is the final check.

Fine-tuning job lookup, checked on **2026-11-27** against OpenAI's API reference and help center:

- `GET /fine_tuning/jobs` lists the organization's jobs, newest first, with `limit` (default 20; fineport-baseline asks for 100) and `after` (the id of the last job on the previous page). The response is `{ "object": "list", "data", "has_more" }`. A job is matched on `fine_tuned_model` equal to `--model`, compared exactly. <https://developers.openai.com/api/reference/resources/fine_tuning/subresources/jobs/methods/list>
- `GET /fine_tuning/jobs/{fine_tuning_job_id}/checkpoints` still exists and is cursor-paginated; only the first page (`limit=100`) is saved. Its parameters weren't read verbatim.
- `GET /files` pages with `after`, and responses carry `has_more`; `limit` is marked deprecated in one version of the reference. A community report says `after` was once ignored while `has_more` stayed `true`, so paging stops when a page doesn't move forward. <https://developers.openai.com/api/reference/resources/files/methods/list>
- Fine-tuned models and files created in a project are visible only to that project's members and organization owners (fine-tuned models in the Default project are the exception), and a project key is scoped to its project. **Unconfirmed:** whether the jobs list is filtered by project in the same way. The not-found warning suggests setting `OPENAI_PROJECT_ID` and `OPENAI_ORG_ID`. <https://help.openai.com/en/articles/8867743-assign-api-key-permissions>
- **Restricted keys:** community reports (no official page found) show a key without a permission getting **401** with "You have insufficient permissions for this operation. Missing scopes: ...", sometimes with code `missing_scope`. So a 401 on the lookup is recorded in `fine_tune.error` and doesn't stop the run. FIN-25 checks the real status and message.

File downloads, checked on **2026-11-27** against OpenAI's API reference and community reports:

- `GET /files/{file_id}` returns the file's metadata, including `filename`, `bytes` and `purpose`. `GET /files/{file_id}/content` returns the file's contents. <https://developers.openai.com/api/reference/resources/files/methods/content>
- **Training files are usually refused:** a 400 with "Not allowed to download files of purpose: fine-tune". OpenAI's docs don't publish which purposes can be downloaded; this comes from a community thread where OpenAI staff said the docs could be clearer, and from third-party error guides saying fine-tuning *results* (`fine-tune-results`) can be downloaded but training inputs can't. Older reports tie the refusal to free accounts. So fineport-baseline still tries, records what happened, and tells the customer to keep their own copy when the training file isn't saved. <https://community.openai.com/t/retrieve-file-content-api-is-not-allowing-to-retrive-content/11952>, <https://portkey.ai/error-library/permission-error-10110>
- **Unconfirmed:** whether a restricted key without file read access gets 401 or 403 here, and whether OpenAI sends `Content-Length` for downloads. The size check uses the metadata `bytes`, not the header. FIN-25 checks both.

Live check against api.openai.com on **2026-12-01** (FIN-25, `scripts/smoke/smoke.mjs`), with the base model `gpt-4.1-mini`, not a fine-tune. It replaces the community reports above where they disagree:

- **Answers:** `response.model` is the dated snapshot name (`gpt-4.1-mini-2025-04-14`), not `--model`. `system_fingerprint`, `usage` (`prompt_tokens`, `completion_tokens`, `total_tokens`, `prompt_tokens_details`, `completion_tokens_details`) and `finish_reason` are present. With `logprobs`, `choices[].logprobs` is `{ content, refusal }` and each token entry has `token`, `logprob`, `bytes`, `top_logprobs`.
- **Request parameters:** `seed`, `logprobs`/`top_logprobs`, `max_tokens`, `max_completion_tokens`, `response_format: json_object` and the `developer` role were all accepted. **Unconfirmed for fine-tuned models.**
- **Errors:** the body is `{ error: { message, type, param, code } }`. A bad `response_format` gives 400 `invalid_request_error` / `invalid_value`. A wrong model id gives `model_not_found`. No credit gives 429, type `insufficient_quota`, code `credit_balance_exhausted`. A daily request limit gives 429, type `requests`, code `rate_limit_exceeded`, with a wait of about half an hour.
- **Rate-limit headers** on a successful chat response: `x-ratelimit-limit-requests`, `x-ratelimit-limit-tokens`, `x-ratelimit-remaining-requests`, `x-ratelimit-remaining-tokens`, `x-ratelimit-reset-requests`, `x-ratelimit-reset-tokens`. There's no `retry-after` and no `x-should-retry` on success.
- **Restricted keys:** a key without a permission gets **401**, type `invalid_request_error`, code **`null`** (not `missing_scope`), message "You have insufficient permissions for this operation. Missing scopes: api.fine_tuning.jobs.read" (or `api.files.read`). The same happens on the jobs list, file details and file content.
- **Files:** a paid account could download a `purpose=fine-tune` file it had uploaded (200, with `Content-Length`). The body size equalled the metadata `bytes`. A free account got 400 "To help mitigate abuse, downloading of fine-tune training files is disabled for free accounts." `GET /files` honours `after` and `has_more`. A deleted file gives 404 "No such File object: <id>". **Unconfirmed:** downloads of a training file that a real fine-tuning job used, and of `fine-tune-results` files.
- **Jobs list:** 200 with no jobs on an organization that never fine-tuned. **Unconfirmed:** project scoping.

Inventory (`fineport-baseline inventory`, FIN-28), checked on **2026-12-06** against OpenAI's deprecations page, RBAC guide, models reference and help center:

- **Shutdown dates** (<https://developers.openai.com/docs/deprecations>): `gpt-4o-2024-08-06`, `gpt-4o-2024-11-20`, `gpt-4o-mini-2024-07-18`, `gpt-4.1-2025-04-14` and `gpt-4.1-mini-2025-04-14` shut down on 2027-01-14. `gpt-4.1-nano` (and `-2025-04-14`), `gpt-3.5-turbo`, `gpt-3.5-turbo-0125`, `gpt-4-0613` and `ft-o4-mini-2025-04-16` were removed on 2026-10-23; `gpt-3.5-turbo-1106`, `babbage-002` and `davinci-002` on 2026-09-28. Older `gpt-3.5-turbo-*` snapshots aren't listed; the table gives them the family's date (2026-10-23). The page says "Fine-tuned versions of the models listed above follow the same shutdown schedule as their underlying base models." New self-serve fine-tuning jobs can't be created after 2026-12-15.
- **Restricted-key permissions** (<https://developers.openai.com/api/docs/guides/rbac>): `GET /models` needs `api.model.read` ("if requesting /v1/models, the API key must have api.model.read assigned to it"). Files use `api.files.read`. The guide's table names the fine-tuning permission ("Fine-tuning", read) without its scope string; `api.fine_tuning.jobs.read` comes from FIN-25's live 401 message.
- **`GET /models` and projects: unconfirmed.** The reference says it "Lists the currently available models" with no mention of projects. The help center says "Only project members and organization owners can see the fine-tuned models ... created or added within that project" and "Fine-tuned models in the Default project are an exception: they can be accessed from other projects" (<https://help.openai.com/en/articles/8867743-assign-api-key-permissions>). So a project key probably sees its own project's fine-tunes plus the Default project's; not tested live. A model listed with "job not visible to this key" is one way this shows up.
- **`GET /models` fields:** `id`, `created`, `object`, `owned_by`, and `shutdown_date` ("The date when the model will shut down, or null if not announced"). The tool doesn't use `shutdown_date`: the shutdown date comes from the base model (BASE-0011).
- **Last-used dates:** no API without an admin key returns when a model was last used. The models list has no such field, and usage data needs organization-level access. So inventory doesn't show it.

