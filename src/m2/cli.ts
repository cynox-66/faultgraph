import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import {
  formatSnapshotErrorSummary,
  SNAPSHOT_LIMITS,
  validateSnapshotObject,
} from '../m1/snapshotValidate.js';
import type { EngineResult, RulesConfig, Snapshot } from '../types.js';
import {
  BATCH_MAX_BYTES,
  exportPairs,
  parseBatchInput,
  runBatch,
  type BatchFormat,
} from './batch.js';
import { analyzeImpact, DEFAULT_RULES, normalizeRules } from './index.js';

function loadValidatedSnapshot(snapshotPath: string): Snapshot {
  if (!existsSync(snapshotPath)) {
    throw new Error(`Snapshot file not found: ${snapshotPath}`);
  }
  const size = statSync(snapshotPath).size;
  if (size > SNAPSHOT_LIMITS.maxBytes) {
    throw new Error(
      `Invalid snapshot: file size (${size} bytes) exceeds 10 MiB limit (${SNAPSHOT_LIMITS.maxBytes} bytes).`
    );
  }
  const raw = readFileSync(snapshotPath, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in snapshot file: ${snapshotPath}`);
  }
  const res = validateSnapshotObject(parsed);
  if (!res.ok) {
    throw new Error(formatSnapshotErrorSummary(res.errors, res.truncated, 20));
  }
  return res.snapshot;
}

function parseRulesJson(rawJson: string): RulesConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err: unknown) {
    throw new Error(
      `Invalid --rules-json: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error('Invalid --rules-json: expected a JSON object.');
  }
  return normalizeRules(parsed as Partial<RulesConfig>);
}

function takeFlagValue(args: string[], index: number, flag: string): string {
  const val = args[index + 1];
  if (val === undefined || val === '') {
    throw new Error(`Missing value after ${flag}`);
  }
  return val;
}

function runBatchCli(
  snapshot: Snapshot,
  batchFile: string,
  formatArg: string | undefined,
  outArg: string | undefined,
  rulesJsonArg: string | undefined
): void {
  if (!formatArg) {
    throw new Error('Missing required --format csv|json for --batch');
  }
  if (formatArg !== 'csv' && formatArg !== 'json') {
    throw new Error(`Unknown batch format "${formatArg}" (expected csv or json).`);
  }
  const format: BatchFormat = formatArg;

  const batchPath = resolve(batchFile);
  if (!existsSync(batchPath)) {
    throw new Error(`Batch input file not found: ${batchPath}`);
  }
  const stat = statSync(batchPath);
  if (!stat.isFile()) {
    throw new Error(`Batch input path is not a file: ${batchPath}`);
  }
  if (stat.size > BATCH_MAX_BYTES) {
    throw new Error(
      `Batch input file size (${stat.size} bytes) exceeds 2 MiB limit (${BATCH_MAX_BYTES} bytes).`
    );
  }

  const rules = rulesJsonArg ? parseRulesJson(rulesJsonArg) : normalizeRules(DEFAULT_RULES);
  const rawText = readFileSync(batchPath, 'utf8');
  const parsed = parseBatchInput(rawText);
  const fatalErrors = parsed.errors.filter((e) => e.index === 0);
  if (fatalErrors.length > 0) {
    throw new Error(fatalErrors.map((e) => e.message).join('; '));
  }

  const results = runBatch(snapshot, parsed.rows, rules);
  const output = exportPairs(snapshot, results, format, {
    snapshot_id: snapshot.snapshot_id,
    map_label: 'CLI snapshot file',
    rules,
  });

  if (outArg) {
    const outPath = resolve(outArg);
    writeFileSync(outPath, output, 'utf8');
  } else {
    process.stdout.write(output);
  }

  const okCount = results.filter((r) => r.ok).length;
  const errCount = results.length - okCount;
  console.error(`${results.length} rows: ${okCount} ok, ${errCount} errors`);
}

