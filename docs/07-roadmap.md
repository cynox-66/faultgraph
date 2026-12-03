# Roadmap (proposal, Dev adjusts)

Times are IST on Sat 28 Nov to Sun 29 Nov. The start (9 AM Saturday) and final submission (9 AM Sunday sharp, via a Google Form) times come from the organizer schedule message Dev forwarded on 27 Nov 2026. The block times in the table below are planning estimates, not organizer deadlines. Dev said the team can work late; campus departure is at 7 PM, after which work continues remotely.

| Window | Goal | Who |
| --- | --- | --- |
| Now to 13:30 | Accept invite, read docs, set up tools. Aadi asks organizer questions. Dev confirms stack. STATUS switches to BUILD when Dev says. | everyone |
| 13:30 to 16:30 | Engine and snapshot (M1, M2). View on the fixture (M3). Brief on the fixture (M3b). Hand-checks of 5 changes. | Dev; Gauransh; Satvik; Sakshi |
| 16:30 to 17:00 | First integration: view and brief read real engine output. Differences found by Sakshi go to Dev. | Dev leads |
| 17:00 to 19:00 | MCP server with two tools (M4). View wired to the engine for rule changes. | Satvik, Gauransh, Dev |
| After 19:00 | Rules panel and flips; tests T1 to T7; verify-first if time allows. Remote work. | all |
| Late evening | Host test of the side panel on Dev's laptop. Decide panel-led or browser-led demo. | Dev |
| Feature freeze (proposal: 05:00) | No new features after this. Only fixes and docs. | Dev decides |
| 06:00 to 08:00 | README, evaluation evidence, third-party disclosure, full demo rehearsal, tag the submission. | Aadi, Sakshi, Dev |
| 08:00 | Submission ready, one hour before the deadline. | Aadi |

## Order of importance
1. Correct engine on the 36 practice changes and on any typed unseen change.
2. Cycles end. Empty results say "no consumers found", never "safe".
3. Evidence for every label.
4. A brief the agent can use.
5. The panel in the coding tool, with the browser page as the fallback.
6. Optional: verify-first ranking, per-edge telemetry panel.

## Optional extensions and their tradeoffs
- Verify-first and what-if toggles: modest cost, reuses the engine; not mandatory and no extra marks guaranteed.
- Telemetry panel per edge: small cost; the statuses (206 Timeout, 199 OK, 195 Retry) look random and invite questions.
- IDE webview extension: separate build path; no source showing a custom panel running in Antigravity IDE. Skip unless needed.
- Real-repo ingestion: out of scope.
