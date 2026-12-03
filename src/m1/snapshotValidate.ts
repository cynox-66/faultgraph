import type {
  ChangeRow,
  ComponentRow,
  ContractType,
  DependencyRow,
  Evidence,
  Snapshot,
  Strength,
  TelemetryRow,
  ValidationErrorItem,
} from '../types.js';

export interface RawSheetRow {
  rowNumber: number;
  values: Record<string, unknown>;
}

export interface RawWorkbookData {
  components?: RawSheetRow[];
  dependencies?: RawSheetRow[];
  telemetry?: RawSheetRow[];
  changes?: RawSheetRow[];
}

export interface SnapshotLimits {
  maxComponents: number;
  maxDependencies: number;
  maxTelemetry: number;
  maxChanges: number;
  maxBytes: number;
  maxErrors: number;
  maxSnapshotIdLength: number;
  maxErrorValueLength: number;
}

export const SNAPSHOT_LIMITS: SnapshotLimits = {
  maxComponents: 5_000,
  maxDependencies: 50_000,
  maxTelemetry: 200_000,
  maxChanges: 5_000,
  maxBytes: 10 * 1024 * 1024, // 10 MiB
  maxErrors: 200,
  maxSnapshotIdLength: 80,
  maxErrorValueLength: 80,
};

export type SnapshotValidationResult =
  | { ok: true; snapshot: Snapshot; warnings: string[] }
  | { ok: false; errors: ValidationErrorItem[]; truncated: boolean; warnings: string[] };

const VALID_CONTRACT_TYPES = new Set<ContractType>(['API', 'Data', 'Event', 'Auth']);
const VALID_STRENGTHS = new Set<Strength>(['Hard', 'Soft', 'Unknown']);
const VALID_EVIDENCE = new Set<Evidence>(['Confirmed', 'Observed', 'Inferred']);

const TOP_LEVEL_KEYS = new Set<string>([
  'snapshot_id',
  'components',
  'dependencies',
  'telemetry',
  'changes',
]);

const COMPONENT_FIELDS = [
  'component_id',
  'name',
  'domain',
  'type',
  'criticality',
  'version',
  'owner',
] as const;

const DEPENDENCY_FIELDS = [
  'edge_id',
  'consumer_id',
  'provider_id',
  'contract_type',
  'strength',
  'evidence',
] as const;

const TELEMETRY_STRING_FIELDS = [
  'observation_id',
  'timestamp',
  'consumer_id',
  'provider_id',
  'status',
] as const;

const TELEMETRY_NUMBER_FIELDS = ['calls', 'latency_ms'] as const;

const CHANGE_FIELDS = [
  'change_id',
  'component_id',
  'change_type',
  'description',
  'urgency',
] as const;

const COMPONENT_FIELD_SET = new Set<string>(COMPONENT_FIELDS);
const DEPENDENCY_FIELD_SET = new Set<string>(DEPENDENCY_FIELDS);
const TELEMETRY_FIELD_SET = new Set<string>([
  ...TELEMETRY_STRING_FIELDS,
  ...TELEMETRY_NUMBER_FIELDS,
]);
const CHANGE_FIELD_SET = new Set<string>(CHANGE_FIELDS);

const FORBIDDEN_KEYS = new Set<string>(['__proto__', 'constructor', 'prototype']);

export function sanitizeControlChars(text: string): string {
  return text.replace(/[\x00-\x1f\x7f]+/g, ' ').trim();
}

