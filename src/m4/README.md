# M4: Read-only MCP Server (`Before It Breaks` / Faultline)

Thin, read-only Model Context Protocol (MCP) wrapper over the PS-04 Service Map (`src/m2`, `src/m3b`) and the JS/TS Codebase Map (`src/code`).

## Build and run

```sh
npm ci
npm run build
npm run build:web
npm run mcp
```

- `npm run build` compiles TypeScript into `dist/`.
- `npm run build:web` builds the single-file M3 web view at `dist/web/index.html`.
- `npm run mcp` starts the stdio MCP server (`node dist/src/m4/cli.js`), validating `snapshot.json` via `validateSnapshotObject` before accepting requests.

## Flags and environment variables

- `--snapshot <path>`: override the path to `snapshot.json`.
- `PS04_SNAPSHOT_PATH`: fallback env var for `snapshot.json` if `--snapshot` is not passed (defaults to `<repoRoot>/snapshot.json`).
- `PS04_VIEW_HTML`: optional absolute path to a custom single-file view HTML (defaults to `<repoRoot>/dist/web/index.html`).
- `--allow-root <dir>` (repeatable) / `FAULTLINE_ALLOWED_ROOTS` (path-delimiter separated, e.g. `:` on macOS/Linux, `;` on Windows): directories that `scan_codebase` is permitted to read. If unset, `scan_codebase` refuses every request with a clear configuration message.

All diagnostics go to `stderr`; `stdout` is reserved strictly for MCP JSON-RPC protocol messages.

## Exposed tools (all six read-only)

### Service map tools
1. `analyse_change` — impact analysis for `change_id` or `component_id` + `change_type`, with optional rule overrides, `include_verify_first`, and `include_owner_plan`.
2. `get_service_path` — strongest path and evidence for one `service_id`.
3. `what_if_edge` — hypothetical single-edge comparison for one `Uncertain` edge (`confirm`, `confirm-as-hard`, `confirm-as-soft`, `absent`).

### Codebase map tools (static import graph; not service risk labels)
4. `scan_codebase` — scans one allowed local JS/TS folder (`path`, optional `root_index`), stores up to 3 graphs in server memory (LRU), returns coverage summary, top hubs, and cycles headline. Never writes to disk.
5. `code_reach` — returns `imported_by` (change reach, default) or `imports` for one `file` in a scanned `graph_id` (`depth` 1..6, `include_type_only`), flagging staleness if scanned files changed.
6. `code_overview` — returns coverage summary, cycles, top hubs (`top` 1..25), and unresolved counts by class for a scanned `graph_id`.

## Panel resource (`ui://before-it-breaks/panel.html`)

- Serves `<repoRoot>/dist/web/index.html` (or `PS04_VIEW_HTML`) with MIME type `text/html;profile=mcp-app`.
- Only the service-map tools advertise `_meta.ui.resourceUri`; the codebase-map tools are not paired with the panel resource. No host panel bridge is implemented.

## Example MCP host config (stdio)

Illustrative example using placeholders for absolute paths (keeps existing command, args, and env names):

```json
{
  "mcpServers": {
    "before-it-breaks": {
      "command": "<ABS_PATH_TO_NODE>",
      "args": ["<ABS_PATH_TO_REPO>/dist/src/m4/cli.js"],
      "env": {
        "PS04_SNAPSHOT_PATH": "<ABS_PATH_TO_REPO>/snapshot.json",
        "PS04_VIEW_HTML": "<ABS_PATH_TO_REPO>/dist/web/index.html",
        "FAULTLINE_ALLOWED_ROOTS": "<ABS_PATH_TO_PROJECT_A>:<ABS_PATH_TO_PROJECT_B>"
      }
    }
  }
}
```
