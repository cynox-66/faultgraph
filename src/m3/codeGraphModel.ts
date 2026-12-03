import {
  createUploadedCodeSession,
  type CodeMapSession,
  type MapSession,
} from '../core/mapSession.js';
import { cycles, importedBy, imports } from '../code/analyze.js';
import { CODE_LIMITS, CODEGRAPH_SCHEMA } from '../code/limits.js';
import type {
  CodeGraph,
  CodeGraphEdge,
  CodeGraphFile,
  CodeGraphValidationError,
  EdgeKind,
} from '../code/types.js';
import { compareLex, validateCodeGraph } from '../code/validate.js';

export type CodeLoadOutcome =
  | {
      ok: true;
      session: CodeMapSession;
    }
  | {
      ok: false;
      headline: string;
      lines: string[];
      moreCount: number;
      truncated: boolean;
    };

export interface OfferMapSwitchState {
  incoming: MapSession;
  message: string;
}

export interface CodeFocusNode {
  id: string;
  label: string;
  role: 'selected' | 'importer' | 'import';
  depth: number;
  inCycle: boolean;
  runtimeReachable: boolean;
  x: number;
  y: number;
}

export interface CodeFocusEdge {
  id: string;
  source: string;
  target: string;
  kind: EdgeKind;
  typeOnly: boolean;
  dynamic: boolean;
  line: number;
  inCycle: boolean;
}

export interface CodeFocusGraph {
  selectedId: string;
  nodes: CodeFocusNode[];
  edges: CodeFocusEdge[];
  totalNodesBeforeCap: number;
  capped: boolean;
  nodeCap: number;
  cycleMembers: Set<string>;
}

export interface CodeFocusOptions {
  depth?: number;
  includeImports?: boolean;
  includeTypeOnly?: boolean;
  includeDynamic?: boolean;
  nodeCap?: number;
}

export interface FilteredCodeFiles {
  items: CodeGraphFile[];
  totalMatching: number;
  truncated: boolean;
}

export function checkCodeFileSizeBeforeRead(
  fileName: string,
  sizeBytes: number,
  maxBytes: number = CODE_LIMITS.maxSerializedBytes
): string | null {
  if (sizeBytes > maxBytes) {
    const mib = (sizeBytes / (1024 * 1024)).toFixed(2);
    const limitMib = (maxBytes / (1024 * 1024)).toFixed(0);
    return `File "${fileName}" is ${mib} MiB, exceeding the ${limitMib} MiB limit.`;
  }
  return null;
}

export function formatCodeLoadErrorList(
  errors: readonly CodeGraphValidationError[],
  truncated: boolean,
  maxDisplay = 20
): { lines: string[]; moreCount: number } {
  const shown = errors
    .slice(0, maxDisplay)
    .map((e) =>
      e.index > 0
        ? `[${e.section} #${e.index}] ${e.message}`
        : `[${e.section}] ${e.message}`
    );
  const moreCount = Math.max(0, errors.length - shown.length);
  if (moreCount > 0 || truncated) {
    const suffix = truncated
      ? `(+${moreCount} more; error list truncated at ${CODE_LIMITS.maxErrors})`
      : `(+${moreCount} more)`;
    shown.push(suffix);
  }
  return { lines: shown, moreCount };
}

/**
 * Pure browser-side codegraph parser & strict validator.
 * Rejects oversized files before JSON.parse and detects service snapshots dropped into Codebase mode.
 */
