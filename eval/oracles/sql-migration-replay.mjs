#!/usr/bin/env node
/**
 * The database oracle for the answer key.
 *
 * Replays a repository's own SQL migrations against a real Postgres, one
 * database per run, and records which migration files fail. Run it twice: once
 * untouched (the baseline) and once with a column change injected at a named
 * point in the chain. A migration that passes in the baseline and fails with
 * the change is a file that reads the changed column: the database itself said
 * so, without any of faultgraph's code being involved.
 *
 * It knows nothing about faultgraph. It needs only a psql binary and a server.
 *
 *   node eval/oracles/sql-migration-replay.mjs \
 *     --repo-root /checkouts/supabase \
 *     --migrations supabase/migrations \
 *     --psql /path/to/psql --host /tmp/pgdata --user postgres \
 *     --out eval/logs/supabase-baseline.json
 *
 *   ... --inject-after 20231115053211_remote_schema.sql \
 *       --inject-sql 'ALTER TABLE "error_codes" RENAME COLUMN "code" TO "code_v2"' \
 *       --out eval/logs/supabase-change.json
 *
 * Exit code 0 when the run completed, whatever the migrations did. The output
 * is the record, so a failing migration is data, not an error.
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = { prelude: [], migrations: '', out: '' };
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
      case '--migrations':
        args.migrations = take();
        break;
      case '--psql':
        args.psql = take();
        break;
      case '--host':
        args.host = take();
        break;
      case '--user':
        args.user = take();
        break;
      case '--database':
        args.database = take();
        break;
      case '--prelude':
        args.prelude.push(take());
        break;
      case '--inject-after':
        args.injectAfter = take();
        break;
      case '--inject-sql':
        args.injectSql = take();
        break;
      case '--out':
        args.out = take();
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  for (const required of ['repoRoot', 'migrations', 'psql', 'out']) {
    if (!args[required]) throw new Error(`--${required.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required`);
  }
  args.host = args.host ?? process.env.PGHOST ?? '/tmp/pgdata';
  args.user = args.user ?? process.env.PGUSER ?? 'postgres';
  args.database = args.database ?? 'answer_key_replay';
  return args;
}

const args = parseArgs(process.argv.slice(2));

function psql({ database, file, sql, stopOnError }) {
  const argv = ['-X', '-q', '-v', `ON_ERROR_STOP=${stopOnError ? 1 : 0}`, '-h', args.host, '-U', args.user];
  if (database) argv.push('-d', database);
  if (file) argv.push('-f', file);
  if (sql) argv.push('-c', sql);
  const res = spawnSync(args.psql, argv, { encoding: 'utf8', env: { ...process.env, PGHOST: args.host, PGUSER: args.user } });
  const output = `${res.stdout ?? ''}${res.stderr ?? ''}`;
  const firstError = /ERROR:\s+(.*)/.exec(output)?.[1]?.trim() ?? null;
  return { status: res.status ?? 1, output, firstError };
}

function firstErrorLine(output) {
  const line = output.split('\n').find((l) => l.includes('ERROR:')) ?? '';
  return line.trim().replace(/^psql:[^:]*:\d+:\s*/, '');
}

const migrationsDir = path.resolve(args.repoRoot, args.migrations);
if (!fs.existsSync(migrationsDir)) throw new Error(`migrations directory not found: ${migrationsDir}`);
const files = fs
  .readdirSync(migrationsDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

const admin = args.database;
const reset = psql({ database: 'postgres', sql: `DROP DATABASE IF EXISTS ${admin}`, stopOnError: false });
if (reset.status !== 0) {
  // A server that refuses DROP DATABASE still allows a clean schema; report it
  // rather than pretending the run was clean.
  console.error(`warning: could not drop database ${admin}: ${firstErrorLine(reset.output)}`);
}
const create = psql({ database: 'postgres', sql: `CREATE DATABASE ${admin}`, stopOnError: false });
if (create.status !== 0) {
  console.error(`warning: could not create database ${admin}: ${firstErrorLine(create.output)}`);
}

const prelude = [];
for (const file of args.prelude) {
  const abs = path.resolve(args.repoRoot, file);
  const res = psql({ database: admin, file: abs, stopOnError: false });
  prelude.push({ file, ok: res.status === 0, error: res.status === 0 ? null : firstErrorLine(res.output) });
}

const results = [];
let injected = false;
const injectAt = args.injectAfter;
if (args.injectSql && !injectAt) throw new Error('--inject-sql needs --inject-after');

for (const file of files) {
  const abs = path.join(migrationsDir, file);
  const res = psql({ database: admin, file: abs, stopOnError: true });
  results.push({
    file,
    ok: res.status === 0,
    error: res.status === 0 ? null : firstErrorLine(res.output),
  });
  if (!injected && injectAt && file === injectAt) {
    const change = psql({ database: admin, sql: args.injectSql, stopOnError: true });
    results.push({
      file: `${file} :: injected change`,
      ok: change.status === 0,
      error: change.status === 0 ? null : firstErrorLine(change.output),
      injected: true,
    });
    injected = true;
  }
}

const doc = {
  oracle: 'sql-migration-replay',
  repo_root: path.resolve(args.repoRoot),
  migrations: args.migrations,
  psql: args.psql,
  server: { host: args.host, user: args.user, database: admin },
  prelude,
  injected: args.injectSql ? { after: injectAt, sql: args.injectSql, applied: injected } : null,
  ran_at: new Date().toISOString(),
  totals: {
    files: files.length,
    passed: results.filter((r) => r.ok && !r.injected).length,
    failed: results.filter((r) => !r.ok && !r.injected).length,
  },
  migrations: results,
};

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(args.out, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

console.log(
  `replayed ${doc.totals.files} migration(s): ${doc.totals.passed} passed, ${doc.totals.failed} failed` +
    (doc.injected ? `, change injected after ${doc.injected.after} (${doc.injected.applied ? 'applied' : 'NOT applied'})` : '')
);
for (const r of results.filter((x) => !x.ok)) console.log(`  FAIL ${r.file}: ${r.error}`);
console.log(`wrote ${args.out}`);
