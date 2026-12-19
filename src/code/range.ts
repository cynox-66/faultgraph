import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nodeFs } from './fs.js';
import { scanCodebase } from './scan.js';
import { scanKeys } from './keys.js';
import { readColumnMap, readersOfColumn, scanSql } from './sql.js';
import { prismaFieldReaders, readPrismaSchemas } from './prisma.js';
import type { PrismaReadReport, SqlReadReport } from './check.js';
import {
  changedFiles,
  checkGraphs,
  checkKeys,
  prismaFindings,
  removedPrismaFields,
  removedSqlColumns,
  sqlFindings,
} from './check.js';
import type { CheckReport } from './check.js';
import type { CodeGraph } from './types.js';
import {
  buildBrief,
  surfaceVerdict,
  testFilesOf,
  verifyCommand,
  type Brief,
  type BriefChange,
  type BriefSite,
} from './brief.js';

/**
 * A git range to a check report, with both trees still on disk.
 *
 * This exists so `check` and `brief` answer from one pipeline instead of two. They
 * read the same two scans, the same key scan, the same Prisma and SQL comparison and
 * the same findings; they differ only in what they print and in what they exit with.
 * Duplicating the pipeline would let the two surfaces drift apart, and the brief is
 * supposed to be the same answer, said shorter.
 *
 * The base tree is read from a temporary worktree, so the user's checkout is never
 * touched, and the head tree is the working tree as it stands. The caller gets a
 * `dispose` that removes the worktree: `brief` reads file text and package.json out
 * of both trees after the analysis is done, so the worktree cannot be cleaned up
 * before the caller has finished with it.
 */

export const MAX_FIELD_READER_LOOKUPS = 40;
export const MAX_COLUMN_READER_LOOKUPS = 40;

/** Where a repository keeps its migrations, checked in a fixed order. */
const MIGRATION_CANDIDATES = [
  'prisma/migrations',
  'packages/prisma/migrations',
  'migrations',
  'db/migrations',
  'src/migrations',
];

export function findMigrationsDir(root: string, explicit: string | null = null): string | null {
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

export function git(args: string[], cwd: string): { ok: boolean; out: string; err: string } {
  const res = spawnSync('git', args, { cwd, encoding: 'utf8' });
  return {
    ok: res.status === 0,
    out: (res.stdout ?? '').trim(),
    err: (res.stderr ?? '').trim(),
  };
}

export interface RangeAnalysis {
  /** The directory the caller named, resolved. */
  target: string;
  repoRoot: string;
  /** The scanned directory, relative to the repository root ('' for the root itself). */
  rel: string;
  baseRef: string;
  baseSha: string;
  headSha: string;
  dirty: boolean;
  /** The base tree's scanned directory, inside the temporary worktree. */
  baseDir: string;
  /** The head tree's scanned directory: the working tree. */
  headDir: string;
  baseGraph: CodeGraph;
  headGraph: CodeGraph;
  changed: string[];
  report: CheckReport;
}

export type RangeResult =
  | { ok: true; analysis: RangeAnalysis; dispose: () => void }
  | { ok: false; code: number; message: string };

export interface RangeOptions {
  dir: string;
  baseRef: string;
  migrationsRel?: string | null;
  /** Leave the temporary worktree in place, for debugging. */
  keepWorktree?: boolean;
}

/**
 * Scan both sides of a git range and compare them.
 *
 * Failure codes are the CLI's, unchanged from when this lived in the check command:
 * 2 usage, 3 not a git repository, an unknown ref, or a directory that does not exist
 * at the base ref. A caller that wants its own exit code for those can print the
 * message and choose.
 */
export async function analyseRange(options: RangeOptions): Promise<RangeResult> {
  const target = path.resolve(options.dir);
  if (!fs.existsSync(target) || !fs.statSync(target).isDirectory()) {
    return { ok: false, code: 3, message: `Not a directory: ${target}` };
  }

  const top = git(['rev-parse', '--show-toplevel'], target);
  if (!top.ok) {
    return {
      ok: false,
      code: 3,
      message: `check needs a git repository: ${top.err || 'git rev-parse failed'}`,
    };
  }
  const repoRoot = top.out;
  const rel = path.relative(repoRoot, target).split(path.sep).join('/');
  if (rel.startsWith('..')) {
    return { ok: false, code: 3, message: 'The scanned directory is outside its own git repository.' };
  }

  const baseSha = git(['rev-parse', '--verify', `${options.baseRef}^{commit}`], repoRoot);
  if (!baseSha.ok) {
    return {
      ok: false,
      code: 3,
      message: `Unknown base ref "${options.baseRef}": ${baseSha.err || 'git rev-parse failed'}`,
    };
  }
  const headSha = git(['rev-parse', '--verify', 'HEAD^{commit}'], repoRoot);
  const dirty = git(['status', '--porcelain'], repoRoot);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'faultgraph-check-'));
  const worktree = path.join(tmpRoot, 'base');
  const added = git(['worktree', 'add', '--detach', '--quiet', worktree, baseSha.out], repoRoot);
  if (!added.ok) {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
    return {
      ok: false,
      code: 3,
      message: `Could not create a worktree at ${baseSha.out.slice(0, 12)}: ${added.err}`,
    };
  }

  const dispose = (): void => {
    if (options.keepWorktree === true) {
      console.error(`worktree kept at ${worktree}`);
      return;
    }
    git(['worktree', 'remove', '--force', worktree], repoRoot);
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  };

  const baseDir = rel ? path.join(worktree, rel) : worktree;
  if (!fs.existsSync(baseDir)) {
    dispose();
    return {
      ok: false,
      code: 3,
      message: `The scanned directory ${rel} does not exist at the base ref.`,
    };
  }

  try {
    const rootLabel = path.basename(target);
    const baseScan = await scanCodebase(nodeFs(baseDir), { rootLabel });
    const headScan = await scanCodebase(nodeFs(target), { rootLabel });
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
    const migrations = findMigrationsDir(baseDir, options.migrationsRel ?? null);
    const headMigrations = findMigrationsDir(target, options.migrationsRel ?? null);
    const touchesSql =
      options.migrationsRel !== undefined && options.migrationsRel !== null
        ? true
        : changed.some((f) => f.endsWith('.sql') || /(^|\/)migrations\//.test(f));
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
        ...sqlFindings(
          baseMap,
          headMap,
          sqlReads,
          options.migrationsRel ?? path.relative(target, headMigrations)
        )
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

    return {
      ok: true,
      analysis: {
        target,
        repoRoot,
        rel,
        baseRef: options.baseRef,
        baseSha: baseSha.out,
        headSha: headSha.ok ? headSha.out : '',
        dirty: dirty.ok && dirty.out.length > 0,
        baseDir,
        headDir: target,
        baseGraph: baseScan.graph,
        headGraph: headScan.graph,
        changed,
        report,
      },
      dispose,
    };
  } catch (err) {
    dispose();
    throw err;
  }
}

