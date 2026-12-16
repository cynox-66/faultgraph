#!/usr/bin/env node
/**
 * The oracle for a config edge: a package's `exports` map loses a key.
 *
 * Two things answer that, and neither of them is faultgraph:
 *  - which files import a specifier of the package at all: TypeScript's own AST.
 *  - whether that specifier still resolves: node's own resolver, run twice,
 *    once against the manifest as it is and once with the key renamed.
 *
 * No install is needed. A workspace package resolves through a symlink placed
 * in a throwaway `node_modules`, which is the same shape a real install gives
 * node, so a specifier that resolved before and does not after is a specifier
 * the exports map no longer serves.
 *
 *   node eval/oracles/exports-map-resolve.mjs \
 *     --repo-root /checkouts/cal.com \
 *     --manifest packages/ui/package.json \
 *     --subpath ./styles \
 *     --include . --exclude node_modules \
 *     --out eval/logs/calcom-config-styles.json
 *
 * The manifest is renamed in place for the second pass and restored from a copy
 * in the same run, so the checkout is left as it was found.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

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
      case '--manifest':
        args.manifest = take();
        break;
      case '--subpath':
        args.subpath = take();
        break;
      case '--include':
        args.include.push(take());
        break;
      case '--exclude':
        args.exclude.push(take());
        break;
      case '--typescript':
        args.typescript = take();
        break;
      case '--tsconfig':
        args.tsconfig = take();
        break;
      case '--out':
        args.out = take();
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  for (const required of ['repoRoot', 'manifest', 'subpath', 'out']) {
    if (!args[required]) throw new Error(`--${required.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required`);
  }
  if (args.include.length === 0) args.include.push('.');
  return args;
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = path.resolve(args.repoRoot);
const manifestAbs = path.resolve(repoRoot, args.manifest);
const rel = (p) => path.relative(repoRoot, p).split(path.sep).join('/');

const ts = await import(path.resolve(args.typescript ?? 'node_modules/typescript/lib/typescript.js')).then(
  (m) => m.default ?? m
);

const manifest = JSON.parse(fs.readFileSync(manifestAbs, 'utf8'));
const packageName = manifest.name;
if (typeof packageName !== 'string') throw new Error(`${args.manifest} has no name`);
const exportsMap = manifest.exports;
if (exportsMap === undefined || typeof exportsMap !== 'object') throw new Error(`${args.manifest} has no exports map`);
const exportKeys = Object.keys(exportsMap);
if (!exportKeys.includes(args.subpath)) {
  throw new Error(`${args.manifest} exports has no key ${args.subpath} (has ${exportKeys.slice(0, 6).join(', ')}...)`);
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

const files = [];
for (const root of args.include) {
  const abs = path.resolve(repoRoot, root);
  if (!fs.existsSync(abs)) continue;
  if (fs.statSync(abs).isDirectory()) walk(abs, files);
  else files.push(abs);
}

/** Every specifier of the changed package that a file imports, with its line. */
const imports = [];
for (const file of files) {
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const found = [];
  const visit = (node) => {
    let spec = null;
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) spec = node.moduleSpecifier;
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      // A mock names a module the test runner has to resolve, so a specifier
      // that stops resolving breaks the file just as an import does.
      const isMock =
        ts.isPropertyAccessExpression(node.expression) &&
        /^(mock|doMock|unstable_mockModule|importMock)$/.test(node.expression.name.text);
      const arg = node.arguments[0];
      if ((isRequire || isDynamic || isMock) && arg && ts.isStringLiteral(arg)) spec = arg;
    }
    if (spec !== null && (spec.text === packageName || spec.text.startsWith(`${packageName}/`))) {
      found.push({ text: spec.text, line: sf.getLineAndCharacterOfPosition(spec.getStart()).line + 1 });
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);
  if (found.length > 0) imports.push({ file: rel(file), specifiers: found });
}

// ------------------------------------------------------------- the resolver

const probeRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'fg-exports-'));
const [scope, name] = packageName.startsWith('@') ? packageName.split('/') : [null, packageName];
const linkDir = scope === null ? path.join(probeRoot, 'node_modules', name) : path.join(probeRoot, 'node_modules', scope, name);
fs.mkdirSync(path.dirname(linkDir), { recursive: true });
fs.symlinkSync(path.dirname(manifestAbs), linkDir, 'dir');
/**
 * Resolve every specifier in a fresh node process.
 *
 * A process, not a function call, because node caches the `package.json` it
 * reads for a package: resolving in the same process would answer the second
 * pass from the first pass's manifest and report that nothing changed.
 */
