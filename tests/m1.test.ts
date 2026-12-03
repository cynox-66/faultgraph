import { mkdtempSync, existsSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import ExcelJS from 'exceljs';
import { importWorkbookFromFile, writeSnapshotFromWorkbook } from '../src/m1/importWorkbook.js';
import { validateWorkbookData, type RawWorkbookData } from '../src/m1/validate.js';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'team-spd-m1-'));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeValidRawData(): RawWorkbookData {
  return {
    components: [
      {
        rowNumber: 2,
        values: {
          component_id: 'S006',
          name: 'identity-queue',
          domain: 'Identity',
          type: 'Queue',
          criticality: 'Tier 0',
          version: '1.0',
          owner: 'Team A',
        },
      },
      {
        rowNumber: 3,
        values: {
          component_id: 'S007',
          name: 'identity-adapter',
          domain: 'Identity',
          type: 'Service',
          criticality: 'Tier 1',
          version: '1.2',
          owner: 'Team E',
        },
      },
    ],
    dependencies: [
      {
        rowNumber: 2,
        values: {
          edge_id: 'L008',
          consumer_id: 'S007',
          provider_id: 'S006',
          contract_type: 'Event',
          strength: 'Soft',
          evidence: 'Confirmed',
        },
      },
      {
        rowNumber: 3,
        values: {
          edge_id: 'L099',
          consumer_id: 'S006',
          provider_id: 'S007',
          contract_type: 'API',
          strength: '',
          evidence: null,
        },
      },
    ],
    telemetry: [
      {
        rowNumber: 2,
        values: {
          observation_id: 'OBS001',
          timestamp: '2026-11-28T10:00:00Z',
          consumer_id: 'S007',
          provider_id: 'S006',
          calls: 120,
          status: '200 OK',
          latency_ms: 14,
        },
      },
    ],
    changes: [
      {
        rowNumber: 2,
        values: {
          change_id: 'CH009',
          component_id: 'S006',
          change_type: 'Event incompatible',
          description: 'Schema field renamed',
          urgency: 'Emergency',
        },
      },
    ],
  };
}

async function writeTestWorkbook(filePath: string, raw: RawWorkbookData): Promise<void> {
  const wb = new ExcelJS.Workbook();

  const addSheet = (name: string, headers: string[], rows: Array<Record<string, unknown>> | undefined) => {
    if (!rows) return;
    const ws = wb.addWorksheet(name);
    ws.addRow(headers);
    for (const row of rows) {
      ws.addRow(headers.map((h) => row[h] ?? null));
    }
  };

  addSheet(
    'Components',
    ['component_id', 'name', 'domain', 'type', 'criticality', 'version', 'owner'],
    raw.components?.map((r) => r.values)
  );
  addSheet(
    'Dependencies',
    ['edge_id', 'consumer_id', 'provider_id', 'contract_type', 'strength', 'evidence'],
    raw.dependencies?.map((r) => r.values)
  );
  addSheet(
    'Telemetry',
    ['observation_id', 'timestamp', 'consumer_id', 'provider_id', 'calls', 'status', 'latency_ms'],
    raw.telemetry?.map((r) => r.values)
  );
  addSheet(
    'Changes',
    ['change_id', 'component_id', 'change_type', 'description', 'urgency'],
    raw.changes?.map((r) => r.values)
  );

  await wb.xlsx.writeFile(filePath);
}

