# Open questions and unverified facts

## Questions only the organizers can answer (Aadi asks, Sakshi records the answer here)
1. R2: which contract type or types does Schema incompatible reach on the first hop? Five of 36 practice changes are Schema; the number of empty results ranges 19 to 23 depending on the answer.
2. R5: is Degraded stronger or weaker than Uncertain when ranking? 4 changes and 14 labels depend on it.
3. R5: does the expected affected list include the changed service itself (R5 calls it High)? Our default is no.
4. Output format: the labels are named in R4 and R5, but what file format or serialization is expected for predicted component and risk pairs? The challenge book says only that pairs are compared.

Settled: the service map has no ranking requirement. The product works as a local or hosted tool with setup instructions.

If organizer answers arrive: whether engine defaults change is Dev's decision. Known effect from earlier analysis (re-verified in `tests/m2.test.ts` T7): R2 moves empty results between 19 and 23 (22 under the default `Data` setting); R5 affects 4 practice changes (`CH009`, `CH011`, `CH013`, `CH027`) and 14 service labels.

## Unverified (do not state as fact)
- **Strict snapshot validation scope**: Shared strict snapshot validation (`src/m1/snapshotValidate.ts`) was added across the MCP server, M2 CLI, and browser Load map screen (checking size/row limits, finite numbers, unknown/prototype key stripping, and M1 sheet/referential rules). It verifies structural and referential integrity against the contract; it cannot verify whether a custom snapshot's dependencies reflect a real production system.
- **Antigravity host and viewer check**: On Dev's machine (Antigravity App 2.32.1), both original MCP tools (`analyse_change` and `get_service_path`) worked from the global MCP config and the MCP App side panel did not render. Dev opened the standalone browser view over local HTTP and it passed. Not implemented: the MCP App panel (the optional bridge was removed, see below). Still unverified: real OS clipboard behavior outside headless tests, and opening `dist/web/index.html` directly from the `file://` filesystem on another machine.
- **IDE panel**: Not implemented. Whether a custom panel can run in the Antigravity IDE is untested and out of scope for submission.
- **Event schedule & submission**: Deadline is 9:00 AM sharp on Sunday 29 Nov 2026 IST via a designated Google Form with the GitHub repository link (and a deployment link only if deployed), per the organizer schedule message Dev forwarded on 27 Nov 2026. Dev Jaiswal (team captain) submits. Still open: the Google Form link. The repository `cynox-66/faultline` is now public, so organizer access is no longer a question.
- **Token savings**: Any token saving from our brief is unmeasured and not claimed.
- **AI disclosure requirement**: `docs/09-demo-and-submission.md` lists third-party libraries as the challenge-book requirement and AI disclosure in the team checklist; whether organizers require AI-use disclosure is unconfirmed. The AI tools used (Antigravity, ChatGPT, Instinct) are listed in `README.md`, confirmed by Dev on 29 Nov 2026.
- **Codebase map in real MCP hosts, large repos, and monorepos**: `scan_codebase`, `code_reach`, and `code_overview` were verified in-process via `InMemoryTransport` and over local fixtures; behaviour inside a real MCP host UI, on very large repositories (thousands of files), and across multi-package workspace/project-reference monorepos (where v1 does not follow cross-package workspace exports or TypeScript project references) is unverified.
- **Optional MCP Apps panel bridge (`@modelcontextprotocol/ext-apps@1.7.5`)**: Not implemented. Trialed in PR 3 and removed at the Part 4 bundle gate because bundling `@modelcontextprotocol/ext-apps@1.7.5` with Zod/MCP SDK internals grew `dist/web/index.html` from `737,501` bytes to `1,190,947` bytes and injected six external `http(s)` URL strings (`rolldown.rs`, `json-schema.org`, `*.example.com`), failing both `tests/m3-hardening.test.ts` and `scripts/check-bundle.mjs`. The standalone web view (static `file://` or `npm run serve`) and CLI/MCP plain-text outputs are the supported surfaces.

## Deferred, not forgotten
- Optional telemetry panel (nothing started, no owner).
- IDE extension (nothing started, no owner).

## Answers received
(none yet; add a dated line here when an answer arrives, with who gave it)
