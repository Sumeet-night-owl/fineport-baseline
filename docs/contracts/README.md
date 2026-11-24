# Contracts

What this repo promises its consumers. One file per resource group, from [the template](../_templates/contract.md). Each file is built from the actual code (routes, handlers, message listeners), not from plans or specs.

If you change a contract, update its file in the same PR and list the consumer repos that need changes in the PR body.

| File | Covers |
|---|---|

Planned: the `fineport.baseline.v1` output format (`answers.jsonl`, `repeats.jsonl`, `manifest.json`), defined by `FORMAT.md` and `schema/` at the repo root, consumed by fineport-core. Its contract file is added once FORMAT.md is on main.

Consumed, not owned: the OpenAI REST API (external, owned by OpenAI).
