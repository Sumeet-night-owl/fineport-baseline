# fineport-baseline

## Docs protocol
- Before changing code in an area, read docs/gotchas.md and the ADRs for that area (docs/decisions/README.md).
- Never silently contradict an accepted ADR. If a change reverses one, stop and propose a new ADR that supersedes it (/adr).
- When a lasting technical decision is made (output format, CLI behaviour, how requests are built), record it as an ADR in the same PR.
- Code comments cite ADR IDs (e.g. "see BASE-0003"), FORMAT.md sections or Linear ticket IDs, never plans.
- Do not create worth_flagging.md, bug lists, or loose root .md files. Use docs/gotchas.md or docs/debt.md. Root files that stay: README.md, LICENSE, FORMAT.md (published to npm, see package.json `files`) and CLAUDE.md.
- Refer to other repos as plain text "<repo>/path", not relative links.
- This repository is public. Never put hostnames, users, keys or production setup notes in docs. Also:
  - ADRs give technical reasoning only. No business reasoning: pricing, customers, prospects, competitors, go-to-market.
  - Research notes and reports don't belong in this repo. Keep them in the private repos or the project docs.
  - Security issues (key leak paths, host-check bypasses, anything that exposes customer data) are not written up in this repo until the fix ships. Before that, use a private GitHub security advisory.
  - Never commit anything under customer-data/. /docs-check fails if a tracked path is under customer-data/.
  - Company names on the local denylist (.claude/docs-denylist.txt, gitignored) never appear in tracked files.
- Output format changes: update FORMAT.md, the schemas in schema/ and their tests together. New fields in v1 must be optional; making a field required, renaming or removing one, changing its type or meaning, or adding an enum value needs fineport.baseline.v2 (FORMAT.md, "Compatibility rules").
