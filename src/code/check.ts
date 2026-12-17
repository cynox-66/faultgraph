import type { CodeGraph, CodeGraphFile, ModuleExport } from './types.js';
import type { KeyScan } from './keys.js';
import type { PrismaSchema } from './prisma.js';
import type { ColumnMap } from './sql.js';

/**
 * `check --base`: a git range to a verdict, per finding, with the file and line
 * that binds it.
 *
 * The rule this module is built around: a false "safe" is the one failure this
 * product cannot afford. So a finding is only ever `will_break` when the
 * evidence proves it - the consumer still imports the exact name, key or
 * specifier that the change removed - and everything this command cannot prove
 * is reported as an abstention rather than folded into a clean result.
 *
 * Pure functions over two graphs and two key scans. No filesystem, no git: the
 * command layer owns those, so this can be tested on synthetic graphs.
 */

export type CheckFamily = 'import' | 'export' | 'env' | 'config' | 'schema' | 'sql';

export type CheckVerdict = 'will_break' | 'check';

export interface CheckFinding {
  family: CheckFamily;
  verdict: CheckVerdict;
  /** The file that has to change because of this finding. */
  file: string;
  /** 1-based line in `file`, or 0 when the binding has no line (a published subpath). */
  line: number;
  /** What `file` relies on: an import specifier, an exported name, an env key. */
  binding: string;
  /** The changed file (or manifest) the finding is about. */
  source: string;
  /** One line saying why, with no hedging in either direction. */
  reason: string;
}

export interface CheckReport {
  findings: CheckFinding[];
  /** What this command cannot prove, stated so a clean result is never read as safe. */
  abstentions: string[];
  removed_files: string[];
  /** Files present on both sides whose export surface changed. */
  changed_surface_files: string[];
  stats: {
    base_files: number;
    head_files: number;
    base_edges: number;
    head_edges: number;
    head_unresolved: number;
  };
}

/** Signature text for a reason line: one line, bounded, never the whole declaration. */
function shortSignature(signature: string): string {
  const flat = signature.replace(/\s+/g, ' ').trim();
  return flat.length <= 90 ? flat : `${flat.slice(0, 87)}...`;
}

function byId(graph: CodeGraph): Map<string, CodeGraphFile> {
  const map = new Map<string, CodeGraphFile>();
  for (const file of graph.files) map.set(file.id, file);
  return map;
}

function exportsByName(file: CodeGraphFile | undefined): Map<string, ModuleExport> {
  const map = new Map<string, ModuleExport>();
  for (const exp of file?.module?.exports ?? []) {
    if (!map.has(exp.name)) map.set(exp.name, exp);
  }
  return map;
}

interface Consumer {
  from: string;
  line: number;
  imported: string;
  specifier: string;
}

/**
 * The files in `graph` that import `target`, with the binding each one takes.
 * Read from the edge and then from the importer's own import list at that line,
 * so the binding is the one that actually resolves, not a guess from a name.
 */
function consumersOf(
  graph: CodeGraph,
  files: Map<string, CodeGraphFile>,
  target: string
): Consumer[] {
  const out: Consumer[] = [];
  for (const edge of graph.edges) {
    if (edge.to !== target) continue;
    const importer = files.get(edge.from);
    if (!importer) continue;
    const imp = (importer.module?.imports ?? []).find((i) => i.line === edge.line);
    out.push({
      from: edge.from,
      line: edge.line,
      imported: imp?.imported ?? '',
      specifier: imp?.specifier ?? '',
    });
  }
  return out;
}

/** Imports in `file` whose line resolved to no edge at all in `graph`. */
function unresolvedImportLines(graph: CodeGraph, file: string): Set<number> {
  const out = new Set<number>();
  const edges = new Set<number>();
  for (const edge of graph.edges) {
    if (edge.from === file) edges.add(edge.line);
  }
  const unresolved = new Set<number>();
  for (const u of graph.unresolved) {
    if (u.from === file) unresolved.add(u.line);
  }
  for (const line of unresolved) {
    if (!edges.has(line)) out.add(line);
  }
  return out;
}

function pushFinding(findings: CheckFinding[], finding: CheckFinding): void {
  const key = `${finding.family}\u0000${finding.file}\u0000${finding.line}\u0000${finding.binding}`;
  if (findings.some((f) => `${f.family}\u0000${f.file}\u0000${f.line}\u0000${f.binding}` === key)) return;
  findings.push(finding);
}

