import { hasIncompleteScanNotice } from '../core/mapSession.js';
import { CODE_LIMITS } from './limits.js';
import type { CodeGraph, CodeGraphEdge, EdgeKind, UnresolvedClass } from './types.js';
import { compareLex, sanitizeDisplayText } from './validate.js';

export const CODE_DISCLAIMER_LINE =
  'Static import analysis. This is not a service risk label or an outage prediction.';

export const CODE_NOT_FOLLOWED_LINE =
  'Not followed: computed dynamic imports, bundler or test-runner config, import.meta.glob, plugin loading, and anything outside the supported languages.';

export const TEST_PATH_HEURISTIC_RE =
  /(^|\/)(test|tests|__tests__|spec)(\/|$)|\.(test|spec)\./i;

export type ReachDirection = 'imported_by' | 'imports';

export interface ReachOptions {
  depth?: number;
  includeTypeOnly?: boolean;
  includeDynamic?: boolean;
  maxResults?: number;
}

export interface ReachItem {
  id: string;
  depth: number;
  via: EdgeKind;
  runtime_reachable: boolean;
  path: string[];
}

export interface ReachResult {
  file: string;
  direction: ReachDirection;
  depth: number;
  items: ReachItem[];
  total: number;
  truncated: boolean;
}

export interface CycleComponent {
  members: string[];
  example_path: string[];
  type_only_cycle: boolean;
}

export interface CyclesResult {
  runtime: CycleComponent[];
  including_type_only: CycleComponent[];
  type_only_only: CycleComponent[];
}

export interface HubEntry {
  id: string;
  fan_in: number;
  fan_out: number;
  transitive_importers?: number;
}

export interface HubsResult {
  top_fan_in: HubEntry[];
  top_fan_out: HubEntry[];
}

export interface ReviewItem {
  id: string;
  depth: number;
  runtime_reachable: boolean;
  looks_like_test: boolean;
  path: string[];
}

export interface ReviewListResult {
  file: string;
  direct: ReviewItem[];
  deeper_counts: Array<{ depth: number; count: number }>;
  deeper: ReviewItem[];
  truncated: boolean;
}

function cleanData(text: string, maxLen = 200): string {
  return sanitizeDisplayText(text, maxLen);
}

export function looksLikeTestPath(fileId: string): boolean {
  return TEST_PATH_HEURISTIC_RE.test(fileId);
}

function findCloseMatches(files: readonly string[], query: string, limit = 5): string[] {
  const qLower = query.toLowerCase();
  const qBase = qLower.split('/').pop() ?? qLower;
  const scored: Array<{ id: string; score: number }> = [];

  for (const id of files) {
    const idLower = id.toLowerCase();
    const idBase = idLower.split('/').pop() ?? idLower;
    let score = 0;
    if (idBase === qBase) score += 100;
    else if (idBase.includes(qBase) || qBase.includes(idBase)) score += 60;
    if (idLower.includes(qLower)) score += 50;
    const qParts = qLower.split(/[^a-z0-9]+/).filter(Boolean);
    for (const part of qParts) {
      if (part.length >= 2 && idLower.includes(part)) score += 10;
    }
    if (score > 0) scored.push({ id, score });
  }

  scored.sort((a, b) => (b.score !== a.score ? b.score - a.score : compareLex(a.id, b.id)));
  return scored.slice(0, limit).map((s) => s.id);
}

function assertFileExists(graph: CodeGraph, fileId: string): void {
  const exists = graph.files.some((f) => f.id === fileId);
  if (exists) return;

  const matches = findCloseMatches(
    graph.files.map((f) => f.id),
    fileId,
    5
  );
  const suggestion =
    matches.length > 0
      ? ` Close matches: ${matches.map((m) => cleanData(m, 120)).join(', ')}`
      : '';
  throw new Error(`Unknown file "${cleanData(fileId, 120)}" in codegraph "${graph.graph_id}".${suggestion}`);
}

interface AdjacencyStep {
  neighbor: string;
  kind: EdgeKind;
  type_only: boolean;
}

function buildAdjacency(
  graph: CodeGraph,
  direction: ReachDirection,
  includeTypeOnly: boolean,
  includeDynamic: boolean
): Map<string, AdjacencyStep[]> {
  const adj = new Map<string, AdjacencyStep[]>();
  const edgeOrder: Record<EdgeKind, number> = {
    import: 0,
    'export-from': 1,
    'side-effect-import': 2,
    require: 3,
    'import-equals': 4,
    'dynamic-import': 5,
    'type-import-expr': 6,
    'triple-slash': 7,
  };

  for (const e of graph.edges) {
    if (!includeTypeOnly && e.type_only) continue;
    if (!includeDynamic && e.kind === 'dynamic-import') continue;
    const src = direction === 'imports' ? e.from : e.to;
    const dst = direction === 'imports' ? e.to : e.from;
    let list = adj.get(src);
    if (!list) {
      list = [];
      adj.set(src, list);
    }
    list.push({ neighbor: dst, kind: e.kind, type_only: e.type_only });
  }

  for (const list of adj.values()) {
    list.sort((a, b) => {
      const c = compareLex(a.neighbor, b.neighbor);
      if (c !== 0) return c;
      if (a.type_only !== b.type_only) return a.type_only ? 1 : -1;
      return edgeOrder[a.kind] - edgeOrder[b.kind];
    });
  }

  return adj;
}

function bfsReach(
  adj: ReadonlyMap<string, AdjacencyStep[]>,
  startId: string,
  maxDepth: number
): Map<string, { depth: number; via: EdgeKind; path: string[] }> {
  const found = new Map<string, { depth: number; via: EdgeKind; path: string[] }>();
  const visited = new Set<string>([startId]);
  let frontier: Array<{ id: string; depth: number; path: string[] }> = [
    { id: startId, depth: 0, path: [startId] },
  ];

  while (frontier.length > 0) {
    const nextFrontier: Array<{ id: string; depth: number; path: string[] }> = [];
    // Sort current frontier by id so shortest-path tie breaks strictly by smallest id at every step.
    frontier.sort((a, b) => compareLex(a.id, b.id));

    for (const current of frontier) {
      if (current.depth >= maxDepth) continue;
      const neighbors = adj.get(current.id);
      if (!neighbors) continue;

      const seenStep = new Set<string>();
      for (const step of neighbors) {
        if (seenStep.has(step.neighbor)) continue;
        seenStep.add(step.neighbor);

        if (visited.has(step.neighbor)) continue;
        visited.add(step.neighbor);

        const nextDepth = current.depth + 1;
        const nextPath = [...current.path, step.neighbor];
        found.set(step.neighbor, {
          depth: nextDepth,
          via: step.kind,
          path: nextPath,
        });
        nextFrontier.push({ id: step.neighbor, depth: nextDepth, path: nextPath });
      }
    }
    frontier = nextFrontier;
  }

  return found;
}

