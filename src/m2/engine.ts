import type {
  AffectedService,
  ChangeInput,
  ContractType,
  DependencyRow,
  EngineResult,
  LabelOrder,
  RiskLabel,
  RulesConfig,
  Snapshot,
} from '../types.js';

export const EMPTY_CONSUMERS_WARNING = 'no consumers found under the current rules';

export const ALL_CONTRACT_TYPES: readonly ContractType[] = ['API', 'Data', 'Event', 'Auth'];

export const DEFAULT_RULES: RulesConfig = {
  schema_incompatible_first_hop_types: ['Data'],
  label_order: 'High>Degraded>Uncertain',
  root_listed_in_affected: false,
  unknown_or_inferred: 'Uncertain',
};

const VALID_CONTRACT_SET = new Set<string>(ALL_CONTRACT_TYPES);

/**
 * R4: Compute the inherent risk label of a single dependency edge.
 * - Unknown strength or Inferred/Unknown/blank evidence => Uncertain
 * - Hard + Confirmed/Observed => High
 * - Soft + Confirmed/Observed => Degraded
 */
export function getEdgeLabel(edge: Pick<DependencyRow, 'strength' | 'evidence'>): RiskLabel {
  const strength = (edge.strength ?? '').trim();
  const evidence = (edge.evidence ?? '').trim();

  if (
    strength === '' ||
    strength === 'Unknown' ||
    evidence === '' ||
    evidence === 'Unknown' ||
    evidence === 'Inferred'
  ) {
    return 'Uncertain';
  }

  if (strength === 'Hard' && (evidence === 'Confirmed' || evidence === 'Observed')) {
    return 'High';
  }

  if (strength === 'Soft' && (evidence === 'Confirmed' || evidence === 'Observed')) {
    return 'Degraded';
  }

  return 'Uncertain';
}

export function getLabelRank(label: RiskLabel, labelOrder: LabelOrder): number {
  if (label === 'High') return 3;
  if (labelOrder === 'High>Degraded>Uncertain') {
    return label === 'Degraded' ? 2 : 1;
  }
  return label === 'Uncertain' ? 2 : 1;
}

export function minLabel(a: RiskLabel, b: RiskLabel, labelOrder: LabelOrder): RiskLabel {
  return getLabelRank(a, labelOrder) <= getLabelRank(b, labelOrder) ? a : b;
}

export function normalizeRules(partial?: Partial<RulesConfig>): RulesConfig {
  const schemaTypes = partial?.schema_incompatible_first_hop_types
    ? [...partial.schema_incompatible_first_hop_types]
    : [...DEFAULT_RULES.schema_incompatible_first_hop_types];

  for (const t of schemaTypes) {
    if (!VALID_CONTRACT_SET.has(t)) {
      throw new Error(
        `Invalid contract type "${t}" in rules.schema_incompatible_first_hop_types (expected API, Data, Event, or Auth)`
      );
    }
  }

  const labelOrder = partial?.label_order ?? DEFAULT_RULES.label_order;
  if (labelOrder !== 'High>Degraded>Uncertain' && labelOrder !== 'High>Uncertain>Degraded') {
    throw new Error(`Invalid label_order "${String(labelOrder)}"`);
  }

  return {
    schema_incompatible_first_hop_types: schemaTypes,
    label_order: labelOrder,
    root_listed_in_affected: partial?.root_listed_in_affected ?? DEFAULT_RULES.root_listed_in_affected,
    unknown_or_inferred: 'Uncertain',
  };
}

/**
 * R2: Determine which first-hop contract types are affected by a change_type.
 */
export function getFirstHopContractTypes(changeType: string, rules: RulesConfig): Set<ContractType> {
  const normalized = changeType.trim().toLowerCase();

  switch (normalized) {
    case 'unavailable':
      return new Set<ContractType>(ALL_CONTRACT_TYPES);
    case 'api incompatible':
      return new Set<ContractType>(['API']);
    case 'data incompatible':
      return new Set<ContractType>(['Data']);
    case 'event incompatible':
      return new Set<ContractType>(['Event']);
    case 'auth incompatible':
      return new Set<ContractType>(['Auth']);
    case 'schema incompatible':
      return new Set<ContractType>(rules.schema_incompatible_first_hop_types);
    default:
      throw new Error(
        `Unsupported change_type "${changeType}" (expected Unavailable, API incompatible, Data incompatible, Event incompatible, Auth incompatible, or Schema incompatible)`
      );
  }
}

interface PathState {
  component_id: string;
  label: RiskLabel;
  rank: number;
  hops: number;
  path_edges: string[];
  limiting_edge: string | null;
}

function compareLexEdgePaths(a: string[], b: string[]): number {
  const len = Math.min(a.length, b.length);
  for (let i = 0; i < len; i++) {
    if (a[i] < b[i]) return -1;
    if (a[i] > b[i]) return 1;
  }
  return a.length - b.length;
}

/**
 * Returns negative if `a` is strictly better than `b`, positive if `b` is better, 0 if identical.
 * Ordering:
 * 1. Stronger risk label (higher rank)
 * 2. Fewer hops
 * 3. Lexicographically smaller path_edges (lowest edge_id tie-break)
 */
function comparePathStates(a: PathState, b: PathState): number {
  if (a.rank !== b.rank) return b.rank - a.rank;
  if (a.hops !== b.hops) return a.hops - b.hops;
  return compareLexEdgePaths(a.path_edges, b.path_edges);
}

