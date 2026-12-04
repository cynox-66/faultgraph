<div align="center">

<img src="public/assets/og.png" alt="faultgraph" width="720">

# faultgraph

**Change one file. See what moves.**

Faultgraph is a read-only change-planning workspace for JavaScript and TypeScript codebases.
Paste a public GitHub link or scan a folder, and it maps what depends on what, then answers one question: **what can break if I change this?**

It never runs, installs or uploads the code it reads.

</div>

---

## What it does

| Question it answers | How |
| --- | --- |
| "If I change this file, what else is touched?" | A static JS/TS import graph (`faultline.codegraph/1`), built without running repository code |
| "Which files import this, directly or indirectly?" | Change reach walks import edges backwards from the selected file |
| "Where are the cycles and the most-connected files?" | The codebase overview lists import cycles and top fan-in/fan-out hubs |

Answers come with the import paths behind them, so you can read every step yourself.

![The faultgraph workbench: file explorer on the left, focus graph on the right](public/assets/app-code-map.png)

## Use it

- **Browser workbench (hosted):** open the app, paste a public `github.com` URL, or explore the built-in sample. Files you load are read in your browser and never uploaded.
- **Scan a folder on your machine:**

  ```sh
  npx github:cynox-66/faultgraph scan .
  ```

  Scans a JS/TS folder and opens the map on `127.0.0.1`. Nothing is installed into your project, nothing is uploaded.
- **Offline:** download the standalone single-file workbench from the releases page and open it locally.
- **From your AI tool:** read-only MCP tools (`scan_codebase`, `code_reach`, `code_overview`) for Claude Code, Antigravity, Codex or any MCP client. See the setup page for config snippets.

## Honest limits

- The codebase map is a static import graph: no computed dynamic imports, no bundler aliases, JS/TS only. The coverage summary says exactly what could not be resolved.
- Faultgraph never executes scanned code, never runs `npm install` on it, and never sends your files anywhere. The offline workbench persists nothing in browser storage.
- It is not an outage predictor. Unknown stays unknown.

## Development

```sh
npm ci
npm run build      # TypeScript -> dist/
npm run build:web  # workbench -> dist/web/
npm run build:landing  # marketing landing -> dist/landing/
npm test           # build + full test suite
```

Architecture, data contracts and the scanner live in `docs/` and `src/`.

## Contact

Questions, bugs, ideas: [GitHub Issues](https://github.com/cynox-66/faultgraph/issues) or devj2311@gmail.com.

## License

MIT. See `LICENSE`.
