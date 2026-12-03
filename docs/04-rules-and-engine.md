# Rules and engine

## The rules, as written in the workbook (Rules sheet)
- R1 Direction: the consumer relies on the provider. Impact travels from provider to consumer.
- R2 Unavailable affects all first-hop contract types. Incompatible affects the matching type only (API, Data, Event, Auth).
- R3 After the first hop, all downstream contract types may be exposed.
- R4 Hard + Confirmed or Observed = High. Unknown or Inferred = Uncertain. Soft + Confirmed or Observed = Degraded.
- R5 Path risk is the weakest link. The strongest path wins. The root is High. Cycles must terminate.
- R6 Outputs are simulated risk exposure, not real outage predictions.

## Where the sheet is silent (our assumptions, shown in the Rules panel)
1. Schema incompatible has no matching contract type. Default: it reaches Data edges. Settings allow other choices.
2. Degraded versus Uncertain order. Default: High > Degraded > Uncertain. Flipping changes 4 practice changes and 14 service labels.
3. Is the root listed in the affected output? Default: no.
4. Unknown strength with Inferred evidence reads as Uncertain. This is the plain reading of R4, so an assumption, not a question.

## Algorithm
Best path with weakest-link labels is a widest-path problem. Settle services best first: take the service with the best current label, relax its outgoing edges with min(current label, edge label), finish when nothing improves. Adding an edge never raises a label, so a service taken first is final. Edges back into the changed service are skipped. Each edge is relaxed at most once per settled service, so cycles end. Ties: fewer hops, then lowest edge id (this only affects which path is shown, never labels).

Direction: store edges as provider to consumer, so impact follows edges forward. Nx stores each project pointing at what it depends on and walks a reversed copy; we store the reverse directly. Nx only needs reachable or not; we need a label per service, so a plain visited-set walk is not enough.

Blank strength or evidence is read as unknown (Uncertain). A non-blank value outside the known set, or a duplicate id, rejects the row and is reported.

## Verify-first
For each Uncertain edge in the affected neighbourhood, re-run the whole engine twice: with the edge treated as confirmed (Unknown strength is tried as Hard and as Soft) and as non-existent. The score is the number of services whose label or presence differs from baseline in any run. It is a list of questions, not a probability. This is optional; it is not required output and does not guarantee extra marks.

## What the checks prove
- A second implementation that enumerates every simple path agreed with the engine on all 36 changes under both label orders (72 runs).
- Shuffling the dependency rows 20 times never changed the output. A synthetic cycle with a self-loop ended. Confirming an Uncertain edge never lowered a label.
- 22 of 36 practice changes have no downstream under Schema = Data. 4 changes (CH009, CH011, CH013, CH027) depend on label order.
- These checks show the code matches our reading of the rules. They are **not** a correctness oracle: the jury key is hidden. Hand-checking by a person (see tasks/sakshi.md) is the independent test we have.

## Worked example: CH009
Change: Event incompatible on S006 identity-queue (Team A), Emergency. S006's outgoing edges: L002 (Data), L008 (Event, Soft, Confirmed), L011 (Data), L013 (Data). Only L008 passes the first hop, so every result is capped at Degraded. Result: 20 affected, 15 Degraded, 5 Uncertain (S018, S052, S057, S058, S059). Under the other label order all 20 are Degraded. Verify-first: L097 scores 4 (confirming it moves S052, S058, S059 to Degraded); L030 scores 1; L101 scores 1. Full data: `fixtures/ch009.result.json`; the brief: `fixtures/ch009.brief.txt`.
