import type {
  ChangeInput,
  EngineResult,
  RiskLabel,
  RulesConfig,
  Snapshot,
} from '../types.js';
import {
  analyzeImpact,
  EMPTY_CONSUMERS_WARNING,
  normalizeRules,
} from './index.js';

export const BATCH_MAX_ROWS = 1_000;
export const BATCH_MAX_BYTES = 2 * 1024 * 1024; // 2 MiB
export const BATCH_FORMAT_NOTE =
  'Output format is our assumption. The organizers have not specified one (docs/10 question 4).';

export const ACCEPTED_CHANGE_TYPES = [
  'Unavailable',
  'API incompatible',
  'Data incompatible',
  'Event incompatible',
  'Auth incompatible',
  'Schema incompatible',
] as const;

const ACCEPTED_CHANGE_TYPE_SET = new Set<string>(
  ACCEPTED_CHANGE_TYPES.map((t) => t.toLowerCase())
);

export type BatchFormat = 'csv' | 'json';

export interface BatchRow {
  index: number; // 1-based input row number
  component_id: string;
  change_type: string;
  change_id?: string;
  urgency?: string;
  parseError?: string;
}

export interface BatchParseError {
  index: number; // 0 for file/header-level fatal error, >=1 for row-level
  message: string;
}

export interface BatchParseResult {
  format: BatchFormat;
  rows: BatchRow[];
  errors: BatchParseError[];
}

export type BatchRowResult =
  | {
      index: number;
      ok: true;
      change: ChangeInput;
      result: EngineResult;
    }
  | {
      index: number;
      ok: false;
      change: ChangeInput;
      error: string;
    };

export interface BatchExportMeta {
  snapshot_id: string;
  map_label: string;
  rules: RulesConfig;
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
}

function detectFormat(text: string): BatchFormat {
  const trimmed = stripBom(text).trimStart();
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    return 'json';
  }
  return 'csv';
}

/**
 * RFC 4180 CSV parser supporting quoted fields, embedded commas/newlines,
 * `""` escapes, CRLF/LF line endings, and skipping completely blank lines.
 */
function parseCsvRecords(input: string): { records: string[][]; error?: string } {
  const records: string[][] = [];
  let row: string[] = [];
  let field = '';
  let inQuotes = false;
  let fieldStarted = false;
  let i = 0;

  while (i < input.length) {
    const ch = input[i];

    if (inQuotes) {
      if (ch === '"') {
        if (input[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        inQuotes = false;
        i += 1;
        // Skip optional spaces before comma/EOL? RFC 4180 requires comma or EOL immediately.
        while (i < input.length && (input[i] === ' ' || input[i] === '\t')) {
          i += 1;
        }
        if (i < input.length && input[i] !== ',' && input[i] !== '\n' && input[i] !== '\r') {
          return {
            records: [],
            error: `Invalid CSV quoting near character ${i + 1}`,
          };
        }
        continue;
      }
      field += ch;
      i += 1;
      continue;
    }

    if (ch === '"' && !fieldStarted) {
      inQuotes = true;
      fieldStarted = true;
      i += 1;
      continue;
    }

    if (ch === ',') {
      row.push(field);
      field = '';
      fieldStarted = false;
      i += 1;
      continue;
    }

    if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && input[i + 1] === '\n') {
        i += 2;
      } else {
        i += 1;
      }
      row.push(field);
      const isBlank = row.length === 1 && row[0].trim() === '';
      if (!isBlank) {
        records.push(row);
      }
      row = [];
      field = '';
      fieldStarted = false;
      continue;
    }

    field += ch;
    fieldStarted = true;
    i += 1;
  }

  if (inQuotes) {
    return { records: [], error: 'Unterminated quoted CSV field' };
  }

  if (fieldStarted || row.length > 0) {
    row.push(field);
    const isBlank = row.length === 1 && row[0].trim() === '';
    if (!isBlank) {
      records.push(row);
    }
  }

  return { records };
}

