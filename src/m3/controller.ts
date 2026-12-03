import type { ServiceMapSession } from '../core/mapSession.js';
import type {
  ChangeInput,
  ContractType,
  EngineResult,
  LabelOrder,
  RiskLabel,
  RulesConfig,
  Snapshot,
} from '../types.js';
import { analyzeImpact, DEFAULT_RULES } from '../m2/index.js';
import {
  resolveBriefOutput,
  type BriefGenerator,
  type BriefOutput,
  type BuiltInReference,
} from './briefAdapter.js';
import { buildGraphModel, type GraphModel } from './graphModel.js';
import { buildServiceEvidence, type ServiceEvidenceView } from './evidenceText.js';

export type SelectorMode = 'practice' | 'custom';
export type RiskFilter = 'All' | RiskLabel | 'NotAffected';

export interface WorkbenchState {
  mode: SelectorMode;
  selectedChangeId: string;
  customComponentId: string;
  customChangeType: string;
  rules: RulesConfig;
  rulesModified: boolean;
  riskFilter: RiskFilter;
  searchQuery: string;
  selectedServiceId: string | null;
  selectedEdgeId: string | null;
  result: EngineResult | null;
  error: string | null;
  graph: GraphModel | null;
  selectedEvidence: ServiceEvidenceView | null;
  brief: BriefOutput | null;
}

export interface WorkbenchControllerOptions {
  snapshot: Snapshot;
  initialChangeId?: string;
  briefGenerator?: BriefGenerator;
  ch009FixtureBrief?: string;
  session?: ServiceMapSession;
  builtInReference?: BuiltInReference;
}

function areRulesDefault(rules: RulesConfig): boolean {
  const def = DEFAULT_RULES;
  const sameSchema =
    rules.schema_incompatible_first_hop_types.length ===
      def.schema_incompatible_first_hop_types.length &&
    rules.schema_incompatible_first_hop_types.every(
      (t, idx) => t === def.schema_incompatible_first_hop_types[idx]
    );
  return (
    sameSchema &&
    rules.label_order === def.label_order &&
    rules.root_listed_in_affected === def.root_listed_in_affected
  );
}

/**
 * Pure, DOM-free state controller for the Faultgraph M3 workbench.
 * Every impact calculation delegates directly to M2's `analyzeImpact`.
 */
export class WorkbenchController {
  private readonly snapshot: Snapshot;
  private readonly briefGenerator?: BriefGenerator;
  private readonly ch009FixtureBrief?: string;
  private readonly session?: ServiceMapSession;
  private readonly builtInReference?: BuiltInReference;
  private state: WorkbenchState;
  private listeners: Array<(state: WorkbenchState) => void> = [];

  constructor(options: WorkbenchControllerOptions) {
    this.snapshot = options.snapshot;
    this.briefGenerator = options.briefGenerator;
    this.ch009FixtureBrief = options.ch009FixtureBrief;
    this.session = options.session;
    this.builtInReference = options.builtInReference;

    const defaultChange =
      this.snapshot.changes.find((c) => c.change_id === (options.initialChangeId ?? 'CH009')) ??
      this.snapshot.changes[0];

    const initialRules: RulesConfig = {
      schema_incompatible_first_hop_types: [...DEFAULT_RULES.schema_incompatible_first_hop_types],
      label_order: DEFAULT_RULES.label_order,
      root_listed_in_affected: DEFAULT_RULES.root_listed_in_affected,
      unknown_or_inferred: 'Uncertain',
    };

    this.state = {
      mode: defaultChange ? 'practice' : 'custom',
      selectedChangeId: defaultChange?.change_id ?? '',
      customComponentId: defaultChange?.component_id ?? this.snapshot.components[0]?.component_id ?? '',
      customChangeType: defaultChange?.change_type ?? 'Unavailable',
      rules: initialRules,
      rulesModified: false,
      riskFilter: 'All',
      searchQuery: '',
      selectedServiceId: null,
      selectedEdgeId: null,
      result: null,
      error: null,
      graph: null,
      selectedEvidence: null,
      brief: null,
    };

    this.recompute();
  }

  getSnapshot(): Snapshot {
    return this.snapshot;
  }

  getState(): WorkbenchState {
    return this.state;
  }

