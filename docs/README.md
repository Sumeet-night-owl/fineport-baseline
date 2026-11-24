# Docs

| Path | What goes there |
|---|---|
| [decisions/](decisions/README.md) | ADRs (`BASE-NNNN`). Why the system is the way it is. |
| [contracts/](contracts/README.md) | What this repo promises other repos/clients (APIs, messages, events). |
| [bugs/](bugs/README.md) | Records of non-trivial bugs (`BASE-BUG-NNNN`): root cause, fix, lesson. |
| [gotchas.md](gotchas.md) | One-line rules that are easy to break; each links to an ADR or bug record. |
| [debt.md](debt.md) | Known shortcuts and deferred work. |
| [runbooks/](runbooks/) | How to operate things: deploys, releases, recovery. |
| [research/](research/) | Dated audits and investigations (`YYYY-MM-topic.md`). Kept as written, not maintained. |
| [_templates/](_templates/) | Templates for ADRs, bug records and contracts. |
| Plans | Plans live in Linear (team FIN), not in this repo. |

Slash commands: `/adr <title>`, `/bug <issue-id>` and `/docs-check`. The rules for agents are in the root [CLAUDE.md](../CLAUDE.md).

Don't create `worth_flagging.md`, bug lists or loose root `.md` files.
