# Start here

Faultline is a read-only change-planning workspace, built in the open.

Faultline maps what a change can break before you make it. For a service dependency map it answers which services are affected, how badly, through which path, and how sure the data is. For a JavaScript/TypeScript codebase it builds a static import graph and answers the same question per file. It ships with a built-in sample system of 60 services and 107 dependencies so the maps work out of the box.

**Our product: a read-only change planning workspace.** You pick a change. It shows what could break, the path and evidence behind each label, which assumptions are open, and a short brief a coding agent can read. The same view is also offered as a panel in a coding tool (MCP App) where the host supports it.

## Read in this order (about 20 minutes)

1. `STATUS.md` - which phase the project is in. Do not skip this.
2. `docs/01-product.md` - what we build and what we do not.
3. `docs/04-rules-and-engine.md` - the scoring rules we must get right.
4. `docs/06-ownership.md` - who owns what.
5. `tasks/<your-name>.md` - your own start-here file.
6. Skim `docs/02-architecture.md` and `docs/03-data-contract.md`. Open the rest when you need them.

If you use an AI coding tool, it reads `AGENTS.md` first and then `agents/<your-name>.md`. Both files are built from the same facts as this page.

## Three rules for everyone

- Small commits, on your own branch, merged by Dev. See `docs/11-git-workflow.md`.
- What we do not know is written down as unknown. See `docs/10-open-questions.md`. Never present an assumption as a fact.
- No secrets in the repo, ever (tokens, passwords, API keys).

## Known schedule

- Start 9 AM Sat, final submission 9 AM Sun sharp via a Google Form (source: the organizer schedule message Dev forwarded on 27 Nov 2026). Dev is team captain and submits.

## Facts that are not confirmed

- Prize figures come from Dev, not from the organizers' documents.
- The MCP side panel is not implemented. The supported visual surface is the browser view (static page or `npm run serve`).
- The four rule questions in `docs/10-open-questions.md` are open.
