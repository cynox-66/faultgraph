import ts from 'typescript';
import fs from 'node:fs';
import path from 'node:path';
import { importedBy } from './analyze.js';
import type { CodeGraph } from './types.js';

export interface TypeCheckDiagnostic {
  file: string;
  line: number;
  column: number;
  code: number;
  message: string;
}

export interface TypeCheckResult {
  /** Files whose diagnostics are reported (the cone plus the changed files). */
  checked_files: string[];
  diagnostics: TypeCheckDiagnostic[];
  /** Size of the reverse cone before the cap. */
  cone_size: number;
  truncated: boolean;
  truncation_reason: string | null;
}

export interface TypeCheckOptions {
  /** Maximum cone files to root the program at. Defaults to 2000. */
  maxFiles?: number;
  /** Traversal depth used to build the reverse cone. Defaults to 6. */
  depth?: number;
}

function toPosix(p: string): string {
  return p.split(path.sep).join('/');
}

/**
 * The reverse-dependency cone of the changed files: everything that imports them, transitively.
 * This is the only slice of the repo the checker is pointed at.
 */
export function reverseCone(
  graph: CodeGraph,
  changed: readonly string[],
  opts: TypeCheckOptions = {}
): { files: string[]; coneSize: number; truncated: boolean; truncationReason: string | null } {
  const maxFiles = Math.max(1, opts.maxFiles ?? 2000);
  const depth = Math.max(1, opts.depth ?? 6);
  const seen = new Set<string>();
  for (const file of changed) {
    seen.add(file);
    for (const item of importedBy(graph, file, { depth, includeTypeOnly: true, includeDynamic: true }).items) {
      seen.add(item.id);
    }
  }
  const all = [...seen].sort();
  if (all.length <= maxFiles) {
    return { files: all, coneSize: all.length, truncated: false, truncationReason: null };
  }
  const kept = all.slice(0, maxFiles);
  return {
    files: kept,
    coneSize: all.length,
    truncated: true,
    truncationReason: `cone of ${all.length} files exceeds the ${maxFiles}-file cap`,
  };
}

function loadCompilerOptions(rootDir: string): ts.CompilerOptions {
  const configPath = ts.findConfigFile(rootDir, ts.sys.fileExists, 'tsconfig.json');
  if (!configPath) {
    return { noEmit: true, skipLibCheck: true, allowJs: false, target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext };
  }
  const read = ts.readConfigFile(configPath, ts.sys.readFile);
  if (read.error) {
    return { noEmit: true, skipLibCheck: true };
  }
  const parsed = ts.parseJsonConfigFileContent(read.config, ts.sys, rootDir);
  return { ...parsed.options, noEmit: true, skipLibCheck: true };
}

/**
 * Type-checks the reverse-dependency cone only. The program is rooted at the cone files, so the
 * checker never sees the whole repository; diagnostics outside the cone are dropped, because a
 * pre-existing error somewhere else is not this change's business.
 */
export function typeCheckCone(
  rootDir: string,
  graph: CodeGraph,
  changed: readonly string[],
  opts: TypeCheckOptions = {}
): TypeCheckResult {
  const cone = reverseCone(graph, changed, opts);
  const options = loadCompilerOptions(rootDir);
  const absolute = cone.files
    .map((id) => path.resolve(rootDir, id))
    .filter((abs) => fs.existsSync(abs));

  const program = ts.createProgram({ rootNames: absolute, options });
  const coneSet = new Set(cone.files);
  const diagnostics: TypeCheckDiagnostic[] = [];

  for (const diagnostic of ts.getPreEmitDiagnostics(program)) {
    if (!diagnostic.file) continue;
    const rel = toPosix(path.relative(rootDir, diagnostic.file.fileName));
    if (!coneSet.has(rel)) continue;
    const pos = diagnostic.file.getLineAndCharacterOfPosition(diagnostic.start ?? 0);
    diagnostics.push({
      file: rel,
      line: pos.line + 1,
      column: pos.character + 1,
      code: diagnostic.code,
      message: ts.flattenDiagnosticMessageText(diagnostic.messageText, ' '),
    });
  }

  diagnostics.sort((a, b) =>
    a.file !== b.file ? (a.file < b.file ? -1 : 1) : a.line !== b.line ? a.line - b.line : a.column - b.column
  );

  return {
    checked_files: cone.files,
    diagnostics,
    cone_size: cone.coneSize,
    truncated: cone.truncated,
    truncation_reason: cone.truncationReason,
  };
}

/** Plain-text form shared by the CLI and any future caller. */
export function typeCheckText(result: TypeCheckResult, changed: readonly string[]): string {
  const lines: string[] = [];
  lines.push(`TYPE CHECK (reverse cone of ${changed.join(', ')})`);
  lines.push(
    `- cone: ${result.cone_size} file(s)${result.truncated ? ` [TRUNCATED: ${result.truncation_reason}]` : ''}`
  );
  if (result.diagnostics.length === 0) {
    lines.push('- no type errors in the cone');
  } else {
    for (const d of result.diagnostics.slice(0, 50)) {
      lines.push(`- ${d.file}:${d.line}:${d.column} TS${d.code} ${d.message}`);
    }
    if (result.diagnostics.length > 50) {
      lines.push(`(+${result.diagnostics.length - 50} more)`);
    }
  }
  lines.push('');
  lines.push(
    'BOUNDARY: only the files that import the changed files are checked, and only the errors in them are reported. The program still loads what the cone imports, so memory grows with the cone\'s dependency closure, not with the cone alone. A pre-existing error inside the cone is reported too, because syntax alone cannot tell it apart from a new one.'
  );
  return `${lines.join('\n')}\n`;
}
