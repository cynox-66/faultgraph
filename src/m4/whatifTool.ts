import { compareWhatIf, formatWhatIfText, type WhatIfAssumption, type WhatIfResult } from '../m2/whatif.js';
import type { ContractType, LabelOrder, RulesConfig, Snapshot } from '../types.js';
import { assertWithinSizeLimit, resolveChangeInput, type ToolTextAndData } from './handlers.js';

export interface WhatIfEdgeArgs {
  change_id?: string;
  component_id?: string;
  change_type?: string;
  schema_incompatible_first_hop_types?: ContractType[];
  label_order?: LabelOrder;
  root_listed_in_affected?: boolean;
  edge_id: string;
  assume: WhatIfAssumption;
}

function buildRulesOverride(args: {
  schema_incompatible_first_hop_types?: ContractType[];
  label_order?: LabelOrder;
  root_listed_in_affected?: boolean;
}): Partial<RulesConfig> {
  const rules: Partial<RulesConfig> = {};
  if (args.schema_incompatible_first_hop_types !== undefined) {
    rules.schema_incompatible_first_hop_types = args.schema_incompatible_first_hop_types;
  }
  if (args.label_order !== undefined) {
    rules.label_order = args.label_order;
  }
  if (args.root_listed_in_affected !== undefined) {
    rules.root_listed_in_affected = args.root_listed_in_affected;
  }
  return rules;
}

/** Read-only MCP tool handler for hypothetical single-edge what-if comparison. */
export function handleWhatIfEdge(
  snapshot: Snapshot,
  args: WhatIfEdgeArgs
): ToolTextAndData<WhatIfResult> {
  const change = resolveChangeInput(snapshot, args);
  const rules = buildRulesOverride(args);
  const result = compareWhatIf(snapshot, change, rules, {
    edge_id: args.edge_id,
    assume: args.assume,
  });
  const text = formatWhatIfText(result);
  assertWithinSizeLimit({ text, structured: result });
  return { text, structured: result };
}
