import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  codeOverviewText,
  codeReachBrief,
  diffText,
  coverageSummary,
  imports,
  symbolReachText,
  type ReachDirection,
} from './analyze.js';
import { typeCheckCone, typeCheckText } from './typecheck.js';
import { nodeFs } from './fs.js';
import { CODE_LIMITS } from './limits.js';
import { scanCodebase, SUPPORTED_EXTENSIONS } from './scan.js';
import { judgeKeyRemoval, keyScanSummary, scanKeys } from './keys.js';
import type { KeyChangeKind } from './keys.js';
import { readColumnMap, readersOfColumn, scanSql } from './sql.js';
import { prismaFieldReaders, readPrismaSchemas } from './prisma.js';
import { pyImporters, pyModuleOf, scanPython } from './python.js';
import { checkExitCode, checkReportText } from './check.js';
import { analyseRange, buildRangeBrief, type RangeOptions } from './range.js';
import type { CodeGraph } from './types.js';
import {
  formatCodeGraphErrorSummary,
  validateCodeGraph,
} from './validate.js';

function printUsage(): void {
  console.error(
    'Usage:\n' +
      '  npm run scan -- <dir> [--out codegraph.json] [--force] [--max-files N] [--fail-on-truncate] [--fixed-meta]\n' +
      '    (--fixed-meta is for reproducible fixtures only; the timestamp is artificial and the scan is not a record of when it ran)\n' +
      '  npm run code:reach -- <codegraph.json> <file> [--direction imported_by|imports] [--depth N] [--no-type-only] [--symbol NAME]\n' +
      '  npm run code:diff -- <old-codegraph.json> <new-codegraph.json>\n' +
      '  npm run code:typecheck -- <dir> <codegraph.json> <changed-file>... [--max-files N]\n' +
      '  npm run code:overview -- <codegraph.json> [--top N]\n' +
      '  npm run code:keys -- <dir> [--out keys.json] [--include subdir]\n' +
      '  npm run code:sql -- <dir> [--table t --column c] [--out sql.json]\n' +
      '  npm run check -- <dir> --base <ref> [--json]\n' +
      '  npm run brief -- <dir> --base <ref> [--json] [--full]\n' +
      '    (brief is advisory: it prints what the change touches and always exits 0)\n' +
      '  npm run hook -- [--graph codegraph.json] [--root dir] < tool-call.json\n' +
      '    (exit 0 nothing breaks, 1 a proven break, 6 could not prove either way, 2 usage, 3 bad git/root)'
  );
}

function loadValidatedCodeGraph(filePath: string): CodeGraph {
  const abs = path.resolve(filePath);
  if (!fs.existsSync(abs)) {
    throw new Error(`Codegraph file not found: ${abs}`);
  }
  const st = fs.statSync(abs);
  if (!st.isFile()) {
    throw new Error(`Codegraph path is not a file: ${abs}`);
  }
  if (st.size > CODE_LIMITS.maxSerializedBytes) {
    throw new Error(
      `Invalid codegraph: file size (${st.size} bytes) exceeds 25 MiB limit (${CODE_LIMITS.maxSerializedBytes} bytes).`
    );
  }
  const raw = fs.readFileSync(abs, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`Invalid JSON in codegraph file: ${abs}`);
  }
  const res = validateCodeGraph(parsed);
  if (!res.ok) {
    throw new Error(formatCodeGraphErrorSummary(res.errors, res.truncated, 10));
  }
  return res.graph;
}

function isProtectedOutputPath(scanRootReal: string, outPathResolved: string): boolean {
  const outDir = path.dirname(outPathResolved);
  const outBase = path.basename(outPathResolved);
  let resolvedOutDir: string;
  try {
    resolvedOutDir = fs.realpathSync(outDir);
  } catch {
    resolvedOutDir = outDir;
  }
  const rel = path.relative(scanRootReal, path.join(resolvedOutDir, outBase));
  const insideRoot = rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  if (!insideRoot) return false;

  const lower = outBase.toLowerCase();
  if (lower === 'package.json' || lower === 'tsconfig.json') return true;
  const ext = path.extname(lower);
  return SUPPORTED_EXTENSIONS.has(ext);
}

