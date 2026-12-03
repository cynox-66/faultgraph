# faultgraph

Change one file. See what moves.

Faultgraph is a read-only change-planning workspace. Paste a public GitHub link or scan a folder, and it maps what depends on what, then answers one question: **what can break if I change this?** Answers come in three plain buckets: **Will break**, **Check these**, **Not affected** — each with the reason behind it.

It never runs, installs or uploads the code it reads.

## Two maps

| Map | Question it answers | Data |
| --- | --- | --- |
| Codebase map | "If I change this file, what else is touched?" | A static JS/TS import graph (`faultline.codegraph/1`) built without running repository code |
| Service map | "If I change this service, which services could be affected?" | A dependency snapshot: the built-in 60-service sample system, or your own validated `.json` upload |

## Use it

- **Browser workbench (hosted):** open the app, paste a public `github.com` URL in the Codebase map tab, or explore the built-in sample. Files you load are read in your browser and never uploaded.
- **Scan a folder on your machine:**

  ```sh
  npx github:cynox-66/faultgraph scan .
  ```

  Scans a JS/TS folder and opens the map on `127.0.0.1`. Nothing is installed into your project, nothing is uploaded.
- **Offline:** download the standalone single-file workbench and open it locally.
- **From your AI tool:** six read-only MCP tools (three for the service map, three for codebase scans). See the setup page for Claude Code, Antigravity, Codex or any MCP client.

## Honest limits

- Codebase map is a static import graph: no dynamic imports, bundler aliases or other languages. The coverage summary says exactly what could not be resolved.
- Service map labels are simulated risk under stated rules — not outage predictions. An empty result does not mean safe.
- Faultgraph never executes scanned code, never runs `npm install` on it, and never sends your uploaded files anywhere.

## Development

```sh
npm ci
npm run build      # TypeScript -> dist/
npm run build:web  # workbench -> dist/web/
npm run build:landing  # marketing landing -> dist/landing/
npm test           # build + full test suite
```

Architecture, data contracts and the rules engine live in `docs/`.

## License

MIT. See `LICENSE`.
