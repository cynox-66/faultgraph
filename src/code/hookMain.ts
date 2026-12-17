#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { hookNote, hookOutput, isWriteTool, parseHookPayload } from './hook.js';
import type { CodeGraph } from './types.js';

/**
 * The hook's own entry point, so a harness pays for the hook and nothing else.
 *
 * `faultgraph hook` works, but the CLI module graph pulls in the scanner, the
 * SQL parser and the Prisma reader before it does anything, which costs about
 * 350 ms before the hook has read a byte. This file imports the payload parser
 * and `fs`, and that is all: the measured cost is the graph parse.
 */
/**
 * `hook [--graph <path>] [--root <dir>] [--payload-file <path>]`
 *
 * The PostToolUse hook. Reads the harness's tool-call JSON on stdin (or from a
 * file, for tests and debugging), and when the call wrote a file that other
 * files import, prints one short note in the harness's own output shape.
 *
 * It never scans: the graph has to exist already. Missing or stale, it says so
 * in one line on stderr and exits 0, because a hook that blocks a tool call to
 * do work of its own is worse than a hook that stays quiet.
 */
export async function runHookCommand(argv: string[]): Promise<number> {
  let graphPath = process.env.FAULTGRAPH_GRAPH ?? path.resolve('.faultgraph/codegraph.json');
  let rootDir = process.cwd();
  let payloadFile: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--graph' && value !== undefined) {
      graphPath = path.resolve(value);
      i += 1;
    } else if (arg === '--root' && value !== undefined) {
      rootDir = path.resolve(value);
      i += 1;
    } else if (arg === '--payload-file' && value !== undefined) {
      payloadFile = path.resolve(value);
      i += 1;
    } else if (arg.startsWith('--')) {
      console.error(`Unknown flag "${arg}"`);
      return 2;
    }
  }

  const raw = payloadFile === null ? fs.readFileSync(0, 'utf8') : fs.readFileSync(payloadFile, 'utf8');
  const payload = parseHookPayload(raw);
  if (payload === null || payload.files.length === 0 || !isWriteTool(payload.tool)) return 0;

  if (!fs.existsSync(graphPath)) {
    console.error(
      `faultgraph: no graph at ${graphPath}, so this edit was not checked. Create one with: npx faultgraph scan . --out ${graphPath}`
    );
    return 0;
  }

  let graph: CodeGraph;
  try {
    graph = JSON.parse(fs.readFileSync(graphPath, 'utf8')) as CodeGraph;
  } catch {
    console.error(`faultgraph: ${graphPath} is not readable JSON, so this edit was not checked.`);
    return 0;
  }
  if (!Array.isArray(graph.files) || !Array.isArray(graph.edges)) {
    console.error(`faultgraph: ${graphPath} is not a codegraph, so this edit was not checked.`);
    return 0;
  }

  const rootLabel = typeof graph.root_label === 'string' ? graph.root_label : '';
  let fileId: string | null = null;
  for (const candidate of payload.files) {
    const abs = path.resolve(rootDir, candidate);
    const rel = path.relative(rootDir, abs).split(path.sep).join('/');
    if (rel && !rel.startsWith('..')) {
      fileId = rel;
      break;
    }
    if (rootLabel && abs.includes(`/${rootLabel}/`)) {
      fileId = abs.slice(abs.indexOf(`/${rootLabel}/`) + rootLabel.length + 2);
      break;
    }
  }
  if (fileId === null) return 0;

  const known = graph.files.some((f) => f.id === fileId);
  if (!known) {
    console.error(
      `faultgraph: ${fileId} is not in ${path.basename(graphPath)} (scanned ${graph.scanned_at ?? 'unknown'}), so this edit was not checked.`
    );
    return 0;
  }

  const importers = new Set<string>();
  for (const edge of graph.edges) {
    if (edge.to === fileId) importers.add(edge.from);
  }
  const importersSorted = [...importers].sort(compareLexForCli);

  let stale = false;
  const scannedAt = typeof graph.scanned_at === 'string' ? Date.parse(graph.scanned_at) : Number.NaN;
  try {
    const stat = fs.statSync(path.resolve(rootDir, fileId));
    stale = Number.isFinite(scannedAt) && stat.mtimeMs > scannedAt;
  } catch {
    // The file may have been deleted by the call; not stale, just changed.
  }

  const note = hookNote({
    fileId,
    importers: importersSorted,
    unresolved: typeof graph.stats?.unresolved === 'number' ? graph.stats.unresolved : 0,
    missing: false,
    stale,
  });
  const output = hookOutput(note);
  if (output !== null) process.stdout.write(`${output}\n`);
  return 0;
}

function compareLexForCli(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  runHookCommand(process.argv.slice(2))
    .then((code) => {
      process.exitCode = code;
    })
    .catch((err: unknown) => {
      // A hook must never break the tool call it is watching.
      console.error(`faultgraph: ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 0;
    });
}
