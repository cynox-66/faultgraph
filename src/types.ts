export type ContractType = 'API' | 'Data' | 'Event' | 'Auth';
export type Strength = 'Hard' | 'Soft' | 'Unknown';
export type Evidence = 'Confirmed' | 'Observed' | 'Inferred' | 'Unknown';

export type RiskLabel = 'High' | 'Degraded' | 'Uncertain';
export type LabelOrder = 'High>Degraded>Uncertain' | 'High>Uncertain>Degraded';

export interface ComponentRow {
  component_id: string;
  name: string;
  domain: string;
  type: string;
  criticality: string;
  version: string;
  owner: string;
}

export interface DependencyRow {
  edge_id: string;
  consumer_id: string;
  provider_id: string;
  contract_type: ContractType;
  strength: Strength;
  evidence: Evidence;
}

export interface TelemetryRow {
  observation_id: string;
  timestamp: string;
  consumer_id: string;
  provider_id: string;
  calls: number;
  status: string;
  latency_ms: number;
}

export interface ChangeRow {
  change_id: string;
  component_id: string;
  change_type: string;
  description: string;
  urgency: string;
}

export interface Snapshot {
  snapshot_id: string;
  components: ComponentRow[];
  dependencies: DependencyRow[];
  telemetry: TelemetryRow[];
  changes: ChangeRow[];
}

export interface ValidationErrorItem {
  sheet: string;
  row: number;
  message: string;
}

export type ValidationResult =
  | { ok: true; snapshot: Snapshot }
  | { ok: false; errors: ValidationErrorItem[] };

export interface ChangeInput {
  change_id?: string;
  component_id: string;
  change_type: string;
  urgency?: string;
}

export interface RulesConfig {
  schema_incompatible_first_hop_types: ContractType[];
  label_order: LabelOrder;
  root_listed_in_affected: boolean;
  unknown_or_inferred?: 'Uncertain';
}

export interface AffectedService {
  component_id: string;
  label: RiskLabel;
  hops: number;
  path_edges: string[];
  limiting_edge: string | null;
}

export interface VerifyFirstItem {
  edge_id: string;
  score: number;
  if_confirmed_changes: string[];
  if_absent_changes: string[];
}

export interface EngineResult {
  change: ChangeInput;
  rules: RulesConfig;
  counts: {
    High: number;
    Degraded: number;
    Uncertain: number;
  };
  affected: AffectedService[];
  verify_first: VerifyFirstItem[];
  warnings: string[];
}