function computeReach(
  graph: CodeGraph,
  fileId: string,
  direction: ReachDirection,
  opts: ReachOptions = {}
): ReachResult {
  assertFileExists(graph, fileId);

  const depth = Math.max(1, Math.floor(opts.depth ?? 2));
  const includeTypeOnly = opts.includeTypeOnly ?? true;
  const includeDynamic = opts.includeDynamic ?? true;
  const maxResults = Math.max(1, Math.min(CODE_LIMITS.maxListOutput, Math.floor(opts.maxResults ?? CODE_LIMITS.maxListOutput)));

  // Runtime-only pass (always runs; determines runtime_reachable independently of traversal order).
  const runtimeAdj = buildAdjacency(graph, direction, false, includeDynamic);
  const runtimeMap = bfsReach(runtimeAdj, fileId, depth);

  let fullMap = runtimeMap;
  if (includeTypeOnly) {
    const allAdj = buildAdjacency(graph, direction, true, includeDynamic);
    fullMap = bfsReach(allAdj, fileId, depth);
  }

  const allItems: ReachItem[] = [...fullMap.entries()]
    .map(([id, info]) => ({
      id,
      depth: info.depth,
      via: info.via,
      runtime_reachable: runtimeMap.has(id),
      path: info.path,
    }))
    .sort((a, b) => (a.depth !== b.depth ? a.depth - b.depth : compareLex(a.id, b.id)));

  const truncated = allItems.length > maxResults;
  return {
    file: fileId,
    direction,
    depth,
    items: truncated ? allItems.slice(0, maxResults) : allItems,
    total: allItems.length,
    truncated,
  };
}

/** Files that import `fileId` directly or indirectly (walks edges backwards). */
export function importedBy(
  graph: CodeGraph,
  fileId: string,
  opts: ReachOptions = {}
): ReachResult {
  return computeReach(graph, fileId, 'imported_by', opts);
}

/** Files imported by `fileId` directly or indirectly (walks edges forwards). */
export function imports(
  graph: CodeGraph,
  fileId: string,
  opts: ReachOptions = {}
): ReachResult {
  return computeReach(graph, fileId, 'imports', opts);
}

function findExampleCyclePath(
  members: readonly string[],
  adj: ReadonlyMap<string, string[]>
): string[] {
  const memberSet = new Set<string>(members);
  const start = members[0];
  if (members.length === 1) {
    return [start, start];
  }

  // Iterative BFS from start to find shortest cycle back to start inside SCC.
  const parent = new Map<string, string>();
  const queue: string[] = [];
  const visited = new Set<string>();

  const firstNeighbors = (adj.get(start) ?? []).filter((n) => memberSet.has(n));
  for (const n of firstNeighbors) {
    if (n === start) return [start, start];
    if (!visited.has(n)) {
      visited.add(n);
      parent.set(n, start);
      queue.push(n);
    }
  }

  let head = 0;
  while (head < queue.length) {
    const cur = queue[head++];
    const nexts = (adj.get(cur) ?? []).filter((n) => memberSet.has(n));
    for (const n of nexts) {
      if (n === start) {
        const rev: string[] = [start, cur];
        let p = parent.get(cur);
        while (p !== undefined) {
          rev.push(p);
          if (p === start) break;
          p = parent.get(p);
        }
        return rev.reverse();
      }
      if (!visited.has(n)) {
        visited.add(n);
        parent.set(n, cur);
        queue.push(n);
      }
    }
  }

  return [...members, start];
}

/**
 * Iterative Tarjan strongly connected components (zero recursion; safe for 50,000+ node graphs).
 */
function findSccsIterative(
  nodes: readonly string[],
  edges: readonly CodeGraphEdge[],
  includeTypeOnly: boolean
): CycleComponent[] {
  const adj = new Map<string, string[]>();
  const selfLoopNodes = new Set<string>();

  for (const e of edges) {
    if (!includeTypeOnly && e.type_only) continue;
    if (e.from === e.to) selfLoopNodes.add(e.from);
    let list = adj.get(e.from);
    if (!list) {
      list = [];
      adj.set(e.from, list);
    }
    list.push(e.to);
  }
  for (const [k, list] of adj.entries()) {
    const dedup = [...new Set(list)].sort(compareLex);
    adj.set(k, dedup);
  }

  const indexMap = new Map<string, number>();
  const lowlink = new Map<string, number>();
  const onStack = new Set<string>();
  const tarjanStack: string[] = [];
  let nextIndex = 0;

  const components: CycleComponent[] = [];

  for (const startNode of nodes) {
    if (indexMap.has(startNode)) continue;

    // Explicit call-frame stack for iterative DFS.
    const frames: Array<{ node: string; neighbors: string[]; edgeIdx: number }> = [
      { node: startNode, neighbors: adj.get(startNode) ?? [], edgeIdx: 0 },
    ];
    indexMap.set(startNode, nextIndex);
    lowlink.set(startNode, nextIndex);
    nextIndex += 1;
    tarjanStack.push(startNode);
    onStack.add(startNode);

    while (frames.length > 0) {
      const top = frames[frames.length - 1];
      if (top.edgeIdx < top.neighbors.length) {
        const w = top.neighbors[top.edgeIdx++];
        if (!indexMap.has(w)) {
          indexMap.set(w, nextIndex);
          lowlink.set(w, nextIndex);
          nextIndex += 1;
          tarjanStack.push(w);
          onStack.add(w);
          frames.push({ node: w, neighbors: adj.get(w) ?? [], edgeIdx: 0 });
        } else if (onStack.has(w)) {
          const curLow = lowlink.get(top.node)!;
          const wIdx = indexMap.get(w)!;
          if (wIdx < curLow) lowlink.set(top.node, wIdx);
        }
      } else {
        frames.pop();
        if (frames.length > 0) {
          const parentFrame = frames[frames.length - 1];
          const pLow = lowlink.get(parentFrame.node)!;
          const cLow = lowlink.get(top.node)!;
          if (cLow < pLow) lowlink.set(parentFrame.node, cLow);
        }

        if (lowlink.get(top.node) === indexMap.get(top.node)) {
          const members: string[] = [];
          while (tarjanStack.length > 0) {
            const popped = tarjanStack.pop()!;
            onStack.delete(popped);
            members.push(popped);
            if (popped === top.node) break;
          }
          members.sort(compareLex);
          if (members.length >= 2 || (members.length === 1 && selfLoopNodes.has(members[0]))) {
            components.push({
              members,
              example_path: findExampleCyclePath(members, adj),
              type_only_cycle: false,
            });
          }
        }
      }
    }
  }

  components.sort((a, b) =>
    b.members.length !== a.members.length
      ? b.members.length - a.members.length
      : compareLex(a.members[0], b.members[0])
  );
  return components;
}

