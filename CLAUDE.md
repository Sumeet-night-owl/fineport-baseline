# fineport-baseline

## Boundaries (read first)

- Work only inside the `fineport/` parent folder (this repo and its sibling Fineport repos).
- Do not read, list, search, edit or run commands in any path outside `fineport/` unless the user approves it first in this conversation. This includes home-directory dotfiles and other project folders.
- If a task seems to need something outside `fineport/`, stop and ask. Say which path and why.
- The user's GitHub account has other, non-Fineport repos. Never commit, push, open PRs, create issues or run `gh` commands against them.
- Allowed remotes only: `Sumeet-night-owl/fineport-baseline`, `Sumeet-night-owl/fineport-core`, `Sumeet-night-owl/fineport-web`. Before any push or PR, run `git remote -v` and confirm the remote is one of these. Always pass `--repo Sumeet-night-owl/fineport-…` to `gh`.
- Don't create, rename, fork or delete GitHub repos without asking.
- Never commit anything from `customer-data/` or any customer file (training data, prompts, baselines, API keys).
- Prefer working in the repo the task is about. Change a sibling repo only when the task needs it, and say so.

These rules are backed by two guards in this repo: `scripts/hooks/pre-push` refuses any other remote (install once per clone with `git config core.hooksPath scripts/hooks`), and `.claude/settings.json` blocks Claude's file tools outside the working directories and asks before repo-level `gh` changes and force pushes.

## About this repo

- Private on GitHub for now; it will be made public once it's done and fully tested, git history included. Write everything as if it were public already.
- Zero runtime and dev dependencies, Node ≥18, ESM.
- Never write the API key to disk, logs, errors or output files.
- `npm test` must pass on Node 18, 20, 22 and 24.
- Any change to what the tool writes must update FORMAT.md, the schemas and their tests together, following FORMAT.md's "Compatibility rules" (see the last item under Docs protocol).

## Docs protocol
- Before changing code in an area, read docs/gotchas.md and the ADRs for that area (docs/decisions/README.md).
- Never silently contradict an accepted ADR. If a change reverses one, stop and propose a new ADR that supersedes it (/adr).
- When a lasting technical decision is made (output format, CLI behaviour, how requests are built), record it as an ADR in the same PR.
- Code comments cite ADR IDs (e.g. "see BASE-0003"), FORMAT.md sections or Linear ticket IDs, never plans.
- Do not create worth_flagging.md, bug lists, or loose root .md files. Use docs/gotchas.md or docs/debt.md. Root files that stay: README.md, LICENSE, FORMAT.md (published to npm, see package.json `files`) and CLAUDE.md.
- Refer to other repos as plain text "<repo>/path", not relative links.
- This repository will be public (see "About this repo"). Never put hostnames, users, keys or production setup notes in docs. Also:
  - ADRs give technical reasoning only. No business reasoning: pricing, customers, prospects, competitors, go-to-market.
  - Research notes and reports don't belong in this repo. Keep them in the private repos or the project docs.
  - Security issues (key leak paths, host-check bypasses, anything that exposes customer data) are not written up in this repo until the fix ships. Before that, use a private GitHub security advisory.
  - Never commit anything under customer-data/. /docs-check fails if a tracked path is under customer-data/.
  - Company names on the local denylist (.claude/docs-denylist.txt, gitignored) never appear in tracked files.
- Output format changes: update FORMAT.md, the schemas in schema/ and their tests together. New fields in v1 must be optional; making a field required, renaming or removing one, changing its type or meaning, or adding an enum value needs fineport.baseline.v2 (FORMAT.md, "Compatibility rules").
