import type { ChangeInput, EngineResult, RulesConfig, Snapshot } from '../types.js';
import { analyzeImpactCore } from './engine.js';
import { computeVerifyFirst } from './verifyFirst.js';

export {
  ALL_CONTRACT_TYPES,
  analyzeImpactCore,
  DEFAULT_RULES,
  EMPTY_CONSUMERS_WARNING,
  getEdgeLabel,
  getFirstHopContractTypes,
  getLabelRank,
  minLabel,
  normalizeRules,
} from './engine.js';
export { computeVerifyFirst } from './verifyFirst.js';

export interface AnalyzeImpactOptions {
  includeVerifyFirst?: boolean;
}

/**
 * Pure, deterministic M2 impact engine entry point:
 * `(snapshot, change, rules) -> EngineResult`
 */
export function analyzeImpact(
  snapshot: Snapshot,
  change: ChangeInput,
  rules?: Partial<RulesConfig>,
  options: AnalyzeImpactOptions = {}
): EngineResult {
  const baseline = analyzeImpactCore(snapshot, change, rules);
  if (options.includeVerifyFirst === false) {
    return baseline;
  }

  const verify_first = computeVerifyFirst(snapshot, change, baseline, baseline.rules);
  return {
    ...baseline,
    verify_first,
  };
}
