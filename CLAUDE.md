# fineport-baseline

## Docs protocol
- Before changing code in an area, read docs/gotchas.md and the ADRs for that area (docs/decisions/README.md). Before changing an API, read the matching docs/contracts/ file.
- Never silently contradict an accepted ADR. If a change reverses one, stop and propose a new ADR that supersedes it (/adr).
- If you change a contract, update the contract file in the same PR and list the consumer repos that need changes in the PR body.
- After fixing a non-trivial bug (confusing root cause, regression, race, >1h), write a bug record (/bug). If the lesson is a rule, add one line to docs/gotchas.md linking the record.
- Code comments cite ADR IDs (e.g. "see BASE-0007") or contract files, never plans or specs.
- Plans are deleted when the work ships, after their decisions are extracted into ADRs and their interfaces into contracts. Specs are kept but frozen: add a banner "Shipped YYYY-MM-DD. Decisions now live in <ADR IDs>; this file is historical."
- A plan lives in the repo where its code changes. A multi-repo spec lives in the leading repo.
- Do not create worth_flagging.md, bug lists, or loose root .md files. Use docs/bugs/, docs/gotchas.md, docs/debt.md or docs/research/. Root files that stay: README.md, LICENSE, FORMAT.md (published to npm, see package.json `files`) and CLAUDE.md.
- Refer to other repos as plain text "<repo>/path", not relative links.
- This repository is public. Never put hostnames, users, keys or production setup notes in docs. Also:
  - ADRs give technical reasoning only. No business reasoning: pricing, customers, prospects, competitors, go-to-market.
  - docs/research/ holds only technical findings about the OpenAI API or the CLI. Never pricing, competitors, eval results, prospect or customer names, or business strategy.
  - docs/runbooks/ covers using the CLI only. Nothing about the owner's own infrastructure.
  - Security bugs (key leak paths, host-check bypasses, anything that exposes customer data) are not written up in docs/bugs/ until the fix ships. Before that, use a private GitHub security advisory.
  - Never commit anything under customer-data/. /docs-check fails if a tracked path is under customer-data/.
  - Company names on the local denylist (.claude/docs-denylist.txt, gitignored) never appear in tracked files.
- Output format changes: update FORMAT.md, the schemas in schema/ and their tests together. Adding a field stays fineport.baseline.v1. Renaming or removing a field, changing its type or meaning, or adding an enum value needs fineport.baseline.v2 (FORMAT.md, "Compatibility rules").