function resolveAll(list) {
  const script = [
    "const { createRequire } = require('node:module');",
    `const req = createRequire(${JSON.stringify(path.join(probeRoot, 'probe.cjs'))});`,
    `const list = ${JSON.stringify(list)};`,
    'const out = {};',
    'for (const s of list) {',
    '  try { out[s] = { ok: true, target: req.resolve(s), error: null }; }',
    "  catch (e) { out[s] = { ok: false, target: null, error: ((e.code || '') + ' ' + e.message.split(String.fromCharCode(10))[0]).trim() }; }",
    '}',
    'process.stdout.write(JSON.stringify(out));',
  ].join('\n');
  const res = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8', cwd: probeRoot });
  if (res.status !== 0) throw new Error(`the resolver process failed: ${res.stderr ?? ''}`);
  const parsed = JSON.parse(res.stdout);
  return new Map(Object.entries(parsed).map(([k, v]) => [k, { ...v, target: v.target === null ? null : rel(v.target) }]));
}

const specifiers = [...new Set(imports.flatMap((i) => i.specifiers.map((s) => s.text)))].sort();
const before = resolveAll(specifiers);

// The change: the key leaves the exports map. It is put back in `finally`, so a
// failure below leaves the checkout as it was found.
const original = fs.readFileSync(manifestAbs, 'utf8');
let after;
try {
  const edited = JSON.parse(original);
  const target = edited.exports[args.subpath];
  delete edited.exports[args.subpath];
  edited.exports[`${args.subpath}-renamed`] = target;
  fs.writeFileSync(manifestAbs, `${JSON.stringify(edited, null, 2)}\n`, 'utf8');
  after = resolveAll(specifiers);
} finally {
  fs.writeFileSync(manifestAbs, original, 'utf8');
}

// -------------------------------------------------- the compiler's own answer

/**
 * Node's resolver is not the whole answer: TypeScript resolves a bare specifier
 * under its own `moduleResolution` mode and conditions, so a package can resolve
 * for one and not the other. The repository's own tsconfig is used, and the
 * workspace packages are linked the way an install would link them, so the
 * compiler runs on the configuration the project actually ships.
 *
 * A file counts as breaking only when both resolvers agree it breaks. Where they
 * disagree the file is recorded and left out of the expected set rather than
 * decided by a coin toss.
 */
const workspaceLinks = [];
let tsBefore = new Map();
let tsAfter = new Map();
let tsNote = 'no tsconfig given; the compiler pass was skipped';
if (args.tsconfig) {
  const linkRoot = path.join(repoRoot, 'node_modules');
  for (const group of ['packages', 'apps']) {
    const dir = path.join(repoRoot, group);
    if (!fs.existsSync(dir)) continue;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifestPath = path.join(dir, entry.name, 'package.json');
      if (!fs.existsSync(manifestPath)) continue;
      let name;
      try {
        name = JSON.parse(fs.readFileSync(manifestPath, 'utf8')).name;
      } catch {
        continue;
      }
      if (typeof name !== 'string') continue;
      const dest = path.join(linkRoot, name);
      if (fs.existsSync(dest)) continue;
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.symlinkSync(path.dirname(manifestPath), dest, 'dir');
      workspaceLinks.push(dest);
    }
  }
  const tsconfigAbs = path.resolve(repoRoot, args.tsconfig);
  const read = ts.readConfigFile(tsconfigAbs, ts.sys.readFile);
  if (read.error) throw new Error(`could not read ${args.tsconfig}`);
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, path.dirname(tsconfigAbs));
  const options = { ...parsed.options };
  // A mode that does not read `exports` cannot answer this question: Node10 and
  // Classic resolve a directory and would call every file safe whatever the map
  // says. cal.com's tsconfig sets `module: esnext` without pinning a mode, so the
  // pass runs in Bundler, which is what Next compiles with, and says so.
  const inherited = ts.ModuleResolutionKind[options.moduleResolution ?? ts.ModuleResolutionKind.Node10];
  const honourExports = ['Bundler', 'Node16', 'NodeNext'];
  let override = null;
  if (!honourExports.includes(inherited)) {
    options.moduleResolution = ts.ModuleResolutionKind.Bundler;
    override = `${inherited} does not read "exports", so the pass ran Bundler`;
  }
  tsNote =
    `TypeScript ${ts.version}, moduleResolution ${ts.ModuleResolutionKind[options.moduleResolution]} from ${args.tsconfig}` +
    (override === null ? '' : ` (${override})`);
  const resolveAllTs = () => {
    const out = new Map();
    for (const entry of imports) {
      for (const spec of entry.specifiers) {
        const key = `${entry.file}\u0000${spec.text}`;
        const resolved = ts.resolveModuleName(spec.text, path.resolve(repoRoot, entry.file), options, ts.sys).resolvedModule;
        out.set(key, resolved ? { ok: true, target: rel(resolved.resolvedFileName) } : { ok: false, target: null });
      }
    }
    return out;
  };
  tsBefore = resolveAllTs();
  const editedTs = JSON.parse(original);
  const targetTs = editedTs.exports[args.subpath];
  delete editedTs.exports[args.subpath];
  editedTs.exports[`${args.subpath}-renamed`] = targetTs;
  fs.writeFileSync(manifestAbs, `${JSON.stringify(editedTs, null, 2)}\n`, 'utf8');
  try {
    tsAfter = resolveAllTs();
  } finally {
    fs.writeFileSync(manifestAbs, original, 'utf8');
    for (const link of workspaceLinks) {
      try {
        fs.unlinkSync(link);
      } catch {
        /* the checkout keeps no trace of the probe either way */
      }
    }
  }
}