function cleanChangeEcho(change: ChangeInput): ChangeInput {
  const out: ChangeInput = {
    component_id: change.component_id,
    change_type: change.change_type,
  };
  if (change.change_id !== undefined) {
    out.change_id = change.change_id;
  }
  if (change.urgency !== undefined) {
    out.urgency = change.urgency;
  }
  return out;
}

/**
 * Pure, deterministic M2 core engine (widest-path best-first settlement).
 * Computes affected services, labels, hops, path_edges, limiting_edge, counts, and warnings.
 * Does not mutate `snapshot`, `change`, or `rules`.
 */
export function analyzeImpactCore(
  snapshot: Snapshot,
  change: ChangeInput,
  partialRules?: Partial<RulesConfig>
): EngineResult {
  const rules = normalizeRules(partialRules);

  const componentIds = new Set(snapshot.components.map((c) => c.component_id));
  const rootId = change.component_id;
  if (!rootId || !componentIds.has(rootId)) {
    throw new Error(
      `Unknown component_id "${String(rootId)}": service does not exist in snapshot "${snapshot.snapshot_id}"`
    );
  }

  const firstHopTypes = getFirstHopContractTypes(change.change_type, rules);

  // R1: Impact travels provider -> consumer. Build outgoing adjacency map sorted by edge_id for determinism.
  const outgoing = new Map<string, DependencyRow[]>();
  for (const dep of snapshot.dependencies) {
    let list = outgoing.get(dep.provider_id);
    if (!list) {
      list = [];
      outgoing.set(dep.provider_id, list);
    }
    list.push(dep);
  }
  for (const list of outgoing.values()) {
    list.sort((a, b) => (a.edge_id < b.edge_id ? -1 : a.edge_id > b.edge_id ? 1 : 0));
  }

  // Widest-path best-first Dijkstra settlement.
  // Because adding an edge never increases rank and strictly increases hops,
  // the best unsettled candidate is guaranteed final when settled.
  const best = new Map<string, PathState>();
  const settled = new Set<string>();

  const rootState: PathState = {
    component_id: rootId,
    label: 'High',
    rank: getLabelRank('High', rules.label_order),
    hops: 0,
    path_edges: [],
    limiting_edge: null,
  };
  best.set(rootId, rootState);

  while (true) {
    let current: PathState | null = null;
    for (const candidate of best.values()) {
      if (settled.has(candidate.component_id)) continue;
      if (current === null || comparePathStates(candidate, current) < 0) {
        current = candidate;
      }
    }

    if (current === null) break;
    settled.add(current.component_id);

    const edges = outgoing.get(current.component_id);
    if (!edges) continue;

    for (const edge of edges) {
      // Skip self-loops and edges returning to the changed root.
      if (edge.consumer_id === rootId || edge.consumer_id === current.component_id) {
        continue;
      }

      // R2: First hop must match allowed contract types; R3: later hops expose all contract types.
      if (current.hops === 0 && !firstHopTypes.has(edge.contract_type)) {
        continue;
      }

      const edgeLabel = getEdgeLabel(edge);
      const edgeRank = getLabelRank(edgeLabel, rules.label_order);
      const nextLabel = minLabel(current.label, edgeLabel, rules.label_order);
      const nextRank = Math.min(current.rank, edgeRank);

      let nextLimitingEdge: string | null;
      if (nextLabel === 'High') {
        nextLimitingEdge = null;
      } else if (edgeRank < current.rank) {
        // This edge strictly lowered the path risk, so it becomes the limiting edge.
        nextLimitingEdge = edge.edge_id;
      } else {
        // An earlier edge already capped the path at this (or lower) risk.
        nextLimitingEdge = current.limiting_edge;
      }

      const nextState: PathState = {
        component_id: edge.consumer_id,
        label: nextLabel,
        rank: nextRank,
        hops: current.hops + 1,
        path_edges: [...current.path_edges, edge.edge_id],
        limiting_edge: nextLimitingEdge,
      };

      const existing = best.get(edge.consumer_id);
      if (!existing || comparePathStates(nextState, existing) < 0) {
        best.set(edge.consumer_id, nextState);
      }
    }
  }

  const affected: AffectedService[] = [];
  let downstreamCount = 0;

  for (const state of best.values()) {
    if (state.component_id === rootId) {
      if (!rules.root_listed_in_affected) continue;
    } else {
      downstreamCount += 1;
    }

    affected.push({
      component_id: state.component_id,
      label: state.label,
      hops: state.hops,
      path_edges: state.path_edges,
      limiting_edge: state.limiting_edge,
    });
  }

  // Deterministic ordering matching fixtures/ch009.result.json: hops ASC, then component_id ASC.
  affected.sort((a, b) => {
    if (a.hops !== b.hops) return a.hops - b.hops;
    return a.component_id < b.component_id ? -1 : a.component_id > b.component_id ? 1 : 0;
  });

  const counts = { High: 0, Degraded: 0, Uncertain: 0 };
  for (const item of affected) {
    counts[item.label] += 1;
  }

  const warnings: string[] = [];
  if (downstreamCount === 0) {
    warnings.push(EMPTY_CONSUMERS_WARNING);
  }

  return {
    change: cleanChangeEcho(change),
    rules,
    counts,
    affected,
    verify_first: [],
    warnings,
  };
}
