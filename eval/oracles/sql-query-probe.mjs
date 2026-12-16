#!/usr/bin/env node
/**
 * The database oracle for a raw-SQL edge, as a query probe.
 *
 * Builds a schema from the repository's own migrations, then asks a real
 * Postgres whether each of the repository's own SQL query files still resolves
 * against that schema. Run once untouched and once with a column change: a
 * query file that resolved before and stops resolving after is a file that
 * reads the changed column. The database said so; faultgraph was not consulted.
 *
 * Two honest limits, both recorded in the output:
 *  - A query that fails before the change is excluded, never counted as
 *    affected. A partial schema (missing a table added by a later migration)
 *    therefore loses coverage but cannot invent a false answer.
 *  - `PREPARE` type-checks a statement against the schema without running it,
 *    so no data is needed. It cannot see a query built by string concatenation
 *    at runtime; those are outside what any static probe can answer.
 *
 *   node eval/oracles/sql-query-probe.mjs \
 *     --repo-root /checkouts/immich \
 *     --schema-from-server/src/schema/migrations \
 *     --queries server/src/queries \
 *     --psql /path/to/psql --host /tmp/pgdata \
 *     --change 'ALTER TABLE "asset" RENAME COLUMN "originalFileName" TO "originalFileName_v2"' \
 *     --out eval/logs/immich-asset-originalfilename.json
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = { renames: [] };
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
      case '--schema-from':
        args.schemaFrom = take();
        break;
      case '--queries':
        args.queries = take();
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
      case '--change':
        args.change = take();
        break;
      case '--out':
        args.out = take();
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  for (const required of ['repoRoot', 'schemaFrom', 'queries', 'psql', 'change', 'out']) {
    if (!args[required]) throw new Error(`--${required.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required`);
  }
  args.host = args.host ?? process.env.PGHOST ?? '/tmp/pgdata';
  args.user = args.user ?? process.env.PGUSER ?? 'postgres';
  args.database = args.database ?? 'answer_key_probe';
  return args;
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = path.resolve(args.repoRoot);
const env = { ...process.env, PGHOST: args.host, PGUSER: args.user };

function psql(sql, { database } = {}) {
  const argv = ['-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', args.host, '-U', args.user];
  if (database) argv.push('-d', database);
  argv.push('-c', sql);
  const res = spawnSync(args.psql, argv, { encoding: 'utf8', env });
  if (res.status === 0) return { ok: true, error: null };
  const err = `${res.stderr ?? ''}`.split('\n').find((l) => l.includes('ERROR:')) ?? `${res.stderr ?? ''}`.trim();
  return { ok: false, error: err.trim().replace(/^psql:[^:]*:\d+:\s*/, '') };
}

function psqlFile(file, database) {
  const argv = ['-X', '-q', '-v', 'ON_ERROR_STOP=0', '-h', args.host, '-U', args.user, '-d', database, '-f', file];
  const res = spawnSync(args.psql, argv, { encoding: 'utf8', env });
  const errors = `${res.stdout ?? ''}${res.stderr ?? ''}`
    .split('\n')
    .filter((l) => l.includes('ERROR:'))
    .map((l) => l.trim().replace(/^psql:[^:]*:\d+:\s*/, ''));
  return errors;
}

// ---------------------------------------------------------------- schema build

/** Template literals tagged `sql`, with no `${}` interpolation, in file order. */
function extractSqlLiterals(source) {
  const out = [];
  let i = 0;
  for (;;) {
    const start = source.indexOf('sql`', i);
    if (start < 0) break;
    let k = start + 4;
    let body = '';
    let closed = false;
    while (k < source.length) {
      const ch = source[k];
      if (ch === '\\') {
        body += source.slice(k, k + 2);
        k += 2;
        continue;
      }
      if (ch === '`') {
        closed = true;
        break;
      }
      body += ch;
      k += 1;
    }
    if (!closed) break;
    if (!body.includes('${')) out.push(body.trim());
    i = k + 1;
  }
  return out;
}

const migrationsDir = path.resolve(repoRoot, args.schemaFrom);
const migrationFiles = fs
  .readdirSync(migrationsDir)
  .filter((f) => /\.(ts|js|sql)$/.test(f))
  .sort();

const schema = [];
const shims = [
  // The initial migration creates the uuid-ossp extension and a uuid v7
  // function. This server has neither extension available, so both are shimmed
  // with the built-in generator: same type, same nullability, no column or table
  // of its own. A default value is not something a query resolves against.
  'CREATE OR REPLACE FUNCTION uuid_generate_v4() RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$',
  'CREATE OR REPLACE FUNCTION immich_uuid_v7(p_timestamp timestamp with time zone DEFAULT clock_timestamp()) RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$',
];

const DDL_KEEP = /^(CREATE TABLE|CREATE TYPE|ALTER TABLE|CREATE UNIQUE INDEX|CREATE INDEX|COMMENT ON COLUMN)/i;
let firstFile = true;
for (const file of migrationFiles) {
  const source = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
  const statements = extractSqlLiterals(source);
  for (const st of statements) {
    if (firstFile && DDL_KEEP.test(st.trim())) schema.push(st.replace(/;\s*$/, ''));
  }
  // Renames are applied after the table DDL, in migration order, so the schema
  // ends at the repository's current names rather than its first names.
  for (const st of statements) {
    if (/^ALTER TABLE\s+"[^"]+"\s+RENAME\s+(TO|COLUMN)\s/i.test(st.trim())) schema.push(st.replace(/;\s*$/, ''));
  }
  // `sql.raw(`ALTER TABLE "${oldName}" RENAME TO "${newName}"`)` loops cannot be
  // read statically; the pairs they iterate are lifted from the array above them.
  if (/RENAME TO/.test(source) && /oldName/.test(source)) {
    const pairs = [...source.matchAll(/\{\s*oldName:\s*'([^']+)',\s*newName:\s*'([^']+)'\s*\}/g)];
    for (const [, oldName, newName] of pairs) {
      schema.push(`ALTER TABLE "${oldName}" RENAME TO "${newName}"`);
    }
  }
  firstFile = false;
}

