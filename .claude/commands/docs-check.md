---
description: Check the current branch against ADRs, contracts and gotchas (read-only)
---
Read-only check. Don't edit any file.

1. Get the change set: `git diff main...HEAD --stat`, then the full diff, plus uncommitted changes.
2. Read `docs/gotchas.md`, `docs/decisions/README.md`, and the ADRs whose area matches the changed code. Read the `docs/contracts/` files for any changed route, handler, model or validator.
3. Report, with `path:line` for each:
   - **Contradictions:** a change that breaks an accepted ADR or a gotcha. Name the ADR and say whether a superseding ADR is needed.
   - **Contract drift:** a changed request, response, status code, limit or route with no matching update in `docs/contracts/`. List the consumer repos affected.
   - **Missing records:** a non-trivial bug fix with no bug record; a new lasting decision with no ADR.
   - **Stale pointers:** code comments citing plans or specs instead of ADR IDs (`BASE-NNNN`) or contract files.
   - **Scatter:** new `worth_flagging.md`, bug lists, or loose root `.md` files (allowed at the root: README.md, LICENSE, FORMAT.md (published to npm, see package.json `files`) and CLAUDE.md).

4. **Public content** (this repo is public). Any hit here fails the check:
   - **Customer data in git:** `git ls-files | grep -E '(^|/)customer-data/'` must print nothing.
   - **Files to scan:** tracked files under `docs/`, plus `CLAUDE.md`, `README.md`, `.claude/commands/`, and every file changed on this branch or uncommitted. Skip this file (`.claude/commands/docs-check.md`, which has to contain the patterns) and `docs/*_adr_research_report.md` (never committed).
   - **Email addresses:** `[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}`. Allowed: `noreply@anthropic.com` in commit trailers only.
   - **Dollar amounts:** `\$[0-9]`.
   - **API-key-looking strings:** `sk-[A-Za-z0-9_-]{16,}`. The test key `sk-test-SECRET-1234567890` is allowed in `test/` only.
   - **Company denylist:** every name in `.claude/docs-denylist.txt` (gitignored, one name per line, case-insensitive match). If the file is missing, say so as a warning; don't fail.
   - **Restricted topics** (read, don't grep): business reasoning (pricing, customers, prospects, competitors, go-to-market) in ADRs; anything but OpenAI API or CLI findings in `docs/research/`; anything but CLI usage in `docs/runbooks/`; an unfixed security bug in `docs/bugs/`.
5. End with a short verdict: clean, or the list of records to add (suggest `/adr` or `/bug`).
