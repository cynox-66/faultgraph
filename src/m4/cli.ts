import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { parseAllowedRootsArgs } from '../code/allowedRoots.js';
import { formatSafeToolError, resolveDefaultRepoRoot } from './handlers.js';
import { createFaultgraphServer } from './server.js';

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const repoRoot = resolveDefaultRepoRoot();
  const allowedRoots = parseAllowedRootsArgs(argv);
  const server = createFaultgraphServer({ repoRoot, allowedRoots });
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