function asOptionalTrimmed(v: unknown): string | undefined {
  if (v === null || v === undefined) return undefined;
  if (typeof v !== 'string') return String(v).trim();
  const t = v.trim();
  return t.length > 0 ? t : undefined;
}

export function parseBatchInput(
  text: string,
  format?: BatchFormat
): BatchParseResult {
  const cleanInput = stripBom(text);
  const resolvedFormat = format ?? detectFormat(cleanInput);

  if (cleanInput.trim() === '') {
    return {
      format: resolvedFormat,
      rows: [],
      errors: [{ index: 0, message: 'Batch input is empty.' }],
    };
  }

  if (resolvedFormat === 'json') {
    let parsed: unknown;
    try {
      parsed = JSON.parse(cleanInput);
    } catch (err: unknown) {
      return {
        format: 'json',
        rows: [],
        errors: [
          {
            index: 0,
            message: `Invalid JSON batch input: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }

    if (!Array.isArray(parsed)) {
      return {
        format: 'json',
        rows: [],
        errors: [
          {
            index: 0,
            message: 'JSON batch input must be an array of { component_id, change_type, change_id?, urgency? } objects.',
          },
        ],
      };
    }

    if (parsed.length === 0) {
      return {
        format: 'json',
        rows: [],
        errors: [{ index: 0, message: 'Batch input contains zero rows.' }],
      };
    }

    if (parsed.length > BATCH_MAX_ROWS) {
      return {
        format: 'json',
        rows: [],
        errors: [
          {
            index: 0,
            message: `Batch input has ${parsed.length} rows, exceeding maximum of ${BATCH_MAX_ROWS}.`,
          },
        ],
      };
    }

    const rows: BatchRow[] = [];
    const errors: BatchParseError[] = [];

    for (let i = 0; i < parsed.length; i++) {
      const idx = i + 1;
      const item = parsed[i];
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        const msg = 'Row must be a JSON object with component_id and change_type.';
        errors.push({ index: idx, message: msg });
        rows.push({
          index: idx,
          component_id: '',
          change_type: '',
          parseError: msg,
        });
        continue;
      }

      const rec = item as Record<string, unknown>;
      const compRaw = rec.component_id;
      const typeRaw = rec.change_type;
      const cidRaw = rec.change_id;
      const urgRaw = rec.urgency;

      if (typeof compRaw !== 'string' || compRaw.trim() === '') {
        const msg = 'Missing required field "component_id".';
        errors.push({ index: idx, message: msg });
        rows.push({
          index: idx,
          component_id: typeof compRaw === 'string' ? compRaw.trim() : '',
          change_type: typeof typeRaw === 'string' ? typeRaw.trim() : '',
          change_id: asOptionalTrimmed(cidRaw),
          urgency: asOptionalTrimmed(urgRaw),
          parseError: msg,
        });
        continue;
      }

      if (typeof typeRaw !== 'string' || typeRaw.trim() === '') {
        const msg = 'Missing required field "change_type".';
        errors.push({ index: idx, message: msg });
        rows.push({
          index: idx,
          component_id: compRaw.trim(),
          change_type: '',
          change_id: asOptionalTrimmed(cidRaw),
          urgency: asOptionalTrimmed(urgRaw),
          parseError: msg,
        });
        continue;
      }

      rows.push({
        index: idx,
        component_id: compRaw.trim(),
        change_type: typeRaw.trim(),
        change_id: typeof cidRaw === 'string' ? asOptionalTrimmed(cidRaw) : undefined,
        urgency: typeof urgRaw === 'string' ? asOptionalTrimmed(urgRaw) : undefined,
      });
    }

    return { format: 'json', rows, errors };
  }

  // CSV path
  const csvRes = parseCsvRecords(cleanInput);
  if (csvRes.error) {
    return {
      format: 'csv',
      rows: [],
      errors: [{ index: 0, message: csvRes.error }],
    };
  }

  if (csvRes.records.length === 0) {
    return {
      format: 'csv',
      rows: [],
      errors: [{ index: 0, message: 'CSV batch input has no header row.' }],
    };
  }

  const headers = csvRes.records[0].map((h) => h.trim().toLowerCase());
  const compIdx = headers.indexOf('component_id');
  const typeIdx = headers.indexOf('change_type');
  const changeIdIdx = headers.indexOf('change_id');
  const urgencyIdx = headers.indexOf('urgency');

  if (compIdx === -1 || typeIdx === -1) {
    return {
      format: 'csv',
      rows: [],
      errors: [
        {
          index: 0,
          message:
            'CSV header row must include "component_id" and "change_type" columns.',
        },
      ],
    };
  }

  const dataRecords = csvRes.records.slice(1);
  if (dataRecords.length === 0) {
    return {
      format: 'csv',
      rows: [],
      errors: [{ index: 0, message: 'CSV batch input contains zero data rows.' }],
    };
  }

  if (dataRecords.length > BATCH_MAX_ROWS) {
    return {
      format: 'csv',
      rows: [],
      errors: [
        {
          index: 0,
          message: `Batch input has ${dataRecords.length} rows, exceeding maximum of ${BATCH_MAX_ROWS}.`,
        },
      ],
    };
  }

  const rows: BatchRow[] = [];
  const errors: BatchParseError[] = [];

  for (let i = 0; i < dataRecords.length; i++) {
    const idx = i + 1;
    const rec = dataRecords[i];
    const component_id = (rec[compIdx] ?? '').trim();
    const change_type = (rec[typeIdx] ?? '').trim();
    const change_id =
      changeIdIdx !== -1 ? asOptionalTrimmed(rec[changeIdIdx]) : undefined;
    const urgency =
      urgencyIdx !== -1 ? asOptionalTrimmed(rec[urgencyIdx]) : undefined;

    if (!component_id) {
      const msg = 'Missing required field "component_id".';
      errors.push({ index: idx, message: msg });
      rows.push({
        index: idx,
        component_id,
        change_type,
        change_id,
        urgency,
        parseError: msg,
      });
      continue;
    }

    if (!change_type) {
      const msg = 'Missing required field "change_type".';
      errors.push({ index: idx, message: msg });
      rows.push({
        index: idx,
        component_id,
        change_type,
        change_id,
        urgency,
        parseError: msg,
      });
      continue;
    }

    rows.push({
      index: idx,
      component_id,
      change_type,
      change_id,
      urgency,
    });
  }

  return { format: 'csv', rows, errors };
}

export function runBatch(
  snapshot: Snapshot,
  rows: readonly BatchRow[],
  partialRules?: Partial<RulesConfig>
): BatchRowResult[] {
  const rules = normalizeRules(partialRules);
  const compIds = new Set(snapshot.components.map((c) => c.component_id));
  const changeById = new Map(snapshot.changes.map((c) => [c.change_id, c]));

  return rows.map((row): BatchRowResult => {
    const change: ChangeInput = {
      component_id: row.component_id,
      change_type: row.change_type,
    };
    if (row.change_id !== undefined) change.change_id = row.change_id;
    if (row.urgency !== undefined) change.urgency = row.urgency;

    if (row.parseError) {
      return { index: row.index, ok: false, change, error: row.parseError };
    }

    if (!row.component_id) {
      return {
        index: row.index,
        ok: false,
        change,
        error: 'Missing required field "component_id".',
      };
    }

    if (!row.change_type) {
      return {
        index: row.index,
        ok: false,
        change,
        error: 'Missing required field "change_type".',
      };
    }

    if (!compIds.has(row.component_id)) {
      return {
        index: row.index,
        ok: false,
        change,
        error: `Unknown component_id "${row.component_id}" in snapshot "${snapshot.snapshot_id}".`,
      };
    }

    if (!ACCEPTED_CHANGE_TYPE_SET.has(row.change_type.trim().toLowerCase())) {
      return {
        index: row.index,
        ok: false,
        change,
        error: `Unsupported change_type "${row.change_type}" (accepted: ${ACCEPTED_CHANGE_TYPES.join(', ')}).`,
      };
    }

    if (row.change_id !== undefined) {
      const existing = changeById.get(row.change_id);
      if (existing) {
        if (
          existing.component_id !== row.component_id ||
          existing.change_type.trim().toLowerCase() !==
            row.change_type.trim().toLowerCase()
        ) {
          return {
            index: row.index,
            ok: false,
            change,
            error: `change_id "${row.change_id}" in snapshot refers to ${existing.component_id} (${existing.change_type}), not ${row.component_id} (${row.change_type}).`,
          };
        }
      }
    }

    try {
      const result = analyzeImpact(snapshot, change, rules);
      return { index: row.index, ok: true, change: result.change, result };
    } catch (err: unknown) {
      return {
        index: row.index,
        ok: false,
        change,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });
}

function guardFormulaCell(value: string): string {
  if (value.length === 0) return '';
  const ch = value[0];
  if (ch === '=' || ch === '+' || ch === '-' || ch === '@' || ch === '\t' || ch === '\r') {
    return `'${value}`;
  }
  return value;
}

function escapeCsvCell(raw: string): string {
  // Block spreadsheet formula injection in CSV ONLY and keep output LF-only.
  const guarded = guardFormulaCell(raw).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
  if (/[",\n]/.test(guarded)) {
    return `"${guarded.replace(/"/g, '""')}"`;
  }
  return guarded;
}

function csvLine(cells: readonly string[]): string {
  return cells.map(escapeCsvCell).join(',');
}

export function exportPairs(
  snapshot: Snapshot,
  results: readonly BatchRowResult[],
  format: BatchFormat,
  meta: BatchExportMeta
): string {
  if (format === 'json') {
    const payload = {
      meta: {
        snapshot_id: meta.snapshot_id || snapshot.snapshot_id,
        map_label: meta.map_label,
        rules: meta.rules,
        generated_by: 'Faultgraph',
        format_note: BATCH_FORMAT_NOTE,
      },
      rows: results.map((r) => {
        if (!r.ok) {
          return {
            index: r.index,
            ...(r.change.change_id !== undefined ? { change_id: r.change.change_id } : {}),
            component_id: r.change.component_id,
            change_type: r.change.change_type,
            ok: false,
            error: r.error,
            affected: [] as Array<{
              component_id: string;
              label: RiskLabel;
              hops: number;
              limiting_edge: string | null;
            }>,
          };
        }
        return {
          index: r.index,
          ...(r.change.change_id !== undefined ? { change_id: r.change.change_id } : {}),
          component_id: r.change.component_id,
          change_type: r.change.change_type,
          ok: true,
          affected: r.result.affected.map((a) => ({
            component_id: a.component_id,
            label: a.label,
            hops: a.hops,
            limiting_edge: a.limiting_edge,
          })),
        };
      }),
    };
    return `${JSON.stringify(payload, null, 2)}\n`;
  }

  const lines: string[] = [
    csvLine([
      'row',
      'change_id',
      'changed_component',
      'change_type',
      'affected_component',
      'label',
      'hops',
      'limiting_edge',
      'status',
      'message',
    ]),
  ];

  for (const r of results) {
    const rowStr = String(r.index);
    const changeIdStr = r.change.change_id ?? '';
    const compStr = r.change.component_id;
    const typeStr = r.change.change_type;

    if (!r.ok) {
      lines.push(
        csvLine([
          rowStr,
          changeIdStr,
          compStr,
          typeStr,
          '',
          '',
          '',
          '',
          'error',
          r.error,
        ])
      );
      continue;
    }

    if (r.result.affected.length === 0) {
      lines.push(
        csvLine([
          rowStr,
          changeIdStr,
          compStr,
          typeStr,
          '',
          '',
          '',
          '',
          'ok',
          EMPTY_CONSUMERS_WARNING,
        ])
      );
      continue;
    }

    for (const a of r.result.affected) {
      lines.push(
        csvLine([
          rowStr,
          changeIdStr,
          compStr,
          typeStr,
          a.component_id,
          a.label,
          String(a.hops),
          a.limiting_edge ?? '',
          'ok',
          '',
        ])
      );
    }
  }

  return `${lines.join('\n')}\n`;
}