export function cycles(
  graph: CodeGraph,
  opts: { includeTypeOnly?: boolean } = {}
): CyclesResult {
  const nodes = graph.files.map((f) => f.id);
  const runtime = findSccsIterative(nodes, graph.edges, false);

  if (opts.includeTypeOnly === false) {
    return {
      runtime,
      including_type_only: runtime,
      type_only_only: [],
    };
  }

  const allCycles = findSccsIterative(nodes, graph.edges, true);
  const runtimeKeySet = new Set(runtime.map((c) => c.members.join('\0')));

  const includingTypeOnly = allCycles.map((c) => ({
    ...c,
    type_only_cycle: !runtimeKeySet.has(c.members.join('\0')),
  }));

  const typeOnlyOnly = includingTypeOnly.filter((c) => c.type_only_cycle);

  return {
    runtime,
    including_type_only: includingTypeOnly,
    type_only_only: typeOnlyOnly,
  };
}

export function hubs(graph: CodeGraph, opts: { top?: number } = {}): HubsResult {
  const top = Math.max(1, Math.min(CODE_LIMITS.maxListOutput, Math.floor(opts.top ?? 10)));
  const fanInMap = new Map<string, Set<string>>();
  const fanOutMap = new Map<string, Set<string>>();

  for (const f of graph.files) {
    fanInMap.set(f.id, new Set<string>());
    fanOutMap.set(f.id, new Set<string>());
  }
  for (const e of graph.edges) {
    if (e.from === e.to) continue;
    fanOutMap.get(e.from)?.add(e.to);
    fanInMap.get(e.to)?.add(e.from);
  }

  const allEntries: HubEntry[] = graph.files.map((f) => ({
    id: f.id,
    fan_in: fanInMap.get(f.id)?.size ?? 0,
    fan_out: fanOutMap.get(f.id)?.size ?? 0,
  }));

  const topFanIn = [...allEntries]
    .filter((e) => e.fan_in > 0)
    .sort((a, b) => (b.fan_in !== a.fan_in ? b.fan_in - a.fan_in : compareLex(a.id, b.id)))
    .slice(0, top);

  // Reverse BFS for transitive importer count on top fan-in hubs (capped by file count).
  for (const hub of topFanIn) {
    const visited = new Set<string>([hub.id]);
    const queue: string[] = [hub.id];
    let head = 0;
    while (head < queue.length && visited.size <= CODE_LIMITS.maxFiles) {
      const cur = queue[head++];
      const importers = fanInMap.get(cur);
      if (!importers) continue;
      for (const imp of importers) {
        if (!visited.has(imp)) {
          visited.add(imp);
          queue.push(imp);
        }
      }
    }
    hub.transitive_importers = visited.size - 1;
  }

  const topFanOut = [...allEntries]
    .filter((e) => e.fan_out > 0)
    .sort((a, b) => (b.fan_out !== a.fan_out ? b.fan_out - a.fan_out : compareLex(a.id, b.id)))
    .slice(0, top);

  return {
    top_fan_in: topFanIn,
    top_fan_out: topFanOut,
  };
}

export function reviewList(
  graph: CodeGraph,
  fileId: string,
  opts: ReachOptions = {}
): ReviewListResult {
  const reach = importedBy(graph, fileId, opts);
  const direct: ReviewItem[] = [];
  const deeper: ReviewItem[] = [];
  const depthCountMap = new Map<number, number>();

  for (const item of reach.items) {
    const entry: ReviewItem = {
      id: item.id,
      depth: item.depth,
      runtime_reachable: item.runtime_reachable,
      looks_like_test: looksLikeTestPath(item.id),
      path: item.path,
    };
    if (item.depth === 1) {
      direct.push(entry);
    } else {
      deeper.push(entry);
      depthCountMap.set(item.depth, (depthCountMap.get(item.depth) ?? 0) + 1);
    }
  }

  const deeperCounts = [...depthCountMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([depth, count]) => ({ depth, count }));

  return {
    file: fileId,
    direct,
    deeper_counts: deeperCounts,
    deeper,
    truncated: reach.truncated,
  };
}

/** The condition every bucket in the reach result depends on. */
export const REACH_CONDITION_LINE =
  'This is what happens if you change what this file exports. A body-only edit breaks nobody.';

export interface ReachBucketEntry {
  id: string;
  depth: number;
  /** runtime: a runtime import sits on every path to it. type-check: every path to it is type-only. */
  kind: 'runtime' | 'type-check';
  path: string[];
  looks_like_test: boolean;
}

export interface ReachBuckets {
  file: string;
  condition: string;
  breaks: ReachBucketEntry[];
  downstream: ReachBucketEntry[];
  no_path: { files: number; unresolved: number };
  truncated: boolean;
}