export function parseAndValidateUploadedCodeGraph(
  fileName: string,
  fileSizeBytes: number,
  text: string,
  loadedAt = new Date().toISOString()
): CodeLoadOutcome {
  const sizeErr = checkCodeFileSizeBeforeRead(
    fileName,
    fileSizeBytes,
    CODE_LIMITS.maxSerializedBytes
  );
  if (sizeErr) {
    return {
      ok: false,
      headline: 'Codegraph file could not be loaded.',
      lines: [sizeErr],
      moreCount: 0,
      truncated: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: unknown) {
    return {
      ok: false,
      headline: `Invalid JSON in "${fileName}".`,
      lines: [err instanceof Error ? err.message : String(err)],
      moreCount: 0,
      truncated: false,
    };
  }

  if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
    const obj = parsed as Record<string, unknown>;
    if (
      obj.schema !== CODEGRAPH_SCHEMA &&
      typeof obj.snapshot_id === 'string' &&
      Array.isArray(obj.components)
    ) {
      return {
        ok: false,
        headline: `Wrong map type for Codebase map ("${fileName}").`,
        lines: ['This looks like a service snapshot. Switch to Service map.'],
        moreCount: 0,
        truncated: false,
      };
    }
  }

  const res = validateCodeGraph(parsed);
  if (!res.ok) {
    const formatted = formatCodeLoadErrorList(res.errors, res.truncated, 20);
    return {
      ok: false,
      headline: `Validation failed for "${fileName}" (${res.errors.length}${res.truncated ? '+' : ''} issue(s)).`,
      lines: formatted.lines,
      moreCount: formatted.moreCount,
      truncated: res.truncated,
    };
  }

  return {
    ok: true,
    session: createUploadedCodeSession(res.graph, fileName, loadedAt),
  };
}

/**
 * Pure banner state helper for `offerMapSwitch(session)`.
 * Never silently switches; returns null if the incoming session matches the current one.
 */
export function createOfferMapSwitchState(
  incoming: MapSession,
  current: MapSession
): OfferMapSwitchState | null {
  if (incoming.kind === current.kind && incoming.id === current.id) {
    return null;
  }
  return {
    incoming,
    message: `${incoming.source.label} produced map ${incoming.id}; you are viewing ${current.id}.`,
  };
}

export function filterCodeFiles(
  files: readonly CodeGraphFile[],
  query: string,
  maxRows = 500
): FilteredCodeFiles {
  const q = query.trim().toLowerCase();
  const matching = q
    ? files.filter((f) => f.id.toLowerCase().includes(q))
    : [...files];
  const truncated = matching.length > maxRows;
  return {
    items: truncated ? matching.slice(0, maxRows) : matching,
    totalMatching: matching.length,
    truncated,
  };
}

function shortFileLabel(id: string, inCycle: boolean): string {
  const parts = id.split('/');
  const base =
    parts.length <= 2
      ? id
      : `${parts[parts.length - 2]}/${parts[parts.length - 1]}`;
  return inCycle ? `${base}\n[in cycle]` : base;
}

/**
 * Builds a bounded, deterministic focus subgraph around `selectedFileId`.
 * Layout places importers on the left, selected file at x=0, and direct imports on the right
 * so every edge arrow naturally points left-to-right (importer -> imported).
 */
