<div align="center">

![faultgraph](https://github.com/user-attachments/assets/fcc0363c-0c7e-4e35-a537-6b225343fbd1)

# faultgraph

**Change one file. See what moves.**

You are about to edit a file and you do not know what else uses it. faultgraph reads the static imports in a JavaScript or TypeScript codebase and answers that one question: every file that imports the one you picked, directly and indirectly, with the import path behind each.

It is read-only. It never runs, installs or uploads the code it reads.

```sh
npx github:cynox-66/faultgraph scan .
```

</div>

![The faultgraph workbench: file list on the left, focus graph in the middle, change reach on the right](https://github.com/user-attachments/assets/5ccf1dc7-378c-45c3-b722-6aff1a9f7ec7)

## What you get back

Pick a file and faultgraph answers with three lists:

- **Imported by (change reach)**: every file that imports the one you picked, direct and transitive up to the depth you set, each with the import path that connects them.
- **Imports and cycles**: what the file pulls in, runtime and type-only edges kept apart, plus the import cycles it sits in.
- **Unresolved**: imports the scanner could not resolve, grouped by class, so the edge of the map is visible instead of guessed.

The graph view puts the file in the middle, its importers on the left and its imports on the right. Every answer can be checked by reading the path it came from.

## Why run it

- **Before a rename or a refactor.** See what a change reaches before you touch it, not after the build fails.
- **On a PR you did not write.** Pick the changed files and read what else imports them.
- **On a repo you just cloned.** Get the hubs, the cycles and the unresolved imports from one scan.
- **From your AI tool.** The same questions as read-only MCP tools, so the agent can check before it edits.

## Install

### One command

```sh
npx github:cynox-66/faultgraph scan .
```

Scans the current folder, writes `codegraph.json`, starts a local workbench and opens it on `127.0.0.1`. Nothing is installed into your project. Needs Node 20.19+ or 22.12+.

### In the browser

[Open the workbench](https://faultgraph-io.vercel.app/app/), try the built-in sample, or paste a public `github.com` URL. Files are read in your browser and never uploaded.

### In your AI coding tool

Three read-only MCP tools: `scan_codebase`, `code_reach` and `code_overview`. Setup for Claude Code, Codex and other MCP clients is on the [setup page](https://faultgraph-io.vercel.app/setup.html). The [docs](https://faultgraph-io.vercel.app/docs) cover the data format and the limits.

### Offline

The [latest release](https://github.com/cynox-66/faultgraph/releases/latest) also ships the whole workbench as one self-contained HTML file. Open it and it runs with no server.

## Honest limits

- Static import analysis only. Computed dynamic imports, bundler and test-runner aliases, `import.meta.glob` and plugin registries are not followed.
- JavaScript and TypeScript only. Imports that cannot be resolved are counted and listed by class, never guessed at.
- It does not predict outages and it does not call a file safe. It shows the import graph and the path behind each answer, and leaves the judgement to you.

## Development

```sh
npm ci
npm run build        # TypeScript to dist/
npm run build:web    # workbench to dist/web/
npm test             # build plus the full test suite
```

Architecture, data contracts and the scanner are documented in [`docs/`](docs/).

## License

MIT. See [LICENSE](LICENSE).

Questions and bugs: [GitHub Issues](https://github.com/cynox-66/faultgraph/issues) or devj2311@gmail.com.
