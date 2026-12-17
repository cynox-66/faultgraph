<div align="center">

![faultgraph](https://github.com/user-attachments/assets/fcc0363c-0c7e-4e35-a537-6b225343fbd1)

# faultgraph

**Change one file. See what moves.**

</div>

You are about to change a file and you do not know what else uses it. faultgraph reads the static imports in a JavaScript or TypeScript codebase, keeps that graph on disk, and answers one question from it: what reaches this file, directly and indirectly, with the import path behind each answer.

It is built to run on every edit, beside a coding agent, and to answer in the same turn. The agent does not have to decide to ask.

It is read-only. It never runs, installs or uploads the code it reads.

```sh
npx github:cynox-66/faultgraph scan .
```

![The faultgraph workbench: file list on the left, focus graph in the middle, change reach on the right](https://github.com/user-attachments/assets/5ccf1dc7-378c-45c3-b722-6aff1a9f7ec7)

## What you get back

Pick a file and faultgraph answers with three lists, under one condition: **this is what happens if you change what this file exports**. A body-only edit breaks nobody, and the lists say so.

- **Breaks**: files that import this one directly. They hold a binding from it, so a change to what it exports lands on them first. Type-only importers are marked as a type check break, not a runtime one.
- **Downstream**: files that reach it through another file, ordered by depth with the chain that connects them. Weaker than breaks, and shown that way: they break only if a file in between passes the change through.
- **No path**: scanned files with no import path to it, with the unresolved-import count beside it, because that count is the hole in the claim.

Below the three lists: what the file imports, any import cycle it sits in, and the imports in it that could not be resolved.

The graph view puts the file in the middle, its importers on the left and its imports on the right. Every answer can be checked by reading the path it came from.

## On every edit

This is the shape faultgraph is built for. A hook fires after the write the agent just made, looks the file up in a graph that already exists, and prints one short note naming the files that import it. No server call, no model call, no extra turn: the note goes into the context the agent already has.

Install it once, and build the graph once:

```sh
npm install --no-save github:cynox-66/faultgraph
npx github:cynox-66/faultgraph scan . --out .faultgraph/codegraph.json
```

Then point the hook at the package's hook entry. Antigravity (`.agents/hooks.json`):

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "*", "hooks": [ { "type": "command", "command": "node node_modules/faultgraph/dist/src/code/hookMain.js" } ] }
    ]
  }
}
```

Claude Code (`.claude/settings.json`), same command:

```json
{
  "hooks": {
    "PostToolUse": [
      { "matcher": "Write|Edit|MultiEdit", "hooks": [ { "type": "command", "command": "node node_modules/faultgraph/dist/src/code/hookMain.js" } ] }
    ]
  }
}
```

A local install, not `npx`, because the hook runs on every write and resolving a package per edit costs more than the hook itself.

It reads the tool-call JSON on stdin. If the call did not write, or the file has no importers, or the graph does not contain the file, it prints nothing at all. If the graph is missing or older than the edit it says so in one line on stderr and exits 0: it never scans, never resolves, never runs a server and never phones home. Run it by hand to see that:

```sh
echo '{"tool_name":"Write","tool_input":{"file_path":"src/index.ts","content":""}}' | node node_modules/faultgraph/dist/src/code/hookMain.js
```

Measured on documenso (2,500 files, 12,687 edges, a 13.5 MB graph): **72-75 ms** per edit, of which about 70 ms is parsing the graph; a tool call that is not a write returns in **20 ms** with no output.

The output carries both shapes with the same text: `overwriteResult` for Antigravity's PostToolUse, and `hookSpecificOutput.additionalContext` for Claude Code. Antigravity is the contract this was built to and the shape the tests assert; Claude Code and Cursor are matched on their documented hook output, not verified against a live harness.

## When you have a diff

The three lists answer "what does this file reach". These answer the narrower question: what does *this change* break. All three are in the `faultgraph` binary and work on a `codegraph.json` you have already scanned.

### One symbol

```sh
npx github:cynox-66/faultgraph reach codegraph.json src/core/config.ts --symbol defaultConfig
```

```
SYMBOL REACH FOR src/core/config.ts#defaultConfig:
- reason per answer: direct (imports the symbol from this file), reexported (reaches it through a barrel or re-export), type-only (the link is type-only, so it breaks the type check and not the runtime)
- src/api/formatter.ts (direct, runtime)
- src/auth/session.ts (direct, runtime)
- src/core/logger.ts (direct, runtime)
- src/data/store.ts (direct, runtime)
- src/index.ts (direct, runtime)
- tests/router.test.ts (direct, runtime) [looks like a test (path heuristic)]
```

Every answer carries the reason and the chain. The walk follows barrels, so a consumer of a re-export is reached and labelled `reexported`. There is no depth cap: the only limit is a budget of visited symbols, and hitting it prints `TRUNCATED` with the reason.

### Two scans

```sh
npx github:cynox-66/faultgraph diff old.codegraph.json new.codegraph.json
```

```
EXPORT SURFACE DIFF
- files compared: 15 | added: 0, removed: 0, renamed: 1, signature changed: 0

