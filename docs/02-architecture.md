# Architecture

```
workbook (xlsx)
   |  scripts: validate + convert        [M1]
   v
snapshot.json  (read-only, has a snapshot id)
   |
   v
ENGINE  pure function: (snapshot, change, rules) -> result      [M2]
   |                         |
   |                         +-> verify-first: re-runs the engine with one edge changed
   v
result JSON  (docs/03-data-contract.md)
   |-> BRIEF text generator                                      [M3b]
   |-> WEB VIEW (one self-contained HTML file)                   [M3]
   |-> MCP SERVER with two read-only tools                       [M4]
         tool 1: analyse change -> brief text + structured result
         tool 2: path for one service
         same view offered as an MCP App (side panel) where the host supports it
```

## Module boundaries
- **Engine** knows nothing about screens or protocols. It takes plain data and returns plain data.
- **View** only reads a result JSON. It never recomputes labels itself; when a rule is flipped it calls the engine.
- **Brief generator** only reads a result JSON.
- **MCP server** is a thin wrapper that calls engine + brief and returns them.

Because every part talks through the result JSON, three people can work in parallel from the fixture in `fixtures/` before the real engine exists.

## Confirmed stack (confirmed by Dev on 28 Nov)
TypeScript everywhere: one language for engine, view and MCP server, so the view can run the engine in the browser. Views are bundled into one HTML file. Graph drawing with a permissive library (Cytoscape.js or React Flow, both MIT). MCP via the official TypeScript SDK and the MCP Apps extension. All third-party libraries are listed in the README at submission (required).

## Surfaces and the honest caveat
| Surface | Shows the view? | Status |
| --- | --- | --- |
| Standalone web page | yes | jury path, always works |
| Antigravity App side panel (MCP Apps) | yes, if supported | v2.34.0 or newer; changelog says gradual rollout; plan and admin limits unverified |
| VS Code Copilot inline | yes | per MCP Apps docs, untested by us |
| Antigravity IDE and CLI | no, text only | brief text is the same |

Sources: https://antigravity.google/docs/mcp-apps/ , https://antigravity.google/changelog.md , https://modelcontextprotocol.io/extensions/apps/overview

## Reuse versus build
Reuse libraries for graph drawing, MCP and bundling. Build ourselves: engine, rules panel, evidence view, brief, verify-first, tests. Product ideas from CodeScene, Sourcegraph, Serena and CodeRadius are inspiration only; we copy no code. Any copied code needs its licence and notice kept.

## Codebase Map extension (PR 2/3)

Alongside the service-map pipeline above, Faultline adds a read-only **Codebase Map** path for local JavaScript/TypeScript projects (`docs/12-code-map.md`):

```
local JS/TS folder
   |  ScanFs (read-only, no symlinks) + TypeScript 5.9.3 AST extractor  [src/code/fs.ts, extract.ts, scan.ts]
   v
codegraph.json  (faultline.codegraph/1, validated by src/code/validate.ts)
   |
   v
PURE ANALYSIS   importedBy, imports, iterative Tarjan cycles, hubs      [src/code/analyze.ts]
   |-> CLI      npm run scan / code:reach / code:overview               [src/code/cli.ts]
   |-> WEB VIEW Codebase map tab (focus graph + coverage + sample map)  [src/m3/codeGraphModel.ts, codeMode.ts]
   |-> MCP      scan_codebase, code_reach, code_overview (read-only)    [src/m4/codeTools.ts]
```

**Strict browser/Node boundary**: `src/m3/`, `src/core/mapSession.ts`, `src/code/types.ts`, `src/code/limits.ts`, `src/code/validate.ts`, and `src/code/analyze.ts` are browser-safe and have zero `node:` or `typescript` imports. The AST extractor and scanner (`src/code/extract.ts`, `scan.ts`, `fs.ts`, `cli.ts`) run in Node.js only and are never bundled into `dist/web/index.html`. Service-map semantics (`High`, `Degraded`, `Uncertain`) and codebase-map semantics (static imports, change reach, cycles, hubs) are kept strictly separate.