  subscribe(listener: (state: WorkbenchState) => void): () => void {
    this.listeners.push(listener);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private buildCurrentChangeInput(): ChangeInput {
    if (this.state.mode === 'practice') {
      const ch = this.snapshot.changes.find((c) => c.change_id === this.state.selectedChangeId);
      if (!ch) {
        throw new Error(`Unknown practice change "${this.state.selectedChangeId}"`);
      }
      return {
        change_id: ch.change_id,
        component_id: ch.component_id,
        change_type: ch.change_type,
        urgency: ch.urgency,
      };
    }

    return {
      component_id: this.state.customComponentId.trim(),
      change_type: this.state.customChangeType.trim(),
    };
  }

  private recompute(): void {
    try {
      const changeInput = this.buildCurrentChangeInput();
      const result = analyzeImpact(this.snapshot, changeInput, this.state.rules);
      const graph = buildGraphModel(this.snapshot, result);

      // Keep selected service if still present in new result; otherwise pick first affected (or null).
      const stillPresent =
        this.state.selectedServiceId !== null &&
        result.affected.some((a) => a.component_id === this.state.selectedServiceId);
      const selectedServiceId = stillPresent
        ? this.state.selectedServiceId
        : (result.affected[0]?.component_id ?? null);

      const selectedEvidence = selectedServiceId
        ? buildServiceEvidence(this.snapshot, result, selectedServiceId)
        : null;

      const brief = resolveBriefOutput(this.snapshot, result, {
        generator: this.briefGenerator,
        ch009FixtureBrief: this.ch009FixtureBrief,
        session: this.session,
        builtInReference: this.builtInReference,
      });

      this.state = {
        ...this.state,
        rulesModified: !areRulesDefault(result.rules),
        result,
        error: null,
        graph,
        selectedServiceId,
        selectedEdgeId: null,
        selectedEvidence,
        brief,
      };
    } catch (err: unknown) {
      this.state = {
        ...this.state,
        rulesModified: !areRulesDefault(this.state.rules),
        result: null,
        error: err instanceof Error ? err.message : String(err),
        graph: null,
        selectedServiceId: null,
        selectedEdgeId: null,
        selectedEvidence: null,
        brief: null,
      };
    }

    this.emit();
  }

  setMode(mode: SelectorMode): void {
    if (this.state.mode === mode) return;
    this.state = { ...this.state, mode, riskFilter: 'All', searchQuery: '' };
    this.recompute();
  }

  selectPracticeChange(changeId: string): void {
    this.state = {
      ...this.state,
      mode: 'practice',
      selectedChangeId: changeId,
      riskFilter: 'All',
      selectedServiceId: null,
      selectedEdgeId: null,
    };
    this.recompute();
  }

  runCustomChange(componentId: string, changeType: string): void {
    this.state = {
      ...this.state,
      mode: 'custom',
      customComponentId: componentId,
      customChangeType: changeType,
      riskFilter: 'All',
      selectedServiceId: null,
      selectedEdgeId: null,
    };
    this.recompute();
  }

  setLabelOrder(labelOrder: LabelOrder): void {
    this.state = {
      ...this.state,
      rules: { ...this.state.rules, label_order: labelOrder },
    };
    this.recompute();
  }

  toggleSchemaContractType(contractType: ContractType): void {
    const current = new Set(this.state.rules.schema_incompatible_first_hop_types);
    if (current.has(contractType)) {
      current.delete(contractType);
    } else {
      current.add(contractType);
    }
    const ordered: ContractType[] = (['API', 'Data', 'Event', 'Auth'] as ContractType[]).filter(
      (ct) => current.has(ct)
    );
    this.state = {
      ...this.state,
      rules: { ...this.state.rules, schema_incompatible_first_hop_types: ordered },
    };
    this.recompute();
  }

  setRootListedInAffected(includeRoot: boolean): void {
    this.state = {
      ...this.state,
      rules: { ...this.state.rules, root_listed_in_affected: includeRoot },
    };
    this.recompute();
  }

  resetRules(): void {
    this.state = {
      ...this.state,
      rules: {
        schema_incompatible_first_hop_types: [...DEFAULT_RULES.schema_incompatible_first_hop_types],
        label_order: DEFAULT_RULES.label_order,
        root_listed_in_affected: DEFAULT_RULES.root_listed_in_affected,
        unknown_or_inferred: 'Uncertain',
      },
    };
    this.recompute();
  }

  setRiskFilter(filter: RiskFilter): void {
    this.state = { ...this.state, riskFilter: filter };
    this.emit();
  }

  setSearchQuery(query: string): void {
    this.state = { ...this.state, searchQuery: query };
    this.emit();
  }

  selectService(componentId: string | null): void {
    const selectedEvidence =
      componentId && this.state.result
        ? buildServiceEvidence(this.snapshot, this.state.result, componentId)
        : null;
    this.state = {
      ...this.state,
      selectedServiceId: componentId,
      selectedEdgeId: null,
      selectedEvidence,
    };
    this.emit();
  }

  selectEdge(edgeId: string | null): void {
    this.state = {
      ...this.state,
      selectedEdgeId: edgeId,
    };
    this.emit();
  }
}
