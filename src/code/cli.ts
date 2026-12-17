import { spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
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
import type { PrismaReadReport, SqlReadReport } from './check.js';
import {
  changedFiles,
  checkExitCode,
  prismaFindings,
  removedPrismaFields,
  removedSqlColumns,
  sqlFindings,
  checkGraphs,
  checkKeys,
  checkReportText,
} from './check.js';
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


const MAX_FIELD_READER_LOOKUPS = 40;
const MAX_COLUMN_READER_LOOKUPS = 40;

/** Where a repository keeps its migrations, checked in a fixed order. */
const MIGRATION_CANDIDATES = [
  'prisma/migrations',
  'packages/prisma/migrations',
  'migrations',
  'db/migrations',
  'src/migrations',
];

function findMigrationsDir(root: string, explicit: string | null = null): string | null {
  if (explicit !== null) {
    const abs = path.resolve(root, explicit);
    return fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? abs : null;
  }
  for (const candidate of MIGRATION_CANDIDATES) {
    const abs = path.join(root, candidate);
    if (fs.existsSync(abs) && fs.statSync(abs).isDirectory()) return abs;
  }
  return null;
}

function git(args: string[], cwd: string): { ok: boolean; out: string; err: string } {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return {
    ok: res.status === 0,
    out: (res.stdout ?? '').trim(),
    err: (res.stderr ?? '').trim(),
  };
}

/**
 * `check <dir> --base <ref> [--json] [--keep-worktree]`
 *
 * A git range to verdicts. The base tree is read from a temporary worktree, so
 * the user's checkout is never touched, and the head tree is the working tree as
 * it stands. Every edge this reports comes from the scan, diff and reach
 * machinery that already exists; nothing here re-resolves a module.
 *
 * Exit codes: 0 nothing proven to break, 1 a proven break, 6 could not prove
 * either way, 2 usage, 3 not a git repository or unknown ref.
 */
export async function runCheckCommand(argv: string[]): Promise<number> {
  let dir = '.';
  let baseRef: string | null = null;
  let json = false;
  let keepWorktree = false;
  let migrationsRel: string | null = null;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--base') {
      const value = argv[i + 1];
      if (value === undefined) {
        console.error('--base needs a git ref');
        return 2;
      }
      baseRef = value;
      i += 1;
    } else if (arg === '--json') {
      json = true;
    } else if (arg === '--keep-worktree') {
      keepWorktree = true;
    } else if (arg === '--migrations') {
      const value = argv[i + 1];
      if (value === undefined) {
        console.error('--migrations needs a path, relative to the scanned directory');
        return 2;
      }
      migrationsRel = value;
      i += 1;
    } else if (arg.startsWith('--')) {
      console.error(`Unknown flag "${arg}"`);
      return 2;
    } else {
      dir = arg;
    }
  }

  if (baseRef === null) {
    printUsage();
    return 2;
  }

  const target = path.resolve(dir);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    console.error(`Not a directory: ${target}`);
    return 3;
  }

  const top = git(['rev-parse', '--show-toplevel'], target);
  if (!top.ok) {
    console.error(`check needs a git repository: ${top.err || 'git rev-parse failed'}`);
    return 3;
  }
  const repoRoot = top.out;
  const rel = path.relative(repoRoot, target);
  if (rel.startsWith('..')) {
    console.error('The scanned directory is outside its own git repository.');
    return 3;
  }

  const baseSha = git(['rev-parse', '--verify', `${baseRef}^{commit}`], repoRoot);
  if (!baseSha.ok) {
    console.error(`Unknown base ref "${baseRef}": ${baseSha.err || 'git rev-parse failed'}`);
    return 3;
  }
  const headSha = git(['rev-parse', '--verify', 'HEAD^{commit}'], repoRoot);
  const dirty = git(['status', '--porcelain'], repoRoot);
  const headLabel = headSha.ok ? headSha.out.slice(0, 12) : 'HEAD';
  const headNote = dirty.ok && dirty.out.length > 0 ? ' (working tree has uncommitted changes)' : '';

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faultgraph-check-'));
  const worktree = path.join(tmpRoot, 'base');
  const added = git(['worktree', 'add', '--detach', '--quiet', worktree, baseSha.out], repoRoot);
  if (!added.ok) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    console.error(`Could not create a worktree at ${baseSha.out.slice(0, 12)}: ${added.err}`);
    return 3;
  }

  try {
    const baseDir = rel ? path.join(worktree, rel) : worktree;
    if (!fs.existsSync(baseDir)) {
      console.error(`The scanned directory ${rel} does not exist at the base ref.`);
      return 3;
    }
    const baseScan = await scanCodebase(nodeFs(baseDir), { rootLabel: path.basename(target) });
    const headScan = await scanCodebase(nodeFs(target), { rootLabel: path.basename(target) });
    const baseKeys = scanKeys(baseDir);
    const headKeys = scanKeys(target);

    const headIds = new Set(headScan.graph.files.map((f) => f.id));
    const changed = changedFiles(baseScan.graph, headScan.graph);
    const report = checkGraphs(baseScan.graph, headScan.graph);
    if (changed.length === 0) {
      report.abstentions.push('The base and head scans are identical; there is nothing to check.');
    }
    const extraFindings = checkKeys(baseKeys, headKeys, headIds);

    // Prisma: a field the change removed, and the code that still reads it.
    const baseSchemas = readPrismaSchemas(baseDir);
    const headSchemas = readPrismaSchemas(target);
    const removedFields = removedPrismaFields(baseSchemas, headSchemas);
    if (removedFields.length > MAX_FIELD_READER_LOOKUPS) {
      report.abstentions.push(
        `This change removes ${removedFields.length} Prisma fields; only the first ${MAX_FIELD_READER_LOOKUPS} were traced to their readers.`
      );
    }
    const prismaReads: PrismaReadReport = { proven: [], unproven: [] };
    for (const gone of removedFields.slice(0, MAX_FIELD_READER_LOOKUPS)) {
      const readers = prismaFieldReaders(target, gone.model, gone.field);
      for (const entry of readers.files) {
        for (const read of entry.reads) {
          prismaReads.proven.push({
            model: gone.model,
            field: gone.field,
            file: entry.file,
            line: read.line,
            shape: read.shape,
          });
        }
      }
      for (const entry of readers.ambiguous) {
        prismaReads.unproven.push({
          model: gone.model,
          field: gone.field,
          file: entry.file,
          line: entry.line,
        });
      }
    }
    extraFindings.push(...prismaFindings(baseSchemas, headSchemas, prismaReads));

    // SQL: a column the migrations dropped, and the statements that still read it.
    const migrations = findMigrationsDir(baseDir, migrationsRel);
    const headMigrations = findMigrationsDir(target, migrationsRel);
    const touchesSql =
      migrationsRel !== null ||
      changed.some((f) => f.endsWith('.sql') || /(^|\/)migrations\//.test(f));
    if (migrations === null || headMigrations === null) {
      // Only a change that touches SQL can be unproven by a missing migrations
      // directory. Saying it on every run would make exit 0 unreachable.
      if (touchesSql) {
        report.abstentions.push(
          'No migrations directory was found, so SQL columns could not be compared. Pass --migrations to point at one.'
        );
      }
    } else {
      const baseMap = readColumnMap(migrations);
      const headMap = readColumnMap(headMigrations);
      const baseSql = await scanSql(baseDir);
      const headSql = await scanSql(target);
      const sqlReads: SqlReadReport = { proven: [], unproven: [] };
      for (const gone of removedSqlColumns(baseMap, headMap).slice(0, MAX_COLUMN_READER_LOOKUPS)) {
        const readers = readersOfColumn(headSql, gone.table, gone.column, headMap);
        for (const entry of readers.files) {
          sqlReads.proven.push({
            table: gone.table,
            column: gone.column,
            file: entry.file,
            line: entry.first_line,
            statements: entry.statements,
          });
        }
        for (const entry of readers.ambiguous) {
          sqlReads.unproven.push({
            table: gone.table,
            column: gone.column,
            file: entry.file,
            line: entry.line,
          });
        }
      }
      extraFindings.push(
        ...sqlFindings(baseMap, headMap, sqlReads, migrationsRel ?? path.relative(target, headMigrations))
      );
      if (headSql.unparsed > 0) {
        report.abstentions.push(
          `${headSql.unparsed} SQL statement(s) could not be parsed at head, so a statement reading a dropped column can hide there.`
        );
      }
    }

    if (extraFindings.length > 0) {
      report.findings = [...report.findings, ...extraFindings];
      report.findings.sort((a, b) => {
        const v = a.verdict === b.verdict ? 0 : a.verdict === 'will_break' ? -1 : 1;
        if (v !== 0) return v;
        return a.file === b.file ? a.line - b.line : a.file < b.file ? -1 : 1;
      });
    }

    const header = [
      `CHECK ${rel || '.'} against ${baseRef} (${baseSha.out.slice(0, 12)}) .. ${headLabel}${headNote}`,
    ];

    if (json) {
      process.stdout.write(
        `${JSON.stringify(
          {
            base: baseSha.out,
            head: headSha.out,
            dirty: dirty.out.length > 0,
            exit_code: checkExitCode(report),
            ...report,
          },
          null,
          2
        )}\n`
      );
    } else {
      process.stdout.write(checkReportText(report, header));
    }
    return checkExitCode(report);
  } finally {
    if (!keepWorktree) {
      git(['worktree', 'remove', '--force', worktree], repoRoot);
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    } else {
      console.error(`worktree kept at ${worktree}`);
    }
  }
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
