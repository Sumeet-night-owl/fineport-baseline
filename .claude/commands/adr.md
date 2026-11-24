---
description: Write a new ADR (BASE-NNNN) from this conversation and the code
argument-hint: <title>
---
Write an Architecture Decision Record titled: $ARGUMENTS

0. This repo is public. Don't write business reasoning (pricing, customers, prospects, competitors, go-to-market), eval results, hostnames, users, keys or infrastructure notes. An ADR gives only the technical reasoning behind a decision. If the decision or this conversation rests on business reasons, leave them out. If the ADR can't be written without them, stop and tell the user instead of writing it.

1. Find the next free ID: list `docs/decisions/BASE-*.md` and take the highest number + 1, zero-padded to 4 digits (BASE-0001, BASE-0002, ...).
2. Copy `docs/_templates/adr.md` to `docs/decisions/BASE-NNNN-<short-kebab-slug>.md`. Fill the frontmatter: `date` is today, `area` is one of `cli | recorder | format | openai | infra | process`, `repos` lists every repo the decision constrains, `linear` is the tracker ID if there is one.
3. Fill every section from this conversation and the code. Cite `path:line` and commit hashes under References.
   - **Alternatives considered:** only alternatives that were actually discussed or recorded, each with why it was rejected. If none were, write "Not recorded at the time." Don't invent alternatives.
   - **Assumptions:** checkable statements (for example "production runs a replica set"). If one is already false, set `status: needs-review` and say which.
4. If it supersedes an ADR: set `supersedes: BASE-XXXX` here, and in the old file set `status: superseded` and `superseded_by: BASE-NNNN`. Update both rows in the index.
5. Add a row to the table in `docs/decisions/README.md` (ID | title | status | area | date). Keep proposed and needs-review rows at the top.
6. If code comments should point at this decision, suggest "see BASE-NNNN" comments; don't add them unless asked.

Status is `proposed` unless the user says the decision is already made and in force.