export function formatErrorValue(
  raw: string,
  maxLen = SNAPSHOT_LIMITS.maxErrorValueLength
): string {
  const cleaned = sanitizeControlChars(raw);
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3))}...`;
}

export interface ErrorCollector {
  readonly errors: ValidationErrorItem[];
  truncated: boolean;
  readonly maxErrors: number | null;
  readonly sanitizeValues: boolean;
  readonly maxErrorValueLength: number;
  push: (sheet: string, row: number, message: string) => boolean;
}

export function createErrorCollector(options?: {
  maxErrors?: number | null;
  sanitizeValues?: boolean;
  maxErrorValueLength?: number;
}): ErrorCollector {
  const errors: ValidationErrorItem[] = [];
  const maxErrors = options?.maxErrors ?? null;
  const sanitizeValues = options?.sanitizeValues ?? false;
  const maxErrorValueLength = options?.maxErrorValueLength ?? SNAPSHOT_LIMITS.maxErrorValueLength;

  const collector: ErrorCollector = {
    errors,
    truncated: false,
    maxErrors,
    sanitizeValues,
    maxErrorValueLength,
    push(sheet: string, row: number, message: string): boolean {
      if (maxErrors !== null && errors.length >= maxErrors) {
        collector.truncated = true;
        return false;
      }
      errors.push({
        sheet,
        row,
        message: sanitizeValues ? sanitizeControlChars(message) : message,
      });
      return true;
    },
  };
  return collector;
}

function fmtCell(raw: string, collector: ErrorCollector): string {
  if (!collector.sanitizeValues) return raw;
  return formatErrorValue(raw, collector.maxErrorValueLength);
}

export function asTrimmedString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object' && value !== null && 'text' in value) {
    return String((value as { text: unknown }).text ?? '').trim();
  }
  return String(value).trim();
}

export function asFiniteNumber(value: unknown): number | null {
  if (value === null || value === undefined || asTrimmedString(value) === '') {
    return null;
  }
  const num = typeof value === 'number' ? value : Number(asTrimmedString(value));
  return Number.isFinite(num) ? num : null;
}

export function validateComponents(
  rows: Iterable<RawSheetRow> | undefined,
  collector: ErrorCollector
): { components: ComponentRow[]; componentIds: Set<string> } {
  const components: ComponentRow[] = [];
  const componentIds = new Set<string>();

  if (!rows) {
    collector.push('Components', 1, 'Missing required sheet: Components');
    return { components, componentIds };
  }

  for (const { rowNumber, values } of rows) {
    if (collector.truncated) break;

    const component_id = asTrimmedString(values.component_id);
    if (!component_id) {
      if (!collector.push('Components', rowNumber, 'Missing component_id')) break;
      continue;
    }
    if (componentIds.has(component_id)) {
      if (
        !collector.push(
          'Components',
          rowNumber,
          `Duplicate component_id "${fmtCell(component_id, collector)}"`
        )
      ) {
        break;
      }
      continue;
    }

    const name = asTrimmedString(values.name);
    if (!name) {
      if (
        !collector.push(
          'Components',
          rowNumber,
          `Missing name for component "${fmtCell(component_id, collector)}"`
        )
      ) {
        break;
      }
      continue;
    }

    componentIds.add(component_id);
    components.push({
      component_id,
      name,
      domain: asTrimmedString(values.domain),
      type: asTrimmedString(values.type),
      criticality: asTrimmedString(values.criticality),
      version: asTrimmedString(values.version),
      owner: asTrimmedString(values.owner),
    });
  }

  return { components, componentIds };
}

export function validateDependencies(
  rows: Iterable<RawSheetRow> | undefined,
  componentIds: Set<string>,
  collector: ErrorCollector
): DependencyRow[] {
  const dependencies: DependencyRow[] = [];
  const edgeIds = new Set<string>();

  if (!rows) {
    collector.push('Dependencies', 1, 'Missing required sheet: Dependencies');
    return dependencies;
  }

  for (const { rowNumber, values } of rows) {
    if (collector.truncated) break;

    const edge_id = asTrimmedString(values.edge_id);
    const consumer_id = asTrimmedString(values.consumer_id);
    const provider_id = asTrimmedString(values.provider_id);
    const contractRaw = asTrimmedString(values.contract_type);
    const strengthRaw = asTrimmedString(values.strength);
    const evidenceRaw = asTrimmedString(values.evidence);

    let rowValid = true;

    if (!edge_id) {
      if (!collector.push('Dependencies', rowNumber, 'Missing edge_id')) break;
      rowValid = false;
    } else if (edgeIds.has(edge_id)) {
      if (
        !collector.push(
          'Dependencies',
          rowNumber,
          `Duplicate edge_id "${fmtCell(edge_id, collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!consumer_id || !componentIds.has(consumer_id)) {
      if (
        !collector.push(
          'Dependencies',
          rowNumber,
          `Missing or unknown consumer_id "${fmtCell(consumer_id, collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!provider_id || !componentIds.has(provider_id)) {
      if (
        !collector.push(
          'Dependencies',
          rowNumber,
          `Missing or unknown provider_id "${fmtCell(provider_id, collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (consumer_id && provider_id && consumer_id === provider_id) {
      if (
        !collector.push(
          'Dependencies',
          rowNumber,
          `Self-loop on "${fmtCell(consumer_id, collector)}" is not allowed`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!VALID_CONTRACT_TYPES.has(contractRaw as ContractType)) {
      if (
        !collector.push(
          'Dependencies',
          rowNumber,
          `Invalid contract_type "${fmtCell(contractRaw, collector)}" (expected API, Data, Event, or Auth)`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    const strength: Strength = strengthRaw === '' ? 'Unknown' : (strengthRaw as Strength);
    if (strengthRaw !== '' && !VALID_STRENGTHS.has(strength)) {
      if (
        !collector.push(
          'Dependencies',
          rowNumber,
          `Invalid strength "${fmtCell(strengthRaw, collector)}" (expected Hard, Soft, Unknown, or blank)`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    const evidence: Evidence = evidenceRaw === '' ? 'Unknown' : (evidenceRaw as Evidence);
    if (evidenceRaw !== '' && !VALID_EVIDENCE.has(evidence as Evidence)) {
      if (
        !collector.push(
          'Dependencies',
          rowNumber,
          `Invalid evidence "${fmtCell(evidenceRaw, collector)}" (expected Confirmed, Observed, Inferred, or blank)`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!rowValid) {
      continue;
    }

    edgeIds.add(edge_id);
    dependencies.push({
      edge_id,
      consumer_id,
      provider_id,
      contract_type: contractRaw as ContractType,
      strength,
      evidence,
    });
  }

  return dependencies;
}

export function validateTelemetry(
  rows: Iterable<RawSheetRow> | undefined,
  componentIds: Set<string>,
  collector: ErrorCollector
): TelemetryRow[] {
  const telemetry: TelemetryRow[] = [];
  const observationIds = new Set<string>();

  if (!rows) {
    collector.push('Telemetry', 1, 'Missing required sheet: Telemetry');
    return telemetry;
  }

  for (const { rowNumber, values } of rows) {
    if (collector.truncated) break;

    const observation_id = asTrimmedString(values.observation_id);
    const consumer_id = asTrimmedString(values.consumer_id);
    const provider_id = asTrimmedString(values.provider_id);
    const calls = asFiniteNumber(values.calls);
    const latency_ms = asFiniteNumber(values.latency_ms);

    let rowValid = true;

    if (!observation_id) {
      if (!collector.push('Telemetry', rowNumber, 'Missing observation_id')) break;
      rowValid = false;
    } else if (observationIds.has(observation_id)) {
      if (
        !collector.push(
          'Telemetry',
          rowNumber,
          `Duplicate observation_id "${fmtCell(observation_id, collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!consumer_id || !componentIds.has(consumer_id)) {
      if (
        !collector.push(
          'Telemetry',
          rowNumber,
          `Missing or unknown consumer_id "${fmtCell(consumer_id, collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!provider_id || !componentIds.has(provider_id)) {
      if (
        !collector.push(
          'Telemetry',
          rowNumber,
          `Missing or unknown provider_id "${fmtCell(provider_id, collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (calls === null || calls < 0) {
      if (
        !collector.push(
          'Telemetry',
          rowNumber,
          `Invalid calls value "${fmtCell(asTrimmedString(values.calls), collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (latency_ms === null || latency_ms < 0) {
      if (
        !collector.push(
          'Telemetry',
          rowNumber,
          `Invalid latency_ms value "${fmtCell(asTrimmedString(values.latency_ms), collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!rowValid || calls === null || latency_ms === null) {
      continue;
    }

    observationIds.add(observation_id);
    telemetry.push({
      observation_id,
      timestamp: asTrimmedString(values.timestamp),
      consumer_id,
      provider_id,
      calls,
      status: asTrimmedString(values.status),
      latency_ms,
    });
  }

  return telemetry;
}

export function validateChanges(
  rows: Iterable<RawSheetRow> | undefined,
  componentIds: Set<string>,
  collector: ErrorCollector
): ChangeRow[] {
  const changes: ChangeRow[] = [];
  const changeIds = new Set<string>();

  if (!rows) {
    collector.push('Changes', 1, 'Missing required sheet: Changes');
    return changes;
  }

  for (const { rowNumber, values } of rows) {
    if (collector.truncated) break;

    const change_id = asTrimmedString(values.change_id);
    const component_id = asTrimmedString(values.component_id);
    const change_type = asTrimmedString(values.change_type);

    let rowValid = true;

    if (!change_id) {
      if (!collector.push('Changes', rowNumber, 'Missing change_id')) break;
      rowValid = false;
    } else if (changeIds.has(change_id)) {
      if (
        !collector.push(
          'Changes',
          rowNumber,
          `Duplicate change_id "${fmtCell(change_id, collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!component_id || !componentIds.has(component_id)) {
      if (
        !collector.push(
          'Changes',
          rowNumber,
          `Missing or unknown component_id "${fmtCell(component_id, collector)}"`
        )
      ) {
        break;
      }
      rowValid = false;
    }

    if (!change_type) {
      if (!collector.push('Changes', rowNumber, 'Missing change_type')) break;
      rowValid = false;
    }

    if (!rowValid) {
      continue;
    }

    changeIds.add(change_id);
    changes.push({
      change_id,
      component_id,
      change_type,
      description: asTrimmedString(values.description),
      urgency: asTrimmedString(values.urgency),
    });
  }

  return changes;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function describeNonStringValue(value: unknown, maxLen: number): string {
  if (value === null) return 'null';
  if (value === undefined) return 'undefined';
  if (typeof value === 'string') return formatErrorValue(value, maxLen);
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return '[array]';
  return `[${typeof value}]`;
}

interface UnknownKeyStats {
  count: number;
}

function* adaptJsonRows(
  rawRows: readonly unknown[],
  sheetName: string,
  stringFields: readonly string[],
  numberFields: readonly string[],
  allowedFieldSet: ReadonlySet<string>,
  collector: ErrorCollector,
  unknownStats: UnknownKeyStats,
  transformEvidenceUnknown: boolean
): Iterable<RawSheetRow> {
  for (let i = 0; i < rawRows.length; i++) {
    if (collector.truncated) return;

    const rowNumber = i + 1;
    const rawRow = rawRows[i];
    if (!isPlainObject(rawRow)) {
      collector.push(sheetName, rowNumber, 'Row must be a plain JSON object');
      continue;
    }

    for (const key of Object.keys(rawRow)) {
      if (FORBIDDEN_KEYS.has(key) || !allowedFieldSet.has(key)) {
        unknownStats.count += 1;
      }
    }

    const values: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    let rowTypeValid = true;

    for (const field of stringFields) {
      if (!Object.prototype.hasOwnProperty.call(rawRow, field)) continue;
      const val = rawRow[field];
      if (val === undefined) continue;
      if (typeof val !== 'string') {
        const desc = describeNonStringValue(val, collector.maxErrorValueLength);
        if (!collector.push(sheetName, rowNumber, `Field "${field}" must be a string (got "${desc}")`)) {
          return;
        }
        rowTypeValid = false;
        continue;
      }
      if (transformEvidenceUnknown && field === 'evidence' && val.trim() === 'Unknown') {
        // Known trap: the workbook importer turns blank evidence cells into "Unknown",
        // while the shared dependency validator expects '' for Unknown evidence.
        values[field] = '';
      } else {
        values[field] = val;
      }
    }

    for (const field of numberFields) {
      if (!Object.prototype.hasOwnProperty.call(rawRow, field)) continue;
      const val = rawRow[field];
      if (val === undefined) continue;
      if (typeof val !== 'number' || !Number.isFinite(val)) {
        const desc = describeNonStringValue(val, collector.maxErrorValueLength);
        if (
          !collector.push(
            sheetName,
            rowNumber,
            `Field "${field}" must be a finite number (got "${desc}")`
          )
        ) {
          return;
        }
        rowTypeValid = false;
        continue;
      }
      values[field] = val;
    }

    if (!rowTypeValid) {
      continue;
    }

    yield { rowNumber, values };
  }
}

/**
 * Shared strict snapshot validator for JSON objects across CLI, MCP server, and browser viewer.
 * Enforces size/row limits before row iteration and reuses the M1 sheet validators without
 * altering workbook error wording.
 */
export function validateSnapshotObject(
  data: unknown,
  limitsOverride?: Partial<SnapshotLimits>
): SnapshotValidationResult {
  const limits: SnapshotLimits = { ...SNAPSHOT_LIMITS, ...limitsOverride };
  const warnings: string[] = [];
  const collector = createErrorCollector({
    maxErrors: limits.maxErrors,
    sanitizeValues: true,
    maxErrorValueLength: limits.maxErrorValueLength,
  });

  if (!isPlainObject(data)) {
    collector.push('Snapshot', 1, 'Expected a plain JSON object at top level');
    return { ok: false, errors: collector.errors, truncated: collector.truncated, warnings };
  }

  const extraTopKeys: string[] = [];
  for (const key of Object.keys(data)) {
    if (FORBIDDEN_KEYS.has(key) || !TOP_LEVEL_KEYS.has(key)) {
      extraTopKeys.push(formatErrorValue(key, limits.maxErrorValueLength));
    }
  }
  if (extraTopKeys.length > 0) {
    warnings.push(`Ignored unknown top-level key(s): ${extraTopKeys.join(', ')}`);
  }

  const rawId = Object.prototype.hasOwnProperty.call(data, 'snapshot_id') ? data.snapshot_id : undefined;
  let snapshotId = '';
  if (typeof rawId !== 'string') {
    collector.push('Snapshot', 1, 'snapshot_id must be a non-empty string');
  } else if (/[\x00-\x1f\x7f]/.test(rawId)) {
    collector.push('Snapshot', 1, 'snapshot_id must not contain control characters');
  } else {
    const trimmed = rawId.trim();
    if (trimmed.length === 0) {
      collector.push('Snapshot', 1, 'snapshot_id must be a non-empty string');
    } else if (trimmed.length > limits.maxSnapshotIdLength) {
      collector.push(
        'Snapshot',
        1,
        `snapshot_id exceeds maximum length of ${limits.maxSnapshotIdLength} characters`
      );
    } else {
      snapshotId = trimmed;
    }
  }

  const arraySpecs = [
    { key: 'components', sheet: 'Components', max: limits.maxComponents },
    { key: 'dependencies', sheet: 'Dependencies', max: limits.maxDependencies },
    { key: 'telemetry', sheet: 'Telemetry', max: limits.maxTelemetry },
    { key: 'changes', sheet: 'Changes', max: limits.maxChanges },
  ] as const;

  let shapeOrLimitFailed = false;
  const arrays: Partial<Record<(typeof arraySpecs)[number]['key'], unknown[]>> = {};

  for (const spec of arraySpecs) {
    const val = Object.prototype.hasOwnProperty.call(data, spec.key) ? data[spec.key] : undefined;
    if (!Array.isArray(val)) {
      collector.push(spec.sheet, 1, `"${spec.key}" must be an array`);
      shapeOrLimitFailed = true;
      continue;
    }
    if (val.length > spec.max) {
      collector.push(
        spec.sheet,
        1,
        `"${spec.key}" has ${val.length} rows, exceeding limit of ${spec.max}`
      );
      shapeOrLimitFailed = true;
      continue;
    }
    arrays[spec.key] = val;
  }

  // Stop before row validation if any required array is missing, non-array, or oversized.
  if (shapeOrLimitFailed) {
    return { ok: false, errors: collector.errors, truncated: collector.truncated, warnings };
  }

  const unknownRowStats: UnknownKeyStats = { count: 0 };

  const compIter = adaptJsonRows(
    arrays.components!,
    'Components',
    COMPONENT_FIELDS,
    [],
    COMPONENT_FIELD_SET,
    collector,
    unknownRowStats,
    false
  );
  const { components, componentIds } = validateComponents(compIter, collector);

  const depIter = collector.truncated
    ? []
    : adaptJsonRows(
        arrays.dependencies!,
        'Dependencies',
        DEPENDENCY_FIELDS,
        [],
        DEPENDENCY_FIELD_SET,
        collector,
        unknownRowStats,
        true
      );
  const dependencies = collector.truncated
    ? []
    : validateDependencies(depIter, componentIds, collector);

  const telIter = collector.truncated
    ? []
    : adaptJsonRows(
        arrays.telemetry!,
        'Telemetry',
        TELEMETRY_STRING_FIELDS,
        TELEMETRY_NUMBER_FIELDS,
        TELEMETRY_FIELD_SET,
        collector,
        unknownRowStats,
        false
      );
  const telemetry = collector.truncated
    ? []
    : validateTelemetry(telIter, componentIds, collector);

  const chgIter = collector.truncated
    ? []
    : adaptJsonRows(
        arrays.changes!,
        'Changes',
        CHANGE_FIELDS,
        [],
        CHANGE_FIELD_SET,
        collector,
        unknownRowStats,
        false
      );
  const changes = collector.truncated
    ? []
    : validateChanges(chgIter, componentIds, collector);

  if (unknownRowStats.count > 0) {
    warnings.push(`Ignored ${unknownRowStats.count} unknown field value(s) across rows`);
  }

  if (collector.errors.length > 0) {
    return {
      ok: false,
      errors: collector.errors,
      truncated: collector.truncated,
      warnings,
    };
  }

  return {
    ok: true,
    snapshot: {
      snapshot_id: snapshotId,
      components,
      dependencies,
      telemetry,
      changes,
    },
    warnings,
  };
}

export function formatSnapshotErrorSummary(
  errors: readonly ValidationErrorItem[],
  truncated: boolean,
  maxDisplay = 10
): string {
  const shown = errors
    .slice(0, maxDisplay)
    .map((e) => `[${e.sheet} row ${e.row}] ${e.message}`);
  const hiddenCount = Math.max(0, errors.length - shown.length);
  const moreParts: string[] = [];
  if (hiddenCount > 0) {
    moreParts.push(`+${hiddenCount} more`);
  }
  if (truncated) {
    moreParts.push('error list truncated at 200 items');
  }
  const suffix = moreParts.length > 0 ? ` (${moreParts.join(', ')})` : '';
  return `Invalid snapshot: ${shown.join('; ')}${suffix}`;
}
