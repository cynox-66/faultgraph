#!/usr/bin/env node
/**
 * Faultgraph CLI: scan a JS/TS folder and open the workbench on it, locally.
 *
 *   faultgraph [scan] <dir> [--port N] [--no-open] [--out codegraph.json]
 *   faultgraph serve [--port N] [--allow-root <dir>]... [--no-open]
 *
 * Everything runs on 127.0.0.1. Scanned code is never executed and never
 * leaves the machine.
 *
 * Two run modes:
 *  - Repo / npx-from-GitHub: the workbench HTML is read from dist/web/index.html
 *    and the scan worker from dist/src/server/worker.js (built by `prepare`).
 *  - Standalone bundle (scripts/build-standalone.mjs): both are embedded via
 *    assets.gen.ts and the worker is written to a temp file on first use.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { nodeFs } from '../code/fs.js';
import { scanCodebase } from '../code/scan.js';
import { coverageSummary } from '../code/analyze.js';
import {
  runBriefCommand,
  runDiffCommand,
  runReachCommand,
  runTypeCheckCommand,
} from '../code/cli.js';
import { validateCodeGraph, formatCodeGraphErrorSummary } from '../code/validate.js';
import { parseAllowedRootsArgs } from '../code/allowedRoots.js';
import { DEFAULT_SERVER_PORT, startCompanionServer } from '../server/server.js';
import { EMBEDDED_VIEWER_HTML, EMBEDDED_WORKER_JS } from './assets.gen.js';

function resolveRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (here.includes(`${path.sep}dist${path.sep}`)) {
    return path.resolve(here, '../../..');
  }
  return path.resolve(here, '../..');
}

function printUsage(): void {
  console.error(
    'Faultgraph — read-only change-risk maps, on your machine.\n' +
      '\n' +
      'Usage:\n' +
      '  faultgraph [scan] <dir> [--port N] [--no-open] [--out codegraph.json]\n' +
      '  faultgraph serve [--port N] [--allow-root <dir>]... [--no-open]\n' +
      '  faultgraph reach <codegraph.json> <file> [--symbol NAME] [--depth N] [--no-type-only]\n' +
      '  faultgraph diff <old.codegraph.json> <new.codegraph.json>\n' +
      '  faultgraph typecheck <dir> <codegraph.json> <changed-file>... [--max-files N]\n' +
      '  faultgraph brief <dir> --base <ref> [--json] [--full]\n' +
      '\n' +
      'scan: statically maps the JS/TS imports under <dir> (code is never executed),\n' +
      '  writes codegraph.json, starts the local workbench and opens it.\n' +
      'serve: only starts the local workbench server (bound to 127.0.0.1).\n' +
      'reach: who imports a file, or one exported symbol, with the reason for each answer.\n' +
      'diff: the export-surface change between two scans, with the references it breaks.\n' +
      'typecheck: type-check only the files that import the changed ones.\n' +
      'brief: what a git range touches, labelled, plus the test command. Advisory: it never blocks anything.\n'
  );
}

function loadViewerHtml(repoRoot: string): string {
  const bundlePath = path.join(repoRoot, 'dist', 'web', 'index.html');
  if (fs.existsSync(bundlePath)) {
    return fs.readFileSync(bundlePath, 'utf8');
  }
  if (EMBEDDED_VIEWER_HTML.length > 0) {
    return EMBEDDED_VIEWER_HTML;
  }
  console.error('Web bundle not found. Run `npm run build:web` first (repo checkout),');
  console.error('or use the standalone faultline.mjs download (has the workbench built in).');
  process.exit(2);
}

function resolveWorkerScriptPath(repoRoot: string): string | undefined {
  const built = path.join(repoRoot, 'dist', 'src', 'server', 'worker.js');
  if (fs.existsSync(built)) return built;
  if (EMBEDDED_WORKER_JS.length > 0) {
    const tmp = path.join(os.tmpdir(), `faultline-worker-${process.pid}.mjs`);
    fs.writeFileSync(tmp, EMBEDDED_WORKER_JS, 'utf8');
    return tmp;
  }
  return undefined;
}

function openBrowser(url: string): void {
  const cmd =
    process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'cmd' : 'xdg-open';
  const args = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  try {
    const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
    child.unref();
  } catch {
    console.error(`Open this URL in your browser: ${url}`);
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    printUsage();
    return;
  }

  // Offline analysis commands share the implementation with the repo CLI.
  if (argv[0] === 'brief') {
    process.exit(await runBriefCommand(argv.slice(1)));
  }

  if (argv[0] === 'reach' || argv[0] === 'diff' || argv[0] === 'typecheck') {
    const sub = argv[0];
    const subRest = argv.slice(1);
    const code =
      sub === 'reach'
        ? runReachCommand(subRest)
        : sub === 'diff'
          ? runDiffCommand(subRest)
          : runTypeCheckCommand(subRest);
    process.exit(code);
  }

  let command = 'scan';
  let rest = argv;
  if (argv[0] === 'serve') {
    command = 'serve';
    rest = argv.slice(1);
  } else if (argv[0] === 'scan') {
    rest = argv.slice(1);
  }

  let port = DEFAULT_SERVER_PORT;
  let noOpen = false;
  let outPath = '';
  let scanDir = '';
  const leftover: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const a = rest[i];
    if (a === '--port') {
      const parsed = Number(rest[i + 1]);
      if (!rest[i + 1] || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        console.error('--port must be an integer between 1 and 65535.');
        process.exit(2);
      }
      port = parsed;
      i += 1;
    } else if (a === '--no-open') {
      noOpen = true;
    } else if (a === '--out') {
      if (!rest[i + 1]) {
        console.error('Missing file path after --out.');
        process.exit(2);
      }
      outPath = rest[i + 1];
      i += 1;
    } else if (a === '--allow-root') {
      leftover.push(a, rest[i + 1] ?? '');
      i += 1;
    } else if (!a.startsWith('-') && !scanDir) {
      scanDir = a;
    } else {
      console.error(`Unknown argument: ${a}`);
      printUsage();
      process.exit(2);
    }
  }

  const repoRoot = resolveRepoRoot();
  const htmlTemplate = loadViewerHtml(repoRoot);
  const workerScriptPath = resolveWorkerScriptPath(repoRoot);

  let allowedRoots = parseAllowedRootsArgs(leftover);

  if (command === 'scan') {
    const dir = scanDir || '.';
    const realRoot = fs.realpathSync(dir);
    if (!fs.statSync(realRoot).isDirectory()) {
      console.error(`Scan root is not a directory: ${dir}`);
      process.exit(2);
    }
    if (allowedRoots.length === 0) allowedRoots = [realRoot];

    const out = outPath || path.join(process.cwd(), 'codegraph.json');
    console.error(`Scanning ${realRoot} ...`);
    const { graph } = await scanCodebase(nodeFs(realRoot), {});
    const valid = validateCodeGraph(graph);
    if (!valid.ok) {
      console.error(formatCodeGraphErrorSummary(valid.errors, valid.truncated, 10));
      process.exit(1);
    }
    fs.writeFileSync(out, JSON.stringify(valid.graph, null, 2));
    console.error(coverageSummary(valid.graph).trimEnd());
    console.error(`Wrote ${out}`);
  }

  let handle;
  try {
    handle = await startCompanionServer({
      port,
      htmlTemplate,
      allowedRoots,
      githubEnabled: false,
      ...(workerScriptPath ? { workerScriptPath } : {}),
    });
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === 'EADDRINUSE') {
      console.error(`Port ${port} on 127.0.0.1 is already in use. Choose another port with --port <N>.`);
      process.exit(2);
    }
    console.error(err instanceof Error ? err.message : 'Failed to start companion server.');
    process.exit(2);
  }

  console.error(`Faultgraph workbench on ${handle.baseUrl} (127.0.0.1 only; nothing is uploaded).`);
  if (!noOpen) openBrowser(handle.baseUrl);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