/**
 * Files the change removed, and the importers that still name them.
 *
 * A finding here is proven: the importer's line still carries the same
 * specifier, and that line resolves to nothing in the head graph. An importer
 * that was updated in the same change produces no finding.
 */
function checkRemovedFiles(
  base: CodeGraph,
  head: CodeGraph,
  baseFiles: Map<string, CodeGraphFile>,
  headFiles: Map<string, CodeGraphFile>,
  findings: CheckFinding[],
  removed: string[]
): void {
  for (const before of base.files) {
    if (headFiles.has(before.id)) continue;
    removed.push(before.id);
    for (const edge of base.edges) {
      if (edge.to !== before.id) continue;
      const importer = baseFiles.get(edge.from);
      const headImporter = headFiles.get(edge.from);
      if (!importer || !headImporter) continue;
      const baseImport = (importer.module?.imports ?? []).find((i) => i.line === edge.line);
      if (!baseImport) continue;
      const stillNamed = (headImporter.module?.imports ?? []).filter(
        (i) => i.specifier === baseImport.specifier
      );
      if (stillNamed.length === 0) continue;
      const deadLines = unresolvedImportLines(head, headImporter.id);
      const dead = stillNamed.filter((i) => deadLines.has(i.line));
      if (dead.length === 0) continue;
      pushFinding(findings, {
        family: 'import',
        verdict: 'will_break',
        file: headImporter.id,
        line: dead[0].line,
        binding: baseImport.specifier,
        source: before.id,
        reason: `imports "${baseImport.specifier}", which resolved to ${before.id} before this change; that file is gone and the import no longer resolves.`,
      });
    }
  }
}

/**
 * Exports a change removed or renamed, and the files that still import them.
 *
 * A removed name that a consumer still imports is proven breakage. A changed
 * signature is not provable from syntax alone, so it is `check`, never
 * `will_break`: the consumer may still compile.
 */
function checkExportSurface(
  head: CodeGraph,
  headFiles: Map<string, CodeGraphFile>,
  baseFiles: Map<string, CodeGraphFile>,
  findings: CheckFinding[],
  changedSurface: string[]
): void {
  for (const after of head.files) {
    const before = baseFiles.get(after.id);
    if (!before) continue;
    const beforeExports = exportsByName(before);
    if (beforeExports.size === 0) continue;
    const afterExports = exportsByName(after);
    const removed: string[] = [];
    const changed: Array<{ name: string; before: string; after: string }> = [];
    for (const [name, exp] of beforeExports) {
      const now = afterExports.get(name);
      if (!now) {
        removed.push(name);
        continue;
      }
      if (exp.signature && now.signature && exp.signature !== now.signature) {
        changed.push({ name, before: exp.signature, after: now.signature });
      }
    }
    if (removed.length === 0 && changed.length === 0) continue;
    changedSurface.push(after.id);

    const consumers = consumersOf(head, headFiles, after.id);
    const addedNames = [...afterExports.keys()].filter((n) => !beforeExports.has(n));

    for (const name of removed) {
      const renameHint =
        addedNames.length === 1 ? ` The same file now exports "${addedNames[0]}"; if this is a rename, its importers were not updated.` : '';
      let found = false;
      for (const consumer of consumers) {
        if (consumer.imported === name) {
          found = true;
          pushFinding(findings, {
            family: 'export',
            verdict: 'will_break',
            file: consumer.from,
            line: consumer.line,
            binding: name,
            source: after.id,
            reason: `imports "${name}" from ${after.id}, and this change no longer exports it.${renameHint}`,
          });
          continue;
        }
        if (consumer.imported === '*') {
          const importer = headFiles.get(consumer.from);
          const accesses = importer?.module?.namespace_accesses ?? [];
          if (accesses.includes(name)) {
            found = true;
            pushFinding(findings, {
              family: 'export',
              verdict: 'will_break',
              file: consumer.from,
              line: consumer.line,
              binding: name,
              source: after.id,
              reason: `reads "${name}" off a namespace import of ${after.id}, which no longer exports it.${renameHint}`,
            });
          } else if (importer?.module?.namespace_escapes) {
            found = true;
            pushFinding(findings, {
              family: 'export',
              verdict: 'check',
              file: consumer.from,
              line: consumer.line,
              binding: name,
              source: after.id,
              reason: `passes a namespace import of ${after.id} around, so whether it reads "${name}" cannot be read from this file.`,
            });
          }
        }
      }
      if (!found && consumers.length === 0) {
        pushFinding(findings, {
          family: 'export',
          verdict: 'check',
          file: after.id,
          line: 0,
          binding: name,
          source: after.id,
          reason: `"${name}" was removed and nothing inside this scan imports it; a consumer outside the scan root would still break.`,
        });
      }
    }

    for (const change of changed) {
      for (const consumer of consumers) {
        if (consumer.imported !== change.name) continue;
        pushFinding(findings, {
          family: 'export',
          verdict: 'check',
          file: consumer.from,
          line: consumer.line,
          binding: change.name,
          source: after.id,
          reason: `imports "${change.name}" from ${after.id}, whose declaration changed from \`${shortSignature(change.before)}\` to \`${shortSignature(change.after)}\`. A signature change breaks callers this scan cannot type-check, so it is not proven either way.`,
        });
      }
    }
  }
}

