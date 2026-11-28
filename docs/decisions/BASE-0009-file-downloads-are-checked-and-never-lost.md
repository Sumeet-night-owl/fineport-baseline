---
id: BASE-0009
title: File downloads are checked before they count, and a saved file is never lost to a later run
status: accepted
date: 2026-11-27
area: recorder
linear: FIN-17
repos: [fineport-baseline]
supersedes:
superseded_by:
---
## Context

Once the job is found (BASE-0008), the recorder downloads its training, validation and result files into `training-files/`. The training file is the data a replacement model is trained on, so a cut-off copy that looks complete is worse than no copy. Downloads can be refused (OpenAI usually refuses training files), stall, break off, or fail to write (a full disk). The recorder is also run more than once in the same folder.

## Decision

- **Downloads never stop the run.** Every problem is an entry in `fine_tune.files` (`refused` or `failed`, with `reason` and `error`) and a warning; the exit code doesn't change. Only Ctrl-C stops them (exit 130). A 401 isn't fatal here (BASE-0008), and even a billing error only fails that file.
- **Refused vs failed:** a 4xx that retrying won't fix is `refused` (404: "file no longer exists at OpenAI"). Anything a later run may fix is `failed`: retries ran out (429, 5xx, network), a stall (`timeout`), a dropped connection (`network_error`), fewer bytes than the metadata says (`incomplete_download`), or a write error (`write_error`).
- **A file only gets its final name when it's complete:** streamed to `.part`, hashed and counted on the way, size checked against the metadata `bytes`, flushed, then renamed. Any failure or Ctrl-C deletes the `.part` file.
- **SHA-256 of every saved file** is recorded (`fine_tune.files[].sha256`).
- **Merged across runs by file id.** A saved entry whose file is still on disk with the same size and SHA-256 is kept and not requested again, so a later refusal or failure can't replace it. If the file is gone or changed, it's downloaded again. Entries for files the job doesn't name are kept.
- **Ctrl-C writes no entry for the file in progress,** and keeps any earlier one. The manifest is written after each file, so a stop loses only that file.
- **The idle timeout counts only time spent waiting for the network,** not time spent writing to disk.
- **`training-files/` is mode 0700, files 0600** (POSIX), created only when a download starts.
- **The "find your own training file" warning is a plain-ASCII box,** so every terminal shows it.

## Alternatives considered

- **Skip a file when its size matches the metadata (one request per file):** rejected for a local check of size and SHA-256 against the earlier entry. It needs no request, still works after the file is deleted at OpenAI, and catches a file changed on disk.
- **Record a failed entry on Ctrl-C:** rejected. Stopping isn't a property of the file, and it would replace an earlier result with a worse one.
- **Box drawing characters with an ASCII option:** rejected. ASCII looks fine everywhere and needs no option.

## Consequences

- Re-running in a folder with every file saved sends no download requests.
- A file edited after it was saved is downloaded again (and replaced) if OpenAI still allows it; otherwise the edited copy stays on disk and the entry records the refusal.

## Assumptions

- The metadata `bytes` is the size of the content download (FIN-25 checks).
- Files at OpenAI don't change after upload, so a matching size and SHA-256 means the saved copy is current.

## Revisit when

- FIN-25 or a real run shows the metadata size differs from the download, or a different status for refused downloads.

## References

- src/downloads.js, src/fine-tune.js (`recordFineTune`), src/openai-client.js (`getStream`, `StreamError`)
- test/downloads.test.js, test/key-safety.test.js (scenario 6)
- FORMAT.md, "Output folder", "manifest.json" (`fine_tune.files`) and "OpenAI API fields used"
- BASE-0008

## Revisions
