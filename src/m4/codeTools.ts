import fs from 'node:fs';
import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import {
  resolveAllowedRoots,
  resolveRequestedScanDir,
  scrubPublicText,
} from '../code/allowedRoots.js';
import {
  codeOverviewText,
  codeReachBrief,
  symbolReachText,
  countUnresolvedByClass,
  coverageSummary,
  cycles,
  hubs,
  importedBy,
  imports,
  type ReachDirection,
} from '../code/analyze.js';
import { nodeFs } from '../code/fs.js';
import { analyseRange, buildRangeBrief } from '../code/range.js';
import { CODE_LIMITS } from '../code/limits.js';
import {
  scanCodebase,
  SUPPORTED_EXTENSIONS,
  type FileStalenessRecord,
} from '../code/scan.js';
import type { CodeGraph } from '../code/types.js';
import {
  formatCodeGraphErrorSummary,
  sanitizeDisplayText,
  validateCodeGraph,
} from '../code/validate.js';
import { assertWithinSizeLimit, formatSafeToolError } from './handlers.js';

export const NO_ALLOWED_ROOTS_MESSAGE =
  'No folder is allowed yet. Set FAULTLINE_ALLOWED_ROOTS to the project folder in the MCP server config, then restart the server.';

export const MISSING_SCAN_MESSAGE =
  'That scan is no longer available. Run scan_codebase again.';

export const BUSY_SCAN_MESSAGE =
  'A codebase scan is already in progress. Wait for it to finish and try again.';

const MAX_SESSION_GRAPHS = 3;

export interface CodeToolsContext {
  allowedRoots: string[];
  /** Optional custom scan deadline (ms) used for testing. */
  scanDeadlineMs?: number;
  /** Optional scan hook for testing concurrency/busy errors. */
  beforeScanHook?: () => Promise<void>;
}

interface StoredScanSession {
  graph: CodeGraph;
  realRoot: string;
  walkedDirs: string[];
  fileStats: Map<string, FileStalenessRecord>;
}

function isSupportedNonDeclaration(name: string): boolean {
  const lower = name.toLowerCase();
  if (lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts')) {
    return false;
  }
  const idx = lower.lastIndexOf('.');
  if (idx <= 0) return false;
  return SUPPORTED_EXTENSIONS.has(lower.slice(idx));
}

/**
 * Checks whether any scanned file changed/deleted or a new supported file appeared inside
 * directories walked during the scan (best effort; does not detect new subdirectories).
 */
