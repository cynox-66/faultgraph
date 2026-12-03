# Ownership

Proposed role split for Dev's review (28 Nov). Dev may change it; update this file when that happens.

| Person | GitHub | Role | Files |
| --- | --- | --- | --- |
| Dev Jaiswal | `cynox-66` | Team captain (from 29 Nov 2026, Dev's decision), engine lead, integration owner, final reviewer, submits the Google Form | `tasks/dev.md`, `agents/dev.md` |
| Aadi Shah | `AAdIprog` | Organizers, demo (Dev is now team captain and submits the Google Form, per Dev's decision on 29 Nov 2026) | `tasks/aadi.md`, `agents/aadi.md` |
| Sakshi Raghuwanshi | `sakshitech04` | Independent checker: hand-computed answers, test cases, research notes | `tasks/sakshi.md`, `agents/sakshi.md` |
| Gauransh Grover | `GauranshGrover` | Web view (the screens) | `tasks/gauransh.md`, `agents/gauransh.md` |
| Satvik Gupta | `satvikgupta1902` | Brief generator and MCP server | `tasks/satvik.md`, `agents/satvik.md` |

## Dependencies (who waits for whom)
| Work | Needs | Until then |
| --- | --- | --- |
| Web view (Gauransh) | result JSON shape (docs/03) | uses `fixtures/ch009.result.json` |
| Brief generator, MCP server (Satvik) | result JSON shape; real engine for the MCP part | uses the fixture and expected brief |
| Engine (Dev) | workbook and rules | nothing, he starts first |
| Hand-computed checks (Sakshi) | workbook only | independent of the engine on purpose |
| Organizer questions (Aadi) | docs/10 list | nothing |
| Integration (Dev) | view, brief, server pieces | merges as each arrives |

## Rules of the road
- One owner per area. Pairing is fine, but the owner decides.
- Anything that changes the shared data shape goes through Dev first.
- Aadi has mini events during the day, so plan around limited coding availability from Aadi.
