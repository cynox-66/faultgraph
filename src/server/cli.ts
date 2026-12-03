import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseAllowedRootsArgs } from '../code/allowedRoots.js';
import { DEFAULT_SERVER_PORT, startCompanionServer } from './server.js';

function resolveRepoRoot(): string {
  const here = path.dirname(fileURLToPath(import.meta.url));
  if (here.includes(`${path.sep}dist${path.sep}`)) {
    return path.resolve(here, '../../..');
  }
  return path.resolve(here, '../..');
}

function printUsage(): void {
  console.error(
    'Usage:\n' +
      '  npm run serve -- [--port N] [--allow-root <dir>]... [--no-github]\n' +
      `Defaults: bound strictly to 127.0.0.1:${DEFAULT_SERVER_PORT}; FAULTLINE_ALLOWED_ROOTS env var also supported.`
  );
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let port = DEFAULT_SERVER_PORT;
  let githubEnabled = true;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--port') {
      const next = argv[i + 1];
      const parsed = Number(next);
      if (!next || !Number.isInteger(parsed) || parsed < 1 || parsed > 65535) {
        console.error('--port must be an integer between 1 and 65535.');
        process.exit(2);
      }
      port = parsed;
      i += 1;
    } else if (a === '--allow-root') {
      if (!argv[i + 1]) {
        console.error('Missing directory path after --allow-root.');
        process.exit(2);
      }
      i += 1;
    } else if (a === '--no-github') {
      githubEnabled = false;
    } else if (a === '--help' || a === '-h') {
      printUsage();
      process.exit(0);
    } else {
      console.error(`Unknown argument "${a}".`);
      printUsage();
      process.exit(2);
    }
  }

  const repoRoot = resolveRepoRoot();
  const bundlePath = path.join(repoRoot, 'dist', 'web', 'index.html');
  if (!fs.existsSync(bundlePath)) {
    console.error('Web bundle not found at dist/web/index.html. Run `npm run build:web` first.');
    process.exit(2);
  }

  const htmlTemplate = fs.readFileSync(bundlePath, 'utf8');
  const allowedRoots = parseAllowedRootsArgs(argv);

  let handle;
  try {
    handle = await startCompanionServer({
      port,
      htmlTemplate,
      allowedRoots,
      githubEnabled,
    });
  } catch (err: unknown) {
    const code = (err as { code?: string })?.code;
    if (code === 'EADDRINUSE') {
      console.error(
        `Port ${port} on 127.0.0.1 is already in use. Choose another port with --port <N>.`
      );
      process.exit(2);
    }
    console.error(err instanceof Error ? err.message : 'Failed to start companion server.');
    process.exit(2);
  }

  process.stderr.write(
    `Faultgraph companion server listening on ${handle.baseUrl} (127.0.0.1 only; allowed roots: ${
      handle.allowedRoots.length > 0
        ? handle.allowedRoots.map((r) => r.label).join(', ')
        : 'none (local scan disabled)'
    }; GitHub URL scan: ${githubEnabled ? 'enabled' : 'disabled'})\n`
  );

  const shutdown = () => {
    void handle.close().finally(() => {
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
