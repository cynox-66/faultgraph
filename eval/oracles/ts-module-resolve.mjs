#!/usr/bin/env node
/**
 * The import oracle for the answer key.
 *
 * Uses TypeScript's own module resolver, over a checkout, to answer one
 * question: if this file moves, which files stop resolving their import of it?
 * Nothing here reads faultgraph's graph, its extractor or its resolver, so the
 * answer is independent of the thing being measured.
 *
 *   node eval/oracles/ts-module-resolve.mjs \
 *     --repo-root /checkouts/immich \
 *     --tsconfig server/tsconfig.json \
 *     --move server/src/utils/misc.ts:server/src/utils/misc2.ts \
 *     --out eval/logs/immich-import-case.json
 *
 * --move is `old:new`, repository-relative. The file is not actually moved on
 * disk: the resolver is told the old path no longer exists, which is what a
 * moved file looks like to every importer.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';

function parseArgs(argv) {
  const args = { include: [], exclude: [] };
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
      case '--tsconfig':
        args.tsconfig = take();
        break;
      case '--move':
        args.move = take();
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
      case '--out':
        args.out = take();
        break;
      default:
        throw new Error(`unknown argument ${a}`);
    }
  }
  for (const required of ['repoRoot', 'move', 'out']) {
    if (!args[required]) throw new Error(`--${required.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`)} is required`);
  }
  args.include = args.include.length > 0 ? args.include : ['.'];
  args.exclude = args.exclude.length > 0 ? args.exclude : ['node_modules', 'dist', 'build', '.next', 'coverage'];
  return args;
}

const args = parseArgs(process.argv.slice(2));
const repoRoot = path.resolve(args.repoRoot);
const require = createRequire(import.meta.url);
let ts;
try {
  ts = require(args.typescript ?? 'typescript');
} catch {
  ts = require(path.resolve(process.cwd(), 'node_modules', 'typescript'));
}

const [oldRel, newRel] = args.move.split(':');
if (!oldRel || !newRel) throw new Error('--move takes old:new, both repository-relative');
const oldAbs = path.resolve(repoRoot, oldRel);
const newAbs = path.resolve(repoRoot, newRel);
if (!fs.existsSync(oldAbs)) throw new Error(`moved file does not exist in the checkout: ${oldAbs}`);

// Compiler options: the repository's own tsconfig when one is given, so path
// aliases and moduleResolution are the project's, not a guess.
let options = { allowJs: true, jsx: ts.JsxEmit.ReactJSX, moduleResolution: ts.ModuleResolutionKind.NodeNext, module: ts.ModuleKind.NodeNext };
let configPath = null;
if (args.tsconfig) {
  configPath = path.resolve(repoRoot, args.tsconfig);
  if (fs.existsSync(configPath)) {
    const read = ts.readConfigFile(configPath, ts.sys.readFile);
    const parsed = ts.parseJsonConfigFileContent(read.config ?? {}, ts.sys, path.dirname(configPath), undefined, configPath);
    options = { ...parsed.options, allowJs: true, noEmit: true };
  } else {
    console.error(`warning: tsconfig not found at ${configPath}; using NodeNext defaults`);
  }
}

const exts = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs']);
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
      if (args.exclude.includes(entry.name)) continue;
      walk(abs, out);
    } else if (exts.has(path.extname(entry.name))) {
      out.push(abs);
    }
  }
  return out;
}

const roots = args.include.map((rel) => path.resolve(repoRoot, rel));
const files = [];
for (const root of roots) {
  if (!fs.existsSync(root)) {
    console.error(`warning: include path does not exist: ${root}`);
    continue;
  }
  const stat = fs.statSync(root);
  if (stat.isDirectory()) walk(root, files);
  else files.push(root);
}

// The resolver runs as the project does today: a specifier that resolves to the
// file about to move is a file that breaks when it moves. Nothing is stubbed,
// so the count is the compiler's own answer, not a guess about it.
const host = ts.createCompilerHost(options, true);

const importers = [];
let unresolvedSpecifiers = 0;
const unresolvedSample = [];
for (const file of files) {
  if (path.resolve(file) === oldAbs) continue;
  let source;
  try {
    source = fs.readFileSync(file, 'utf8');
  } catch {
    continue;
  }
  const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const specifiers = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (spec && ts.isStringLiteral(spec)) specifiers.push({ text: spec.text, line: sf.getLineAndCharacterOfPosition(spec.getStart()).line + 1 });
    } else if (ts.isCallExpression(node)) {
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      const isDynamic = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const arg = node.arguments[0];
      if ((isRequire || isDynamic) && arg && ts.isStringLiteral(arg)) {
        specifiers.push({ text: arg.text, line: sf.getLineAndCharacterOfPosition(arg.getStart()).line + 1 });
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sf);

  for (const spec of specifiers) {
    const resolved = ts.resolveModuleName(spec.text, file, options, host).resolvedModule;
    if (!resolved) {
      // Only relative and aliased specifiers are this oracle's business; a bare
      // package name resolves into node_modules, which is not installed here.
      if (spec.text.startsWith('.') || spec.text.startsWith('src/') || spec.text.startsWith('@/')) {
        unresolvedSpecifiers += 1;
        if (unresolvedSample.length < 5) {
          unresolvedSample.push({ file: path.relative(repoRoot, file).split(path.sep).join('/'), specifier: spec.text });
        }
      }
      continue;
    }
    if (path.resolve(resolved.resolvedFileName) === oldAbs) {
      importers.push({
        file: path.relative(repoRoot, file).split(path.sep).join('/'),
        specifier: spec.text,
        line: spec.line,
        kind: spec.text.startsWith('.') ? 'relative' : 'aliased',
      });
    }
  }
}

// Sanity: how many files in scope fail to resolve anything at all, so a reader
// can see the resolver was configured rather than broken.
const doc = {
  oracle: 'ts-module-resolve',
  repo_root: repoRoot,
  tsconfig: configPath ? path.relative(repoRoot, configPath).split(path.sep).join('/') : null,
  typescript: ts.version,
  moved: { from: oldRel, to: newRel },
  include: args.include,
  exclude: args.exclude,
  scanned_files: files.length,
  ran_at: new Date().toISOString(),
  importers: importers.sort((a, b) => a.file.localeCompare(b.file)),
  importers_count: importers.length,
  unresolved_specifiers: unresolvedSpecifiers,
  distinct_importers: new Set(importers.map((i) => i.file)).size,
  by_kind: {
    relative: importers.filter((i) => i.kind === 'relative').length,
    aliased: importers.filter((i) => i.kind === 'aliased').length,
  },
  unresolved_sample: unresolvedSample,
};

fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
fs.writeFileSync(args.out, `${JSON.stringify(doc, null, 2)}\n`, 'utf8');
console.log(
  `scanned ${doc.scanned_files} file(s) with TypeScript ${doc.typescript}: ${doc.distinct_importers} file(s) import ${oldRel} ` +
    `(${doc.by_kind.relative} relative, ${doc.by_kind.aliased} aliased specifiers)`
);
for (const imp of doc.importers.slice(0, 40)) console.log(`  ${imp.file}:${imp.line}  ${imp.specifier}`);
if (doc.importers.length > 40) console.log(`  ... ${doc.importers.length - 40} more`);
console.log(`wrote ${args.out}`);
