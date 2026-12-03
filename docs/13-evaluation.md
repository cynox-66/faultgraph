# Evaluation evidence

All numbers below were measured directly in this session on branch `dev/faultline-service-hardening`. No extrapolated figures, speed-up claims, or token-saving claims are included.

## Measured commands and counts

- **Command**: `npm run build && npm run build:web && node --test dist/tests/*.test.js`
  - **Result**: `100` tests across `16` suites: `100` pass, `0` fail, `0` skipped (sample workbook present in fixtures).
  - **Baseline before PR 1** (`origin/main` `63e2aad145d0ba0917fdcc6868af16255e9b5fc6`): `73` tests across `11` suites: `73` pass, `0` fail, `0` skipped.
- **Type check**: `npm run typecheck` (`tsc --noEmit`) — passes with 0 errors.
- **Web bundle size**: `dist/web/index.html` = `651,669` bytes (`636.4 KiB`, under the 10 MiB limit). Contains zero `node:crypto`, zero `"externalized"` warnings, and no `http://` or `https://` URLs other than `http://www.w3.org/2000/svg`.
- **Worst-case snapshot validation timing** (`tests/snapshot-validate.test.ts`): `5,000` invalid components + `50,000` invalid dependencies + `200,000` invalid telemetry + `5,000` invalid changes stopped at the 200-error cap in `0.23 ms` (`truncated=true`).
- **360 unseen tool calls via MCP** (`tests/m4.test.ts` test 4, all 60 services x 6 change types): completed in `60.1 ms` (max single call `3.80 ms`, max payload `7,246` bytes, under the 1 MiB limit).
- **What-if vs verify-first consistency** (`tests/whatif.test.ts`): across the 36 practice changes, `7` changes have non-empty `verify_first` lists (`21` total items); all `21` items matched `compareWhatIf` with `0` mismatches.

## Test families and what each does NOT prove

| Test family | Files | What it checks | What it does NOT prove |
| --- | --- | --- | --- |
| T1 Data & malformed workbooks | `tests/m1.test.ts`, `tests/m1-malformed.test.ts` | Released `the bundled sample workbook` imports cleanly (60 services, 107 edges, 600 telemetry, 36 changes); missing sheets, duplicates, dangling refs, self-loops, bad enums fail with sheet/row. | Does not prove workbook data is complete or accurate to a real system. |
| T2 Regression & CH009 fixture | `tests/m2.test.ts` | All 36 practice outputs match `tests/snapshots/practice-36.snapshot.json`; CH009 matches `fixtures/ch009.result.json`. | Regression snapshot checks consistency against our own baseline, **not** correctness against an independent answer key. |
| T3 Cross-check | `tests/m2.test.ts` | Exhaustive simple-path DFS agrees with widest-path Dijkstra on all 36 changes x 2 label orders (`72` runs). | Both implementations share our reading of R1–R5; does not settle open questions Q1–Q3. |
| T4–T8 Invariants, cycles, empty, rules, unseen | `tests/m2.test.ts` | Shuffle invariance (20 trials), monotonicity on confirming Uncertain edges, cycle termination (`S042<->S047`, `S032<->S037`, synthetic self-loop), R2 empty range (`19..23`, `22` default), R5 flips (`4` changes, `14` labels), `< 1s` unseen call. | Does not test unseen change lists outside the 60 supplied services. |
| T13 Independent hand-check | `tests/handcheck.test.ts`, `tests/expected/CH*.md` | 5 changes (`CH001`, `CH003`, `CH007`, `CH010`, `CH014`) hand-computed by Sakshi match M2 output. | Covers only 5 changes under written, unconfirmed rule assumptions (`docs/10-open-questions.md`). |
| T14 Brief & T11 safety | `tests/m3b.test.ts`, `tests/m3.test.ts` | Byte-exact `fixtures/ch009.brief.txt` reproduction; single-line sanitization of newlines/control chars/HTML/instruction-like strings; zero dangerous HTML sinks in `src/m3`. | Does not evaluate LLM agent comprehension of the brief. |
| T9 / T12 MCP server | `tests/m4.test.ts` | Real stdio MCP lifecycle, read-only annotations, schema lock, `what_if_edge`, `include_owner_plan`, `< 1 MiB` payloads, zero forbidden I/O patterns. | In-process/stdio client tests do not prove Antigravity App UI side-panel rendering. |
| T15 Strict snapshot validation | `tests/snapshot-validate.test.ts` | Shared `validateSnapshotObject` across CLI, MCP, and browser; size/row limits before row scan; `__proto__` safety; CLI/MCP startup refusal on phantom `S999`. | Does not prove semantic validity of custom uploaded maps beyond schema and referential rules. |
| T16 Batch parity | `tests/batch.test.ts` | Byte-for-byte CLI vs `exportPairs` parity on all 36 changes (CSV & JSON), CSV formula-injection prefixing, BOM/quoted commas, `1,001`-row rejection. | Output schema is our assumption (`docs/10` question 4), not an external spec. |
| T17 What-if | `tests/whatif.test.ts` | Snapshot immutability (deep-freeze + SHA-256), strength transition errors, 21/21 `verify_first` match. | Hypothetical sensitivity only; not confirmation or mitigation. |
| T18 Owner checklist | `tests/owner-plan.test.ts` | Owner/first-hop grouping, merging, Q1–Q4 rules, control-char sanitization, edge-ID traceability. | Questions only; does not verify actual team contracts or fallbacks. |
| T19 Viewer hardening | `tests/m3-hardening.test.ts` | Pure-TS SHA-256 CH009 fixture guard, 10 MiB upload guard, zero network/storage in file modules, WCAG AA contrast (`>= 4.5:1`), offline single-file HTML check. | Automated checks do not replace manual keyboard/screen-reader testing. |

