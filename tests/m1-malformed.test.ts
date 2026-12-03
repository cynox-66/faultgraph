import { mkdtempSync, rmSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { importWorkbookFromFile, writeSnapshotFromWorkbook } from '../src/m1/importWorkbook.js';
import { validateWorkbookData, type RawSheetRow, type RawWorkbookData } from '../src/m1/validate.js';
import type { ValidationErrorItem } from '../src/types.js';

/**
 * Extra T1 malformed-workbook coverage (docs/08-testing.md T1):
 * duplicate ids, missing services, invalid values, missing sheets.
 * Each case checks the loud failure names the sheet and row.
 */

const tempDirs: string[] = [];
after(() => {
  for (const d of tempDirs) rmSync(d, { recursive: true, force: true });
});

function row(rowNumber: number, values: Record<string, unknown>): RawSheetRow {
  return { rowNumber, values };
}

function validData(): RawWorkbookData {
  return {
    components: [
      row(2, { component_id: 'S001', name: 'a', domain: 'D', type: 'Service', criticality: 'Tier 1', version: '1', owner: 'T' }),
      row(3, { component_id: 'S002', name: 'b', domain: 'D', type: 'Service', criticality: 'Tier 1', version: '1', owner: 'T' }),
    ],
    dependencies: [
      row(2, { edge_id: 'L001', consumer_id: 'S002', provider_id: 'S001', contract_type: 'API', strength: 'Hard', evidence: 'Confirmed' }),
    ],
    telemetry: [
      row(2, { observation_id: 'OBS1', timestamp: '2026-11-28T10:00:00Z', consumer_id: 'S002', provider_id: 'S001', calls: 10, status: '200 OK', latency_ms: 5 }),
    ],
    changes: [row(2, { change_id: 'CH1', component_id: 'S001', change_type: 'Unavailable', description: 'x', urgency: 'Planned' })],
  };
}

function errorsOf(raw: RawWorkbookData): ValidationErrorItem[] {
  const result = validateWorkbookData(raw);
  assert.equal(result.ok, false, 'expected validation to fail');
  return result.ok ? [] : result.errors;
}

function has(errors: ValidationErrorItem[], sheet: string, rowNumber: number, text: string): boolean {
  return errors.some((e) => e.sheet === sheet && e.row === rowNumber && e.message.includes(text));
}

describe('T1 malformed workbook: baseline', () => {
  it('the small valid fixture passes', () => {
    assert.equal(validateWorkbookData(validData()).ok, true);
  });
});

describe('T1 malformed workbook: duplicate ids', () => {
  it('duplicate component_id', () => {
    const raw = validData();
    raw.components![1].values.component_id = 'S001';
    assert.ok(has(errorsOf(raw), 'Components', 3, 'Duplicate component_id'));
  });

  it('duplicate observation_id', () => {
    const raw = validData();
    raw.telemetry!.push(row(3, { ...raw.telemetry![0].values }));
    assert.ok(has(errorsOf(raw), 'Telemetry', 3, 'Duplicate observation_id'));
  });

  it('duplicate change_id', () => {
    const raw = validData();
    raw.changes!.push(row(3, { ...raw.changes![0].values }));
    assert.ok(has(errorsOf(raw), 'Changes', 3, 'Duplicate change_id'));
  });
});

describe('T1 malformed workbook: missing services and missing ids', () => {
  it('dependency provider_id not in Components', () => {
    const raw = validData();
    raw.dependencies![0].values.provider_id = 'S404';
    assert.ok(has(errorsOf(raw), 'Dependencies', 2, 'S404'));
  });

  it('dependency with blank consumer_id', () => {
    const raw = validData();
    raw.dependencies![0].values.consumer_id = '';
    assert.ok(has(errorsOf(raw), 'Dependencies', 2, 'consumer_id'));
  });

  it('telemetry referencing an unknown service', () => {
    const raw = validData();
    raw.telemetry![0].values.consumer_id = 'S404';
    assert.ok(has(errorsOf(raw), 'Telemetry', 2, 'S404'));
  });

  it('change on an unknown service', () => {
    const raw = validData();
    raw.changes![0].values.component_id = 'S404';
    assert.ok(has(errorsOf(raw), 'Changes', 2, 'S404'));
  });

  it('component with blank component_id', () => {
    const raw = validData();
    raw.components![0].values.component_id = '';
    assert.ok(has(errorsOf(raw), 'Components', 2, 'Missing component_id'));
  });

  it('dependency with blank edge_id', () => {
    const raw = validData();
    raw.dependencies![0].values.edge_id = '';
    assert.ok(has(errorsOf(raw), 'Dependencies', 2, 'Missing edge_id'));
  });
});

describe('T1 malformed workbook: invalid values', () => {
  it('invalid contract_type', () => {
    const raw = validData();
    raw.dependencies![0].values.contract_type = 'GraphQL';
    assert.ok(has(errorsOf(raw), 'Dependencies', 2, 'Invalid contract_type "GraphQL"'));
  });

  it('invalid strength and evidence are both reported with the row', () => {
    const raw = validData();
    raw.dependencies![0].values.strength = 'Medium';
    raw.dependencies![0].values.evidence = 'Guessed';
    const errors = errorsOf(raw);
    assert.ok(has(errors, 'Dependencies', 2, 'Invalid strength "Medium"'));
    assert.ok(has(errors, 'Dependencies', 2, 'Invalid evidence "Guessed"'));
  });

  it('telemetry with non-numeric calls', () => {
    const raw = validData();
    raw.telemetry![0].values.calls = 'many';
    assert.ok(has(errorsOf(raw), 'Telemetry', 2, 'Invalid calls'));
  });

  it('telemetry with non-numeric latency_ms', () => {
    const raw = validData();
    raw.telemetry![0].values.latency_ms = 'slow';
    assert.ok(has(errorsOf(raw), 'Telemetry', 2, 'Invalid latency_ms'));
  });

  it('change with blank change_type', () => {
    const raw = validData();
    raw.changes![0].values.change_type = '';
    assert.ok(has(errorsOf(raw), 'Changes', 2, 'Missing change_type'));
  });

  it('several problems in one workbook are all reported, not just the first', () => {
    const raw = validData();
    raw.dependencies![0].values.contract_type = 'GraphQL';
    raw.changes![0].values.change_type = '';
    const errors = errorsOf(raw);
    assert.ok(has(errors, 'Dependencies', 2, 'contract_type'));
    assert.ok(has(errors, 'Changes', 2, 'change_type'));
  });
});

describe('T1 malformed workbook: missing sheets', () => {
  for (const [key, sheet] of [
    ['components', 'Components'],
    ['dependencies', 'Dependencies'],
    ['telemetry', 'Telemetry'],
    ['changes', 'Changes'],
  ] as const) {
    it(`missing ${sheet} sheet`, () => {
      const raw = validData();
      delete raw[key];
      assert.ok(errorsOf(raw).some((e) => e.sheet === sheet && e.message.includes('Missing required sheet')));
    });
  }

  it('a real .xlsx file without the Changes sheet fails loudly and writes no snapshot', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'team-spd-t1-'));
    tempDirs.push(dir);
    const xlsxPath = join(dir, 'no-changes.xlsx');
    const outPath = join(dir, 'snapshot.json');

    const wb = new ExcelJS.Workbook();
    const comps = wb.addWorksheet('Components');
    comps.addRow(['component_id', 'name', 'domain', 'type', 'criticality', 'version', 'owner']);
    comps.addRow(['S001', 'a', 'D', 'Service', 'Tier 1', '1', 'T']);
    const deps = wb.addWorksheet('Dependencies');
    deps.addRow(['edge_id', 'consumer_id', 'provider_id', 'contract_type', 'strength', 'evidence']);
    const tel = wb.addWorksheet('Telemetry');
    tel.addRow(['observation_id', 'timestamp', 'consumer_id', 'provider_id', 'calls', 'status', 'latency_ms']);
    await wb.xlsx.writeFile(xlsxPath);

    const imported = await importWorkbookFromFile(xlsxPath);
    assert.equal(imported.ok, false);
    if (!imported.ok) {
      assert.ok(imported.errors.some((e) => e.sheet === 'Changes' && e.message.includes('Missing required sheet')));
    }

    const written = await writeSnapshotFromWorkbook(xlsxPath, outPath);
    assert.equal(written.ok, false);
    assert.equal(existsSync(outPath), false);
  });
});