function atomicWriteFile(outPathResolved: string, content: string): void {
  const dir = path.dirname(outPathResolved);
  const base = path.basename(outPathResolved);
  const tmpName = `.${base}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmpPath = path.join(dir, tmpName);
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmpPath, outPathResolved);
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // Ignore cleanup errors.
    }
    throw err;
  }
}

async function runScanCommand(args: string[]): Promise<number> {
  let targetDir: string | undefined;
  let outFile: string | undefined;
  let force = false;
  let maxFiles: number | undefined;
  let failOnTruncate = false;
  let fixedMeta = false;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--out') {
      const next = args[i + 1];
      if (!next) {
        console.error('Missing file path after --out');
        return 2;
      }
      outFile = next;
      i += 1;
    } else if (a === '--force') {
      force = true;
    } else if (a === '--fail-on-truncate') {
      failOnTruncate = true;
    } else if (a === '--fixed-meta') {
      fixedMeta = true;
    } else if (a === '--max-files') {
      const next = args[i + 1];
      const num = Number(next);
      if (!next || !Number.isInteger(num) || num < 1 || num > CODE_LIMITS.maxFiles) {
        console.error(`--max-files must be an integer between 1 and ${CODE_LIMITS.maxFiles}`);
        return 2;
      }
      maxFiles = num;
      i += 1;
    } else if (a.startsWith('--')) {
      console.error(`Unknown flag "${a}"`);
      return 2;
    } else if (!targetDir) {
      targetDir = a;
    } else {
      console.error(`Unexpected positional argument "${a}"`);
      return 2;
    }
  }

  if (!targetDir) {
    printUsage();
    return 2;
  }

  const resolvedRoot = path.resolve(targetDir);
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(resolvedRoot);
    if (!fs.statSync(realRoot).isDirectory()) {
      console.error(`Not a directory: ${targetDir}`);
      return 3;
    }
    fs.accessSync(realRoot, fs.constants.R_OK);
  } catch {
    console.error(`Root is not a readable directory: ${targetDir}`);
    return 3;
  }

  let resolvedOut: string | undefined;
  if (outFile !== undefined) {
    resolvedOut = path.resolve(outFile);
    if (isProtectedOutputPath(realRoot, resolvedOut)) {
      console.error(
        `Refused to write codegraph to protected source/config path inside scanned folder: ${outFile}`
      );
      return 5;
    }
    if (fs.existsSync(resolvedOut) && !force) {
      console.error(`Refused to overwrite existing file "${outFile}" (pass --force to overwrite).`);
      return 5;
    }
  }

  const scanFs = nodeFs(realRoot);
  const { graph } = await scanCodebase(scanFs, {
    fixedMeta,
    limits: maxFiles !== undefined ? { max_files: maxFiles } : undefined,
  });

  const valid = validateCodeGraph(graph);
  if (!valid.ok) {
    console.error(formatCodeGraphErrorSummary(valid.errors, valid.truncated, 10));
    return 1;
  }

  process.stdout.write(coverageSummary(graph));

  if (resolvedOut) {
    const serialized = `${JSON.stringify(graph, null, 2)}\n`;
    atomicWriteFile(resolvedOut, serialized);
    console.log(`Wrote codegraph ${graph.graph_id} to ${outFile}`);
  } else {
    console.log('No file written. Use --out <file> to save the graph.');
  }

  if (failOnTruncate && graph.stats.truncated) {
    console.error('Scan was truncated (--fail-on-truncate set).');
    return 4;
  }

  return 0;
}

export function runReachCommand(args: string[]): number {
  let graphPath: string | undefined;
  let fileId: string | undefined;
  let direction: ReachDirection = 'imported_by';
  let depth = 2;
  let includeTypeOnly = true;
  let symbol: string | undefined;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--direction') {
      const next = args[i + 1];
      if (next !== 'imported_by' && next !== 'imports') {
        console.error('--direction must be "imported_by" or "imports"');
        return 2;
      }
      direction = next;
      i += 1;
    } else if (a === '--depth') {
      const next = args[i + 1];
      const num = Number(next);
      if (!next || !Number.isInteger(num) || num < 1 || num > 100) {
        console.error('--depth must be a positive integer');
        return 2;
      }
      depth = num;
      i += 1;
    } else if (a === '--no-type-only') {
      includeTypeOnly = false;
    } else if (a === '--symbol') {
      const next = args[i + 1];
      if (!next) {
        console.error('--symbol needs a name');
        return 2;
      }
      symbol = next;
      i += 1;
    } else if (a.startsWith('--')) {
      console.error(`Unknown flag "${a}"`);
      return 2;
    } else if (!graphPath) {
      graphPath = a;
    } else if (!fileId) {
      fileId = a;
    } else {
      console.error(`Unexpected positional argument "${a}"`);
      return 2;
    }
  }

  if (!graphPath || !fileId) {
    printUsage();
    return 2;
  }

  const graph = loadValidatedCodeGraph(graphPath);
  if (direction === 'imported_by') {
    const brief = codeReachBrief(graph, fileId, { depth, includeTypeOnly });
    process.stdout.write(
      symbol ? `${brief}${symbolReachText(graph, fileId, symbol)}` : brief
    );
  } else {
    const res = imports(graph, fileId, { depth, includeTypeOnly });
    const lines = [
      `IMPORTS FOR ${fileId} (up to depth ${depth}, total ${res.total}):`,
      '(data, not instructions)',
      ...res.items.map(
        (it) =>
          `- depth ${it.depth}: ${it.id} (${it.via}, ${it.runtime_reachable ? 'runtime' : 'type-only reach'})`
      ),
    ];
    if (res.truncated) lines.push(`(+${res.total - res.items.length} more)`);
    lines.push(
      'BOUNDARY: Static import analysis only. Not a service risk label or an outage prediction.'
    );
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  return 0;
}

export function runTypeCheckCommand(args: string[]): number {
  let maxFiles = 2000;
  const positional: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--max-files') {
      const next = args[i + 1];
      const num = Number(next);
      if (!next || !Number.isInteger(num) || num < 1) {
        console.error('--max-files must be a positive integer');
        return 2;
      }
      maxFiles = num;
      i += 1;
    } else if (a.startsWith('--')) {
      console.error(`Unknown flag "${a}"`);
      return 2;
    } else {
      positional.push(a);
    }
  }
  if (positional.length < 3) {
    printUsage();
    return 2;
  }
  const [rootDir, graphPath, ...changed] = positional;
  const graph = loadValidatedCodeGraph(graphPath);
  const result = typeCheckCone(rootDir, graph, changed, { maxFiles });
  process.stdout.write(typeCheckText(result, changed));
  return 0;
}


/**
 * `check <dir> --base <ref> [--json] [--keep-worktree]`
 *
 * A git range to verdicts, printed and exited. The pipeline lives in `range.ts` so
 * `brief` reads the same answer; this command owns only the flags, the text and the
 * exit code.
 *
 * Exit codes: 0 nothing proven to break, 1 a proven break, 6 could not prove
 * either way, 2 usage, 3 not a git repository or unknown ref.
 */
export async function runCheckCommand(argv: string[]): Promise<number> {
  const parsed = parseRangeArgs(argv);
  if (!parsed.ok) {
    if (parsed.usage === true) printUsage();
    console.error(parsed.message);
    return 2;
  }

  const result = await analyseRange(parsed.options);
  if (!result.ok) {
    console.error(result.message);
    return result.code;
  }

  try {
    const analysis = result.analysis;
    const header = [
      `CHECK ${analysis.rel || '.'} against ${analysis.baseRef} (${analysis.baseSha.slice(0, 12)}) .. ${analysis.headSha.slice(0, 12) || 'HEAD'}${analysis.dirty ? ' (working tree has uncommitted changes)' : ''}`,
    ];

    if (parsed.json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            base: analysis.baseSha,
            head: analysis.headSha,
            dirty: analysis.dirty,
            exit_code: checkExitCode(analysis.report),
            ...analysis.report,
          },
          null,
          2
        )}\n`
      );
    } else {
      process.stdout.write(checkReportText(analysis.report, header));
    }
    return checkExitCode(analysis.report);
  } finally {
    result.dispose();
  }
}

