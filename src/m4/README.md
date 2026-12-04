# M4: Read-only MCP Server (faultgraph)

Thin, read-only Model Context Protocol (MCP) wrapper over the JS/TS Codebase Map (`src/code`).

## Build and run

```sh
npm ci
npm run build
npm run build:web
npm run mcp
```

- `npm run build` compiles TypeScript into `dist/`.
- `npm run build:web` builds the single-file M3 web view at `dist/web/index.html`.
- `npm run mcp` starts the stdio MCP server (`node dist/src/m4/cli.js`).

## Flags and environment variables

- `--allow-root <dir>` (repeatable) / `FAULTLINE_ALLOWED_ROOTS` (path-delimiter separated, e.g. `:` on macOS/Linux, `;` on Windows): directories that `scan_codebase` is permitted to read. If unset, `scan_codebase` refuses every request with a clear configuration message.
- `FAULTGRAPH_VIEW_HTML`: optional absolute path to a custom single-file view HTML (defaults to `<repoRoot>/dist/web/index.html`).

All diagnostics go to `stderr`; `stdout` is reserved strictly for MCP JSON-RPC protocol messages.

## Exposed tools (all three read-only)

Static import graph; not service risk labels. Computed dynamic imports and config-driven loading are not followed.

1. `scan_codebase` — scans one allowed local JS/TS folder (`path`, optional `root_index`), stores up to 3 graphs in server memory (LRU), returns coverage summary, top hubs, and cycles headline. Never writes to disk.
2. `code_reach` — returns `imported_by` (change reach, default) or `imports` for one `file` in a scanned `graph_id` (`depth` 1..6, `include_type_only`), flagging staleness if scanned files changed.
3. `code_overview` — returns coverage summary, cycles, top hubs (`top` 1..25), and unresolved counts by class for a scanned `graph_id`.

## Panel resource (`ui://faultgraph/panel.html`)

- Serves `<repoRoot>/dist/web/index.html` (or `FAULTGRAPH_VIEW_HTML`) with MIME type `text/html;profile=mcp-app`.
- The codebase-map tools are not paired with the panel resource. No host panel bridge is implemented.

## Example MCP host config (stdio)

Illustrative example using placeholders for absolute paths:

```json
{
  "mcpServers": {
    "faultgraph": {
      "command": "<ABS_PATH_TO_NODE>",
      "args": ["<ABS_PATH_TO_REPO>/dist/src/m4/cli.js"],
      "env": {
        "FAULTGRAPH_VIEW_HTML": "<ABS_PATH_TO_REPO>/dist/web/index.html",
        "FAULTLINE_ALLOWED_ROOTS": "<ABS_PATH_TO_PROJECT_A>:<ABS_PATH_TO_PROJECT_B>"
      }
    }
  }
}
```