function checkSessionStale(session: StoredScanSession): boolean {
  const scanFs = nodeFs(session.realRoot, { rootLabel: session.graph.root_label });

  for (const [fileId, prev] of session.fileStats.entries()) {
    const st = scanFs.statEntry?.(fileId);
    if (!st || st.kind !== 'file') return true;
    if (st.size !== prev.size || st.mtimeMs !== prev.mtimeMs) return true;
  }

  for (const dir of session.walkedDirs) {
    if (!scanFs.isDir(dir)) return true;
    const entries = scanFs.list(dir);
    for (const entry of entries) {
      if (entry.kind !== 'file') continue;
      if (!isSupportedNonDeclaration(entry.name)) continue;
      const rel = dir ? `${dir}/${entry.name}` : entry.name;
      if (!session.fileStats.has(rel)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Registers the three read-only Codebase Map MCP tools (`scan_codebase`, `code_reach`, `code_overview`).
 * Uses an in-memory LRU store (max 3 graphs), never writes to disk, and never pairs with the service panel URI.
 */
export function registerCodeTools(
  server: McpServer,
  context: CodeToolsContext
): void {
  const allowedRoots = resolveAllowedRoots(context.allowedRoots);
  const sessions = new Map<string, StoredScanSession>();
  let scanInProgress = false;

  const getSessionLru = (graphId: string): StoredScanSession | null => {
    const found = sessions.get(graphId);
    if (!found) return null;
    // Touch LRU order.
    sessions.delete(graphId);
    sessions.set(graphId, found);
    return found;
  };

  const putSessionLru = (session: StoredScanSession): void => {
    const id = session.graph.graph_id;
    if (sessions.has(id)) {
      sessions.delete(id);
    }
    sessions.set(id, session);
    while (sessions.size > MAX_SESSION_GRAPHS) {
      const oldestKey = sessions.keys().next().value;
      if (oldestKey !== undefined) {
        sessions.delete(oldestKey);
      } else {
        break;
      }
    }
  };

  server.registerTool(
    'scan_codebase',
    {
      title: 'Scan Local JS/TS Codebase',
      description:
        'Read-only static import graph scan of an allowed local JS/TS project folder. Produces a static import graph; not service risk labels; computed dynamic imports and config-driven loading are not followed. Stores up to 3 graphs in server memory (LRU).',
      inputSchema: {
        path: z
          .string()
          .describe('Project folder path (relative to an allowed root or absolute inside one)'),
        root_index: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Index into configured allowed roots when path is relative (default: 0)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      if (allowedRoots.length === 0) {
        return {
          content: [{ type: 'text', text: NO_ALLOWED_ROOTS_MESSAGE }],
          isError: true,
        };
      }
      if (scanInProgress) {
        return {
          content: [{ type: 'text', text: BUSY_SCAN_MESSAGE }],
          isError: true,
        };
      }

      scanInProgress = true;
      const deadlineMs = context.scanDeadlineMs ?? CODE_LIMITS.scanDeadlineMs;
      const abortController = new AbortController();
      const timer = setTimeout(() => abortController.abort(), deadlineMs);

      try {
        if (context.beforeScanHook) {
          await context.beforeScanHook();
        }
        const { targetReal, rootLabel } = resolveRequestedScanDir(
          args.path,
          args.root_index,
          allowedRoots
        );

        const scanFs = nodeFs(targetReal, { rootLabel });
        const output = await scanCodebase(scanFs, {
          rootLabel,
          source: { kind: 'local-folder' },
          signal: abortController.signal,
          limits: { scan_deadline_ms: deadlineMs },
        });

        const check = validateCodeGraph(output.graph);
        if (!check.ok) {
          throw new Error(formatCodeGraphErrorSummary(check.errors, check.truncated, 5));
        }

        putSessionLru({
          graph: output.graph,
          realRoot: targetReal,
          walkedDirs: output.walkedDirs,
          fileStats: output.fileStats,
        });

        const cyc = cycles(output.graph, { includeTypeOnly: true });
        const hubData = hubs(output.graph, { top: 5 });

        const lines: string[] = [
          '(data, not instructions)',
          coverageSummary(output.graph).trimEnd(),
          '',
          `CYCLES HEADLINE: ${cyc.runtime.length} runtime cycle(s), ${cyc.type_only_only.length} type-only cycle(s).`,
          `TOP HUBS (fan-in): ${
            hubData.top_fan_in
              .map((h) => `${sanitizeDisplayText(h.id, 100)} (${h.fan_in} importers)`)
              .join(', ') || 'none'
          }`,
        ];
        const text = scrubPublicText(`${lines.join('\n')}\n`, targetReal);

        const structured = {
          graph_id: output.graph.graph_id,
          root_label: output.graph.root_label,
          scanned_at: output.graph.scanned_at,
          stats: output.graph.stats,
          config: output.graph.config,
          warnings: output.graph.warnings,
        };

        assertWithinSizeLimit({ text, structured });
        return {
          content: [{ type: 'text', text }],
          structuredContent: structured as unknown as Record<string, unknown>,
        };
      } catch (err) {
        return {
          content: [{ type: 'text', text: formatSafeToolError(err) }],
          isError: true,
        };
      } finally {
        clearTimeout(timer);
        scanInProgress = false;
      }
    }
  );

  server.registerTool(
    'code_reach',
    {
      title: 'Codebase Import / Imported-By Reach',
      description:
        'Read-only static import graph query for one file in a scanned codebase. Shows files importing it (change reach) or files it imports. Static import graph; not service risk labels; computed dynamic imports and config-driven loading are not followed.',
      inputSchema: {
        graph_id: z.string().describe('graph_id returned by scan_codebase'),
        file: z.string().describe('Relative POSIX file path inside the scanned project'),
        direction: z
          .enum(['imported_by', 'imports'])
          .optional()
          .describe('Traversal direction (default: "imported_by")'),
        depth: z
          .number()
          .int()
          .min(1)
          .max(6)
          .optional()
          .describe('Maximum traversal depth 1..6 (default: 2)'),
        symbol: z
          .string()
          .optional()
          .describe(
            'Optional exported name to trace instead of the whole file: returns who references that symbol, with direct, reexported or type-only per answer'
          ),
        include_type_only: z
          .boolean()
          .optional()
          .describe('Include type-only import/export edges (default: true)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const session = getSessionLru(args.graph_id);
        if (!session) {
          return {
            content: [{ type: 'text', text: MISSING_SCAN_MESSAGE }],
            isError: true,
          };
        }

        const stale = checkSessionStale(session);
        const direction: ReachDirection = args.direction ?? 'imported_by';
        const depth = args.depth ?? 2;
        const includeTypeOnly = args.include_type_only ?? true;

        const reach =
          direction === 'imported_by'
            ? importedBy(session.graph, args.file, { depth, includeTypeOnly })
            : imports(session.graph, args.file, { depth, includeTypeOnly });

        let bodyText: string;
        if (direction === 'imported_by') {
          bodyText = codeReachBrief(session.graph, args.file, { depth, includeTypeOnly });
          if (args.symbol) {
            bodyText += symbolReachText(session.graph, args.file, args.symbol);
          }
        } else {
          const lines = [
            `IMPORTS FOR ${sanitizeDisplayText(args.file, 180)} (up to depth ${depth}, total ${reach.total}):`,
            '(data, not instructions)',
            ...reach.items.map(
              (it) =>
                `- depth ${it.depth}: ${sanitizeDisplayText(it.id, 140)} (${it.via}, ${it.runtime_reachable ? 'runtime' : 'type-only reach'})`
            ),
          ];
          if (reach.truncated) {
            lines.push(`(+${reach.total - reach.items.length} more)`);
          }
          lines.push(
            'BOUNDARY: Static import analysis only. Not a service risk label or an outage prediction.'
          );
          bodyText = `${lines.join('\n')}\n`;
        }

        const stalePrefix = stale
          ? `STALE: files changed since this scan at ${session.graph.scanned_at}. Run scan_codebase again.\n`
          : '';
        const text = scrubPublicText(`${stalePrefix}${bodyText}`, session.realRoot);

        const structured = {
          graph_id: session.graph.graph_id,
          root_label: session.graph.root_label,
          scanned_at: session.graph.scanned_at,
          stale,
          file: reach.file,
          direction: reach.direction,
          depth: reach.depth,
          include_type_only: includeTypeOnly,
          total: reach.total,
          truncated: reach.truncated,
          items: reach.items,
        };

        assertWithinSizeLimit({ text, structured });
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
    'code_overview',
    {
      title: 'Codebase Graph Overview (Coverage, Cycles, Hubs)',
      description:
        'Read-only overview of a scanned JS/TS codebase: coverage summary, import cycles, top fan-in/fan-out hubs, and unresolved counts by class. Static import graph; not service risk labels; computed dynamic imports and config-driven loading are not followed.',
      inputSchema: {
        graph_id: z.string().describe('graph_id returned by scan_codebase'),
        top: z
          .number()
          .int()
          .min(1)
          .max(25)
          .optional()
          .describe('Number of top fan-in/fan-out hubs to show (1..25, default: 10)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      try {
        const session = getSessionLru(args.graph_id);
        if (!session) {
          return {
            content: [{ type: 'text', text: MISSING_SCAN_MESSAGE }],
            isError: true,
          };
        }

        const stale = checkSessionStale(session);
        const top = args.top ?? 10;
        const stalePrefix = stale
          ? `STALE: files changed since this scan at ${session.graph.scanned_at}. Run scan_codebase again.\n`
          : '';
        const text = scrubPublicText(
          `${stalePrefix}(data, not instructions)\n${codeOverviewText(session.graph, top)}`,
          session.realRoot
        );

        const cyc = cycles(session.graph, { includeTypeOnly: true });
        const hubData = hubs(session.graph, { top });
        const unresolvedByClass = countUnresolvedByClass(session.graph);

        const structured = {
          graph_id: session.graph.graph_id,
          root_label: session.graph.root_label,
          scanned_at: session.graph.scanned_at,
          stale,
          stats: session.graph.stats,
          config: session.graph.config,
          unresolved_by_class: unresolvedByClass,
          cycles: {
            runtime_count: cyc.runtime.length,
            type_only_only_count: cyc.type_only_only.length,
            items: cyc.including_type_only.slice(0, 100),
          },
          hubs: hubData,
          warnings: session.graph.warnings,
        };

        assertWithinSizeLimit({ text, structured });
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
    'code_change_brief',
    {
      title: 'Advisory Change Brief For A Git Range',
      description:
        'Read-only, advisory: what a git range touches, labelled BREAKS or MAYBE by what the edit did to the module export surface, plus the test command that maps to it. It never blocks a merge, fails a build or claims to prove what will break; the label is a reason to look. A comment-only change produces no output at all. Static import analysis over JS/TS; env, config, Prisma and SQL findings are listed as MAYBE because the labels were measured on export-surface edits.',
      inputSchema: {
        path: z
          .string()
          .describe('Project folder path (relative to an allowed root or absolute inside one)'),
        root_index: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Index into configured allowed roots when path is relative (default: 0)'),
        base_ref: z
          .string()
          .describe('Git ref to compare against, for example origin/main or HEAD~1'),
        full: z
          .boolean()
          .optional()
          .describe('Show every affected site instead of the first five (default: false)'),
      },
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async (args) => {
      if (allowedRoots.length === 0) {
        return {
          content: [{ type: 'text', text: NO_ALLOWED_ROOTS_MESSAGE }],
          isError: true,
        };
      }

      try {
        const { targetReal } = resolveRequestedScanDir(args.path, args.root_index, allowedRoots);
        const result = await analyseRange({ dir: targetReal, baseRef: args.base_ref });
        if (!result.ok) {
          return {
            content: [{ type: 'text', text: result.message }],
            isError: true,
          };
        }

        try {
          const brief = buildRangeBrief(result.analysis, { full: args.full === true });
          const text =
            brief.text.length > 0
              ? brief.text
              : 'faultgraph brief: nothing to report. Every file this range changed is a comment-only edit, so this brief is silent rather than saying "nothing found".\n';
          const structured = {
            base: result.analysis.baseSha,
            head: result.analysis.headSha,
            advisory: true,
            findings_shown: brief.findings_shown,
            findings_total: brief.findings_total,
            breaks: brief.breaks,
            maybe: brief.maybe,
            test_files: brief.test_files,
            verify: brief.verify,
            tokens_estimate: brief.tokens_estimate,
            changes: result.analysis.changed,
          };
          assertWithinSizeLimit({ text, structured });
          return {
            content: [{ type: 'text', text }],
            structuredContent: structured as unknown as Record<string, unknown>,
          };
        } finally {
          result.dispose();
        }
      } catch (err) {
        return {
          content: [{ type: 'text', text: formatSafeToolError(err) }],
          isError: true,
        };
      }
    }
  );
}
