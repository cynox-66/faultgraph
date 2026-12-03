import path from 'node:path';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseAllowedRootsArgs } from '../code/allowedRoots.js';
import {
  formatSafeToolError,
  loadSnapshotFromFile,
  resolveDefaultRepoRoot,
} from './handlers.js';
import { createBeforeItBreaksServer } from './server.js';

function resolveSnapshotPath(argv: string[], repoRoot: string): string {
  const flagIndex = argv.indexOf('--snapshot');
  if (flagIndex !== -1 && argv[flagIndex + 1]) {
    return path.resolve(argv[flagIndex + 1]);
  }
  const envPath = process.env.PS04_SNAPSHOT_PATH?.trim();
  if (envPath) {
    return path.resolve(envPath);
  }
  return path.join(repoRoot, 'snapshot.json');
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const repoRoot = resolveDefaultRepoRoot();
  const snapshotPath = resolveSnapshotPath(argv, repoRoot);
  const allowedRoots = parseAllowedRootsArgs(argv);
  const snapshot = loadSnapshotFromFile(snapshotPath);
  const server = createBeforeItBreaksServer(snapshot, { repoRoot, allowedRoots });
  const transport = new StdioServerTransport();

  await server.connect(transport);

  // Ensure the server exits cleanly when the client closes stdin.
  process.stdin.once('end', () => {
    void server.close().finally(() => {
      process.exit(0);
    });
  });
}

main().catch((err) => {
  console.error(`MCP server startup failed: ${formatSafeToolError(err)}`);
  process.exit(1);
});