/**
 * Three buckets over the existing import graph, for the no-diff case.
 * - breaks: direct importers (depth 1). They hold a binding from this file, so a change to what it
 *   exports lands on them first.
 * - downstream: importers at depth 2 and up, ordered by depth, each with the chain that connects them.
 *   They break only if a file in between passes the change through, so they are weaker than breaks.
 * - no_path: scanned files with no static import path to this file. `unresolved` is the hole in it.
 */
export function reachBuckets(
  graph: CodeGraph,
  fileId: string,
  opts: ReachOptions = {}
): ReachBuckets {
  assertFileExists(graph, fileId);
  const reach = importedBy(graph, fileId, opts);

  const toEntry = (item: ReachItem): ReachBucketEntry => ({
    id: item.id,
    depth: item.depth,
    kind: item.runtime_reachable ? 'runtime' : 'type-check',
    path: item.path,
    looks_like_test: looksLikeTestPath(item.id),
  });

  const breaks = reach.items.filter((i) => i.depth === 1).map(toEntry);
  const downstream = reach.items
    .filter((i) => i.depth > 1)
    .map(toEntry)
    .sort((a, b) => (a.depth !== b.depth ? a.depth - b.depth : compareLex(a.id, b.id)));

  return {
    file: fileId,
    condition: REACH_CONDITION_LINE,
    breaks,
    downstream,
    no_path: {
      files: Math.max(0, graph.stats.files - 1 - reach.total),
      unresolved: graph.stats.unresolved,
    },
    truncated: reach.truncated,
  };
}

/** How a file was linked to the changed symbol. */
export type SymbolReason = 'direct' | 'reexported' | 'type-only';

export interface SymbolReachEntry {
  file: string;
  reason: SymbolReason;
  /** Symbol name as it reaches this file (the exported name at the hop that linked it). */
  symbol: string;
  /** Files the link passed through, changed file first. */
  via: string[];
  /** True when every hop on the way here was type-only. */
  type_only: boolean;
}

export interface SymbolReachResult {
  file: string;
  symbol: string;
  entries: SymbolReachEntry[];
  truncated: boolean;
  truncation_reason: string | null;
  /** Files visited by the walk, for budget reporting. */
  visited: number;
}

export interface SymbolReachOptions {
  /** Maximum (file, symbol) pairs to visit. Defaults to CODE_LIMITS.maxListOutput. */
  maxVisited?: number;
  /** Maximum entries to return. */
  maxEntries?: number;
}

interface ModuleIndex {
  /** specifier -> resolved target file, per importing file and line. */
  targetByLine: Map<string, string>;
  /** files that re-export `name` from `from` (resolved), keyed by `${from}#${name}`. */
  reexports: Map<string, { file: string; as: string; type_only: boolean }[]>;
  /** star re-exports: `from` -> files that `export * from` it. */
  starReexports: Map<string, { file: string; type_only: boolean }[]>;
  /** importers: `${target}#${importedName}` -> importers. */
  importers: Map<string, { file: string; type_only: boolean }[]>;
  /** namespace importers: target -> files importing a namespace. */
  namespaceImporters: Map<string, { file: string; accesses: Set<string>; escapes: boolean; type_only: boolean }[]>;
}

function buildModuleIndex(graph: CodeGraph): ModuleIndex {
  const targetByLine = new Map<string, string>();
  for (const e of graph.edges) {
    targetByLine.set(`${e.from}#${e.line}`, e.to);
  }
  const index: ModuleIndex = {
    targetByLine,
    reexports: new Map(),
    starReexports: new Map(),
    importers: new Map(),
    namespaceImporters: new Map(),
  };

  const add = <T>(map: Map<string, T[]>, key: string, value: T): void => {
    const arr = map.get(key);
    if (arr) arr.push(value);
    else map.set(key, [value]);
  };

  for (const file of graph.files) {
    const summary = file.module;
    if (!summary) continue;
    for (const imp of summary.imports) {
      const target = targetByLine.get(`${file.id}#${imp.line}`);
      if (!target) continue;
      if (imp.form === 'namespace') {
        add(index.namespaceImporters, target, {
          file: file.id,
          accesses: new Set(summary.namespace_accesses),
          escapes: summary.namespace_escapes,
          type_only: imp.type_only,
        });
        continue;
      }
      if (!imp.imported) continue;
      add(index.importers, `${target}#${imp.imported}`, {
        file: file.id,
        type_only: imp.type_only,
      });
    }
    for (const exp of summary.exports) {
      if (!exp.from) continue;
      const target = targetByLine.get(`${file.id}#${exp.line}`);
      if (!target) continue;
      if (exp.kind === 'reexport-star') {
        add(index.starReexports, target, { file: file.id, type_only: exp.type_only });
      } else if (exp.kind === 'reexport' && exp.imported) {
        add(index.reexports, `${target}#${exp.imported}`, {
          file: file.id,
          as: exp.name,
          type_only: exp.type_only,
        });
      }
    }
  }
  return index;
}

/**
 * Symbol-level reverse walk: who references `symbol` exported by `fileId`, following
 * re-export edges (barrels) with a visited set. Syntax only, no type checker.
 *
 * The budget is the only cap. There is no depth number: a hub file that blows the budget
 * reports why it stopped instead of silently cutting the list short.
 */