## What was not tested

- Unseen change lists or custom workbooks beyond the supplied fixtures.
- Antigravity App side-panel rendering on v2.34.0+ (on Dev's App 2.32.1, tools worked over stdio and no side panel rendered).
- Real operating-system clipboard paste across browsers/OSes (only browser fallback code paths exist; manual-copy `<textarea>` fallback is present if clipboard APIs fail).
- Opening `dist/web/index.html` directly via `file://` on another machine (Dev verified the web view over local HTTP).
- Real-world 5,000-service / 50,000-edge / 200,000-telemetry valid snapshots (boundary component count `5,000` and all-invalid `200`-cap stress test were measured; full valid 200k-row runtime was not benchmarked).

## PR 2: Codebase Map

All PR 2 numbers below were measured directly on branch `dev/faultline-code-map` (branched from PR 1 merge commit `b01633ead37e7ab5d47feb471675e118b2c83973`) on Node `v20.20.2` / npm `10.8.2`.

### Measured commands, bundle size, and scan timings

- **Command**: `npm ci && npm run build && npm run build:web && node --test dist/tests/*.test.js`
  - **Result**: `120` tests across `22` suites: `119` pass, `0` fail, `1` skipped (`T25` opt-in `FAULTLINE_GOLDEN_KY` skipped because no local `ky` checkout env var was set).
  - **Baseline on `origin/main` (`b01633ead37e7ab5d47feb471675e118b2c83973`)**: `100` tests across `16` suites: `100` pass, `0` fail, `0` skipped.
- **Web bundle size (`dist/web/index.html`)**:
  - **Before PR 2**: `651,669` bytes (`636.4 KiB`, gzip `183.34 kB`).
  - **After PR 2**: `718,965` bytes (`702.1 KiB`, gzip `201.14 kB`; `+67,296` bytes, well under the `10 MiB` cap). Contains zero `createSourceFile`, zero `node:crypto`, zero `"externalized"` warnings, and only `http://www.w3.org/2000/svg`.
- **Import-graph boundary (`T24` / Gate G10)**: Scanning `src/` confirmed `11` `src/m3/` files have `0` transitive edges to `src/code/scan.ts`, `extract.ts`, `fs.ts`, `cli.ts`, `typescript`, or any `node:` module.
- **`scripts/measure-scan.mjs` timings (Node `v20.20.2`)**:
  - `fixtures/code/sample-project` (`cg-4b8fc913c1b7`): `15` files, `30` edges (`5` type-only, `1` dynamic), `4` unresolved, `truncated=false`, `21.6 ms`, `heap_used=20.4 MB`.
  - `.` (this repository, `faultgraph`): `74` files, `206` edges (`50` type-only, `1` dynamic), `19` unresolved, `truncated=false`, `152.7 ms`, `heap_used=34.38 MB`.
- **Iterative Tarjan stress test (`T21`)**: `50,000`-file linear chain and `5,000`-file single cycle completed without stack overflow in `260.6 ms` combined.

### PR 2 test families and what each does NOT prove

| Test family | Files | What it checks | What it does NOT prove |
| --- | --- | --- | --- |
| T20 Extractor, resolver & caps | `tests/code-extract.test.ts` | All JS/TS import/export/require/dynamic/triple-slash forms, JSONC/relative/missing-extends (TS6053) tsconfig, project refs, workspaces, symlinks, `.vue` unsupported counts, syntax-error recovery, over-size skip, hard caps (`truncated: true`), cooperative deadline & `AbortSignal`, `<25 MiB` trimming. | Does not prove accuracy on bundler virtual modules, custom path plugins, or non-JS/TS languages. |
| T21 Analysis, Tarjan & validator | `tests/code-analyze.test.ts` | `importedBy`/`imports` reach, order-independent `runtime_reachable`, iterative Tarjan on 50k chain + 5k cycle, hubs, review list test heuristic, complete vs incomplete coverage wording, reversed-listing determinism, strict validator rejections, byte-exact `sample.codegraph.json` reproduction. | Does not prove runtime loader behavior or that file digests match current files on disk. |
| T22 Codebase CLI | `tests/code-cli.test.ts` | `scan` no-write default, `--out` atomic write, `--force`/protected-path exit 5, `--fail-on-truncate` exit 4, bad root exit 3, bad usage exit 2, byte-exact `--fixed-meta` sample match, `reach`/`overview` stdout/stderr discipline. | Does not test concurrent external writers racing on the output path. |
| T23 MCP codebase tools | `tests/code-mcp.test.ts` | `scan_codebase`, `code_reach`, `code_overview` over `InMemoryTransport`: `allowedRoots`, traversal/symlink/non-dir denial, LRU-3 eviction, staleness (`STALE:`), busy lock, `<1 MiB` payloads, single-line injection hygiene, parity with `codeReachBrief`, read-only annotations without `_meta.ui.resourceUri`. | Does not prove UI behavior inside a real MCP host client. |
| T24 Web Codebase mode & boundaries | `tests/code-web.test.ts` | 25 MiB upload cap, wrong-mode guidance in both directions, 150-node focus graph cap, `offerMapSwitch`, WCAG AA contrast on `--code-*` tokens, Gate G10 import-graph boundary, Gate G9 vocabulary audit. | Automated unit tests do not replace visual/layout inspection in a real browser. |
| T25 Optional golden (`ky`) | `tests/code-golden-ky.test.ts` | Opt-in local checkout check (`77` files, `182` distinct pairs) when `FAULTLINE_GOLDEN_KY` is set. | **Skipped** in this run (no local `ky` checkout provided). |

### What was not tested in PR 2

- `FAULTLINE_GOLDEN_KY` (`T25`) was skipped because no local checkout of `sindresorhus/ky` was present.
- Very large real-world repositories (thousands of files) and multi-package monorepos relying on workspace `package.json` `exports` or TypeScript project references.
- Real MCP host interaction (Antigravity App / VS Code Copilot / Claude Desktop) invoking `scan_codebase`, `code_reach`, and `code_overview`.
- Direct `file://` browser verification: Playwright MCP blocks `file://` URLs (`Error: Access to "file:" protocol is blocked`), so headless Chromium verified the single-file `dist/web/index.html` over local `http://127.0.0.1:4173/` with `0` console errors, `0` warnings, `0` external network requests, and `0` horizontal overflow at `390px`, `768px`, and `1280px`. Opening `dist/web/index.html` directly via `file://` in a user browser remains unverified.

## PR 3: Localhost companion server, GitHub URL ingest, polish & release readiness

All PR 3 numbers below were measured directly on branch `dev/faultline-access-release` (branched from PR 2 merge commit `7c99c2299c6ef511982d497c11f7dc6c90f50578`) on macOS (`arm64`), Node `v20.20.2`, and npm `10.8.2`.

### Measured commands, bundle size, live scan, and browser timings

- **Verification gate (`npm run verify`)**:
  - **Command**: `npm run verify` (runs `typecheck`, `build`, `build:web`, `node --test dist/tests/*.test.js`, `scripts/check-bundle.mjs`, `scripts/licenses.mjs --check`).
  - **Baseline on `origin/main` (`7c99c2299c6ef511982d497c11f7dc6c90f50578`)**: `120` tests across `22` suites (`119` pass, `0` fail, `1` skipped `T25`); web bundle `718,965` bytes (`702.1 KiB`, gzip `201.14 kB`).
  - **Final on `dev/faultline-access-release`**: `132` tests across `25` suites: `131` pass, `0` fail, `1` skipped (`T25` opt-in `FAULTLINE_GOLDEN_KY`); web bundle `dist/web/index.html` = `738,073` bytes (`720.8 KiB < 10 MiB`, gzip `206.36 kB`), `0` forbidden tokens (`createSourceFile`, `node:`, `child_process`, `codeload`, `worker_threads`, `node:crypto`, `"externalized"`), `0` external `http(s)` URLs besides `http://www.w3.org/2000/svg`; `11` direct packages verified against allow-list (`npm run verify` will be re-run cleanly after doc commits and pasted in the PR).
- **Optional MCP Apps bridge decision (Part 4 gate)**: `@modelcontextprotocol/ext-apps@1.7.5` was installed and tested, expanding `dist/web/index.html` to `1,190,947` bytes (`1,163.0 KiB`) and pulling six disallowed external `http(s)` URL strings (`rolldown.rs`, `json-schema.org`, `*.example.com`) into the bundle, failing both `tests/m3-hardening.test.ts` and `scripts/check-bundle.mjs`. Per the Part 4 gate, the package and bridge code were cleanly removed.
- **Manual live GitHub URL scan (`node scripts/manual-github-scan.mjs`, `2026-11-28`)**:
  - Target: `https://github.com/sindresorhus/ky` (`3541888878c4d303a8bc2ad61815f4e048f55a5d`).
  - Measured output: `downloaded_bytes = 470,761`, `graph_id = "cg-3f5331450c5c"`, `valid = true`, `files = 98`, `edges = 190` (`type_only = 49`, `dynamic = 4`), `unresolved = 93`, `truncated = false`, `inflate_calls = 100`, `size_mismatch = 0`, `corrupt = 0`, `budget_refused = 0`.
- **Browser measurements (Playwright Chromium on this machine only — not promised across hardware)**:
  - Served mode (`http://127.0.0.1:4174/`): initial load-to-rendered built-in Service map `48 ms`; selecting `S057` row `15.8 ms`; switching Service -> Codebase `11.5 ms`; selecting a code file `4.3 ms`; switching Codebase -> Service `0.3 ms`.
  - Live browser GitHub URL scan of `https://github.com/sindresorhus/ky`: succeeded (`cg-0b1862904fa0` at `HEAD`; the script run above pins commit `3541888` with a `/tree/<sha>` URL, and `graph_id` hashes `source.url`, so the two ids differ by design, not by nondeterminism; `98 files · 190 edges · 93 unresolved`).
  - Static mode (`http://127.0.0.1:4175/`) & served mode: `0` unexpected console errors, `0` page errors, `0` CSP violations under server CSP (`default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`), `0` horizontal overflow at `1280px`, `768px`, and `390px`, every visible button, select, text input and checkbox/radio (measured by its label hit area) is at least `44 x 44` CSS px (width and height) at `390px` in both modes after the PR 3 review repair (before it, `Fit` was `33x44` and checkbox/radio labels and some selects were under 44 high; measured with headless Chrome by `getBoundingClientRect`), and `Help / limits` dialog verified for focus trap + `Escape` focus return.
  - Note: `T28` (`tests/server-http.test.ts`) requires loopback socket permission (`127.0.0.1`), so inside restricted OS sandboxes it runs with host/loopback permission enabled.

### PR 3 test families and what each does NOT prove

| Test family | Files | What it checks | What it does NOT prove |
| --- | --- | --- | --- |
| T26 GitHub URL & SSRF transport | `tests/server-github.test.ts` | Canonical URL parsing, private/reserved/IPv4-mapped/NAT64 IP block at connect time, 50 MiB stream abort, max 3 `codeload.github.com` redirects, 404/429 messages, timeouts. | Does not test live GitHub API uptime or private repositories (explicitly out of scope). |
| T27 Bounded ZIP reader & notices | `tests/server-github.test.ts`, `tests/code-web.test.ts` | STORED/DEFLATE extraction, single-folder strip, NFC collision checks, 300 MiB lying-size defense without inflating, CRC checks, EOCD `> 20,000` / local-CD mismatch / overlap rejection, 200 MiB budget refusal, `INCOMPLETE SCAN:` notice preservation across export round-trip. | Does not handle Zip64 (>4 GiB) or encrypted archives (explicitly rejected/skipped). |
| T28 Companion HTTP server security | `tests/server-http.test.ts` | Loopback binding (`127.0.0.1`), Host/Origin/`x-faultline-token`/`Sec-Fetch-Site`/`Content-Type`/16 KiB checks, strict CSP, no absolute paths in `/api/capabilities`, allow-listed local scan, `409 BUSY`, cancel, disconnect, worker crash/OOM/timeout isolation. | Does not audit multi-tenant hosting, reverse-proxy TLS, or internet-exposed deployments. |
| T29 Release gates (`npm run verify`) | `scripts/verify.mjs`, `check-bundle.mjs`, `licenses.mjs` | Sequential typecheck, build, web bundle, all `dist/tests/*.test.js`, offline bundle & forbidden-token check, license allow-list verification across all 11 direct dependencies. | Does not audit transitive packages or replace manual checks in `docs/manual-checks.md`. |

### What was not tested in PR 3

- **Unseen change lists beyond the supplied fixtures**: not available.
- **MCP host UI side panel (`Antigravity App 2.34.0+`)**: unverified on hardware (`ext-apps` panel bridge removed; standalone page + CLI/MCP text output are the supported surfaces).
- **Real OS clipboard copy/paste** in user desktop browsers (`navigator.clipboard` fallback dialog tested structurally only; manual test listed in `docs/manual-checks.md`).
- **Opening `dist/web/index.html` directly via `file://`** across macOS/Windows browsers (Playwright blocks `file://`, verified static mode via local HTTP `127.0.0.1:4175`; manual `file://` pass listed in `docs/manual-checks.md`).
- **Very large real-world repositories (thousands of files) and multi-package monorepos** relying on cross-package workspace `exports` or TS project `references`.