function readTextOrNull(filePath: string): string | null {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return null;
  }
}

function readPackageJson(dir: string): unknown {
  const text = readTextOrNull(path.join(dir, 'package.json'));
  if (text === null) return null;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return null;
  }
}

/**
 * The advisory brief for a range, built from the same analysis `check` prints.
 *
 * Three decisions worth naming. The label comes from the edit, not from the site,
 * because that is what was measured: the rules decide whether an edit changed the
 * module's public surface, and every site that still depends on that module carries
 * the edit's label. The test selection is built from every site rather than from the
 * findings the brief prints, because the five-finding cap costs recall and the verify
 * line is where that recall belongs. And a finding whose family the label rules say
 * nothing about (an env key, a config subpath, a Prisma field, a SQL column) is MAYBE
 * with the reason stated in the limits, rather than promoted to BREAKS on a rule that
 * was never measured for it.
 */
export function buildRangeBrief(
  analysis: RangeAnalysis,
  options: { full?: boolean } = {}
): Brief {
  const baseFiles = new Map(analysis.baseGraph.files.map((file) => [file.id, file]));
  const headFiles = new Map(analysis.headGraph.files.map((file) => [file.id, file]));

  const sourcesWithFindings = new Set(analysis.report.findings.map((finding) => finding.source));

  const changes: BriefChange[] = [];
  for (const id of analysis.changed) {
    let verdict = surfaceVerdict({
      before: baseFiles.get(id)?.module,
      after: headFiles.get(id)?.module,
      beforeText: readTextOrNull(path.join(analysis.baseDir, id)),
      afterText: readTextOrNull(path.join(analysis.headDir, id)),
    });
    // A file with no module surface on either side (a migration, a manifest, a doc)
    // is not something the labels can speak about. It earns a line only when a finding
    // actually names it; otherwise a README edit would make the brief talk.
    if (
      verdict.detail === 'module surface not comparable in this scan' &&
      !sourcesWithFindings.has(id)
    ) {
      verdict = { label: 'silence', detail: 'no module surface and nothing depends on it' };
    }
    changes.push({ file: id, label: verdict.label, detail: verdict.detail });
  }

  const labelByFile = new Map(changes.map((change) => [change.file, change.label]));
  const sites: BriefSite[] = [];
  for (const finding of analysis.report.findings) {
    const label = labelByFile.get(finding.source);
    if (label === 'silence') continue;
    sites.push({
      file: finding.file,
      line: finding.line,
      binding: finding.binding,
      source: finding.source,
      family: finding.family,
      label: label ?? 'MAYBE',
    });
  }

  const testFiles = testFilesOf(sites);
  const pkg = readPackageJson(analysis.headDir) ?? readPackageJson(analysis.repoRoot);

  const limits: string[] = [];
  if (sites.some((site) => site.family !== 'import' && site.family !== 'export')) {
    limits.push(
      'labels are measured on export-surface changes; env, config, Prisma and SQL findings are MAYBE'
    );
  }
  if (changes.some((change) => change.detail === 'module surface not comparable in this scan')) {
    limits.push('a changed file had no module surface in one of the scans, so its label is MAYBE');
  }
  if (analysis.headGraph.stats.truncated) {
    limits.push('the head scan was truncated, so nothing here covers the files it skipped');
  }
  const verify = verifyCommand(pkg, testFiles);
  if (verify === null) {
    limits.push('no test command was found in package.json, so there is no verify line');
  }

  return buildBrief({
    changes,
    sites,
    testFiles,
    verify,
    coverage: {
      files: analysis.headGraph.stats.files,
      edges: analysis.headGraph.stats.edges,
      unresolved: analysis.headGraph.stats.unresolved,
    },
    limits: limits.slice(0, 3),
    ...(options.full === true ? { full: true } : {}),
  });
}
