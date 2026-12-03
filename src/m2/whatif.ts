import type {
  ChangeInput,
  DependencyRow,
  EngineResult,
  RiskLabel,
  RulesConfig,
  Snapshot,
} from '../types.js';
import { analyzeImpact, getEdgeLabel } from './index.js';

export type WhatIfAssumption =
  | 'confirm'
  | 'confirm-as-hard'
  | 'confirm-as-soft'
  | 'absent';

export const WHAT_IF_HYPOTHETICAL_NOTICE =
  'HYPOTHETICAL: the map is unchanged. This shows what would change if the evidence turned out this way. It is not a confirmation and not a mitigation.';

export interface WhatIfRelabelledItem {
  component_id: string;
  from: RiskLabel;
  to: RiskLabel;
}

export interface WhatIfDiff {
  added: string[];
  removed: string[];
  relabelled: WhatIfRelabelledItem[];
  unchanged: number;
}

export interface WhatIfResult {
  edge: DependencyRow;
  assume: WhatIfAssumption;
  before: EngineResult;
  after: EngineResult;
  diff: WhatIfDiff;
  snapshot_unchanged: true;
}

function diffEngineResults(before: EngineResult, after: EngineResult): WhatIfDiff {
  const beforeMap = new Map<string, RiskLabel>(
    before.affected.map((item) => [item.component_id, item.label])
  );
  const afterMap = new Map<string, RiskLabel>(
    after.affected.map((item) => [item.component_id, item.label])
  );

  const added: string[] = [];
  const removed: string[] = [];
  const relabelled: WhatIfRelabelledItem[] = [];
  let unchanged = 0;

  const allIds = [...new Set([...beforeMap.keys(), ...afterMap.keys()])].sort();
  for (const id of allIds) {
    const prev = beforeMap.get(id);
    const next = afterMap.get(id);
    if (prev === undefined && next !== undefined) {
      added.push(id);
    } else if (prev !== undefined && next === undefined) {
      removed.push(id);
    } else if (prev !== undefined && next !== undefined) {
      if (prev !== next) {
        relabelled.push({ component_id: id, from: prev, to: next });
      } else {
        unchanged += 1;
      }
    }
  }

  return { added, removed, relabelled, unchanged };
}

/**
 * Pure hypothetical comparison for one Uncertain edge.
 * Never mutates the input snapshot and strictly enforces strength/uncertainty rules.
 */
export function compareWhatIf(
  snapshot: Snapshot,
  change: ChangeInput,
  rules: Partial<RulesConfig> | undefined,
  options: { edge_id: string; assume: WhatIfAssumption }
): WhatIfResult {
  const { edge_id, assume } = options;
  const edge = snapshot.dependencies.find((d) => d.edge_id === edge_id);
  if (!edge) {
    throw new Error(`Unknown edge_id "${edge_id}" in snapshot "${snapshot.snapshot_id}"`);
  }

  const edgeLabel = getEdgeLabel(edge);
  if (edgeLabel !== 'Uncertain') {
    throw new Error(
      `Edge "${edge_id}" is already established as ${edge.strength}/${edge.evidence}; there is no uncertainty to test.`
    );
  }

  const strength = (edge.strength ?? '').trim();
  const isKnownStrength = strength === 'Hard' || strength === 'Soft';

  if (assume === 'confirm' && !isKnownStrength) {
    throw new Error(
      `Edge "${edge_id}" has strength "${strength || 'Unknown'}"; choose "confirm-as-hard" or "confirm-as-soft" to state an explicit strength assumption.`
    );
  }

  if (assume === 'confirm-as-hard' && isKnownStrength) {
    throw new Error(
      `Edge "${edge_id}" strength is already ${strength}; changing it to Hard is a different claim and is not offered.`
    );
  }

  if (assume === 'confirm-as-soft' && isKnownStrength) {
    throw new Error(
      `Edge "${edge_id}" strength is already ${strength}; changing it to Soft is a different claim and is not offered.`
    );
  }

  if (
    assume !== 'confirm' &&
    assume !== 'confirm-as-hard' &&
    assume !== 'confirm-as-soft' &&
    assume !== 'absent'
  ) {
    throw new Error(`Unsupported what-if assumption "${String(assume)}"`);
  }

  const before = analyzeImpact(snapshot, change, rules);

  const copiedDeps: DependencyRow[] =
    assume === 'absent'
      ? snapshot.dependencies
          .filter((d) => d.edge_id !== edge_id)
          .map((d) => ({ ...d }))
      : snapshot.dependencies.map((d) => {
          if (d.edge_id !== edge_id) return { ...d };
          const nextStrength: DependencyRow['strength'] =
            assume === 'confirm-as-hard'
              ? 'Hard'
              : assume === 'confirm-as-soft'
                ? 'Soft'
                : (d.strength as 'Hard' | 'Soft');
          return {
            ...d,
            strength: nextStrength,
            evidence: 'Confirmed',
          };
        });

  const perturbedSnapshot: Snapshot = {
    ...snapshot,
    dependencies: copiedDeps,
  };

  const after = analyzeImpact(perturbedSnapshot, change, rules);
  const diff = diffEngineResults(before, after);

  return {
    edge: { ...edge },
    assume,
    before,
    after,
    diff,
    snapshot_unchanged: true,
  };
}

export function formatWhatIfText(res: WhatIfResult): string {
  const lines: string[] = [
    WHAT_IF_HYPOTHETICAL_NOTICE,
    `EDGE: ${res.edge.edge_id} (${res.edge.provider_id} -> ${res.edge.consumer_id}, ${res.edge.contract_type}, ${res.edge.strength}/${res.edge.evidence})`,
    `ASSUMPTION: ${res.assume}`,
    `BEFORE: ${res.before.affected.length} affected (High ${res.before.counts.High}, Degraded ${res.before.counts.Degraded}, Uncertain ${res.before.counts.Uncertain})`,
    `AFTER:  ${res.after.affected.length} affected (High ${res.after.counts.High}, Degraded ${res.after.counts.Degraded}, Uncertain ${res.after.counts.Uncertain})`,
    `DIFF: added=${res.diff.added.join(', ') || 'none'}; removed=${res.diff.removed.join(', ') || 'none'}; relabelled=${
      res.diff.relabelled.map((r) => `${r.component_id} (${r.from} -> ${r.to})`).join(', ') || 'none'
    }; unchanged=${res.diff.unchanged}`,
  ];
  return `${lines.join('\n')}\n`;
}