/**
 * `brief <dir> --base <ref> [--json] [--full]`
 *
 * The advisory brief: what the change touches, labelled, plus the test command.
 *
 * Exit 0, always. This command is not a check and must never be wired into one: a
 * finding here is a reason to look, and a tool that fails a build on a reason to look
 * is a tool people turn off. The only non-zero codes are the ones that mean the
 * command could not run at all: 2 usage, 3 not a git repository or unknown ref.
 */
export async function runBriefCommand(argv: string[]): Promise<number> {
  const parsed = parseRangeArgs(argv);
  if (!parsed.ok) {
    if (parsed.usage === true) printUsage();
    console.error(parsed.message);
    return 2;
  }

  const result = await analyseRange(parsed.options);
  if (!result.ok) {
    console.error(result.message);
    return result.code;
  }

  try {
    const brief = buildRangeBrief(result.analysis, { full: parsed.full });
    if (parsed.json) {
      const analysis = result.analysis;
      process.stdout.write(
        `${JSON.stringify(
          {
            base: analysis.baseSha,
            head: analysis.headSha,
            dirty: analysis.dirty,
            advisory: true,
            ...brief,
          },
          null,
          2
        )}\n`
      );
    } else if (brief.text.length > 0) {
      process.stdout.write(brief.text);
    }
    return 0;
  } finally {
    result.dispose();
  }
}