export function symbolReach(
  graph: CodeGraph,
  fileId: string,
  symbol: string,
  opts: SymbolReachOptions = {}
): SymbolReachResult {
  assertFileExists(graph, fileId);
  const maxVisited = Math.max(1, opts.maxVisited ?? CODE_LIMITS.maxListOutput);
  const maxEntries = Math.max(1, opts.maxEntries ?? CODE_LIMITS.maxListOutput);
  const index = buildModuleIndex(graph);

  const byFile = new Map<string, SymbolReachEntry>();
  const visited = new Set<string>();
  const queue: { file: string; symbol: string; via: string[]; typeOnly: boolean }[] = [
    { file: fileId, symbol, via: [fileId], typeOnly: false },
  ];
  let truncated = false;
  let truncationReason: string | null = null;

  while (queue.length > 0) {
    if (visited.size >= maxVisited) {
      truncated = true;
      truncationReason = `hit the ${maxVisited} symbol budget`;
      break;
    }
    const node = queue.shift()!;
    const key = `${node.file}#${node.symbol}`;
    if (visited.has(key)) continue;
    visited.add(key);

    const record = (
      file: string,
      reason: SymbolReason,
      linkedSymbol: string,
      via: string[],
      typeOnly: boolean
    ): void => {
      const existing = byFile.get(file);
      const candidate: SymbolReachEntry = {
        file,
        reason,
        symbol: linkedSymbol,
        via,
        type_only: typeOnly,
      };
      if (!existing) {
        byFile.set(file, candidate);
        return;
      }
      // Keep the strongest reason: direct beats reexported beats type-only.
      const rank = (r: SymbolReason): number => (r === 'direct' ? 3 : r === 'reexported' ? 2 : 1);
      if (rank(candidate.reason) > rank(existing.reason)) byFile.set(file, candidate);
      else if (rank(candidate.reason) === rank(existing.reason) && candidate.via.length < existing.via.length) {
        byFile.set(file, candidate);
      }
    };

    // 1) Direct importers of this file and symbol.
    for (const importer of index.importers.get(key) ?? []) {
      const typeOnly = node.typeOnly || importer.type_only;
      record(
        importer.file,
        typeOnly ? 'type-only' : node.via.length > 1 ? 'reexported' : 'direct',
        node.symbol,
        [...node.via, importer.file],
        typeOnly
      );
    }

    // 2) Namespace importers: `ns.foo` is a reference; an escaped namespace could be anything.
    for (const importer of index.namespaceImporters.get(node.file) ?? []) {
      if (!importer.accesses.has(node.symbol) && !importer.escapes) continue;
      const typeOnly = node.typeOnly || importer.type_only;
      record(
        importer.file,
        typeOnly ? 'type-only' : node.via.length > 1 ? 'reexported' : 'direct',
        node.symbol,
        [...node.via, importer.file],
        typeOnly
      );
    }

    // 3) Re-export hops: this file re-exports the symbol from somewhere, so keep walking outward
    //    under the name this file publishes.
    // A re-exporting file breaks too when the name it re-exports disappears, so it is an
    // answer in its own right, and the walk continues outward under the name it publishes.
    for (const re of index.reexports.get(key) ?? []) {
      const typeOnly = node.typeOnly || re.type_only;
      record(re.file, typeOnly ? 'type-only' : 'reexported', re.as, [...node.via, re.file], typeOnly);
      queue.push({ file: re.file, symbol: re.as, via: [...node.via, re.file], typeOnly });
    }
    // `export *` never re-exports a default.
    const starTargets = node.symbol === 'default' ? [] : index.starReexports.get(node.file) ?? [];
    for (const star of starTargets) {
      const typeOnly = node.typeOnly || star.type_only;
      record(star.file, typeOnly ? 'type-only' : 'reexported', node.symbol, [...node.via, star.file], typeOnly);
      queue.push({ file: star.file, symbol: node.symbol, via: [...node.via, star.file], typeOnly });
    }
  }

  const entries = [...byFile.values()]
    .sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0))
    .slice(0, maxEntries);

  return {
    file: fileId,
    symbol,
    entries,
    truncated,
    truncation_reason: truncationReason,
    visited: visited.size,
  };
}

export function isScanCoverageComplete(graph: CodeGraph): boolean {
  return (
    graph.config.paths_aliases_applied &&
    graph.config.tsconfig_errors.length === 0 &&
    !graph.stats.truncated &&
    graph.config.project_references_not_followed.length === 0
  );
}

export function countUnresolvedByClass(
  graph: CodeGraph
): Record<UnresolvedClass, number> {
  const counts: Record<UnresolvedClass, number> = {
    relative: 0,
    'bare-declared': 0,
    'bare-undeclared': 0,
    'workspace-package': 0,
    'computed-dynamic': 0,
    absolute: 0,
    'outside-root': 0,
  };
  for (const u of graph.unresolved) {
    counts[u.class] += 1;
  }
  return counts;
}

