#!/usr/bin/env node
/**
 * A candidate answer for raw-SQL cases, produced by faultgraph's own SQL scan
 * (`node dist/src/code/cli.js sql <dir> --table t --column c`).
 *
 *   node eval/candidates/faultgraph-sql.mjs --repo-root /tmp/repos/immich \
 *     --case immich-sql-01 --table asset --column deletedAt --out /tmp/sql-answers.json
 *
 * Every file the scan reports as a reader is answered will_break. Statements
 * that name the column but not the table are answered check_these, because the
 * scan cannot attribute them and saying not_affected would be a guess.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = { cases: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    switch (a) {
      case '--repo-root':
        args.repoRoot = take();
        break;
      case '--case':
        args.cases.push({ id: take(), table: null, column: null });
        break;
      case '--table':
        args.cases[args.cases.length - 1].table = take();
        break;
      case '--column':
        args.cases[args.cases.length - 1].column = take();
        break;
      case '--prefix':
        args.prefix = take();
        break;
      case '--migrations':
        // The migrations directory, relative to the repo root. Without it a
        // bare column reference over a multi-table FROM list cannot be
        // attributed, and the answer abstains.
        args.migrations = take();
        break;
      case '--out':
        args.out = take();
        break;
      case '--cli':
        args.cli = take();
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  if (!args.repoRoot || !args.out) throw new Error('--repo-root and --out are required');
  args.cli = args.cli ?? path.resolve('dist/src/code/cli.js');
  return args;
}

const args = parseArgs(process.argv.slice(2));
const answers = { schema: 'candidate-answers/1', cases: [] };

for (const c of args.cases) {
  const argv = [args.cli, 'sql', args.repoRoot, '--table', c.table, '--column', c.column];
  if (args.migrations) argv.push('--migrations', args.migrations);
  const res = spawnSync(process.execPath, argv, {
    encoding: 'utf8',
  });
  const out = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  if (res.status !== 0) throw new Error(`sql scan failed:\n${out}`);
  const listed = [];
  let section = null;
  for (const line of out.split('\n')) {
    if (/^READERS OF /.test(line)) {
      section = 'readers';
      continue;
    }
    if (/^AMBIGUOUS /.test(line)) {
      section = 'ambiguous';
      continue;
    }
    const m = /^\s{2}(\S.*?)(?: \(\d+ statement|:\d+$|$)/.exec(line);
    if (!m || !m[1]) continue;
    const file = args.prefix ? `${args.prefix}${m[1]}` : m[1];
    if (section === 'readers') {
      listed.push({ file, verdict: 'will_break', reason: `carries a statement reading ${c.table}.${c.column}` });
    } else if (section === 'ambiguous') {
      listed.push({ file, verdict: 'check_these', reason: `names ${c.column} without the table in the same statement` });
    }
  }
  answers.cases.push({ id: c.id, answers: listed });
  console.log(`${c.id}: ${listed.filter((l) => l.verdict === 'will_break').length} will_break, ${listed.filter((l) => l.verdict === 'check_these').length} check_these`);
}

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(args.out, `${JSON.stringify(answers, null, 2)}\n`, 'utf8');
console.log(`wrote ${args.out}`);
