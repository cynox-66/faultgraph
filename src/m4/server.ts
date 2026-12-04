import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import {
  loadViewHtml,
  resolveDefaultRepoRoot,
  VIEW_RESOURCE_URI,
} from './handlers.js';
import { registerCodeTools } from './codeTools.js';

export interface CreateServerOptions {
  repoRoot?: string;
  allowedRoots?: string[];
  codeScanDeadlineMs?: number;
  beforeCodeScanHook?: () => Promise<void>;
}

/**
 * Create the read-only Faultgraph MCP server: static import-graph tools
 * (scan a local folder, query files, change reach, cycles, hubs, coverage)
 * plus the bundled codebase-map panel resource.
 */
export function createFaultgraphServer(options: CreateServerOptions = {}): McpServer {
  const repoRoot = options.repoRoot ?? resolveDefaultRepoRoot();

  const server = new McpServer({
    name: 'faultgraph',
    version: '0.1.0',
  });

  server.registerResource(
    'faultgraph-panel',
    VIEW_RESOURCE_URI,
    {
      title: 'Faultgraph Codebase Map Panel',
      description: 'Read-only codebase map view',
      mimeType: 'text/html;profile=mcp-app',
    },
    async () => ({
      contents: [
        {
          uri: VIEW_RESOURCE_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: loadViewHtml(repoRoot),
        },
      ],
    })
  );

  registerCodeTools(server, {
    allowedRoots: options.allowedRoots ?? [],
    scanDeadlineMs: options.codeScanDeadlineMs,
    beforeScanHook: options.beforeCodeScanHook,
  });

  return server;
}
