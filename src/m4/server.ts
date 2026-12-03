import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { Snapshot } from '../types.js';
import {
  formatSafeToolError,
  handleAnalyseChange,
  handleGetServicePath,
  loadViewHtml,
  resolveDefaultRepoRoot,
  VIEW_RESOURCE_URI,
} from './handlers.js';
import { registerCodeTools } from './codeTools.js';
import { handleWhatIfEdge } from './whatifTool.js';

export interface CreateServerOptions {
  repoRoot?: string;
  allowedRoots?: string[];
  codeScanDeadlineMs?: number;
  beforeCodeScanHook?: () => Promise<void>;
}

const ContractTypeSchema = z.enum(['API', 'Data', 'Event', 'Auth']);
const LabelOrderSchema = z.enum([
  'High>Degraded>Uncertain',
  'High>Uncertain>Degraded',
]);

const WhatIfAssumptionSchema = z.enum([
  'confirm',
  'confirm-as-hard',
  'confirm-as-soft',
  'absent',
]);

/**
 * Create the read-only Team SPD PS-04 MCP server with three tools:
 * - `analyse_change`
 * - `get_service_path`
 * - `what_if_edge`
 */
export function createBeforeItBreaksServer(
  snapshot: Snapshot,
  options: CreateServerOptions = {}
): McpServer {
  const repoRoot = options.repoRoot ?? resolveDefaultRepoRoot();

  const server = new McpServer({
    name: 'team-spd-before-it-breaks',
    version: '0.1.0',
  });

  server.registerResource(
    'before-it-breaks-panel',
    VIEW_RESOURCE_URI,
    {
      title: 'Before It Breaks Panel',
      description: 'Read-only change-planning view for PS-04',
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

  server.registerTool(
    'analyse_change',
    {
      title: 'Analyse Change Impact',
      description:
        'Read-only impact analysis for a practice change (change_id) or a typed unseen change (component_id + change_type). Returns simulated risk exposure from the supplied dependency table, not an outage prediction. Rules R2 and R5 reading assumptions are open and configurable; "no consumers found under the current rules" is not "safe".',
      inputSchema: {
        change_id: z
          .string()
          .optional()
          .describe('Practice change ID from the workbook, e.g. CH009'),
        component_id: z
          .string()
          .optional()
          .describe('Changed service ID for an unseen change, e.g. S006'),
        change_type: z
          .string()
          .optional()
          .describe(
            'Change type, e.g. "Unavailable", "Event incompatible", "Schema incompatible"'
          ),
        urgency: z.string().optional().describe('Optional urgency label'),
        schema_incompatible_first_hop_types: z
          .array(ContractTypeSchema)
          .optional()
          .describe(
            'First-hop contract types for Schema incompatible (default: ["Data"])'
          ),
        label_order: LabelOrderSchema.optional().describe(
          'Ranking order assumption (default: "High>Degraded>Uncertain")'
        ),
        root_listed_in_affected: z
          .boolean()
          .optional()
          .describe(
            'Whether to include the root service in affected (default: false)'
          ),
        include_verify_first: z
          .boolean()
          .optional()
          .describe('Whether to include verify_first ranking (default: true)'),
        include_owner_plan: z
          .boolean()
          .optional()
          .describe(
            'Whether to append owner-by-owner contract verification questions (default: false)'
          ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: VIEW_RESOURCE_URI },
        'com.google.antigravity/ui': {
          entrypoints: [
            { type: 'aux_pane', title: 'Before It Breaks' },
            { type: 'global', title: 'Before It Breaks' },
          ],
        },
      },
    },
    async (args) => {
      try {
        const { text, structured } = handleAnalyseChange(snapshot, args);
        return {
          content: [{ type: 'text', text }],
          structuredContent: structured as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: formatSafeToolError(err) }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    'get_service_path',
    {
      title: 'Get Path For One Service',
      description:
        'Read-only lookup of the strongest impact path, limiting edge, and evidence for one affected service under a proposed change. Reports simulated exposure from the supplied dependency table, not an outage prediction. Rules R2 and R5 reading assumptions are open; "no consumers found under the current rules" is not "safe".',
      inputSchema: {
        service_id: z
          .string()
          .describe('Target service ID to inspect, e.g. S057'),
        change_id: z
          .string()
          .optional()
          .describe(
            'Practice change ID from the workbook, e.g. CH009 (defaults to CH009)'
          ),
        component_id: z
          .string()
          .optional()
          .describe('Changed service ID for an unseen change, e.g. S006'),
        change_type: z
          .string()
          .optional()
          .describe('Change type for an unseen change, e.g. "Unavailable"'),
        schema_incompatible_first_hop_types: z
          .array(ContractTypeSchema)
          .optional(),
        label_order: LabelOrderSchema.optional(),
        root_listed_in_affected: z.boolean().optional(),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: VIEW_RESOURCE_URI },
      },
    },
    async (args) => {
      try {
        const { text, structured } = handleGetServicePath(snapshot, args);
        return {
          content: [{ type: 'text', text }],
          structuredContent: structured as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: formatSafeToolError(err) }],
          isError: true,
        };
      }
    }
  );

  server.registerTool(
    'what_if_edge',
    {
      title: 'Hypothetical Edge What-If Comparison',
      description:
        'Read-only hypothetical sensitivity check for one Uncertain edge. Compares baseline impact against confirming (keeping known Hard/Soft strength, or explicitly assuming Hard/Soft when Unknown) or removing the edge. Never modifies the snapshot.',
      inputSchema: {
        change_id: z
          .string()
          .optional()
          .describe('Practice change ID from the workbook, e.g. CH009 (defaults to CH009)'),
        component_id: z
          .string()
          .optional()
          .describe('Changed service ID for an unseen change, e.g. S006'),
        change_type: z
          .string()
          .optional()
          .describe('Change type for an unseen change, e.g. "Unavailable"'),
        schema_incompatible_first_hop_types: z
          .array(ContractTypeSchema)
          .optional(),
        label_order: LabelOrderSchema.optional(),
        root_listed_in_affected: z.boolean().optional(),
        edge_id: z
          .string()
          .describe('Uncertain dependency edge ID to test, e.g. L097'),
        assume: WhatIfAssumptionSchema.describe(
          'Hypothetical assumption: confirm (Hard/Soft only), confirm-as-hard (Unknown only), confirm-as-soft (Unknown only), or absent'
        ),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
      _meta: {
        ui: { resourceUri: VIEW_RESOURCE_URI },
      },
    },
    async (args) => {
      try {
        const { text, structured } = handleWhatIfEdge(snapshot, args);
        return {
          content: [{ type: 'text', text }],
          structuredContent: structured as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: formatSafeToolError(err) }],
          isError: true,
        };
      }
    }
  );

  registerCodeTools(server, {
    allowedRoots: options.allowedRoots ?? [],
    scanDeadlineMs: options.codeScanDeadlineMs,
    beforeScanHook: options.beforeCodeScanHook,
  });

  return server;
}
