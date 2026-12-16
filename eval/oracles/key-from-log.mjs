#!/usr/bin/env node
/**
 * Turn an oracle log into the part of an answer-key case it settles.
 *
 * The log is the evidence; this script only reads it, so a case can be rebuilt
 * from the log instead of typed by hand. Two oracles write logs it understands:
 * `sql-query-probe` (a real Postgres) and `exports-map-resolve` (node's own
 * resolver). A log it does not recognise is refused rather than half-read.
 *
 *   node eval/oracles/key-from-log.mjs \
 *     --log eval/logs/calcom-config-styles.json \
 *     --prefix apps/ > /tmp/case.json
 *
 * Three things come out:
 *  - `expected`: one will_break entry per file the oracle saw break.
 *  - `exclude`: files the oracle could not read whole, with the error it hit.
 *    They are scored neither way: a file the oracle could not resolve is not
 *    evidence that the file is safe.
 *  - `scope_note`: what the oracle could see, in its own numbers.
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

function fromSqlProbe() {
  const expected = log.will_break.map((w) => ({
    file: withPrefix(w.file),
    verdict: 'will_break',
    reason: `${w.newly_failing_statements.length} of its statements stop resolving: ${w.newly_failing_statements[0]?.error ?? 'unknown'}`,
  }));
  const exclude = log.not_affected
    .filter((n) => (n.unresolved_before ?? 0) > 0)
    .map((n) => ({
      file: withPrefix(n.file),
      reason: `Postgres could not resolve ${n.unresolved_before} of its statements before the change (${log.before?.[n.file]?.failing?.[0]?.error ?? 'unknown'}), so it is not called unaffected`,
    }));
  const scopeNote =
    `Postgres resolved every statement in ${log.totals.not_affected - (log.totals.not_affected_with_unresolved ?? 0)} of the ` +
    `${log.totals.query_files} query files against a schema rebuilt from all ${log.schema.migration_files} migrations ` +
    `(${log.schema.statements} statements applied, ${log.schema.failed} failed: the extensions and the vector type this server does not ship). ` +
    (exclude.length > 0 ? `${exclude.length} file(s) could not be resolved whole and are listed under scope.exclude. ` : '') +
    `${log.totals.will_break} file(s) break and are the expected set.`;
  return { expected, exclude, scope_note: scopeNote };
}

function fromExportsMap() {
  const expected = log.will_break.map((w) => {
    const names = w.newly_failing_specifiers.map((s) => s.specifier);
    return {
      file: withPrefix(w.file),
      verdict: 'will_break',
      reason: `imports ${[...new Set(names)].join(', ')}, which the exports map no longer lists (${w.newly_failing_specifiers[0]?.error ?? 'unresolved'})`,
    };
  });
  const exclude = log.excluded.map((e) => ({ file: withPrefix(e.file), reason: e.reason }));
  const scopeNote =
    `node resolved ${log.specifiers_checked} specifier(s) of ${log.package} across ${log.importers} importing files, ` +
    `scanned with TypeScript's AST; the verdict is node's own resolver before and after exports["${log.subpath}"] left ${log.manifest}. ` +
    `${log.totals.will_break} file(s) break and are the expected set` +
    (exclude.length > 0 ? `; ${exclude.length} could not be resolved whole and are listed under scope.exclude.` : '.');
  return { expected, exclude, scope_note: scopeNote };
}

function fromEnvConsumers() {
  const expected = log.will_break.map((w) => ({
    file: withPrefix(w.file),
    verdict: 'will_break',
    reason: `reads ${log.key} from the env schema: ${w.diagnostics[0] ?? 'the type no longer has the key'}`,
  }));
  const exclude = log.unresolved.map((u) => ({
    file: withPrefix(u.file),
    reason: `gained a diagnostic that is not about ${log.key} (${u.diagnostics[0] ?? 'unknown'}), so it is not called unaffected`,
  }));
  const scopeNote =
    `TypeScript ${log.typescript} under ${log.tsconfig} (moduleResolution ${log.module_resolution}) compiled the env module and the ` +
    `${log.totals.consumers} files that import it twice, once as they are and once with ${log.key} deleted from ${log.schema}; ` +
    `only the diagnostics that appeared the second time count, so a file's unrelated missing dependencies cancel. ` +
    `${log.totals.will_break} file(s) break and are the expected set` +
    (exclude.length > 0 ? `; ${exclude.length} could not be resolved whole and are listed under scope.exclude.` : '.');
  return { expected, exclude, scope_note: scopeNote };
}

function fromPrismaField() {
  const expected = log.will_break.map((w) => ({
    file: withPrefix(w.file),
    verdict: 'will_break',
    reason: `stops compiling against the generated client: ${w.diagnostics[0] ?? 'the field is gone from the model type'}`,
  }));
  const exclude = log.unresolved.map((u) => ({
    file: withPrefix(u.file),
    reason: `gained a diagnostic that does not name ${log.field} (${u.diagnostics[0] ?? 'unknown'}), so it is not called unaffected`,
  }));
  const scopeNote =
    `The client was generated twice with ${log.premise?.[0]?.result ?? 'the schema as it is and with the field renamed'}, ` +
    `and the ${log.totals.candidates} files that name .${log.field} were compiled against each under ${log.tsconfig} ` +
    `(TypeScript ${log.typescript}); only the diagnostics the rename caused count, so the app's unrelated missing ` +
    `dependencies cancel. ${log.totals.will_break} file(s) break and are the expected set` +
    (exclude.length > 0 ? `; ${exclude.length} could not be resolved whole and are listed under scope.exclude.` : '.');
  return { expected, exclude, scope_note: scopeNote };
}

const builders = {
  'sql-query-probe': fromSqlProbe,
  'exports-map-resolve': fromExportsMap,
  'env-schema-consumers': fromEnvConsumers,
  'prisma-field-consumers': fromPrismaField,
};
const build = builders[log.oracle];
if (build === undefined) throw new Error(`unknown oracle "${log.oracle}"; known: ${Object.keys(builders).join(', ')}`);

process.stdout.write(`${JSON.stringify(build(), null, 2)}\n`);