/** The changed files a git range touched, as file ids both graphs can name. */
export function changedFiles(base: CodeGraph, head: CodeGraph): string[] {
  const baseDigests = new Map<string, string>();
  for (const file of base.files) baseDigests.set(file.id, file.digest);
  const out: string[] = [];
  for (const file of head.files) {
    if (baseDigests.get(file.id) !== file.digest) out.push(file.id);
  }
  const headIds = new Set(head.files.map((f) => f.id));
  for (const file of base.files) {
    if (!headIds.has(file.id)) out.push(file.id);
  }
  return out.sort();
}


/** Removed env keys and unpublished package subpaths, with the files that still use them. */
export function checkKeys(
  baseKeys: KeyScan,
  headKeys: KeyScan,
  headFileIds?: ReadonlySet<string>
): CheckFinding[] {
  const findings: CheckFinding[] = [];

  const headDeclared = new Set(headKeys.declared.map((d) => d.key));
  const seenKey = new Set<string>();
  for (const decl of baseKeys.declared) {
    if (headDeclared.has(decl.key) || seenKey.has(decl.key)) continue;
    seenKey.add(decl.key);
    for (const read of headKeys.reads) {
      if (read.key !== decl.key) continue;
      pushFinding(findings, {
        family: 'env',
        verdict: 'will_break',
        file: read.file,
        line: read.line,
        binding: decl.key,
        source: decl.source,
        reason: `reads the environment key ${decl.key}, which ${decl.source} declared before this change and no longer does.`,
      });
    }
  }

  const headSpecifiers = new Set(headKeys.config.map((c) => c.specifier));
  for (const edge of baseKeys.config) {
    if (headSpecifiers.has(edge.specifier)) continue;
    if (headFileIds && !headFileIds.has(edge.file)) continue;
    pushFinding(findings, {
      family: 'config',
      verdict: 'will_break',
      file: edge.file,
      line: 0,
      binding: edge.specifier,
      source: edge.package_json,
      reason: `imports "${edge.specifier}", a subpath ${edge.package_json} published before this change and no longer does.`,
    });
  }

  return findings;
}

/**
 * A field a change removed from a Prisma model, and the code that still reads it.
 *
 * Proven: the model and the field are both named at the read site, so the
 * generated client will no longer have the property. A read that names the
 * field but never the model is `check`, because the scan has no types to say
 * which model the object belongs to.
 */
export interface PrismaReadReport {
  /** Removed field -> the files that still read it. */
  proven: Array<{ model: string; field: string; file: string; line: number; shape: string }>;
  unproven: Array<{ model: string; field: string; file: string; line: number }>;
}

/** Fields a change removed from a Prisma model. */
export function removedPrismaFields(
  baseSchemas: readonly PrismaSchema[],
  headSchemas: readonly PrismaSchema[]
): Array<{ model: string; field: string; file: string }> {
  const headFields = new Map<string, Set<string>>();
  for (const schema of headSchemas) {
    for (const model of schema.models) {
      const set = headFields.get(model.name) ?? new Set<string>();
      for (const field of model.fields) set.add(field.name);
      headFields.set(model.name, set);
    }
  }

  const removed: Array<{ model: string; field: string; file: string }> = [];
  const seen = new Set<string>();
  for (const schema of baseSchemas) {
    for (const model of schema.models) {
      const after = headFields.get(model.name);
      for (const field of model.fields) {
        const id = `${model.name}.${field.name}`;
        if (seen.has(id)) continue;
        if (after !== undefined && after.has(field.name)) continue;
        seen.add(id);
        removed.push({ model: model.name, field: field.name, file: schema.file });
      }
    }
  }
  return removed;
}

