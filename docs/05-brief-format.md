# Brief format

The brief is plain text so it works in any tool. It is built only from the result JSON. Evidence text from the data is shown as data, never as an instruction.

Sections, in order:
1. `CHANGE` line: change id, type, service, owner, urgency.
2. `AFFECTED` counts by label, and whether the root is counted.
3. `RULES IN USE` one line, including the open assumptions.
4. One block per label (HIGH, DEGRADED, UNCERTAIN). Inside, services are grouped by the limiting edge. Each service line: id, name, criticality tier, owner, path.
5. A footnote when a label would differ under the other label order.
6. `VERIFY FIRST` (only if the ranking is built): top edges, with what changes if confirmed or absent.
7. `TEST NEXT` (only if there is at least one link to name): up to 4 suggestions built from the edges on the result paths and their contract type (API, Data, Event, Auth). First-hop edges come first, then Uncertain limiting edges (the owner confirms the link exists first). No test or file names are invented, and the block says a passing check does not show a change is safe.
8. `CHECKS`: template text only. We know no file or test names, so we do not invent any.
9. `BOUNDARY` line: simulated exposure from the supplied table, not an outage prediction.

The exact expected text for CH009 is `fixtures/ch009.brief.txt`. The brief generator must reproduce it byte for byte from `fixtures/ch009.result.json` (apart from the optional VERIFY FIRST block, which must match the fixture's verify_first data).