- src/core/config.ts: renamed defaultConfig -> defaultConfiguration
  - references to the old name: 6 file(s) (direct 6, reexported 0, type-only 0)
    - src/api/formatter.ts (direct)
    ...
```

A rename is inferred when a removed name and an added name in the same file share a declaration header. A signature change is a changed header. The body is excluded on purpose, so a body-only edit is not reported.

### The types, on the cone only

```sh
npx github:cynox-66/faultgraph typecheck . codegraph.json src/core/config.ts
```

```
TYPE CHECK (reverse cone of src/core/config.ts)
- cone: 14 file(s)
- no type errors in the cone
```

The program is rooted at the files that import the changed ones, capped at 2000 by default, and only diagnostics inside that slice are reported. A whole-repo program is never built.

## In CI: one comment per pull request, and a red job when something provably breaks

`check` is the command a pull request should run. The action in this repository wraps it, so the only thing a repository has to add is a workflow:

| Exit | Comment | Job |
|---|---|---|
| `0` | nothing in the changed surface breaks a consumer this scan can see | passes |
| `1` | the proven breaks, with the file and line that binds each one | **fails** |
| `6` | "could not prove this change safe", with the reasons | passes unless `fail-on-abstain: true` |

Exit `6` exists because a false "safe" is the one failure this tool cannot afford: an import that did not resolve, a truncated scan, or a change to a Prisma schema or SQL file it does not read all mean the answer is unknown, not clean. Set `fail-on-abstain: true` if you would rather block those too.

The same check runs locally against any ref:

```sh
npx github:cynox-66/faultgraph check . --base origin/main
```

## What it measures

Two kinds of number appear in this README, and only one of them is measured here.

**Measured, in this repository, on the hardware and repositories named:**

| Number | Where it comes from |
|---|---|
| 72-75 ms per edit on a 2,500-file repo | the hook on documenso, 12,687 edges, 13.5 MB graph |
| 20 ms for a tool call that is not a write | same run, no output |
| exit `6` instead of a green tick when the answer is unknown | the `check` exit contract above |

**Not measured, and therefore not claimed:** whether an agent that runs this writes fewer broken tests, uses fewer tokens, or reaches a passing build faster. No controlled before-and-after has been run on it. Nothing in this repository publishes a percentage for those, and it will not until a harness has produced one that someone else can re-run: same agent, same tasks, with and without the hook, reporting broken tests, tokens and wall clock.

If a number like that appears in this README later, the method and the raw output will be beside it.

## What it does not do

- Static import analysis only. Computed dynamic imports, bundler and test-runner aliases, `import.meta.glob` and plugin registries are not followed.
- JavaScript and TypeScript only. Imports that cannot be resolved are counted and listed by class, never guessed at.
- **It does not read the edges that are not imports.** A config key renamed in a `.env`, a column renamed in SQL or in a Prisma schema, an env var read by string: none of those are edges in this graph. On a five-repository test against a hand-counted answer key it found none of the 199 links that were not imports. Treat a clean answer as a statement about imports, not about the change.
- **It cannot tell a body-only edit from a signature change.** Without a diff every bucket is a statement about the import graph, not about your change. That is why the condition line sits above the lists.
- **It cannot tell which export you touched.** A file that imports this one is listed as a whole file. Namespace imports and property access (`import * as x` then `x.thing`) are not resolved to a specific export, so that file lands in the list, not a symbol.
- **No path means no path found in this scan.** An unresolved import can hide one, which is why that count sits beside the list.
- A body-only edit is invisible to `diff`, and a pre-existing type error inside the cone is reported by `typecheck` as if it were the change's.
- It does not predict outages and it does not call a file safe. It shows the import graph and the path behind each answer, and leaves the judgement to you.

## Verify it

Every claim above is checkable without trusting this README:

1. Run `scan` on a repository you know and read the paths it prints for one file. The path is the evidence; if it is wrong, the answer is wrong.
2. Compare the unresolved count with the imports you can see. That count is the size of the hole.
3. Run `check` against a base ref and read the file and line it binds each break to.
4. Time the hook on your own repository, at your own file count. The number above is one machine and one repository, not a promise.

## Install

### One command

```sh
npx github:cynox-66/faultgraph scan .
```

Scans the current folder, writes `codegraph.json`, starts a local workbench and opens it on `127.0.0.1`. Nothing is installed into your project. Needs Node 20.19+ or 22.12+.

The npm package name `faultgraph` is not published yet, so every command here uses the GitHub form. Once it is published, `npx faultgraph` will be the same binary.

### In the browser

[Open the workbench](https://faultgraph-io.vercel.app/app/), try the built-in sample, or paste a public `github.com` URL. Files are read in your browser and never uploaded.

### In your AI coding tool

Three read-only MCP tools: `scan_codebase`, `code_reach` and `code_overview`. Setup for Claude Code, Codex and other MCP clients is on the [setup page](https://faultgraph-io.vercel.app/setup.html). The [docs](https://faultgraph-io.vercel.app/docs) cover the data format and the limits.

### Offline

The [latest release](https://github.com/cynox-66/faultgraph/releases/latest) also ships the whole workbench as one self-contained HTML file. Open it and it runs with no server.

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
