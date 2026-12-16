#!/usr/bin/env node
/**
 * The oracle for an env edge: a key leaves a t3-env schema, so which files stop
 * type-checking?
 *
 * The declared side is the schema, and the read side is the compiler. Nothing
 * here reads faultgraph: TypeScript's AST finds the files that import the env
 * module, and TypeScript's own diagnostics decide whether they still compile
 * against the schema with the key removed.
 *
 * The program is run twice over the same files, once as they are and once with
 * the key deleted, and only the diagnostics that appear the second time count.
 * That is what makes a narrow program honest: this repository's app is not
 * installed, so a consumer carries errors about its own missing dependencies in
 * both passes, and they cancel. A file that gains a diagnostic which is not
 * about the key is reported rather than silently trusted.
 *
 *   node eval/oracles/env-schema-consumers.mjs \
 *     --repo-root /checkouts/formbricks \
 *     --schema apps/web/lib/env/server-schema.ts \
 *     --key WEBAPP_URL \
 *     --include apps --include packages \
 *     --tsconfig apps/web/tsconfig.json \
 *     --out eval/logs/formbricks-env-webapp-url.json
 *
 * The schema is edited in place for the second pass and restored in a `finally`.
 */
import fs from 'node:fs';
import path from 'node:path';

function parseArgs(argv) {
  const args = { include: [], exclude: ['node_modules', '.git', '.next', 'dist', 'build'] };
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
      case '--schema':
        args.schema = take();
        break;
      case '--key':
        args.key = take();
        break;
      case '--include':
        args.include.push(take());
        break;
      case '--exclude':
        args.exclude.push(take());
        break;
      case '--tsconfig':
        args.tsconfig = take();
        break;
      case '--typescript':
        args.typescript = take();
        break;
      case '--out':
        args.out = take();
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  for (const required of ['repoRoot', 'schema', 'key', 'out']) {
    if (!args[required]) throw new Error(`--${required} is required`);
  }
  if (args.include.length === 0) args.include.push('.');
  return args;
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = path.resolve(args.repoRoot);
const rel = (p) => path.relative(repoRoot, p).split(path.sep).join('/');
const ts = await import(path.resolve(args.typescript ?? 'node_modules/typescript/lib/typescript.js')).then(
  (m) => m.default ?? m
);

const schemaAbs = path.resolve(repoRoot, args.schema);
const schemaSource = fs.readFileSync(schemaAbs, 'utf8');
if (!new RegExp(`(^|\\s)${args.key}\\s*:`, 'm').test(schemaSource)) {
  throw new Error(`${args.schema} has no ${args.key} entry`);
}

// ------------------------------------------------------------- the importers

const exts = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
const exclude = new Set(args.exclude);
function walk(dir, out) {
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const abs = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (exclude.has(entry.name)) continue;
      walk(abs, out);
    } else if (exts.has(path.extname(entry.name))) {
      out.push(abs);
    }
  }
  return out;
}

const envDir = path.dirname(schemaAbs);
const envModules = new Set(fs.readdirSync(envDir).filter((f) => f.endsWith('.ts')).map((f) => path.join(envDir, f)));

const scanned = [];
for (const root of args.include) {
  const abs = path.resolve(repoRoot, root);
  if (!fs.existsSync(abs)) continue;
  if (fs.statSync(abs).isDirectory()) walk(abs, scanned);
  else scanned.push(abs);
}

