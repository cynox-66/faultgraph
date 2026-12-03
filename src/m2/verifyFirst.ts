import type {
  ChangeInput,
  DependencyRow,
  EngineResult,
  RiskLabel,
  RulesConfig,
  Snapshot,
  VerifyFirstItem,
} from '../types.js';
import {
  analyzeImpactCore,
  getEdgeLabel,
  getFirstHopContractTypes,
  normalizeRules,
} from './engine.js';

function diffAffectedServices(baseline: EngineResult, perturbed: EngineResult): Set<string> {
  const baseMap = new Map<string, RiskLabel>(
    baseline.affected.map((item) => [item.component_id, item.label])
  );
  const nextMap = new Map<string, RiskLabel>(
    perturbed.affected.map((item) => [item.component_id, item.label])
  );

  const allIds = new Set<string>([...baseMap.keys(), ...nextMap.keys()]);
  const changed = new Set<string>();
  for (const id of allIds) {
    if (baseMap.get(id) !== nextMap.get(id)) {
      changed.add(id);
    }
  }
  return changed;
}

function replaceEdge(
  snapshot: Snapshot,
  edgeId: string,
  replacement: DependencyRow | null
): Snapshot {
  const dependencies =
    replacement === null
      ? snapshot.dependencies.filter((d) => d.edge_id !== edgeId)
      : snapshot.dependencies.map((d) => (d.edge_id === edgeId ? replacement : d));

  return {
    ...snapshot,
    dependencies,
  };
}

/**
 * Deterministic sensitivity analysis ("verify first") over Uncertain edges in the
 * affected neighbourhood. Re-runs the core engine with each edge confirmed
 * (trying both Hard and Soft when strength is Unknown) and with the edge absent.
 *
 * This is a deterministic sensitivity count, not a probability or ranking oracle.
 */
export function computeVerifyFirst(
  snapshot: Snapshot,
  change: ChangeInput,
  baseline: EngineResult,
  partialRules?: Partial<RulesConfig>
): VerifyFirstItem[] {
  const rules = normalizeRules(partialRules ?? baseline.rules);
  const firstHopTypes = getFirstHopContractTypes(change.change_type, rules);

  const neighbourhood = new Set<string>([
    change.component_id,
    ...baseline.affected.map((item) => item.component_id),
  ]);

  const eligibleEdges = snapshot.dependencies.filter((edge) => {
    if (getEdgeLabel(edge) !== 'Uncertain') return false;
    if (!neighbourhood.has(edge.provider_id)) return false;
    if (edge.provider_id === change.component_id && !firstHopTypes.has(edge.contract_type)) {
      return false;
    }
    return true;
  });

  const items: VerifyFirstItem[] = [];

  for (const edge of eligibleEdges) {
    const confirmedDiffs = new Set<string>();

    const confirmedStrengths: Array<'Hard' | 'Soft'> =
      edge.strength === 'Unknown' || !edge.strength
        ? ['Hard', 'Soft']
        : [edge.strength];

    for (const strength of confirmedStrengths) {
      const confirmedSnap = replaceEdge(snapshot, edge.edge_id, {
        ...edge,
        strength,
        evidence: 'Confirmed',
      });
      const confirmedRes = analyzeImpactCore(confirmedSnap, change, rules);
      for (const id of diffAffectedServices(baseline, confirmedRes)) {
        confirmedDiffs.add(id);
      }
    }

    const absentSnap = replaceEdge(snapshot, edge.edge_id, null);
    const absentRes = analyzeImpactCore(absentSnap, change, rules);
    const absentDiffs = diffAffectedServices(baseline, absentRes);

    const unionChanged = new Set<string>([...confirmedDiffs, ...absentDiffs]);
    if (unionChanged.size === 0) continue;

    items.push({
      edge_id: edge.edge_id,
      score: unionChanged.size,
      if_confirmed_changes: [...confirmedDiffs].sort(),
      if_absent_changes: [...absentDiffs].sort(),
    });
  }

  items.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    return a.edge_id < b.edge_id ? -1 : a.edge_id > b.edge_id ? 1 : 0;
  });

  return items;
}