// ---------------------------------------------------------------- the answer

const willBreak = [];
const notAffected = [];
const excluded = [];
const disagreements = [];
const tsKey = (file, spec) => `${file}\u0000${spec}`;
const tsActive = args.tsconfig !== undefined;

for (const entry of imports) {
  const unresolvedBefore = entry.specifiers.filter((s) => before.get(s.text)?.ok !== true);
  const broken = entry.specifiers.filter((s) => before.get(s.text)?.ok === true && after.get(s.text)?.ok !== true);
  if (tsActive) {
    const tsBroken = entry.specifiers.filter(
      (s) => tsBefore.get(tsKey(entry.file, s.text))?.ok === true && tsAfter.get(tsKey(entry.file, s.text))?.ok !== true
    );
    const nodeBroken = new Set(broken.map((s) => s.text));
    const compilerBroken = new Set(tsBroken.map((s) => s.text));
    const only = [...new Set([...nodeBroken, ...compilerBroken])].filter((x) => nodeBroken.has(x) !== compilerBroken.has(x));
    if (only.length > 0) {
      disagreements.push({ file: entry.file, specifiers: only, node: [...nodeBroken], compiler: [...compilerBroken] });
      continue;
    }
  }
  if (broken.length > 0) {
    willBreak.push({
      file: entry.file,
      newly_failing_specifiers: broken.map((s) => ({
        specifier: s.text,
        line: s.line,
        error: after.get(s.text)?.error ?? 'unresolved',
      })),
    });
    continue;
  }
  if (unresolvedBefore.length > 0) {
    excluded.push({
      file: entry.file,
      reason: `node could not resolve ${unresolvedBefore.length} of its specifiers before the change (${before.get(unresolvedBefore[0].text)?.error ?? 'unresolved'}), so it is not called unaffected`,
    });
    continue;
  }
  notAffected.push({ file: entry.file, specifiers: entry.specifiers.map((s) => s.text) });
}

const doc = {
  oracle: 'exports-map-resolve',
  repo_root: repoRoot,
  manifest: rel(manifestAbs),
  package: packageName,
  subpath: args.subpath,
  change: `delete exports["${args.subpath}"] from ${rel(manifestAbs)}`,
  ran_at: new Date().toISOString(),
  scanned_files: files.length,
  importers: imports.length,
  specifiers_checked: specifiers.length,
  totals: {
    importers: imports.length,
    will_break: willBreak.length,
    not_affected: notAffected.length,
    excluded: excluded.length,
  },
  compiler: tsActive ? { tsconfig: args.tsconfig, note: tsNote, workspace_links: workspaceLinks.length } : { skipped: tsNote },
  disagreements,
  specifiers: specifiers.map((s) => ({ specifier: s, before: before.get(s), after: after.get(s) })),
  will_break: willBreak,
  not_affected: notAffected,
  excluded,
};

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(path.resolve(args.out), `${JSON.stringify(doc, null, 2)}\n`, 'utf8');

console.log(
  `scanned ${files.length} file(s); ${imports.length} import ${packageName}; ${specifiers.length} specifier(s) checked` +
    ` | will_break ${willBreak.length}, not_affected ${notAffected.length}, excluded ${excluded.length}` +
    (tsActive ? `, compiler disagreements ${disagreements.length}` : ', compiler pass skipped')
);
for (const w of willBreak) console.log(`  BREAKS ${w.file}: ${w.newly_failing_specifiers.map((s) => s.specifier).join(', ')}`);
console.log(`wrote ${args.out}`);