// Drop duplicates while keeping order: some rename statements appear twice (up
// and down in the same file) and the second would fail on an already-renamed
// table, which is noise rather than information.
const seen = new Set();
const schemaStatements = [...shims, ...schema].filter((s) => {
  const key = s.replace(/\s+/g, ' ').trim();
  if (seen.has(key)) return false;
  seen.add(key);
  return true;
});

const reset = psql(`DROP DATABASE IF EXISTS ${args.database}`, { database: 'postgres' });
if (!reset.ok) console.error(`warning: could not drop ${args.database}: ${reset.error}`);
const created = psql(`CREATE DATABASE ${args.database}`, { database: 'postgres' });
if (!created.ok) throw new Error(`could not create ${args.database}: ${created.error}`);

const schemaFailures = [];
for (const statement of schemaStatements) {
  const res = psql(statement, { database: args.database });
  if (!res.ok) schemaFailures.push({ statement: statement.slice(0, 120), error: res.error });
}

const tableCount = psql(
  `SELECT count(*) FROM information_schema.tables WHERE table_schema = 'public'`,
  { database: args.database }
);

// ------------------------------------------------------------------- probing

const queriesDir = path.resolve(repoRoot, args.queries);
const queryFiles = fs
  .readdirSync(queriesDir)
  .filter((f) => f.endsWith('.sql'))
  .sort();

/** Each generated query file separates statements with a `-- name` comment line. */
function splitQueries(text) {
  const chunks = text.split(/\n(?=-- )/);
  const out = [];
  for (const chunk of chunks) {
    const body = chunk
      .split('\n')
      .filter((l) => !l.trim().startsWith('--'))
      .join('\n')
      .trim();
    if (body) out.push(body.replace(/;\s*$/, ''));
  }
  return out;
}

function probe() {
  const result = new Map();
  for (const file of queryFiles) {
    const statements = splitQueries(fs.readFileSync(path.join(queriesDir, file), 'utf8'));
    let ok = 0;
    let failed = 0;
    const failing = [];
    statements.forEach((statement, index) => {
      const res = psql(`PREPARE answer_key_probe AS ${statement}; DEALLOCATE answer_key_probe;`, {
        database: args.database,
      });
      if (res.ok) ok += 1;
      else {
        failed += 1;
        failing.push({ index, error: res.error, statement: statement.slice(0, 80) });
      }
    });
    result.set(file, { statements: statements.length, ok, failed, failing });
  }
  return result;
}

const before = probe();
const change = psql(args.change, { database: args.database });
if (!change.ok) throw new Error(`the change itself did not apply: ${change.error}`);
const after = probe();

const willBreak = [];
const notAffected = [];
const excluded = [];
for (const file of queryFiles) {
  const b = before.get(file);
  const a = after.get(file);
  if (!b || !a) continue;
  if (b.ok === 0) {
    excluded.push({
      file,
      reason: 'no statement resolved before the change (schema incomplete for this file)',
      first_error: b.failing[0]?.error ?? null,
    });
    continue;
  }
  const failedBefore = new Set(b.failing.map((f) => f.index));
  const newlyFailing = a.failing.filter((f) => !failedBefore.has(f.index));
  if (newlyFailing.length > 0) {
    willBreak.push({
      file,
      resolved_before: b.ok,
      resolved_after: a.ok,
      newly_failing_statements: newlyFailing,
    });
  } else {
    notAffected.push({ file, resolved_before: b.ok, resolved_after: a.ok });
  }
}

const doc = {
  oracle: 'sql-query-probe',
  repo_root: repoRoot,
  schema_from: args.schemaFrom,
  queries: args.queries,
  server: { host: args.host, user: args.user, database: args.database },
  change: args.change,
  change_applied: change.ok,
  ran_at: new Date().toISOString(),
  schema: {
    statements: schemaStatements.length,
    failed: schemaFailures.length,
    failures_sample: schemaFailures.slice(0, 10),
    table_count_probe: tableCount.ok ? 'ok' : tableCount.error,
  },
  totals: {
    query_files: queryFiles.length,
    will_break: willBreak.length,
    not_affected: notAffected.length,
    excluded: excluded.length,
  },
  will_break: willBreak,
  not_affected: notAffected,
  excluded,
  before: Object.fromEntries(before),
  after: Object.fromEntries(after),
};

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(args.out, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

console.log(
  `schema: ${schemaStatements.length} statement(s), ${schemaFailures.length} failed to apply` +
    ` | query files: ${queryFiles.length}, will_break ${willBreak.length}, not_affected ${notAffected.length}, excluded ${excluded.length}`
);
for (const w of willBreak) {
  console.log(`  BREAKS ${w.file}: ${w.resolved_before} -> ${w.resolved_after}`);
  for (const s of w.newly_failing_statements) console.log(`     #${s.index} ${s.error} | ${s.statement.replace(/\s+/g, ' ')}`);
}
console.log(`wrote ${args.out}`);