describe('M1 workbook validation and snapshot import (T1)', () => {
  it('imports a valid workbook, normalizes blank strength/evidence to Unknown, and writes snapshot.json', async () => {
    const dir = makeTempDir();
    const xlsxPath = join(dir, 'valid.xlsx');
    const outPath = join(dir, 'snapshot.json');
    await writeTestWorkbook(xlsxPath, makeValidRawData());

    const result = await writeSnapshotFromWorkbook(xlsxPath, outPath);
    assert.equal(result.ok, true);
    if (!result.ok) return;

    assert.match(result.snapshot.snapshot_id, /^ps04-[a-f0-9]{12}$/);
    assert.equal(result.snapshot.components.length, 2);
    assert.equal(result.snapshot.dependencies.length, 2);
    assert.equal(result.snapshot.dependencies[1].strength, 'Unknown');
    assert.equal(result.snapshot.dependencies[1].evidence, 'Unknown');
    assert.equal(existsSync(outPath), true);

    const written = JSON.parse(readFileSync(outPath, 'utf8'));
    assert.equal(written.snapshot_id, result.snapshot.snapshot_id);
  });

  it('rejects non-blank unknown enum values loudly and does not create snapshot.json', async () => {
    const dir = makeTempDir();
    const xlsxPath = join(dir, 'bad-enum.xlsx');
    const outPath = join(dir, 'snapshot.json');
    const raw = makeValidRawData();
    raw.dependencies![0].values.strength = 'Medium';
    raw.dependencies![1].values.evidence = 'Guessed';
    await writeTestWorkbook(xlsxPath, raw);

    const result = await writeSnapshotFromWorkbook(xlsxPath, outPath);
    assert.equal(result.ok, false);
    if (result.ok) return;

    assert.equal(existsSync(outPath), false);
    assert.equal(result.errors.length, 2);
    assert.deepEqual(result.errors[0], {
      sheet: 'Dependencies',
      row: 2,
      message: 'Invalid strength "Medium" (expected Hard, Soft, Unknown, or blank)',
    });
    assert.deepEqual(result.errors[1], {
      sheet: 'Dependencies',
      row: 3,
      message: 'Invalid evidence "Guessed" (expected Confirmed, Observed, Inferred, or blank)',
    });
  });

  it('rejects duplicate IDs across sheets with exact sheet and row', () => {
    const raw = makeValidRawData();
    raw.dependencies!.push({
      rowNumber: 4,
      values: {
        edge_id: 'L008',
        consumer_id: 'S007',
        provider_id: 'S006',
        contract_type: 'API',
        strength: 'Hard',
        evidence: 'Confirmed',
      },
    });

    const result = validateWorkbookData(raw);
    assert.equal(result.ok, false);
    if (result.ok) return;

    assert.ok(result.errors.some((e) => e.sheet === 'Dependencies' && e.row === 4 && e.message.includes('Duplicate edge_id')));
  });

  it('rejects dangling service references and self-loops', () => {
    const raw = makeValidRawData();
    raw.dependencies![0].values.consumer_id = 'S999';
    raw.dependencies![1].values.consumer_id = 'S006';
    raw.dependencies![1].values.provider_id = 'S006';

    const result = validateWorkbookData(raw);
    assert.equal(result.ok, false);
    if (result.ok) return;

    assert.ok(result.errors.some((e) => e.sheet === 'Dependencies' && e.row === 2 && e.message.includes('S999')));
    assert.ok(result.errors.some((e) => e.sheet === 'Dependencies' && e.row === 3 && e.message.includes('Self-loop')));
  });

  it('rejects missing required sheets', () => {
    const raw = makeValidRawData();
    delete raw.changes;

    const result = validateWorkbookData(raw);
    assert.equal(result.ok, false);
    if (result.ok) return;

    assert.ok(result.errors.some((e) => e.sheet === 'Changes' && e.message.includes('Missing required sheet')));
  });

  it('validates the released PS04_Before_It_Breaks.xlsx workbook (T1)', async (t) => {
    const workbookPath = resolve('PS04_Before_It_Breaks.xlsx');
    if (!existsSync(workbookPath)) {
      t.skip('PS04_Before_It_Breaks.xlsx not found in repo root');
      return;
    }

    const result = await importWorkbookFromFile(workbookPath);
    assert.equal(result.ok, true, result.ok ? '' : JSON.stringify(result.errors));
    if (!result.ok) return;

    assert.equal(result.snapshot.components.length, 60);
    assert.equal(result.snapshot.dependencies.length, 107);
    assert.equal(result.snapshot.telemetry.length, 600);
    assert.equal(result.snapshot.changes.length, 36);
  });
});