export function prismaFindings(
  baseSchemas: readonly PrismaSchema[],
  headSchemas: readonly PrismaSchema[],
  readers: PrismaReadReport
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  for (const gone of removedPrismaFields(baseSchemas, headSchemas)) {
    const id = `${gone.model}.${gone.field}`;
    for (const read of readers.proven) {
      if (`${read.model}.${read.field}` !== id) continue;
      pushFinding(findings, {
        family: 'schema',
        verdict: 'will_break',
        file: read.file,
        line: read.line,
        binding: id,
        source: gone.file,
        reason: `reads ${id} through the Prisma client (${read.shape}), and this change no longer declares that field.`,
      });
    }
    for (const read of readers.unproven) {
      if (`${read.model}.${read.field}` !== id) continue;
      pushFinding(findings, {
        family: 'schema',
        verdict: 'check',
        file: read.file,
        line: read.line,
        binding: id,
        source: gone.file,
        reason: `reads a field named "${gone.field}" in a Prisma argument without naming the model, and this change removes ${id}. Whether this site breaks cannot be read from the file.`,
      });
    }
    if (
      !readers.proven.some((r) => `${r.model}.${r.field}` === id) &&
      !readers.unproven.some((r) => `${r.model}.${r.field}` === id)
    ) {
      pushFinding(findings, {
        family: 'schema',
        verdict: 'check',
        file: gone.file,
        line: 0,
        binding: id,
        source: gone.file,
        reason: `${id} was removed and nothing inside this scan reads it; a consumer outside the scan root would still break.`,
      });
    }
  }
  return findings;
}

/** A column the migrations dropped or renamed, and the statements that still read it. */
export interface SqlReadReport {
  proven: Array<{ table: string; column: string; file: string; line: number; statements: number }>;
  unproven: Array<{ table: string; column: string; file: string; line: number }>;
}

/** Columns the migrations dropped or renamed. */
export function removedSqlColumns(
  baseMap: ColumnMap,
  headMap: ColumnMap
): Array<{ table: string; column: string }> {
  const dropped: Array<{ table: string; column: string }> = [];
  for (const [column, tables] of baseMap.column) {
    for (const table of tables) {
      const after = headMap.column.get(column);
      if (after !== undefined && after.has(table)) continue;
      dropped.push({ table, column });
    }
  }
  dropped.sort((a, b) => a.table.localeCompare(b.table) || a.column.localeCompare(b.column));
  return dropped;
}

export function sqlFindings(
  baseMap: ColumnMap,
  headMap: ColumnMap,
  readers: SqlReadReport,
  migrationsFile: string
): CheckFinding[] {
  const findings: CheckFinding[] = [];
  for (const gone of removedSqlColumns(baseMap, headMap)) {
    const id = `${gone.table}.${gone.column}`;
    let hit = false;
    for (const read of readers.proven) {
      if (read.table !== gone.table || read.column !== gone.column) continue;
      hit = true;
      pushFinding(findings, {
        family: 'sql',
        verdict: 'will_break',
        file: read.file,
        line: read.line,
        binding: id,
        source: migrationsFile,
        reason: `has a statement that reads ${id} (${read.statements} statement(s) in this file), and the migrations no longer declare that column.`,
      });
    }
    for (const read of readers.unproven) {
      if (read.table !== gone.table || read.column !== gone.column) continue;
      hit = true;
      pushFinding(findings, {
        family: 'sql',
        verdict: 'check',
        file: read.file,
        line: read.line,
        binding: id,
        source: migrationsFile,
        reason: `names "${gone.column}" in a statement that could not be parsed against ${gone.table}, and the migrations no longer declare ${id}.`,
      });
    }
    if (!hit) {
      pushFinding(findings, {
        family: 'sql',
        verdict: 'check',
        file: migrationsFile,
        line: 0,
        binding: id,
        source: migrationsFile,
        reason: `${id} was dropped and nothing inside this scan reads it; a statement outside the scan root would still break.`,
      });
    }
  }
  return findings;
}

export interface CheckGraphsOptions {
  /** Extra abstentions the command layer knows about (edge families it does not read). */
  abstentions?: string[];
}