export function coverageSummary(graph: CodeGraph): string {
  const runtimeEdges = graph.stats.edges - graph.stats.type_only_edges;
  const unresolvedCounts = countUnresolvedByClass(graph);
  const complete = isScanCoverageComplete(graph);
  const hasNodeModulesNote = graph.warnings.some((w) => w.includes('node_modules is not present'));

  const lines: string[] = [
    `SCAN COVERAGE (${cleanData(graph.root_label, 120)} · ${graph.graph_id}):`,
    `- Files scanned: ${graph.stats.files} | Resolved edges: ${graph.stats.edges} (runtime ${runtimeEdges}, type-only ${graph.stats.type_only_edges}, dynamic ${graph.stats.dynamic_edges})`,
  ];

  if (graph.stats.declaration_imports > 0 || graph.stats.json_imports > 0) {
    lines.push(
      `- Non-graph local imports skipped: ${graph.stats.declaration_imports} .d.ts import(s), ${graph.stats.json_imports} .json import(s)`
    );
  }

  lines.push(
    `- Config: ${graph.config.tsconfig ?? 'none (ESNext/Bundler default)'} | Path aliases applied: ${graph.config.paths_aliases_applied ? 'yes' : 'no'} | tsconfig errors: ${graph.config.tsconfig_errors.length} | Project references not followed: ${graph.config.project_references_not_followed.length}`
  );

  if (graph.config.workspaces_detected) {
    lines.push(
      `- Workspaces detected: ${graph.config.workspace_packages.length} package(s) (${graph.config.workspace_packages.slice(0, 10).map((p) => cleanData(p, 60)).join(', ') || 'none named'})`
    );
  }

  if (graph.stats.unresolved > 0) {
    const parts: string[] = [];
    if (unresolvedCounts.relative > 0) {
      const meaning = complete
        ? 'likely a missing file or broken import'
        : "could not be resolved with this scan's settings";
      parts.push(`relative=${unresolvedCounts.relative} (${meaning})`);
    }
    if (unresolvedCounts['bare-declared'] > 0) {
      const meaning = hasNodeModulesNote
        ? 'declared, not resolved in this scan'
        : 'declared, resolution found no files inside the scan';
      parts.push(`bare-declared=${unresolvedCounts['bare-declared']} (${meaning})`);
    }
    if (unresolvedCounts['bare-undeclared'] > 0) {
      parts.push(
        `bare-undeclared=${unresolvedCounts['bare-undeclared']} (unknown bare specifier not in root package.json)`
      );
    }
    if (unresolvedCounts['workspace-package'] > 0) {
      parts.push(
        `workspace-package=${unresolvedCounts['workspace-package']} (workspace package: no entry point or subpath file found in the checkout)`
      );
    }
    if (unresolvedCounts['computed-dynamic'] > 0) {
      parts.push(
        `computed-dynamic=${unresolvedCounts['computed-dynamic']} (non-literal dynamic import, not followed)`
      );
    }
    if (unresolvedCounts.absolute > 0) {
      parts.push(`absolute=${unresolvedCounts.absolute} (absolute path specifier removed)`);
    }
    if (unresolvedCounts['outside-root'] > 0) {
      parts.push(`outside-root=${unresolvedCounts['outside-root']} (points outside scan root)`);
    }
    lines.push(`- Unresolved (${graph.stats.unresolved}): ${parts.join('; ')}`);
  } else {
    lines.push('- Unresolved: 0');
  }

  const skippedParts: string[] = [];
  if (graph.stats.parse_error_files > 0) {
    skippedParts.push(`parse-error files=${graph.stats.parse_error_files}`);
  }
  if (graph.skipped.symlinks > 0) skippedParts.push(`symlinks=${graph.skipped.symlinks}`);
  if (graph.skipped.over_file_cap > 0) skippedParts.push(`over-size files=${graph.skipped.over_file_cap}`);
  if (graph.skipped.declaration_files > 0) {
    skippedParts.push(`declaration files=${graph.skipped.declaration_files}`);
  }
  if (graph.skipped.unsupported_names > 0) {
    skippedParts.push(`unsupported names=${graph.skipped.unsupported_names}`);
  }
  if (graph.skipped.unsupported.length > 0) {
    const extList = graph.skipped.unsupported
      .slice(0, 12)
      .map((u) => `${u.ext}(${u.count})`)
      .join(', ');
    skippedParts.push(`unsupported extensions=[${extList}]`);
  }
  if (skippedParts.length > 0) {
    lines.push(`- Skipped / flagged: ${skippedParts.join('; ')}`);
  }

  if (graph.stats.truncated) {
    lines.push(
      '- TRUNCATED: This scan hit a hard limit and is NOT complete. Check warnings before drawing conclusions.'
    );
  }

  if (graph.config.tsconfig_errors.length > 0) {
    lines.push(
      `- tsconfig errors: ${graph.config.tsconfig_errors.slice(0, 5).map((e) => cleanData(e, 160)).join(' | ')}`
    );
  }

  if (graph.warnings.length > 0) {
    lines.push(
      `- Warnings: ${graph.warnings.slice(0, 8).map((w) => cleanData(w, 160)).join(' | ')}`
    );
  }

  lines.push(CODE_NOT_FOLLOWED_LINE);
  return `${lines.join('\n')}\n`;
}

export function codeOverviewText(graph: CodeGraph, top = 10): string {
  const cyc = cycles(graph, { includeTypeOnly: true });
  const h = hubs(graph, { top });
  const lines: string[] = [
    coverageSummary(graph).trimEnd(),
    '',
    `CYCLES (runtime ${cyc.runtime.length}, type-only-only ${cyc.type_only_only.length}):`,
  ];

  if (cyc.including_type_only.length === 0) {
    lines.push('- none detected');
  } else {
    const shown = cyc.including_type_only.slice(0, CODE_LIMITS.maxListOutput);
    for (const c of shown) {
      const tag = c.type_only_cycle ? '[type-only cycle]' : '[runtime cycle]';
      lines.push(
        `- ${tag} (${c.members.length} files): ${c.example_path.map((m) => cleanData(m, 120)).join(' -> ')}`
      );
    }
    if (cyc.including_type_only.length > shown.length) {
      lines.push(`(+${cyc.including_type_only.length - shown.length} more)`);
    }
  }

  lines.push('');
  lines.push(`TOP HUBS BY FAN-IN (top ${top}):`);
  if (h.top_fan_in.length === 0) {
    lines.push('- none');
  } else {
    for (const item of h.top_fan_in) {
      lines.push(
        `- ${cleanData(item.id, 140)} (direct importers: ${item.fan_in}, transitive importers: ${item.transitive_importers ?? 0}, imports: ${item.fan_out})`
      );
    }
  }

  lines.push('');
  lines.push(`TOP HUBS BY FAN-OUT (top ${top}):`);
  if (h.top_fan_out.length === 0) {
    lines.push('- none');
  } else {
    for (const item of h.top_fan_out) {
      lines.push(
        `- ${cleanData(item.id, 140)} (direct imports: ${item.fan_out}, direct importers: ${item.fan_in})`
      );
    }
  }

  lines.push('');
  lines.push(`BOUNDARY: ${CODE_DISCLAIMER_LINE}`);
  return `${lines.join('\n')}\n`;
}

export type ExportChangeKind = 'added' | 'removed' | 'renamed' | 'changed';

export interface ExportChange {
  file: string;
  kind: ExportChangeKind;
  /** Old name for removed/renamed/changed; the new name for added. */
  name: string;
  /** New name, for a rename. */
  to?: string;
  type_only: boolean;
}

export interface ModuleDiffResult {
  changes: ExportChange[];
  files_compared: number;
  only_in_old: string[];
  only_in_new: string[];
  summary: { added: number; removed: number; renamed: number; changed: number };
}

/**
 * Compares the export surface of two scans of the same tree. A rename is inferred when a
 * removed name and an added name in the same file share a signature; that is a heuristic,
 * and the only one in here.
 */