const consumers = [];
for (const file of scanned) {
  if (envModules.has(file)) continue;
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  let hit = null;
  const visit = (node) => {
    let spec = null;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) spec = node.moduleSpecifier;
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const arg = node.arguments[0];
      if ((isRequire || isDynamic) && arg && ts.isStringLiteral(arg)) spec = arg;
    }
    if (spec !== null && hit === null) {
      const text = spec.text;
      // `@/lib/env`, `@/lib/env/server-schema`, `./env`: anything that names the
      // env module or one of its files.
      if (/(^|\/)lib\/env(\/|$)|^\.\/env$|(^|\/)env\/(server-schema|shared|runtime-values)$/.test(text)) {
        hit = { specifier: text, line: sf.getLineAndCharacterOfPosition(spec.getStart()).line + 1 };
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (hit !== null) consumers.push({ file: rel(file), ...hit });
}

// ------------------------------------------------------------- the compiler

const tsconfigAbs = path.resolve(repoRoot, args.tsconfig ?? 'tsconfig.json');
const readConfig = ts.readConfigFile(tsconfigAbs, ts.sys.readFile);
if (readConfig.error) throw new Error(`could not read ${args.tsconfig ?? 'tsconfig.json'}`);
const parsedConfig = ts.parseJsonConfigFileContent(readConfig.config, ts.sys, path.dirname(tsconfigAbs));
const options = { ...parsedConfig.options, noEmit: true, skipLibCheck: true, incremental: false, composite: false };

const programFiles = [...envModules, ...consumers.map((c) => path.resolve(repoRoot, c.file))];

function diagnostics() {
  const program = ts.createProgram(programFiles, options);
  const out = [];
  for (const d of ts.getPreEmitDiagnostics(program)) {
    if (!d.file || d.start === undefined) continue;
    out.push({ file: rel(d.file.fileName), message: ts.flattenDiagnosticMessageText(d.messageText, ' ') });
  }
  return out;
}

const before = diagnostics();
/**
 * Remove one entry, and only one. The entry starts at its own line and owns the
 * lines indented further than it; the next line at the same or a lower
 * indentation belongs to the next key. A greedy pattern here deletes the keys
 * that follow, which shows up as every other key in the schema "breaking".
 */
function removeEntry(source, key) {
  const lines = source.split('\n');
  const start = lines.findIndex((line) => new RegExp(`^(\\s*)${key}\\s*:`).test(line));
  if (start < 0) throw new Error(`could not find ${key} at the start of a line in ${args.schema}`);
  const indent = (lines[start].match(/^(\s*)/)?.[1] ?? '').length;
  let end = start + 1;
  while (end < lines.length) {
    const line = lines[end] ?? '';
    if (line.trim() === '') {
      end += 1;
      continue;
    }
    const deeper = (line.match(/^(\s*)/)?.[1] ?? '').length > indent;
    if (!deeper) break;
    end += 1;
  }
  lines.splice(start, end - start);
  return lines.join('\n');
}

const edited = removeEntry(schemaSource, args.key);
if (edited === schemaSource) throw new Error(`could not remove ${args.key} from ${args.schema}`);
let after;
try {
  fs.writeFileSync(schemaAbs, edited, 'utf8');
  after = diagnostics();
} finally {
  fs.writeFileSync(schemaAbs, schemaSource, 'utf8');
}

const keyPattern = new RegExp(`'${args.key}'`);
const beforeKeys = new Set(before.map((d) => `${d.file}|${d.message}`));
const appeared = after.filter((d) => !beforeKeys.has(`${d.file}|${d.message}`));

const willBreak = [];
const unresolved = [];
for (const consumer of consumers) {
  const fresh = appeared.filter((d) => d.file === consumer.file);
  const aboutKey = fresh.filter((d) => keyPattern.test(d.message));
  if (aboutKey.length > 0) {
    willBreak.push({
      file: consumer.file,
      specifier: consumer.specifier,
      line: consumer.line,
      diagnostics: aboutKey.map((d) => d.message),
    });
  } else if (fresh.length > 0) {
    unresolved.push({ file: consumer.file, diagnostics: fresh.map((d) => d.message) });
  }
}

const notAffected = consumers
  .filter((c) => !willBreak.some((w) => w.file === c.file) && !unresolved.some((u) => u.file === c.file))
  .map((c) => ({ file: c.file, specifier: c.specifier }));

const doc = {
  oracle: 'env-schema-consumers',
  repo_root: repoRoot,
  schema: rel(schemaAbs),
  key: args.key,
  change: `delete ${args.key} from the schema at ${rel(schemaAbs)}`,
  typescript: ts.version,
  tsconfig: args.tsconfig ?? 'tsconfig.json',
  module_resolution: ts.ModuleResolutionKind[options.moduleResolution] ?? 'default',
  ran_at: new Date().toISOString(),
  scanned_files: scanned.length,
  program_files: programFiles.length,
  baseline_diagnostics: before.length,
  totals: {
    consumers: consumers.length,
    will_break: willBreak.length,
    not_affected: notAffected.length,
    unresolved: unresolved.length,
  },
  will_break: willBreak,
  not_affected: notAffected,
  unresolved,
};

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(path.resolve(args.out), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

console.log(
  `scanned ${scanned.length} file(s); ${consumers.length} import the env module; program ${programFiles.length} files, ` +
    `baseline diagnostics ${before.length} | will_break ${willBreak.length}, not_affected ${notAffected.length}, unresolved ${unresolved.length}`
);
for (const w of willBreak) console.log(`  BREAKS ${w.file}: ${w.diagnostics[0]}`);
for (const u of unresolved) console.log(`  UNRESOLVED ${u.file}: ${u.diagnostics[0]}`);
console.log(`wrote ${args.out}`);