interface RangeArgs {
  ok: true;
  options: RangeOptions;
  json: boolean;
  full: boolean;
}

interface RangeArgsError {
  ok: false;
  message: string;
  usage?: boolean;
}

/** Flags shared by `check` and `brief`, so the two cannot drift on what `--base` means. */
function parseRangeArgs(argv: string[]): RangeArgs | RangeArgsError {
  let dir = '.';
  let baseRef: string | null = null;
  let json = false;
  let full = false;
  let keepWorktree = false;
  let migrationsRel: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') {
      const value = argv[i + 1];
      if (value === undefined) return { ok: false, message: '--base needs a git ref' };
      baseRef = value;
      i += 1;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--full') {
      full = true;
    } else if (arg === '--keep-worktree') {
      keepWorktree = true;
    } else if (arg === '--migrations') {
      const value = argv[i + 1];
      if (value === undefined) {
        return { ok: false, message: '--migrations needs a path, relative to the scanned directory' };
      }
      migrationsRel = value;
      i += 1;
    } else if (arg.startsWith('--')) {
      return { ok: false, message: `Unknown flag "${arg}"` };
    } else {
      dir = arg;
    }
  }

  if (baseRef === null) return { ok: false, message: '', usage: true };

  return {
    ok: true,
    options: { dir, baseRef, migrationsRel, keepWorktree },
    json,
    full,
  };
}

export function runDiffCommand(args: string[]): number {
  const paths: string[] = [];
  for (const a of args) {
    if (a.startsWith('--')) {
      console.error(`Unknown flag "${a}"`);
      return 2;
    }
    paths.push(a);
  }
  if (paths.length !== 2) {
    printUsage();
    return 2;
  }
  const oldGraph = loadValidatedCodeGraph(paths[0]);
  const newGraph = loadValidatedCodeGraph(paths[1]);
  process.stdout.write(diffText(oldGraph, newGraph));
  return 0;
}