export function buildCodeFocusGraph(
  graph: CodeGraph,
  selectedFileId: string,
  opts: CodeFocusOptions = {}
): CodeFocusGraph {
  const depth = Math.max(1, Math.min(4, Math.floor(opts.depth ?? 2)));
  const includeImports = opts.includeImports ?? true;
  const includeTypeOnly = opts.includeTypeOnly ?? true;
  const includeDynamic = opts.includeDynamic ?? true;
  const nodeCap = Math.max(10, Math.min(1500, Math.floor(opts.nodeCap ?? 150)));

  const cycRes = cycles(graph, { includeTypeOnly });
  const cycleMembers = new Set<string>();
  const cycleMemberPairs = new Set<string>();
  for (const c of cycRes.including_type_only) {
    for (const m of c.members) {
      cycleMembers.add(m);
    }
    const memberSet = new Set(c.members);
    for (const e of graph.edges) {
      if (!includeTypeOnly && e.type_only) continue;
      if (memberSet.has(e.from) && memberSet.has(e.to)) {
        cycleMemberPairs.add(`${e.from}\0${e.to}`);
      }
    }
  }

  const byRes = importedBy(graph, selectedFileId, {
    depth,
    includeTypeOnly,
    includeDynamic,
    maxResults: CODE_LIMITS.maxFiles,
  });

  const impRes = includeImports
    ? imports(graph, selectedFileId, {
        depth: 1,
        includeTypeOnly,
        includeDynamic,
        maxResults: CODE_LIMITS.maxFiles,
      })
    : { items: [] };

  // Priority order for node inclusion when capping:
  // 1) selected file, 2) depth-1 importers, 3) depth-1 imports, 4) deeper importers by depth.
  interface CandidateNode {
    id: string;
    role: 'selected' | 'importer' | 'import';
    depth: number;
    runtimeReachable: boolean;
    column: number; // negative = importer (left), 0 = selected, +1 = direct import (right)
  }

  const seen = new Map<string, CandidateNode>();
  seen.set(selectedFileId, {
    id: selectedFileId,
    role: 'selected',
    depth: 0,
    runtimeReachable: true,
    column: 0,
  });

  const orderedCandidates: CandidateNode[] = [seen.get(selectedFileId)!];

  const directImporters = byRes.items.filter((i) => i.depth === 1);
  for (const item of directImporters) {
    if (seen.has(item.id)) continue;
    const c: CandidateNode = {
      id: item.id,
      role: 'importer',
      depth: 1,
      runtimeReachable: item.runtime_reachable,
      column: -1,
    };
    seen.set(item.id, c);
    orderedCandidates.push(c);
  }

  for (const item of impRes.items) {
    if (seen.has(item.id)) continue;
    const c: CandidateNode = {
      id: item.id,
      role: 'import',
      depth: 1,
      runtimeReachable: item.runtime_reachable,
      column: 1,
    };
    seen.set(item.id, c);
    orderedCandidates.push(c);
  }

  const deeperImporters = byRes.items.filter((i) => i.depth > 1);
  for (const item of deeperImporters) {
    if (seen.has(item.id)) continue;
    const c: CandidateNode = {
      id: item.id,
      role: 'importer',
      depth: item.depth,
      runtimeReachable: item.runtime_reachable,
      column: -item.depth,
    };
    seen.set(item.id, c);
    orderedCandidates.push(c);
  }

  const totalNodesBeforeCap = orderedCandidates.length;
  const capped = totalNodesBeforeCap > nodeCap;
  const kept = capped ? orderedCandidates.slice(0, nodeCap) : orderedCandidates;
  const keptIds = new Set(kept.map((n) => n.id));

  // Group kept nodes by column and lay them out deterministically.
  const byCol = new Map<number, CandidateNode[]>();
  for (const node of kept) {
    let list = byCol.get(node.column);
    if (!list) {
      list = [];
      byCol.set(node.column, list);
    }
    list.push(node);
  }

  const colSpacingX = 240;
  const rowSpacingY = 74;
  const focusNodes: CodeFocusNode[] = [];

  for (const [col, list] of [...byCol.entries()].sort((a, b) => a[0] - b[0])) {
    list.sort((a, b) => compareLex(a.id, b.id));
    const offsetY = ((list.length - 1) * rowSpacingY) / 2;
    for (let i = 0; i < list.length; i++) {
      const n = list[i];
      const inCycle = cycleMembers.has(n.id);
      focusNodes.push({
        id: n.id,
        label: shortFileLabel(n.id, inCycle),
        role: n.role,
        depth: n.depth,
        inCycle,
        runtimeReachable: n.runtimeReachable,
        x: col * colSpacingX,
        y: i * rowSpacingY - offsetY,
      });
    }
  }

  // Deduplicate visual edges between the same (from, to) preferring runtime over type-only.
  const edgeByPair = new Map<string, CodeGraphEdge>();
  for (const e of graph.edges) {
    if (!includeTypeOnly && e.type_only) continue;
    if (!includeDynamic && e.kind === 'dynamic-import') continue;
    if (!keptIds.has(e.from) || !keptIds.has(e.to)) continue;
    const key = `${e.from}\0${e.to}`;
    const prev = edgeByPair.get(key);
    if (!prev || (prev.type_only && !e.type_only)) {
      edgeByPair.set(key, e);
    }
  }

  const focusEdges: CodeFocusEdge[] = [...edgeByPair.values()]
    .sort((a, b) => {
      const c1 = compareLex(a.from, b.from);
      return c1 !== 0 ? c1 : compareLex(a.to, b.to);
    })
    .map((e, idx) => ({
      id: `ce-${idx}`,
      source: e.from,
      target: e.to,
      kind: e.kind,
      typeOnly: e.type_only,
      dynamic: e.kind === 'dynamic-import',
      line: e.line,
      inCycle: cycleMemberPairs.has(`${e.from}\0${e.to}`),
    }));

  return {
    selectedId: selectedFileId,
    nodes: focusNodes,
    edges: focusEdges,
    totalNodesBeforeCap,
    capped,
    nodeCap,
    cycleMembers,
  };
}
