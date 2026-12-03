import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ExcelJS from 'exceljs';
import { importWorkbookFromFile } from '../src/m1/importWorkbook.js';
import { validateWorkbookData } from '../src/m1/validate.js';
import {
  SNAPSHOT_LIMITS,
  validateSnapshotObject,
} from '../src/m1/snapshotValidate.js';
import { analyzeImpact } from '../src/m2/index.js';
import type { Snapshot } from '../src/types.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../..');
const snapshotPath = path.join(repoRoot, 'snapshot.json');
const m4CliPath = path.join(repoRoot, 'dist/src/m4/cli.js');
const m2CliPath = path.join(repoRoot, 'dist/src/m2/cli.js');

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'faultline-sv-'));
  tempDirs.push(dir);
  return dir;
}

after(() => {
  for (const d of tempDirs) {
    fs.rmSync(d, { recursive: true, force: true });
  }
});

function loadRealSnapshot(): Snapshot {
  return JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as Snapshot;
}

function cloneSnapshot(snap: Snapshot): Snapshot {
  return JSON.parse(JSON.stringify(snap)) as Snapshot;
}

function seededShuffle<T>(items: readonly T[], seed: number): T[] {
  const arr = [...items];
  let s = seed >>> 0;
  const nextRand = (): number => {
    s = (1664525 * s + 1013904223) >>> 0;
    return s / 0x100000000;
  };
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(nextRand() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

async function runCliFailure(
  cliFile: string,
  args: string[],
  timeoutMs = 5000
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [cliFile, ...args], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on('data', (chunk) => {
      stderr += String(chunk);
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI timed out after ${timeoutMs}ms`));
    }, timeoutMs);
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

describe('T15 Strict shared snapshot validator (validateSnapshotObject)', () => {
  it('validates the real snapshot.json with zero errors and zero warnings', () => {
    const raw = JSON.parse(fs.readFileSync(snapshotPath, 'utf8')) as unknown;
    const res = validateSnapshotObject(raw);
    assert.equal(res.ok, true);
    if (!res.ok) return;
    assert.deepEqual(res.warnings, []);
    assert.equal(res.snapshot.components.length, 60);
    assert.equal(res.snapshot.dependencies.length, 107);
    assert.equal(res.snapshot.telemetry.length, 600);
    assert.equal(res.snapshot.changes.length, 36);
  });

  it('round-trips blank workbook evidence cell -> "Unknown" -> passes validateSnapshotObject, while xlsx literal "Unknown" fails as on main', async () => {
    const dir = makeTempDir();
    const xlsxBlankPath = path.join(dir, 'blank-evidence.xlsx');

    const wb = new ExcelJS.Workbook();
    const comps = wb.addWorksheet('Components');
    comps.addRow(['component_id', 'name', 'domain', 'type', 'criticality', 'version', 'owner']);
    comps.addRow(['S001', 'svc-a', 'Core', 'Service', 'Tier 0', '1.0', 'Team A']);
    comps.addRow(['S002', 'svc-b', 'Core', 'Service', 'Tier 1', '1.0', 'Team B']);

    const deps = wb.addWorksheet('Dependencies');
    deps.addRow(['edge_id', 'consumer_id', 'provider_id', 'contract_type', 'strength', 'evidence']);
    deps.addRow(['L001', 'S002', 'S001', 'API', null, null]);

    const tel = wb.addWorksheet('Telemetry');
    tel.addRow(['observation_id', 'timestamp', 'consumer_id', 'provider_id', 'calls', 'status', 'latency_ms']);
    tel.addRow(['OBS1', '2026-11-28T00:00:00Z', 'S002', 'S001', 10, '200 OK', 5]);

    const chg = wb.addWorksheet('Changes');
    chg.addRow(['change_id', 'component_id', 'change_type', 'description', 'urgency']);
    chg.addRow(['CH001', 'S001', 'Unavailable', 'test', 'Planned']);

    await wb.xlsx.writeFile(xlsxBlankPath);

    const imported = await importWorkbookFromFile(xlsxBlankPath);
    assert.equal(imported.ok, true);
    if (!imported.ok) return;
    assert.equal(imported.snapshot.dependencies[0].strength, 'Unknown');
    assert.equal(imported.snapshot.dependencies[0].evidence, 'Unknown');

    const roundTrip = validateSnapshotObject(imported.snapshot);
    assert.equal(roundTrip.ok, true);
    if (roundTrip.ok) {
      assert.equal(roundTrip.snapshot.dependencies[0].evidence, 'Unknown');
      assert.deepEqual(roundTrip.warnings, []);
    }

    // Literal "Unknown" in xlsx evidence cell preserves exact main behavior (rejected by xlsx validator)
    const xlsxLit = validateWorkbookData({
      components: [
        { rowNumber: 2, values: { component_id: 'S001', name: 'svc-a' } },
        { rowNumber: 3, values: { component_id: 'S002', name: 'svc-b' } },
      ],
      dependencies: [
        {
          rowNumber: 2,
          values: {
            edge_id: 'L001',
            consumer_id: 'S002',
            provider_id: 'S001',
            contract_type: 'API',
            strength: 'Hard',
            evidence: 'Unknown',
          },
        },
      ],
      telemetry: [],
      changes: [],
    });
    assert.equal(xlsxLit.ok, false);
    if (!xlsxLit.ok) {
      assert.equal(
        xlsxLit.errors[0].message,
        'Invalid evidence "Unknown" (expected Confirmed, Observed, Inferred, or blank)'
      );
    }
  });

  it('rejects phantom consumer S999, bogus contract_type, duplicate edge_id, self-loop, unknown telemetry/change refs', () => {
    const base = loadRealSnapshot();

    // Phantom consumer S999
    const phantom = cloneSnapshot(base);
    phantom.dependencies[0].consumer_id = 'S999';
    const phantomRes = validateSnapshotObject(phantom);
    assert.equal(phantomRes.ok, false);
    if (!phantomRes.ok) {
      assert.ok(
        phantomRes.errors.some(
          (e) => e.sheet === 'Dependencies' && e.row === 1 && e.message.includes('S999')
        )
      );
    }

    // Bogus contract_type
    const bogus = cloneSnapshot(base);
    (bogus.dependencies[0] as unknown as Record<string, unknown>).contract_type = 'Bogus';
    const bogusRes = validateSnapshotObject(bogus);
    assert.equal(bogusRes.ok, false);
    if (!bogusRes.ok) {
      assert.ok(
        bogusRes.errors.some(
          (e) => e.sheet === 'Dependencies' && e.row === 1 && e.message.includes('Bogus')
        )
      );
    }

    // Duplicate edge_id
    const dupEdge = cloneSnapshot(base);
    dupEdge.dependencies[1].edge_id = dupEdge.dependencies[0].edge_id;
    const dupRes = validateSnapshotObject(dupEdge);
    assert.equal(dupRes.ok, false);
    if (!dupRes.ok) {
      assert.ok(
        dupRes.errors.some(
          (e) => e.sheet === 'Dependencies' && e.row === 2 && e.message.includes('Duplicate edge_id')
        )
      );
    }

    // Self-loop
    const selfLoop = cloneSnapshot(base);
    selfLoop.dependencies[0].consumer_id = selfLoop.dependencies[0].provider_id;
    const selfRes = validateSnapshotObject(selfLoop);
    assert.equal(selfRes.ok, false);
    if (!selfRes.ok) {
      assert.ok(
        selfRes.errors.some(
          (e) => e.sheet === 'Dependencies' && e.row === 1 && e.message.includes('Self-loop')
        )
      );
    }

    // Telemetry referencing unknown service
    const badTel = cloneSnapshot(base);
    badTel.telemetry[0].provider_id = 'S999';
    const telRes = validateSnapshotObject(badTel);
    assert.equal(telRes.ok, false);
    if (!telRes.ok) {
      assert.ok(
        telRes.errors.some(
          (e) => e.sheet === 'Telemetry' && e.row === 1 && e.message.includes('S999')
        )
      );
    }

    // Change referencing unknown service
    const badChg = cloneSnapshot(base);
    badChg.changes[0].component_id = 'S999';
    const chgRes = validateSnapshotObject(badChg);
    assert.equal(chgRes.ok, false);
    if (!chgRes.ok) {
      assert.ok(
        chgRes.errors.some(
          (e) => e.sheet === 'Changes' && e.row === 1 && e.message.includes('S999')
        )
      );
    }
  });

  it('rejects non-object top-level, bad snapshot_id, wrong JSON types, NaN/Infinity, and ignores unknown/prototype keys safely', () => {
    assert.equal(validateSnapshotObject([]).ok, false);
    assert.equal(validateSnapshotObject(null).ok, false);
    assert.equal(validateSnapshotObject('hello').ok, false);

    const base = loadRealSnapshot();

    // snapshot_id > 80 chars and control chars
    const longId = cloneSnapshot(base);
    longId.snapshot_id = 'x'.repeat(81);
    assert.equal(validateSnapshotObject(longId).ok, false);

    const ctrlId = cloneSnapshot(base);
    ctrlId.snapshot_id = 'ok\nid';
    assert.equal(validateSnapshotObject(ctrlId).ok, false);

    // JSON numeric strings vs numbers, NaN, Infinity
    const strCalls = cloneSnapshot(base);
    (strCalls.telemetry[0] as unknown as Record<string, unknown>).calls = '12';
    const strCallsRes = validateSnapshotObject(strCalls);
    assert.equal(strCallsRes.ok, false);
    if (!strCallsRes.ok) {
      assert.ok(strCallsRes.errors.some((e) => e.sheet === 'Telemetry' && e.message.includes('"calls"')));
    }

    const nanLatency = cloneSnapshot(base);
    nanLatency.telemetry[0].latency_ms = Number.NaN;
    assert.equal(validateSnapshotObject(nanLatency).ok, false);

    const infCalls = cloneSnapshot(base);
    infCalls.telemetry[0].calls = Number.POSITIVE_INFINITY;
    assert.equal(validateSnapshotObject(infCalls).ok, false);

    // Non-string field in component
    const numName = cloneSnapshot(base);
    (numName.components[0] as unknown as Record<string, unknown>).name = 42;
    assert.equal(validateSnapshotObject(numName).ok, false);

    // Unknown top-level and row keys + __proto__/constructor/prototype via JSON.parse
    const protoJson = JSON.stringify(base).replace(
      '{',
      '{"__proto__":{"polluted":true},"extraTop":123,"constructor":{"x":1},'
    );
    const parsedWithProto = JSON.parse(protoJson) as Record<string, unknown>;
    (parsedWithProto.components as Array<Record<string, unknown>>)[0] = JSON.parse(
      JSON.stringify(base.components[0]).replace('{', '{"__proto__":{"rowPolluted":1},"extraRow":"abc",')
    ) as Record<string, unknown>;

    const protoRes = validateSnapshotObject(parsedWithProto);
    assert.equal(protoRes.ok, true);
    if (protoRes.ok) {
      assert.ok(protoRes.warnings.some((w) => w.includes('extraTop')));
      assert.ok(protoRes.warnings.some((w) => w.includes('Ignored') && w.includes('unknown field')));
      assert.equal(({} as Record<string, unknown>).polluted, undefined);
      assert.equal(({} as Record<string, unknown>).rowPolluted, undefined);
      assert.equal('extraTop' in protoRes.snapshot, false);
      assert.equal('extraRow' in protoRes.snapshot.components[0], false);
    }
  });

  it('enforces row limits BEFORE row validation, bounds worst-case invalid inputs at 200 errors, and sanitizes control chars / long values', (t) => {
    const oversized = {
      snapshot_id: 'oversized',
      components: new Array(SNAPSHOT_LIMITS.maxComponents + 1).fill(null),
      dependencies: [],
      telemetry: [],
      changes: [],
    };
    const overRes = validateSnapshotObject(oversized);
    assert.equal(overRes.ok, false);
    if (!overRes.ok) {
      assert.equal(overRes.errors.length, 1);
      assert.match(overRes.errors[0].message, /exceeding limit of 5000/);
    }

    // Exact boundary array length check (5000 valid components passes)
    const boundarySnap: Snapshot = {
      snapshot_id: 'boundary-ok',
      components: Array.from({ length: SNAPSHOT_LIMITS.maxComponents }, (_, i) => ({
        component_id: `C${i}`,
        name: `svc-${i}`,
        domain: 'D',
        type: 'Service',
        criticality: 'Tier 1',
        version: '1.0',
        owner: 'T',
      })),
      dependencies: [],
      telemetry: [],
      changes: [],
    };
    assert.equal(validateSnapshotObject(boundarySnap).ok, true);

    // Worst-case max-size all-invalid input
    const worstCase = {
      snapshot_id: 'worst-case',
      components: Array.from({ length: SNAPSHOT_LIMITS.maxComponents }, () => ({
        component_id: '',
        name: '',
      })),
      dependencies: Array.from({ length: SNAPSHOT_LIMITS.maxDependencies }, () => ({
        edge_id: '',
      })),
      telemetry: Array.from({ length: SNAPSHOT_LIMITS.maxTelemetry }, () => ({
        observation_id: '',
      })),
      changes: Array.from({ length: SNAPSHOT_LIMITS.maxChanges }, () => ({
        change_id: '',
      })),
    };
    const t0 = performance.now();
    const worstRes = validateSnapshotObject(worstCase);
    const elapsedMs = performance.now() - t0;
    assert.equal(worstRes.ok, false);
    if (!worstRes.ok) {
      assert.equal(worstRes.errors.length, SNAPSHOT_LIMITS.maxErrors);
      assert.equal(worstRes.truncated, true);
      t.diagnostic(
        `Worst-case max-size all-invalid snapshot validated in ${elapsedMs.toFixed(2)}ms (${worstRes.errors.length} errors, truncated=${worstRes.truncated})`
      );
      assert.ok(elapsedMs < 2000, `Worst-case validation took too long: ${elapsedMs}ms`);
    }

    // Control char stripping & 80-char cell truncation in error messages
    const hugeSnap = cloneSnapshot(loadRealSnapshot());
    hugeSnap.dependencies[0].contract_type = (`Bad\n\t\x07` + 'A'.repeat(200)) as Snapshot['dependencies'][number]['contract_type'];
    const hugeRes = validateSnapshotObject(hugeSnap);
    assert.equal(hugeRes.ok, false);
    if (!hugeRes.ok) {
      const msg = hugeRes.errors[0].message;
      assert.equal(/[\x00-\x1f\x7f]/.test(msg), false);
      assert.ok(msg.includes('...'));
      const quoted = /"([^"]*)"/.exec(msg)?.[1] ?? '';
      assert.ok(quoted.length <= SNAPSHOT_LIMITS.maxErrorValueLength);
    }
  });

  it('shuffled deep clone of snapshot.json passes validation and gives identical analyzeImpact for all 36 changes', () => {
    const orig = loadRealSnapshot();
    const shuffled = cloneSnapshot(orig);
    shuffled.components = seededShuffle(shuffled.components, 11);
    shuffled.dependencies = seededShuffle(shuffled.dependencies, 22);
    shuffled.telemetry = seededShuffle(shuffled.telemetry, 33);
    shuffled.changes = seededShuffle(shuffled.changes, 44);

    const res = validateSnapshotObject(shuffled);
    assert.equal(res.ok, true);
    if (!res.ok) return;

    for (const ch of orig.changes) {
      assert.deepEqual(
        analyzeImpact(res.snapshot, ch),
        analyzeImpact(orig, ch),
        `Mismatch after validation + shuffle on ${ch.change_id}`
      );
    }
  });

  it('snapshotValidate.ts is browser-safe (contains zero node: imports)', () => {
    const src = fs.readFileSync(path.join(repoRoot, 'src/m1/snapshotValidate.ts'), 'utf8');
    assert.equal(/node:[a-z_]+/i.test(src), false);
  });

  it('Gate G3: MCP server and M2 CLI both refuse phantom-service snapshot with readable stderr and empty stdout', async () => {
    const dir = makeTempDir();
    const badSnap = cloneSnapshot(loadRealSnapshot());
    badSnap.dependencies[0].consumer_id = 'S999';
    const badPath = path.join(dir, 'phantom.json');
    fs.writeFileSync(badPath, JSON.stringify(badSnap), 'utf8');

    const mcpFail = await runCliFailure(m4CliPath, ['--snapshot', badPath]);
    assert.notEqual(mcpFail.code, 0);
    assert.equal(mcpFail.stdout, '');
    assert.match(mcpFail.stderr, /Invalid snapshot/);
    assert.match(mcpFail.stderr, /S999/);

    const m2Fail = await runCliFailure(m2CliPath, ['--snapshot', badPath, 'S006', 'Event incompatible']);
    assert.notEqual(m2Fail.code, 0);
    assert.equal(m2Fail.stdout, '');
    assert.match(m2Fail.stderr, /Invalid snapshot/);
    assert.match(m2Fail.stderr, /S999/);
  });
});