function printUsage(): void {
  console.error(
    'Usage:\n' +
      '  node dist/src/m2/cli.js [--snapshot <file>] --all-36 [--write tests/snapshots/practice-36.snapshot.json]\n' +
      '  node dist/src/m2/cli.js [--snapshot <file>] --batch <file> --format csv|json [--out <file>] [--rules-json \'<json>\']\n' +
      '  node dist/src/m2/cli.js [--snapshot <file>] <component_id> "<change_type>"'
  );
}

function main(): void {
  const args = process.argv.slice(2);
  let snapshotArg: string | undefined;
  let batchFile: string | undefined;
  let batchFormat: string | undefined;
  let outFile: string | undefined;
  let rulesJson: string | undefined;
  const positional: string[] = [];

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--snapshot') {
      snapshotArg = takeFlagValue(args, i, '--snapshot');
      i += 1;
    } else if (arg === '--batch') {
      batchFile = takeFlagValue(args, i, '--batch');
      i += 1;
    } else if (arg === '--format') {
      batchFormat = takeFlagValue(args, i, '--format');
      i += 1;
    } else if (arg === '--out') {
      outFile = takeFlagValue(args, i, '--out');
      i += 1;
    } else if (arg === '--rules-json') {
      rulesJson = takeFlagValue(args, i, '--rules-json');
      i += 1;
    } else if (arg === '--all-36' || arg === '--write') {
      positional.push(arg);
      if (arg === '--write') {
        positional.push(takeFlagValue(args, i, '--write'));
        i += 1;
      }
    } else if (arg.startsWith('--')) {
      throw new Error(`Unknown flag "${arg}"`);
    } else {
      positional.push(arg);
    }
  }

  const snapshotPath = resolve(
    snapshotArg ?? process.env.PS04_SNAPSHOT_PATH?.trim() ?? 'snapshot.json'
  );
  const snapshot = loadValidatedSnapshot(snapshotPath);

  if (batchFile !== undefined) {
    runBatchCli(snapshot, batchFile, batchFormat, outFile, rulesJson);
    return;
  }

  if (positional[0] === '--all-36') {
    const results: EngineResult[] = snapshot.changes.map((ch) =>
      analyzeImpact(snapshot, {
        change_id: ch.change_id,
        component_id: ch.component_id,
        change_type: ch.change_type,
        urgency: ch.urgency,
      })
    );

    const outIdx = positional.indexOf('--write');
    if (outIdx !== -1 && positional[outIdx + 1]) {
      const outPath = resolve(positional[outIdx + 1]);
      const payload = {
        _note:
          'T2 regression snapshot for all 36 practice changes under default assumptions (docs/04). Not an official jury answer key.',
        snapshot_id: snapshot.snapshot_id,
        rules: DEFAULT_RULES,
        results,
      };
      writeFileSync(outPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
      console.log(`Wrote 36-change regression snapshot to ${outPath}`);
    }

    let nonEmpty = 0;
    let totalAffected = 0;
    let totalVerifyFirst = 0;
    for (const r of results) {
      if (r.affected.length > 0) nonEmpty += 1;
      totalAffected += r.affected.length;
      totalVerifyFirst += r.verify_first.length;
      const vfSummary = r.verify_first.map((v) => `${v.edge_id}(${v.score})`).join(', ') || 'none';
      console.log(
        `${r.change.change_id} | ${r.change.component_id} | ${r.change.change_type.padEnd(19)} | ` +
          `affected=${String(r.affected.length).padStart(2)} (H=${r.counts.High}, D=${r.counts.Degraded}, U=${r.counts.Uncertain}) | ` +
          `verify_first=[${vfSummary}]`
      );
    }
    console.log(
      `\nSummary: 36 changes (${nonEmpty} with downstream, ${36 - nonEmpty} empty), ` +
        `total affected rows=${totalAffected}, total verify_first entries=${totalVerifyFirst}`
    );
    return;
  }

  if (positional.length >= 2) {
    const [component_id, change_type] = positional;
    const t0 = performance.now();
    const result = analyzeImpact(snapshot, { component_id, change_type });
    const elapsedMs = performance.now() - t0;
    console.log(JSON.stringify(result, null, 2));
    console.error(`Computed in ${elapsedMs.toFixed(3)} ms`);
    return;
  }

  printUsage();
  process.exit(2);
}

try {
  main();
} catch (err: unknown) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
