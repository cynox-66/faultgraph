import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BATCH_FORMAT_NOTE,
  BATCH_MAX_ROWS,
  exportPairs,
  parseBatchInput,
  runBatch,
} from '../src/m2/batch.js';
import { DEFAULT_RULES, EMPTY_CONSUMERS_WARNING } from '../src/m2/index.js';
import type { EngineResult, Snapshot } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const cliPath = path.join(repoRoot, 'dist/src/m2/cli.js');
const snapshot: Snapshot = JSON.parse(
  fs.readFileSync(path.join(repoRoot, 'snapshot.json'), 'utf8')
);
const practice36Snapshot = JSON.parse(
  fs.readFileSync(
    path.join(repoRoot, 'tests/snapshots/practice-36.snapshot.json'),
    'utf8'
  )
) as { results: EngineResult[] };

const tempDirs: string[] = [];
function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faultline-batch-'));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

async function runCli(
  args: string[]
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliPath, ...args], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c) => {
      stdout += String(c);
    });
    child.stderr.on('data', (c) => {
      stderr += String(c);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error('Batch CLI timed out'));
    }, 8000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

describe('T16 Batch input and export parity (CLI and in-process)', () => {
  it('produces byte-identical CSV and JSON output between CLI and exportPairs for all 36 practice changes, matching practice-36.snapshot.json counts', async () => {
    const dir = makeTempDir();
    const jsonBatchPath = path.join(dir, 'changes-36.json');
    const csvBatchPath = path.join(dir, 'changes-36.csv');

    const jsonRowsInput = snapshot.changes.map((c) => ({
      change_id: c.change_id,
      component_id: c.component_id,
      change_type: c.change_type,
      urgency: c.urgency,
    }));
    fs.writeFileSync(jsonBatchPath, JSON.stringify(jsonRowsInput, null, 2), 'utf8');

    const csvLines = [
      'change_id,component_id,change_type,urgency',
      ...snapshot.changes.map(
        (c) => `${c.change_id},${c.component_id},${c.change_type},${c.urgency}`
      ),
    ];
    fs.writeFileSync(csvBatchPath, `${csvLines.join('\n')}\n`, 'utf8');

    const parsedJson = parseBatchInput(fs.readFileSync(jsonBatchPath, 'utf8'));
    assert.equal(parsedJson.errors.length, 0);
    const resultsJson = runBatch(snapshot, parsedJson.rows, DEFAULT_RULES);

    const expectedJsonExport = exportPairs(snapshot, resultsJson, 'json', {
      snapshot_id: snapshot.snapshot_id,
      map_label: 'CLI snapshot file',
      rules: DEFAULT_RULES,
    });
    const expectedCsvExport = exportPairs(snapshot, resultsJson, 'csv', {
      snapshot_id: snapshot.snapshot_id,
      map_label: 'CLI snapshot file',
      rules: DEFAULT_RULES,
    });

    const cliJson = await runCli(['--batch', jsonBatchPath, '--format', 'json']);
    assert.equal(cliJson.code, 0);
    assert.equal(cliJson.stdout, expectedJsonExport);
    assert.equal(cliJson.stderr.trim(), '36 rows: 36 ok, 0 errors');

    const cliCsv = await runCli(['--batch', csvBatchPath, '--format', 'csv']);
    assert.equal(cliCsv.code, 0);
    assert.equal(cliCsv.stdout, expectedCsvExport);
    assert.equal(cliCsv.stderr.trim(), '36 rows: 36 ok, 0 errors');
    assert.equal(cliCsv.stdout.includes('\r'), false, 'CSV export must be LF-only');

    // Verify per-label affected counts match practice-36.snapshot.json exactly
    const parsedOut = JSON.parse(cliJson.stdout) as {
      meta: { format_note: string };
      rows: Array<{
        change_id: string;
        affected: Array<{ component_id: string; label: string }>;
      }>;
    };
    assert.equal(parsedOut.meta.format_note, BATCH_FORMAT_NOTE);
    assert.equal(parsedOut.rows.length, 36);
    for (let i = 0; i < 36; i++) {
      const counts = { High: 0, Degraded: 0, Uncertain: 0 };
      for (const a of parsedOut.rows[i].affected) {
        counts[a.label as keyof typeof counts] += 1;
      }
      assert.deepEqual(counts, practice36Snapshot.results[i].counts);
    }
  });

  it('shuffled input rows produce the same per-row results', () => {
    const reversed = [...snapshot.changes].reverse().map((c) => ({
      change_id: c.change_id,
      component_id: c.component_id,
      change_type: c.change_type,
      urgency: c.urgency,
    }));
    const fwdParsed = parseBatchInput(
      JSON.stringify(
        snapshot.changes.map((c) => ({
          change_id: c.change_id,
          component_id: c.component_id,
          change_type: c.change_type,
          urgency: c.urgency,
        }))
      )
    );
    const revParsed = parseBatchInput(JSON.stringify(reversed));
    const fwd = runBatch(snapshot, fwdParsed.rows, DEFAULT_RULES);
    const rev = runBatch(snapshot, revParsed.rows, DEFAULT_RULES);

    const revByCid = new Map(rev.map((r) => [r.change.change_id, r]));
    for (const f of fwd) {
      const match = revByCid.get(f.change.change_id);
      assert.ok(match && match.ok && f.ok);
      assert.deepEqual(match.result, f.result);
    }
  });

  it('tolerates UTF-8 BOM, quoted commas, blank lines, and keeps bad rows as status=error while exiting 0', async () => {
    const dir = makeTempDir();
    const csvPath = path.join(dir, 'mixed.csv');
    const csvWithBom =
      '\uFEFFcomponent_id,change_type,change_id,urgency\r\n' +
      'S006,"Event incompatible",CH009,"Urgent, P1"\r\n' +
      '\r\n' +
      'S999,Unavailable,,\r\n' +
      'S006,BogusType,,\r\n' +
      'S001,Event incompatible,CH009,\r\n';
    fs.writeFileSync(csvPath, csvWithBom, 'utf8');

    const res = await runCli(['--batch', csvPath, '--format', 'csv']);
    assert.equal(res.code, 0);
    assert.equal(res.stderr.trim(), '4 rows: 1 ok, 3 errors');
    assert.equal(res.stdout.includes('\r'), false);
    assert.match(res.stdout, /,error,.*Unknown component_id ""S999""/);
    assert.match(res.stdout, /,error,.*Unsupported change_type ""BogusType""/);
    assert.match(res.stdout, /,error,.*change_id ""CH009"" in snapshot refers to S006/);
  });

  it('blocks CSV spreadsheet formula injection while keeping JSON ids/text untouched', () => {
    const evilSnap: Snapshot = {
      snapshot_id: 'formula-test',
      components: [
        {
          component_id: '=CMD()',
          name: 'evil-root',
          domain: 'D',
          type: 'S',
          criticality: 'T0',
          version: '1',
          owner: 'T',
        },
        {
          component_id: '@SUM(1+1)',
          name: 'evil-consumer',
          domain: 'D',
          type: 'S',
          criticality: 'T0',
          version: '1',
          owner: 'T',
        },
        {
          component_id: '+1',
          name: 'plus-consumer',
          domain: 'D',
          type: 'S',
          criticality: 'T0',
          version: '1',
          owner: 'T',
        },
        {
          component_id: '-1',
          name: 'minus-consumer',
          domain: 'D',
          type: 'S',
          criticality: 'T0',
          version: '1',
          owner: 'T',
        },
      ],
      dependencies: [
        {
          edge_id: '=EDGE',
          provider_id: '=CMD()',
          consumer_id: '@SUM(1+1)',
          contract_type: 'API',
          strength: 'Soft',
          evidence: 'Confirmed',
        },
        {
          edge_id: 'E_PLUS',
          provider_id: '=CMD()',
          consumer_id: '+1',
          contract_type: 'API',
          strength: 'Hard',
          evidence: 'Confirmed',
        },
        {
          edge_id: 'E_MINUS',
          provider_id: '=CMD()',
          consumer_id: '-1',
          contract_type: 'API',
          strength: 'Hard',
          evidence: 'Confirmed',
        },
      ],
      telemetry: [],
      changes: [],
    };

    const parsed = parseBatchInput(
      JSON.stringify([
        { component_id: '=CMD()', change_type: 'Unavailable' },
        { component_id: '@SUM(1+1)', change_type: 'Unavailable' },
      ])
    );
    const results = runBatch(evilSnap, parsed.rows, DEFAULT_RULES);

    const jsonOut = JSON.parse(
      exportPairs(evilSnap, results, 'json', {
        snapshot_id: evilSnap.snapshot_id,
        map_label: 'test',
        rules: DEFAULT_RULES,
      })
    ) as {
      rows: Array<{
        component_id: string;
        affected: Array<{ component_id: string; limiting_edge: string | null }>;
      }>;
    };
    assert.equal(jsonOut.rows[0].component_id, '=CMD()');
    const sumAff = jsonOut.rows[0].affected.find((a) => a.component_id === '@SUM(1+1)');
    assert.ok(sumAff);
    assert.equal(sumAff.limiting_edge, '=EDGE');

    const csvOut = exportPairs(evilSnap, results, 'csv', {
      snapshot_id: evilSnap.snapshot_id,
      map_label: 'test',
      rules: DEFAULT_RULES,
    });
    assert.ok(csvOut.includes("'=CMD()"));
    assert.ok(csvOut.includes("'@SUM(1+1)"));
    assert.ok(csvOut.includes("'=EDGE"));
    assert.ok(csvOut.includes("'+1"));
    assert.ok(csvOut.includes("'-1"));
    assert.ok(csvOut.includes(EMPTY_CONSUMERS_WARNING));
    assert.equal(/\bsafe\b/i.test(csvOut), false);
  });

  it('rejects 1,001-row batch input and invalid CLI arguments with non-zero exit and empty stdout', async () => {
    const dir = makeTempDir();
    const overJsonPath = path.join(dir, 'over-1001.json');
    const overRows = Array.from({ length: BATCH_MAX_ROWS + 1 }, () => ({
      component_id: 'S006',
      change_type: 'Unavailable',
    }));
    fs.writeFileSync(overJsonPath, JSON.stringify(overRows), 'utf8');

    const parsed = parseBatchInput(JSON.stringify(overRows));
    assert.equal(parsed.errors.length, 1);
    assert.match(parsed.errors[0].message, /exceeding maximum of 1000/);

    const cliOver = await runCli(['--batch', overJsonPath, '--format', 'csv']);
    assert.notEqual(cliOver.code, 0);
    assert.equal(cliOver.stdout, '');
    assert.match(cliOver.stderr, /exceeding maximum of 1000/);

    const cliBadFmt = await runCli(['--batch', overJsonPath, '--format', 'xml']);
    assert.notEqual(cliBadFmt.code, 0);
    assert.equal(cliBadFmt.stdout, '');
    assert.match(cliBadFmt.stderr, /Unknown batch format/);
  });
});
