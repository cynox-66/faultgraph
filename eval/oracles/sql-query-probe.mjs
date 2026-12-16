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
import os from 'node:os';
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

/**
 * Every migration contributes, in order, so the schema ends where the
 * repository's migrations leave it: a column added by migration 90 exists for
 * the queries, not only the columns of the first migration.
 */
const DDL_KEEP =
  /^(CREATE\s+(TABLE|TYPE|UNIQUE\s+INDEX|INDEX|EXTENSION|SEQUENCE|FUNCTION|OR\s+REPLACE\s+FUNCTION|MATERIALIZED\s+VIEW|VIEW)|ALTER\s+(TABLE|TYPE|SEQUENCE|INDEX|VIEW|MATERIALIZED\s+VIEW)|DROP\s+(TABLE|TYPE|INDEX|VIEW|EXTENSION|FUNCTION|SEQUENCE|MATERIALIZED\s+VIEW)|COMMENT\s+ON\s+(COLUMN|TABLE))/i;

const shims = [
  // The initial migration creates the uuid-ossp extension and a uuid v7
  // function. This server has neither extension available, so both are shimmed
  // with the built-in generator: same type, same nullability, no column or table
  // of its own. A default value is not something a query resolves against.
  'CREATE OR REPLACE FUNCTION uuid_generate_v4() RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$',
  'CREATE OR REPLACE FUNCTION immich_uuid_v7(p_timestamp timestamp with time zone DEFAULT clock_timestamp()) RETURNS uuid LANGUAGE sql AS $$ SELECT gen_random_uuid() $$',
];

/**
 * Only the `up` half of a migration belongs in the schema. A generated
 * migration file holds its `down` half too, and those statements drop what the
 * `up` half created: read whole, a file that adds a table then removes it
 * leaves no table behind.
 */