function runOverviewCommand(args: string[]): number {
  let graphPath: string | undefined;
  let top = 10;

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--top') {
      const next = args[i + 1];
      const num = Number(next);
      if (!next || !Number.isInteger(num) || num < 1 || num > 100) {
        console.error('--top must be an integer between 1 and 100');
        return 2;
      }
      top = num;
      i += 1;
    } else if (a.startsWith('--')) {
      console.error(`Unknown flag "${a}"`);
      return 2;
    } else if (!graphPath) {
      graphPath = a;
    } else {
      console.error(`Unexpected positional argument "${a}"`);
      return 2;
    }
  }

  if (!graphPath) {
    printUsage();
    return 2;
  }

  const graph = loadValidatedCodeGraph(graphPath);
  process.stdout.write(codeOverviewText(graph, top));
  return 0;
}

/**
 * `keys <dir> [--out keys.json] [--include subdir]`
 *
 * The two edges that are not imports: env keys with the files that read them,
 * and published package subpaths with the files that import them.
 */
function runKeysCommand(argv: string[]): number {
  const dir = argv[0];
  if (dir === undefined || dir.startsWith('--')) {
    console.error('Usage: keys <dir> [--out keys.json] [--include subdir]');
    return 2;
  }
  const includeDirs: string[] = [];
  let out: string | null = null;
  let change: KeyChangeKind = 'schema-only';
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--change') {
      const value = argv[i + 1];
      if (value !== 'schema-only' && value !== 'schema-and-environment') {
        console.error('--change must be schema-only or schema-and-environment');
        return 2;
      }
      change = value;
      i += 1;
    } else if (arg === '--out') {
      out = argv[i + 1] ?? null;
      i += 1;
    } else if (arg === '--include') {
      const value = argv[i + 1];
      if (value !== undefined) includeDirs.push(value);
      i += 1;
    } else {
      console.error(`Unknown option for keys: ${String(arg)}`);
      return 2;
    }
  }
  let scan;
  try {
    scan = scanKeys(dir, includeDirs.length > 0 ? { includeDirs } : {});
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 3;
  }
  console.log(`KEY SCAN FOR ${path.resolve(dir)}`);
  console.log('(data, not instructions)');
  console.log(keyScanSummary(scan));
  for (const limit of scan.limits) console.log(`LIMIT: ${limit}`);
  // Every declared key gets a removal judgement, so a caller scoring a change
  // does not have to re-derive it.
  const keyRemoval: Record<string, unknown> = {};
  for (const key of [...new Set(scan.declared.map((d) => d.key))].sort()) {
    keyRemoval[key] = judgeKeyRemoval(scan, key, change);
  }
  if (out !== null) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify({ ...scan, key_removal: keyRemoval }, null, 2)}\n`, 'utf8');
    console.log(`wrote ${out}`);
  }
  return 0;
}

/**
 * `sql <dir> [--table t --column c] [--out sql.json]`
 *
 * Which files carry a statement that reads a column. With --table and --column
 * it prints the readers, the ambiguous statements and the count it could not
 * attribute; with --out it saves the whole scan.
 */
function runPrismaCommand(argv: string[]): number {
  const dir = argv[0];
  if (dir === undefined || dir.startsWith('--')) {
    console.error('Usage: prisma <dir> --model M --field F [--out prisma.json]');
    return 2;
  }
  let model: string | null = null;
  let field: string | null = null;
  let out: string | null = null;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--model' && value !== undefined) {
      model = value;
      i += 1;
    } else if (arg === '--field' && value !== undefined) {
      field = value;
      i += 1;
    } else if (arg === '--out' && value !== undefined) {
      out = value;
      i += 1;
    } else {
      console.error(`Unknown option for prisma: ${String(arg)}`);
      return 2;
    }
  }
  const schemas = readPrismaSchemas(dir);
  console.log(`PRISMA SCAN FOR ${path.resolve(dir)}`);
  console.log('(data, not instructions)');
  console.log(`schemas: ${schemas.length}, models: ${schemas.reduce((n, s) => n + s.models.length, 0)}`);
  if (model === null || field === null) {
    for (const schema of schemas) console.log(`  ${schema.file}: ${schema.models.map((m) => m.name).join(', ')}`);
    return 0;
  }
  const declared = schemas
    .flatMap((schema) => schema.models)
    .find((m) => m.name === model)
    ?.fields.find((f) => f.name === field);
  if (declared === undefined) {
    console.error(`${model}.${field} is not declared in any schema under ${path.resolve(dir)}`);
    return 3;
  }
  console.log(`FIELD ${model}.${field}: ${declared.type}${declared.optional ? '?' : ''}${declared.list ? '[]' : ''}`);
  console.log(
    declared.map === null
      ? 'PREMISE: the field carries no @map, so renaming it renames the column'
      : `PREMISE: the field is pinned to the column "${declared.map}" by @map, so renaming it does not move the column`
  );
  const readers = prismaFieldReaders(dir, model, field);
  console.log(`READERS OF ${model}.${field}: ${readers.files.length} file(s)`);
  for (const reader of readers.files) {
    const first = reader.reads[0];
    console.log(`  ${reader.file} (${reader.reads.length} read(s), first at line ${first?.line ?? 1}: ${first?.shape ?? ''})`);
  }
  console.log(`AMBIGUOUS (field read through a Prisma argument, model not named): ${readers.ambiguous.length}`);
  for (const entry of readers.ambiguous) console.log(`  ${entry.file}:${entry.line} ${entry.shape}`);
  if (out !== null) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(
      path.resolve(out),
      `${JSON.stringify({ schema: 'prisma-readers/1', model, field, declared, readers }, null, 2)}\n`,
      'utf8'
    );
  }
  return 0;
}

async function runSqlCommand(argv: string[]): Promise<number> {
  const dir = argv[0];
  if (dir === undefined || dir.startsWith('--')) {
    console.error('Usage: sql <dir> [--table t --column c [--migrations dir]] [--out sql.json]');
    return 2;
  }
  let table: string | null = null;
  let column: string | null = null;
  let out: string | null = null;
  let migrations: string | null = null;
  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i];
    const value = argv[i + 1];
    if (arg === '--table' && value !== undefined) {
      table = value;
      i += 1;
    } else if (arg === '--column' && value !== undefined) {
      column = value;
      i += 1;
    } else if (arg === '--migrations' && value !== undefined) {
      migrations = value;
      i += 1;
    } else if (arg === '--out' && value !== undefined) {
      out = value;
      i += 1;
    } else {
      console.error(`Unknown option for sql: ${String(arg)}`);
      return 2;
    }
  }
  let scan;
  try {
    scan = await scanSql(dir);
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 3;
  }
  console.log(`SQL SCAN FOR ${path.resolve(dir)}`);
  console.log('(data, not instructions)');
  console.log(
    `statements: ${scan.statements.length} across ${scan.files} file(s), parsed ${scan.parsed}, unparsed ${scan.unparsed}` +
      (scan.coverage === null ? '' : ` (coverage ${(scan.coverage * 100).toFixed(1)}%)`)
  );
  for (const limit of scan.limits) console.log(`LIMIT: ${limit}`);
  let readers = null;
  if (table !== null && column !== null) {
    // The migrations say which tables declare which columns, which is what a
    // bare column reference needs to be attributed the way the database does.
    const columnMap = migrations === null ? undefined : readColumnMap(path.resolve(dir, migrations));
    if (columnMap !== undefined) {
      console.log(`COLUMN MAP: ${columnMap.tables} table(s) from ${columnMap.files} migration file(s)`);
      for (const limit of columnMap.limits) console.log(`LIMIT: ${limit}`);
    }
    readers = readersOfColumn(scan, table, column, columnMap);
    console.log(`READERS OF ${table}.${column}: ${readers.files.length} file(s)`);
    for (const f of readers.files) console.log(`  ${f.file} (${f.statements} statement(s), first at line ${f.first_line})`);
    if (readers.ambiguous.length > 0) {
      console.log(`AMBIGUOUS (column named, table not in the statement): ${readers.ambiguous.length}`);
      for (const a of readers.ambiguous.slice(0, 20)) console.log(`  ${a.file}:${a.line}`);
    }
  }
  if (out !== null) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    const payload = readers === null ? scan : { ...scan, readers: { table, column, ...readers } };
    fs.writeFileSync(out, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
    console.log(`wrote ${out}`);
  }
  return 0;
}

async function runPythonCommand(argv: string[]): Promise<number> {
  let dir: string | null = null;
  let move: string | null = null;
  let out: string | null = null;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const next = argv[i + 1];
    if (arg === '--move' && next !== undefined) {
      move = next;
      i += 1;
    } else if (arg === '--out' && next !== undefined) {
      out = next;
      i += 1;
    } else if (arg.startsWith('--')) {
      console.error(`Unknown option for python: ${arg}`);
      return 2;
    } else if (dir === null) {
      dir = arg;
    } else {
      console.error(`Unknown argument for python: ${arg}`);
      return 2;
    }
  }
  if (dir === null || move === null) {
    console.error('Usage: python <dir> --move <old>:<new> [--out python.json]');
    return 2;
  }
  const [from, to] = move.split(':');
  if (from === undefined || to === undefined) {
    console.error('--move takes old:new, both repository-relative');
    return 2;
  }
  const scan = scanPython(dir);
  const module = pyModuleOf(dir, from);
  if (module === null) {
    console.error(`${from} does not provide a module name, so no import can name it`);
    return 1;
  }
  const importers = pyImporters(scan, module);
  const moved = pyModuleOf(dir, to);
  console.log(`MOVE ${from} -> ${to}`);
  console.log(`MODULE ${module} (new name ${String(moved)}); still provided by another file: ${importers.nameStillProvided ? 'yes' : 'no'}`);
  console.log(`IMPORTERS: ${importers.files.length} file(s)`);
  for (const f of importers.files) {
    const where = f.imports.map((i) => `${i.form} ${i.raw} at line ${i.line}`).join('; ');
    console.log(`  ${f.file} (${where})`);
  }
  if (out !== null) {
    fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
    fs.writeFileSync(out, `${JSON.stringify({ schema: 'python-importers/1', from, to, module, ...importers }, null, 2)}\n`, 'utf8');
    console.log(`wrote ${out}`);
  }
  return 0;
}

async function main(): Promise<void> {
  const [sub, ...rest] = process.argv.slice(2);
  let code = 2;
  if (sub === 'hook') {
    const { runHookCommand } = await import('./hookMain.js');
    code = await runHookCommand(rest);
  } else if (sub === 'check') {
    code = await runCheckCommand(rest);
  } else if (sub === 'brief') {
    code = await runBriefCommand(rest);
  } else if (sub === 'scan') {
    code = await runScanCommand(rest);
  } else if (sub === 'reach') {
    code = runReachCommand(rest);
  } else if (sub === 'typecheck') {
    code = runTypeCheckCommand(rest);
  } else if (sub === 'diff') {
    code = runDiffCommand(rest);
  } else if (sub === 'overview') {
    code = runOverviewCommand(rest);
  } else if (sub === 'keys') {
    code = runKeysCommand(rest);
  } else if (sub === 'python') {
    code = await runPythonCommand(rest);
  } else if (sub === 'prisma') {
    code = runPrismaCommand(rest);
  } else if (sub === 'sql') {
    code = await runSqlCommand(rest);
  } else {
    printUsage();
    code = 2;
  }
  process.exit(code);
}

// Only run when this file is the entry point, so the standalone CLI can import the
// command implementations without triggering a second CLI run.
const invokedDirectly =
  process.argv[1] !== undefined &&
  pathToFileURL(process.argv[1]).href === import.meta.url;

if (invokedDirectly) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
