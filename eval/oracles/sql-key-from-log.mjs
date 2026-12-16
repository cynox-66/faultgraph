#!/usr/bin/env node
/**
 * Turn a sql-query-probe log into the part of an answer-key case it settles.
 *
 * The probe log is the evidence; this script only reads it, so the key can be
 * rebuilt from the log instead of being typed by hand.
 *
 *   node eval/oracles/sql-key-from-log.mjs \
 *     --log eval/logs/immich-sql-asset-deletedAt.json \
 *     --prefix server/src/queries/ > /tmp/case.json
 *
 * Three things come out:
 *  - `expected`: one will_break entry per file whose statement resolved before
 *    the change and stops resolving after it.
 *  - `exclude`: files where Postgres could not resolve every statement before
 *    the change. Those files are not evidence either way: a statement the
 *    database could not read says nothing about whether it reads the column, so
 *    calling the file unaffected would be a guess. They are scored neither way.
 *  - `scope_note`: the schema the probe built, so a reader can see how much of
 *    the repository the oracle could actually see.
 */
import fs from 'node:fs';

function parseArgs(argv) {
  const args = { prefix: '' };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const take = () => {
      const v = argv[i + 1];
      if (v === undefined) throw new Error(`${a} needs a value`);
      i += 1;
      return v;
    };
    if (a === '--log') args.log = take();
    else if (a === '--prefix') args.prefix = take();
    else throw new Error(`unknown argument ${a}`);
  }
  if (!args.log) throw new Error('--log is required');
  return args;
}

const args = parseArgs(process.argv.slice(2));
const log = JSON.parse(fs.readFileSync(args.log, 'utf8'));
const withPrefix = (file) => (args.prefix && !file.startsWith(args.prefix) ? `${args.prefix}${file}` : file);

const expected = log.will_break.map((w) => {
  const first = w.newly_failing_statements[0] ?? { error: 'unknown' };
  return {
    file: withPrefix(w.file),
    verdict: 'will_break',
    reason: `${w.newly_failing_statements.length} of its statements stop resolving: ${first.error}`,
  };
});

const exclude = log.not_affected
  .filter((n) => (n.unresolved_before ?? 0) > 0)
  .map((n) => {
    const before = log.before[n.file];
    const first = before?.failing?.[0] ?? { error: 'unknown' };
    return {
      file: withPrefix(n.file),
      reason: `Postgres could not resolve ${n.unresolved_before} of its statements before the change (${first.error}), so it is not called unaffected`,
    };
  });

const scopeNote =
  `Postgres could not resolve every statement in ${exclude.length} of the ` +
  `${log.totals.query_files} query files against a schema rebuilt from all ` +
  `${log.schema.migration_files} migrations (${log.schema.statements} statements applied, ` +
  `${log.schema.failed} failed, mostly extensions and the vector type this server does not ship). ` +
  `Those files are listed under scope.exclude and scored neither way; the rest are covered.`;

process.stdout.write(`${JSON.stringify({ expected, exclude, scope_note: scopeNote }, null, 2)}\n`);