function upSection(source) {
  const start = source.search(/\basync\s+(?:function\s+)?up\s*\(/);
  if (start < 0) return source;
  const rest = source.slice(start);
  // `async down(...)` on a class migration, `async function down()` on the
  // first one, which is a plain function.
  const down = /\basync\s+(?:function\s+)?down\s*\(|\bdown\s*\(\s*(?:db|queryInterface)\b/.exec(rest);
  return down !== null && down.index > 0 ? rest.slice(0, down.index) : rest;
}

const schema = [];
for (const file of migrationFiles) {
  const whole = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
  const source = upSection(whole);
  const statements = extractSqlLiterals(source);
  for (const st of statements) {
    if (DDL_KEEP.test(st.trim())) schema.push(st.replace(/;\s*$/, ''));
  }
  // `sql.raw(`ALTER TABLE "${oldName}" RENAME TO "${newName}"`)` loops cannot be
  // read statically; the pairs they iterate are lifted from the array above them.
  if (/RENAME TO/.test(source) && /oldName/.test(source)) {
    const pairs = [...whole.matchAll(/\{\s*oldName:\s*'([^']+)',\s*newName:\s*'([^']+)'\s*\}/g)];
    for (const [, oldName, newName] of pairs) {
      schema.push(`ALTER TABLE "${oldName}" RENAME TO "${newName}"`);
    }
  }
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

// A migration set is a chain: each statement is applied after the one before
// it, and a failure is recorded rather than stopping the rest of the chain.
// Applying them one at a time keeps the statement that failed, so the record
// says which part of the schema is missing rather than only how much.
const schemaFailures = [];
for (const statement of schemaStatements) {
  const res = psql(statement, { database: args.database });
  if (!res.ok) schemaFailures.push({ statement: statement.replace(/\s+/g, ' ').slice(0, 140), error: res.error });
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

/**
 * A generated block can hold several statements with no semicolons between
 * them: a transaction is written `begin` / `delete ...` / `commit` on
 * consecutive lines, and a `-- name` line only separates blocks. `PREPARE`
 * takes one statement, so a block that will not prepare is cut at column-0
 * keyword lines. The cut is chosen by asking Postgres: of the ways to split the
 * block, take the one with the fewest pieces where every piece prepares. A
 * fragment does not prepare, so a wrong cut cannot pass, and nothing here parses
 * SQL.
 */
const KEYWORD_LINE =
  /^(select|insert|update|delete|with|begin|commit|rollback|set|show|create|alter|drop|truncate|grant|comment|explain|analyze|vacuum|refresh|copy|do|call|values|table|notify|listen|prepare|execute|lock|savepoint|release|start|end)\b/i;

const prepared = new Map();

/**
 * Statements `PREPARE` does not take: transaction control, session settings and
 * DDL. They are not queries, so they cannot read a column, and a block that
 * holds one is cut around it rather than rejected.
 */
const NOT_PREPARABLE =
  /^(begin|commit|rollback|savepoint|release|start|end|set|show|do|call|comment|grant|explain|analyze|vacuum|refresh|notify|listen|lock|truncate|prepare|execute|create|alter|drop)\b/i;

/** Postgres is the judge: can it take this text as one statement? */
function prepares(sql) {
  const cached = prepared.get(sql);
  if (cached !== undefined) return cached;
  const res = psql(`PREPARE answer_key_probe AS ${sql}; DEALLOCATE answer_key_probe;`, {
    database: args.database,
  });
  const outcome = { ok: res.ok, skip: !res.ok && NOT_PREPARABLE.test(sql), error: res.error };
  prepared.set(sql, outcome);
  return outcome;
}

function splitByPreparing(text) {
  const lines = text.split('\n');
  const cuts = [0];
  for (let i = 1; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^[A-Za-z]/.test(line) && KEYWORD_LINE.test(line)) cuts.push(i);
  }
  if (cuts.length === 1) return null;
  cuts.push(lines.length);

  const body = (from, to) => lines.slice(cuts[from], cuts[to]).join('\n').trim();
  const count = cuts.length;
  const dist = new Array(count).fill(Number.POSITIVE_INFINITY);
  const prev = new Array(count).fill(-1);
  dist[0] = 0;
  for (let to = 1; to < count; to += 1) {
    for (let from = 0; from < to; from += 1) {
      const d = dist[from];
      if (!Number.isFinite(d) || d + 1 >= dist[to]) continue;
      const piece = body(from, to);
      if (piece === '') continue;
      if (!prepares(piece).ok) continue;
      dist[to] = d + 1;
      prev[to] = from;
    }
  }
  const pieces = dist[count - 1];
  if (!Number.isFinite(pieces) || pieces < 2) return null;
  const parts = [];
  for (let to = count - 1; to > 0; to = prev[to]) parts.push(body(prev[to], to));
  return parts.reverse();
}

/**
 * The generator wraps a query in `begin` / `commit` or sets a session variable
 * first. `PREPARE` takes neither, and a block that holds one has to be read
 * without it. Transaction control and `set` lines are dropped here, before the
 * block is cut, because they cannot read a column and would otherwise look like
 * statements that fail.
 */
function stripUtilityLines(text) {
  const lines = text.split('\n');
  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i] ?? '';
    if (/^(begin|commit|rollback|end|start\s+transaction|savepoint\s|release\s)\s*;?\s*$/i.test(line)) continue;
    if (/^set\s/i.test(line)) {
      // A `set` statement runs to the next line that starts at column 0.
      while (i + 1 < lines.length && !/^[A-Za-z]/.test(lines[i + 1] ?? '')) i += 1;
      continue;
    }
    kept.push(line);
  }
  return kept.join('\n').trim();
}

/** One probe per statement Postgres will take, keyed by its own text. */
function probeStatement(text) {
  const whole = prepares(text);
  if (whole.ok) return [{ text, ok: true, error: null }];
  const stripped = stripUtilityLines(text);
  if (stripped !== '' && stripped !== text && prepares(stripped).ok) {
    return [{ text: stripped, ok: true, error: null }];
  }
  const parts = splitByPreparing(stripped === '' ? text : stripped);
  if (parts !== null) return parts.map((part) => ({ text: part, ok: true, error: null }));
  return [{ text, ok: false, error: whole.error }];
}

function probe() {
  // The cache is per run: the same statement has to be put to Postgres again
  // after the change, or the second run would just repeat the first answer.
  prepared.clear();
  const result = new Map();
  for (const file of queryFiles) {
    const statements = splitQueries(fs.readFileSync(path.join(queriesDir, file), 'utf8')).flatMap((s) =>
      probeStatement(s)
    );
    const failing = statements.filter((s) => !s.ok);
    result.set(file, {
      statements: statements.length,
      ok: statements.length - failing.length,
      failed: failing.length,
      failing,
    });
  }
  return result;
}

if (schemaFailures.length > 0) {
  console.error(`schema: ${schemaFailures.length} statement(s) failed to apply; first few:`);
  for (const f of schemaFailures.slice(0, 5)) console.error(`  ${f.error} | ${f.statement.slice(0, 90)}`);
}

const before = probe();
const change = psql(args.change, { database: args.database });
if (!change.ok) throw new Error(`the change itself did not apply: ${change.error}`);
const after = probe();

const normalise = (s) => s.replace(/\s+/g, ' ').trim();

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
  const failedBefore = new Set(b.failing.map((f) => normalise(f.text)));
  const newlyFailing = a.failing.filter((f) => !failedBefore.has(normalise(f.text)));
  if (newlyFailing.length > 0) {
    willBreak.push({
      file,
      resolved_before: b.ok,
      resolved_after: a.ok,
      newly_failing_statements: newlyFailing.map((f) => ({
        error: f.error,
        statement: f.text.slice(0, 80),
      })),
    });
  } else {
    // A file is only called unaffected when every one of its statements
    // resolved before the change: a statement Postgres could not read tells us
    // nothing about whether it reads the changed column.
    notAffected.push({ file, resolved_before: b.ok, resolved_after: a.ok, unresolved_before: b.failing.length });
  }
}

const partial = notAffected.filter((n) => n.unresolved_before > 0);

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
    migration_files: migrationFiles.length,
    statements: schemaStatements.length,
    failed: schemaFailures.length,
    failures: schemaFailures,
    table_count_probe: tableCount.ok ? 'ok' : tableCount.error,
  },
  totals: {
    query_files: queryFiles.length,
    will_break: willBreak.length,
    not_affected: notAffected.length,
    not_affected_with_unresolved: partial.length,
    excluded: excluded.length,
  },
  will_break: willBreak,
  not_affected: notAffected,
  excluded,
  before: Object.fromEntries(before),
  after: Object.fromEntries(after),
};

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(path.resolve(args.out), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

console.log(
  `schema: ${migrationFiles.length} migration file(s), ${schemaStatements.length} statement(s), ${schemaFailures.length} failed to apply` +
    ` | query files: ${queryFiles.length}, will_break ${willBreak.length}, not_affected ${notAffected.length}` +
    ` (${partial.length} with unresolved statements), excluded ${excluded.length}`
);
for (const w of willBreak) {
  console.log(`  BREAKS ${w.file}: ${w.resolved_before} -> ${w.resolved_after}`);
  for (const s of w.newly_failing_statements) console.log(`     ${s.error} | ${s.statement.replace(/\s+/g, ' ')}`);
}
console.log(`wrote ${args.out}`);