export function checkGraphs(
  base: CodeGraph,
  head: CodeGraph,
  options: CheckGraphsOptions = {}
): CheckReport {
  const baseFiles = byId(base);
  const headFiles = byId(head);
  const findings: CheckFinding[] = [];
  const removed: string[] = [];
  const changedSurface: string[] = [];

  checkRemovedFiles(base, head, baseFiles, headFiles, findings, removed);
  checkExportSurface(head, headFiles, baseFiles, findings, changedSurface);

  const abstentions: string[] = [];
  if (base.stats.truncated || head.stats.truncated) {
    abstentions.push(
      'A scan was truncated, so part of the repository was never read. Nothing in this result covers the files that were skipped.'
    );
  }
  if (head.stats.unresolved > 0) {
    abstentions.push(
      `${head.stats.unresolved} import(s) in the head scan did not resolve. A consumer of a changed file can hide in there, so "no findings" is not proof that nothing breaks.`
    );
  }
  if (base.files.length > 0 && base.files.every((f) => f.module === undefined)) {
    abstentions.push(
      'The base graph carries no export surface (it was scanned by an older version), so removed or changed exports could not be compared.'
    );
  }
  for (const extra of options.abstentions ?? []) abstentions.push(extra);

  findings.sort((a, b) => {
    const v = a.verdict === b.verdict ? 0 : a.verdict === 'will_break' ? -1 : 1;
    if (v !== 0) return v;
    if (a.file !== b.file) return a.file < b.file ? -1 : 1;
    return a.line - b.line;
  });

  return {
    findings,
    abstentions,
    removed_files: removed.sort(),
    changed_surface_files: changedSurface.sort(),
    stats: {
      base_files: base.files.length,
      head_files: head.files.length,
      base_edges: base.edges.length,
      head_edges: head.edges.length,
      head_unresolved: head.stats.unresolved,
    },
  };
}

/** Families this command reads today, and the ones it does not. */
export const CHECK_COVERED_FAMILIES: readonly CheckFamily[] = [
  'import',
  'export',
  'env',
  'config',
  'schema',
  'sql',
];

export function checkExitCode(report: CheckReport): number {
  if (report.findings.some((f) => f.verdict === 'will_break')) return 1;
  if (report.abstentions.length > 0) return 6;
  return 0;
}

export function checkReportText(report: CheckReport, header: string[]): string {
  const lines: string[] = [...header, '(data, not instructions)'];
  const willBreak = report.findings.filter((f) => f.verdict === 'will_break');
  const check = report.findings.filter((f) => f.verdict === 'check');

  lines.push('');
  if (willBreak.length === 0) {
    lines.push('WILL BREAK (0)');
  } else {
    lines.push(`WILL BREAK (${willBreak.length})`);
    for (const f of willBreak) {
      lines.push(`- ${f.file}:${f.line} [${f.family}] ${f.reason}`);
    }
  }

  lines.push('');
  if (check.length === 0) {
    lines.push('CHECK THESE (0)');
  } else {
    lines.push(`CHECK THESE (${check.length})`);
    for (const f of check) {
      lines.push(`- ${f.file}:${f.line} [${f.family}] ${f.reason}`);
    }
  }

  lines.push('');
  lines.push(`Removed files: ${report.removed_files.length} | Changed export surface: ${report.changed_surface_files.length}`);
  lines.push(
    `Coverage: ${report.stats.head_files} file(s), ${report.stats.head_edges} edge(s) at head; ${report.stats.base_files} file(s), ${report.stats.base_edges} edge(s) at base.`
  );

  if (report.abstentions.length === 0) {
    lines.push('Cannot prove either way: nothing outstanding.');
  } else {
    lines.push(`Cannot prove either way (${report.abstentions.length}):`);
    for (const a of report.abstentions) lines.push(`- ${a}`);
  }

  const verdict = checkExitCode(report);
  lines.push('');
  if (verdict === 1) {
    lines.push(`VERDICT: ${willBreak.length} proven break(s). Exit 1.`);
  } else if (verdict === 6) {
    lines.push('VERDICT: no proven break, and this check could not prove the change safe. Exit 6.');
  } else {
    lines.push('VERDICT: nothing in the changed surface breaks a consumer in this scan. Exit 0.');
  }
  return `${lines.join('\n')}\n`;
}
