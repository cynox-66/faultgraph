# Codebase Map (`faultline.codegraph/1`)

**Static import analysis. This is not a service risk label or an outage prediction.**

## What it is and what it is not

Faultgraph's **Codebase Map** scans a local JavaScript/TypeScript project folder using the TypeScript 5.x compiler AST and module resolver (read-only; it never executes code from the scanned repository) to build a static file-to-file import graph (`codegraph.json`).

- **Vocabulary**: `imports`, `imported by`, `change reach`, `review list`, `cycle`, `hub`, `type-only`, `runtime`, `dynamic`, `unresolved`.
- **No service labels**: Code edges have no strength (`Hard`/`Soft`), no evidence (`Confirmed`/`Inferred`), and no service labels. The Codebase Map never labels files as outage-prone or safe.
- **Edge direction**: Every edge in `codegraph.json` points `importer -> imported` (`from -> to`).
- **Change reach**: For a change in file `F`, **change reach** (`imported_by`) means files that import `F` directly or indirectly, found by walking edges backwards. `imports` walks edges forwards from `F`.

## Schema and `graph_id` checksum caveats

Codegraphs use schema `faultline.codegraph/1` (`src/code/types.ts`, validated by `src/code/validate.ts`):

- `files[]` — scanned JS/TS source files (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`; `.d.ts` files are skipped and counted) with relative POSIX `id`, `ext`, `bytes`, `lines`, `parse_errors`, and 16-hex-char SHA-256 `digest`.
- `edges[]` — resolved local file edges (`from`, `to`, `kind`, `type_only`, `line`), sorted and deduplicated.
- `external[]` — external packages and Node core modules (`package`, `importers`, `declared`).
- `unresolved[]` — imports that were not resolved to a local scanned file, classified into mutually exclusive classes (`relative`, `bare-declared`, `bare-undeclared`, `workspace-package`, `computed-dynamic`, `absolute`, `outside-root`).
- `config`, `skipped`, `stats`, `warnings`, `limits` — full scan coverage transparency.

**Important caveats about `graph_id`**:
- `graph_id` (`cg-<12 hex>`) is a deterministic SHA-256 checksum over canonical JSON of the graph payload (excluding `scanned_at`, `warnings`, and `extractor.node`).
- It is a **checksum for accidental change**, **not** a universal content ID and **not** tamper-proof.
- The validator verifies internal consistency and the `graph_id` checksum against the JSON fields, but it **cannot** verify that file `digest` values match real files on disk.

## Limits and cooperative deadline honesty

Default hard caps (`src/code/limits.ts`):
- `max_file_bytes`: `1 MiB` (larger files are skipped and counted in `skipped.over_file_cap`, never truncated)
- `max_files`: `5,000`
- `max_dir_entries`: `50,000`
- `max_total_bytes_read`: `100 MiB`
- `max_edges`: `50,000`
- `max_resolver_calls`: `100,000`
- `max_unresolved`: `20,000`
- `max_external`: `5,000`
- `max_serialized_bytes`: `25 MiB` (enforced before `JSON.parse` in the browser and CLI)
- `scan_deadline_ms`: `60,000 ms` (60s)

**Cooperative deadline caveat**: JavaScript runs single-threaded. The scanner yields to the event loop (`setImmediate`) and checks the deadline and `AbortSignal` every 50 directories/files and every 200 directory entries. A single slow filesystem read or TypeScript module-resolution call can finish after the nominal deadline before the next check runs. Whenever any limit or deadline is hit, `stats.truncated` is set to `true` and a prominent **TRUNCATED** notice is shown in CLI, MCP, and web views.

## Workspace packages (monorepos)

A monorepo imports its own packages by name, not by relative path, so the scan reads the workspace list and resolves those specifiers itself. Both declaration styles are read: `workspaces` in the root `package.json`, and `pnpm-workspace.yaml` (immich, formbricks and supabase declare the list only in the yaml and have no `workspaces` field at all). Glob patterns (`packages/*`, `packages/**`) are expanded within the scan limits, and negated patterns (`!**/test/**`) are ignored.

For a specifier that names a workspace package, the scan tries, in order: the `exports` map entry for that exact subpath (including `./*` wildcards, with `import`/`module`/`node`/`require`/`default` preferred over `types` so a runtime file is found rather than a declaration), then the package's `types`/`module`/`main` entry for a root import, then the subpath itself. Each candidate is expanded into the extension variants it could mean (`.ts`, `.tsx`, `.mts`, `.cts`, `.d.ts`, `.js`, `.jsx`, `.mjs`, `.cjs`, directory `index` files, and the NodeNext `.js`-to-`.ts` substitution), and the first candidate that is a file **the scan actually read** becomes an edge. A candidate that does not exist can never become an edge.

Two consequences are deliberate. A package whose entry points all name build output that is not in the checkout (`dist/`, `build/`, a generated SDK, `prisma generate` output) stays `workspace-package` unresolved rather than being guessed at `src/index.ts`. And the count of `workspace-package` in `unresolved[]` therefore means "no file in this checkout answers that import", not "not followed".

Each file is resolved with the nearest `tsconfig.json` between it and the scan root when that config parses cleanly and declares `baseUrl` or `paths`, because in a monorepo those live in the package, not at the root: immich's `server` imports `src/utils/misc.js`, which only resolves through `server/tsconfig.json` `paths`. Without this, scanning a monorepo from its repository root resolves almost nothing. A config that fails to parse (for example one extending a workspace package that is not installed) leaves the root settings in place, and the configs used are listed in `warnings`.

An empty graph says so: if a scan reads files but resolves no import edge at all, a warning states that the graph is empty because the imports could not be followed, not because nothing depends on anything.

## `check --base`: a git range to verdicts

`npm run check -- <dir> --base <ref>` answers what a change breaks, not just what changed. The base tree is read from a temporary `git worktree` at the ref (the user's checkout is never touched) and the head tree is the working tree as it stands, so uncommitted work is included and the header says when the tree is dirty.

Each finding names the file that has to change, the line that binds it, and the exact binding: an import specifier, an exported name, an env key or a published subpath. Families read today: removed or renamed files still imported (proven), removed exports still imported (proven, with a rename hint when the file gained exactly one new export), changed export signatures (unproven, `check`), removed env keys still read (proven), unpublished package subpaths still imported (proven).

Exit codes: `0` nothing proven to break and nothing outstanding, `1` at least one proven break, `6` no proven break but the check could not prove the change safe, `2` usage, `3` not a git repository or unknown ref.

`6` is the point of the command. A false "safe" is the one failure this tool cannot afford, so anything it cannot read is reported as an abstention rather than folded into a clean result: a truncated scan, any import that did not resolve in the head graph (a consumer can hide there), and a base graph with no export surface. A change that touches a Prisma schema or a `.sql` file also abstains, because those families are read by `prisma` and `sql` and not by this check; a change that touches neither is not made unprovable by them, so exit `0` stays reachable.

`.github/actions/check` wraps the command for CI: it posts one comment with the verdicts and their `file:line` evidence and fails the job only on a proven break, never on an abstention unless `fail-on-abstain` is set.

## `hook`: the same answer while an agent is still running

`faultgraph-hook` (or `faultgraph hook`) is a PostToolUse hook. It reads the harness's tool-call JSON on stdin, takes the file the call wrote, and prints one note naming the files that import it, read from a graph that already exists. It never scans: a hook that blocks a tool call to do work of its own is worse than no hook.

It is silent by default: not a write, no importers, or a file the graph does not contain all print nothing. A graph older than the edit adds one line saying the answer may be out of date, and a missing graph prints one line on stderr telling the user how to create one. Nothing unresolved is ever hidden: the note states how many imports in the repository did not resolve, so an agent cannot read silence as safety.

The output carries `overwriteResult` (Antigravity's PostToolUse contract) and `hookSpecificOutput.additionalContext` (Claude Code's) with the same text. Cost measured on documenso, 2,500 files and a 13.5 MB graph: 72-75 ms per edit, 20 ms for a call that did not write.

## What is NOT followed (known blind spots)

Not followed:
- Computed dynamic imports (for example, `import(\`./plugins/${name}.js\`)`), recorded as `computed-dynamic`
- Bundler or test-runner config aliases/virtual modules (Vite, Webpack, Jest, Vitest custom resolvers)
- `import.meta.glob`, plugin registries, dependency-injection containers, string-based routing
- TypeScript project `references` (listed in `config.project_references_not_followed`, root config only in v1)
- Symlinks (skipped and counted in `skipped.symlinks`, never followed)
- Declaration files (`.d.ts`, `.d.mts`, `.d.cts`) and `.json` imports (counted, not graph edges)
- Languages outside JS/TS (`.vue`, `.svelte`, `.py`, `.css`, etc. are counted in `skipped.unsupported`)

## CLI usage and `--fixed-meta` policy

```sh
# Scan a directory (prints coverage summary to stdout; writes no file by default)
npm run scan -- <dir>

# Write a validated codegraph.json (refuses to overwrite without --force; refuses protected source/config paths)
npm run scan -- <dir> --out codegraph.json

# Query change reach (imported_by) or forward imports
npm run code:reach -- codegraph.json src/core/config.ts --depth 2
npm run code:reach -- codegraph.json src/index.ts --direction imports --no-type-only

# Print coverage summary, cycles, and top fan-in/fan-out hubs
npm run code:overview -- codegraph.json --top 10
```

**`--fixed-meta` policy**: `--fixed-meta` sets `scanned_at` to `1970-01-01T00:00:00.000Z` and `extractor.node` to `"fixed"`. It is strictly for reproducible test/sample fixtures (such as `fixtures/code/sample.codegraph.json`); the timestamp is artificial and the scan is not a record of when it ran.

## MCP codebase tools and `FAULTLINE_ALLOWED_ROOTS`

The read-only MCP server (`src/m4/`) exposes three codebase tools alongside the three service tools:
- `scan_codebase` — scans a folder inside an explicitly allowed root and stores up to 3 graphs in an in-memory LRU cache.
- `code_reach` — returns change reach (`imported_by`) or `imports` for one file, flagging `STALE:` if files changed on disk since the scan.
- `code_overview` — returns scan coverage, cycles, hubs, and unresolved counts by class.

By default, no folders are allowed until you configure `FAULTLINE_ALLOWED_ROOTS` (path-delimiter-separated list of directories) or pass `--allow-root <dir>` when starting `dist/src/m4/cli.js`. See [src/m4/README.md](../src/m4/README.md) for configuration examples.

## Optional manual golden test (`FAULTLINE_GOLDEN_KY`)

`tests/code-golden-ky.test.ts` is skipped by default and never accesses the network. To run it manually against a local checkout of `sindresorhus/ky` (pinned commit checked during development):

```sh
FAULTLINE_GOLDEN_KY=/path/to/local/ky node --test dist/tests/code-golden-ky.test.js
```

It scans `source` and `test` and verifies `77` scanned files and `182` distinct `(from, to)` file pairs. This is a narrower scope than the whole-archive GitHub scan of `sindresorhus/ky` in `docs/13-evaluation.md` (`98` files, `190` edges), so the two sets of counts are both correct and not comparable.

## Static vs Served mode

Faultgraph provides two ways to run the same web view (`dist/web/index.html`):

1. **STATIC**: Open `dist/web/index.html` directly (`file://`). Works fully offline. Service map uses the built-in sample snapshot or an uploaded `.json` snapshot. Codebase map uses the built-in 15-file sample or a `codegraph.json` produced by `npm run scan` or `scan_codebase`. In static mode, the **GitHub URL** and **Local folder** scan controls remain visible but disabled with the exact message: `"Needs the local companion server: run npm run serve."`
2. **SERVED**: `npm run serve` starts a local companion server bound strictly to `127.0.0.1` on your computer (`src/server/`). It serves the exact same web page (with a strict Content Security Policy and a per-process `x-faultline-token` header) and adds on-demand scanning of explicitly `--allow-root` local folders (`FAULTLINE_ALLOWED_ROOTS`) and public GitHub repository URLs. It is **not** a hosted website; public hosting would require a separate deployment decision (hosting account, multi-tenant abuse limits, and privacy policy).

## Public GitHub URL scanning (served mode)

- Accepts only public `https://github.com/<owner>/<repo>` or `https://github.com/<owner>/<repo>/tree/<ref>` URLs (no auth tokens, no private repos, no git CLI subprocesses).
- Fetches repository ZIP archives via `node:https` using connect-time IP pinning (`createSafeLookup` rejecting loopback, private, link-local, carrier-grade NAT, ULA, IPv4-mapped IPv6, and NAT64 addresses on every resolved IP) and up to 3 redirects strictly on `codeload.github.com`.
- Enforces hard archive and worker bounds: `50 MiB` archive download limit, `25s` response / `10s` idle timeout, `20,000` ZIP entries / `200 MiB` cumulative inflate budget / `1 MiB` per entry checked BEFORE inflating via `zlib.inflateRawSync({ maxOutputLength })` and `zlib.crc32`, single `worker_threads` worker capped at `--max-old-space-size=1024` and `65s` wall timeout, plus an LRU cache (`<= 8 MiB`, `256` entries) of codebase config/package files (`zipFs.ts`).
- If any ZIP entries fail size, CRC, corrupt-stream, or inflate-budget checks, the scanner completes safely on readable files and prepends `"INCOMPLETE SCAN: ..."` notices in `graph.warnings` (preserved in bare `Download codegraph.json` exports and Codebase briefs).

## MCP host text-only behavior

- Codebase MCP tools (`scan_codebase`, `code_reach`, `code_overview`) have no `_meta.ui.resourceUri` and are text-only in MCP hosts.
- The optional MCP Apps panel bridge (`@modelcontextprotocol/ext-apps@1.7.5`) was not implemented (removed at the PR 3 bundle gate; see `docs/10-open-questions.md`). Supported surfaces are the standalone browser page (static or `npm run serve`) and CLI/MCP plain-text outputs.