export function diffModules(oldGraph: CodeGraph, newGraph: CodeGraph): ModuleDiffResult {
  const changes: ExportChange[] = [];
  const onlyInOld: string[] = [];
  const onlyInNew: string[] = [];
  let filesCompared = 0;

  const oldFiles = new Map(oldGraph.files.map((f) => [f.id, f]));
  const newFiles = new Map(newGraph.files.map((f) => [f.id, f]));

  for (const [id, oldFile] of oldFiles) {
    const newFile = newFiles.get(id);
    if (!newFile) {
      onlyInOld.push(id);
      continue;
    }
    if (!oldFile.module && !newFile.module) continue;
    filesCompared += 1;
    const oldExports = new Map((oldFile.module?.exports ?? []).map((e) => [e.name, e]));
    const newExports = new Map((newFile.module?.exports ?? []).map((e) => [e.name, e]));

    const removed = [...oldExports.values()].filter((e) => !newExports.has(e.name));
    const added = [...newExports.values()].filter((e) => !oldExports.has(e.name));

    for (const exp of oldExports.values()) {
      const next = newExports.get(exp.name);
      if (!next) continue;
      if (exp.signature && next.signature && exp.signature !== next.signature) {
        changes.push({ file: id, kind: 'changed', name: exp.name, type_only: next.type_only });
      }
    }

    // A rename keeps the declaration shape and changes only the name, so compare the
    // signature with the exported name normalised out.
    const shape = (sig: string | undefined, name: string): string | null => {
      if (!sig) return null;
      return sig.split(new RegExp(`\\b${name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'g')).join('NAME');
    };
    const matchedAdded = new Set<string>();
    for (const gone of removed) {
      const goneShape = shape(gone.signature, gone.local ?? gone.name);
      const twin = added.find(
        (a) => !matchedAdded.has(a.name) && goneShape !== null && goneShape === shape(a.signature, a.local ?? a.name)
      );
      if (twin) {
        matchedAdded.add(twin.name);
        changes.push({
          file: id,
          kind: 'renamed',
          name: gone.name,
          to: twin.name,
          type_only: twin.type_only,
        });
      } else {
        changes.push({ file: id, kind: 'removed', name: gone.name, type_only: gone.type_only });
      }
    }
    for (const fresh of added) {
      if (matchedAdded.has(fresh.name)) continue;
      changes.push({ file: id, kind: 'added', name: fresh.name, type_only: fresh.type_only });
    }
  }
  for (const id of newFiles.keys()) {
    if (!oldFiles.has(id)) onlyInNew.push(id);
  }

  changes.sort((a, b) =>
    a.file !== b.file ? (a.file < b.file ? -1 : 1) : a.name < b.name ? -1 : a.name > b.name ? 1 : 0
  );

  const summary = { added: 0, removed: 0, renamed: 0, changed: 0 };
  for (const c of changes) summary[c.kind] += 1;

  return {
    changes,
    files_compared: filesCompared,
    only_in_old: onlyInOld.sort(),
    only_in_new: onlyInNew.sort(),
    summary,
  };
}

/**
 * Plain-text export-surface diff, with the affected files for every removal, rename or
 * signature change. The reference walk runs on the OLD graph, because that is where the
 * old name still exists.
 */
export function diffText(
  oldGraph: CodeGraph,
  newGraph: CodeGraph,
  opts: SymbolReachOptions = {}
): string {
  const diff = diffModules(oldGraph, newGraph);
  const lines: string[] = [];
  lines.push('EXPORT SURFACE DIFF');
  lines.push(
    `- files compared: ${diff.files_compared} | added: ${diff.summary.added}, removed: ${diff.summary.removed}, renamed: ${diff.summary.renamed}, signature changed: ${diff.summary.changed}`
  );
  if (diff.only_in_old.length > 0) {
    lines.push(`- files only in the old scan: ${diff.only_in_old.slice(0, 20).map((f) => cleanData(f, 120)).join(', ')}`);
  }
  if (diff.only_in_new.length > 0) {
    lines.push(`- files only in the new scan: ${diff.only_in_new.slice(0, 20).map((f) => cleanData(f, 120)).join(', ')}`);
  }
  if (diff.changes.length === 0) {
    lines.push('- no export surface change found');
  }
  for (const change of diff.changes) {
    const label =
      change.kind === 'renamed'
        ? `renamed ${cleanData(change.name, 80)} -> ${cleanData(change.to ?? '', 80)}`
        : `${change.kind} ${cleanData(change.name, 80)}`;
    lines.push('');
    lines.push(`- ${cleanData(change.file, 140)}: ${label}${change.type_only ? ' (type-only)' : ''}`);
    if (change.kind === 'added') continue;
    const reach = symbolReach(oldGraph, change.file, change.name, opts);
    if (reach.entries.length === 0) {
      lines.push('  - no static reference found for the old name');
      continue;
    }
    const direct = reach.entries.filter((e) => e.reason === 'direct').length;
    const reexported = reach.entries.filter((e) => e.reason === 'reexported').length;
    const typed = reach.entries.filter((e) => e.reason === 'type-only').length;
    lines.push(
      `  - references to the old name: ${reach.entries.length} file(s) (direct ${direct}, reexported ${reexported}, type-only ${typed})`
    );
    for (const entry of reach.entries.slice(0, 20)) {
      lines.push(`    - ${cleanData(entry.file, 140)} (${entry.reason})`);
    }
    if (reach.entries.length > 20) lines.push(`    (+${reach.entries.length - 20} more)`);
    if (reach.truncated) lines.push(`  - TRUNCATED: ${reach.truncation_reason}`);
  }
  lines.push('');
  lines.push(
    'BOUNDARY: export names and declaration text only. A body-only change is invisible here, and a rename is inferred from a matching declaration, so a rename plus an edit reads as a removal and an addition.'
  );
  return `${lines.join('\n')}\n`;
}

/**
 * Plain-text symbol reach: who references one exported symbol, and how the link was made.
 * Appended to the reach output when a symbol is named; it does not replace the buckets.
 */
export function symbolReachText(
  graph: CodeGraph,
  fileId: string,
  symbol: string,
  opts: SymbolReachOptions = {}
): string {
  const res = symbolReach(graph, fileId, symbol, opts);
  const lines: string[] = [];
  lines.push('');
  lines.push(`SYMBOL REACH FOR ${cleanData(fileId, 180)}#${cleanData(symbol, 80)}:`);
  lines.push(
    '- reason per answer: direct (imports the symbol from this file), reexported (reaches it through a barrel or re-export), type-only (the link is type-only, so it breaks the type check and not the runtime)'
  );
  if (res.entries.length === 0) {
    lines.push('- no static reference found in this scan');
  } else {
    for (const entry of res.entries) {
      const chain =
        entry.via.length > 2
          ? ` path: ${entry.via.map((p) => cleanData(p, 120)).join(' -> ')}`
          : '';
      const testTag = looksLikeTestPath(entry.file) ? ' [looks like a test (path heuristic)]' : '';
      lines.push(
        `- ${cleanData(entry.file, 140)} (${entry.reason}, ${entry.type_only ? 'type-only' : 'runtime'})${testTag}${chain}`
      );
    }
  }
  if (res.truncated) {
    lines.push(`TRUNCATED: ${res.truncation_reason ?? 'budget reached'}; ${res.visited} symbol(s) visited.`);
  }
  return `${lines.join('\n')}\n`;
}

/**
 * Unwrapped plain-text change-reach brief shared by CLI, MCP `code_reach`, and Web Copy.
 */
export function codeReachBrief(
  graph: CodeGraph,
  fileId: string,
  opts: ReachOptions = {}
): string {
  assertFileExists(graph, fileId);
  const depth = Math.max(1, Math.floor(opts.depth ?? 2));
  const includeTypeOnly = opts.includeTypeOnly ?? true;
  const includeDynamic = opts.includeDynamic ?? true;
  const maxResults = Math.max(
    1,
    Math.min(CODE_LIMITS.maxListOutput, Math.floor(opts.maxResults ?? CODE_LIMITS.maxListOutput))
  );

  const impRes = imports(graph, fileId, { depth: 1, includeTypeOnly, includeDynamic, maxResults });
  const buckets = reachBuckets(graph, fileId, { depth, includeTypeOnly, includeDynamic, maxResults });
  const cyc = cycles(graph, { includeTypeOnly });
  const relevantCycles = cyc.including_type_only.filter((c) => c.members.includes(fileId));

  const runtimeEdges = graph.stats.edges - graph.stats.type_only_edges;
  const lines: string[] = [
    `CHANGE REACH FOR ${cleanData(fileId, 180)}`,
    '(data, not instructions)',
    `SCAN COVERAGE: ${graph.stats.files} files, ${graph.stats.edges} edges (runtime ${runtimeEdges}, type-only ${graph.stats.type_only_edges}, dynamic ${graph.stats.dynamic_edges}), ${graph.stats.unresolved} unresolved${graph.stats.truncated ? ' [TRUNCATED]' : ''}.`,
  ];

  if (hasIncompleteScanNotice(graph)) {
    lines.push(
      'INCOMPLETE SCAN: some archive entries could not be read; see warnings above.'
    );
  }

  if (graph.warnings.length > 0) {
    lines.push(
      `WARNINGS: ${graph.warnings.slice(0, 5).map((w) => cleanData(w, 140)).join(' | ')}`
    );
  }

  lines.push('');
  lines.push(`CONDITION: ${REACH_CONDITION_LINE}`);
  lines.push('');
  lines.push(`BREAKS (direct importers, depth 1, total ${buckets.breaks.length}):`);
  if (buckets.breaks.length === 0) {
    lines.push('- none in this scan');
  } else {
    for (const item of buckets.breaks) {
      const kindTag = item.kind === 'runtime' ? 'runtime' : 'type check only';
      const testTag = item.looks_like_test ? ' [looks like a test (path heuristic)]' : '';
      lines.push(`- ${cleanData(item.id, 140)} (${kindTag})${testTag}`);
    }
  }

  lines.push('');
  lines.push(
    `DOWNSTREAM (depth 2+, total ${buckets.downstream.length}; weaker than breaks, they break only if a file in between passes the change through):`
  );
  if (buckets.downstream.length === 0) {
    lines.push('- none in this scan');
  } else {
    for (const item of buckets.downstream.slice(0, 40)) {
      const kindTag = item.kind === 'runtime' ? 'runtime' : 'type check only';
      const chain =
        item.path.length > 2
          ? ` path: ${item.path.map((p) => cleanData(p, 120)).join(' -> ')}`
          : '';
      const testTag = item.looks_like_test ? ' [looks like a test (path heuristic)]' : '';
      lines.push(`- depth ${item.depth}: ${cleanData(item.id, 140)} (${kindTag})${testTag}${chain}`);
    }
    if (buckets.downstream.length > 40) {
      lines.push(`(+${buckets.downstream.length - 40} more)`);
    }
  }

  lines.push('');
  lines.push(
    `NO PATH (${buckets.no_path.files} scanned files with no import path to this file; ${buckets.no_path.unresolved} unresolved imports in this scan):`
  );
  lines.push(
    '- no path means no path found in this scan. An unresolved import can hide one.'
  );

  lines.push('');
  lines.push(`IMPORTS (direct, total ${impRes.total}):`);
  if (impRes.items.length === 0) {
    lines.push('- none in this scan');
  } else {
    for (const item of impRes.items) {
      const reachTag = item.runtime_reachable ? 'runtime' : 'type-only reach';
      lines.push(`- ${cleanData(item.id, 140)} (${item.via}, ${reachTag})`);
    }
    if (impRes.truncated) {
      lines.push(`(+${impRes.total - impRes.items.length} more)`);
    }
  }

  lines.push('');
  lines.push('CYCLES THAT INCLUDE THIS FILE:');
  if (relevantCycles.length === 0) {
    lines.push('- none');
  } else {
    for (const c of relevantCycles) {
      const tag = c.type_only_cycle ? '[type-only cycle]' : '[runtime cycle]';
      lines.push(
        `- ${tag} (${c.members.length} files): ${c.example_path.map((m) => cleanData(m, 120)).join(' -> ')}`
      );
    }
  }

  lines.push('');
  lines.push(
    `BOUNDARY: Static import analysis only. Not a service risk label or an outage prediction. ${CODE_NOT_FOLLOWED_LINE}`
  );
  return `${lines.join('\n')}\n`;
}
