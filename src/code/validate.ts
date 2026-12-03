import { sha256Hex } from '../core/mapSession.js';
import {
  CODE_EXTRACTOR_NAME,
  CODE_LIMITS,
  CODEGRAPH_SCHEMA,
  type CodeLimitValues,
} from './limits.js';
import type {
  CodeGraph,
  CodeGraphEdge,
  CodeGraphExternal,
  CodeGraphFile,
  CodeGraphSource,
  CodeGraphUnresolved,
  CodeGraphValidationError,
  CodeGraphValidationResult,
  EdgeKind,
  ExternalDeclared,
  UnresolvedClass,
} from './types.js';

const VALID_SOURCE_KINDS = new Set<CodeGraphSource['kind']>([
  'local-folder',
  'github-url',
  'upload',
]);

const VALID_EDGE_KINDS = new Set<EdgeKind>([
  'import',
  'side-effect-import',
  'export-from',
  'import-equals',
  'require',
  'dynamic-import',
  'type-import-expr',
  'triple-slash',
]);

const VALID_EXTERNAL_DECLARED = new Set<ExternalDeclared>([
  'dependency',
  'devDependency',
  'peerDependency',
  'optionalDependency',
  'undeclared',
  'node-core',
]);

const VALID_UNRESOLVED_CLASSES = new Set<UnresolvedClass>([
  'relative',
  'bare-declared',
  'bare-undeclared',
  'workspace-package',
  'computed-dynamic',
  'absolute',
  'outside-root',
]);

const GRAPH_ID_RE = /^cg-[0-9a-f]{12}$/;
const DIGEST_RE = /^[0-9a-f]{16}$/;
const CTRL_RE = /[\x00-\x1f\x7f]/;

/** Detects leading slash, Windows drive letter, UNC path, or file: URL anywhere in a string or path. */
export function containsAbsolutePath(text: string): boolean {
  const trimmed = text.trim();
  if (trimmed.startsWith('/')) return true;
  if (/^[A-Za-z]:[/\\]/.test(trimmed)) return true;
  if (/^\\\\/.test(trimmed)) return true;
  if (/\bfile:\/\/\S*/i.test(trimmed)) return true;
  // Also catch embedded Unix absolute paths like " /Users/foo" or "'/etc/passwd'"
  if (/(?:^|[\s'"`(])\/(?:Users|home|var|tmp|etc|opt|usr|System|Library|private|mnt|root|srv|proc|Volumes)\/[^\s'"`)]*/.test(text)) {
    return true;
  }
  if (/(?:^|[\s'"`(])[A-Za-z]:\\[^\s'"`)]+/.test(text)) {
    return true;
  }
  return false;
}

export function isAbsolutePathLike(text: string): boolean {
  if (text.startsWith('/') || text.startsWith('\\')) return true;
  if (/^[A-Za-z]:[/\\]/.test(text)) return true;
  if (/^file:/i.test(text)) return true;
  return false;
}

export function hasParentTraversal(relPath: string): boolean {
  return relPath.split('/').some((seg) => seg === '..');
}

export function sanitizeDisplayText(raw: string, maxLen: number = CODE_LIMITS.maxStringLength): string {
  const cleaned = raw.replace(/[\r\n\t\x00-\x1f\x7f]+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, Math.max(1, maxLen - 3))}...`;
}

export function compareLex(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function compareEdges(a: CodeGraphEdge, b: CodeGraphEdge): number {
  const c1 = compareLex(a.from, b.from);
  if (c1 !== 0) return c1;
  const c2 = compareLex(a.to, b.to);
  if (c2 !== 0) return c2;
  const c3 = compareLex(a.kind, b.kind);
  if (c3 !== 0) return c3;
  if (a.type_only !== b.type_only) return a.type_only ? 1 : -1;
  return a.line - b.line;
}

export function compareUnresolved(a: CodeGraphUnresolved, b: CodeGraphUnresolved): number {
  const c1 = compareLex(a.from, b.from);
  if (c1 !== 0) return c1;
  if (a.line !== b.line) return a.line - b.line;
  const c2 = compareLex(a.class, b.class);
  if (c2 !== 0) return c2;
  return compareLex(a.specifier, b.specifier);
}

/** Deterministic compact canonical JSON with recursively sorted object keys. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort(compareLex);
  const entries = keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`);
  return `{${entries.join(',')}}`;
}

export function computeCodeGraphId(
  graph: Omit<CodeGraph, 'graph_id' | 'scanned_at' | 'warnings'> & {
    extractor: Omit<CodeGraph['extractor'], 'node'> & { node?: string };
  }
): string {
  const sourcePayload: CodeGraphSource = { kind: graph.source.kind };
  if (graph.source.url !== undefined) sourcePayload.url = graph.source.url;
  if (graph.source.ref !== undefined) sourcePayload.ref = graph.source.ref;
  if (graph.source.commit !== undefined) sourcePayload.commit = graph.source.commit;

  const payload = {
    schema: graph.schema,
    root_label: graph.root_label,
    source: sourcePayload,
    extractor: {
      name: graph.extractor.name,
      version: graph.extractor.version,
      typescript: graph.extractor.typescript,
    },
    config: graph.config,
    files: graph.files,
    edges: graph.edges,
    external: graph.external,
    unresolved: graph.unresolved,
    skipped: graph.skipped,
    stats: graph.stats,
    limits: graph.limits,
  };

  return `cg-${sha256Hex(canonicalJson(payload)).slice(0, 12)}`;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

function isNonNegInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0;
}

function isPosInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

function clipErr(val: string): string {
  return sanitizeDisplayText(val, CODE_LIMITS.maxErrorCellLength);
}

/**
 * Strict, bounded, browser-safe validator for `faultline.codegraph/1` objects.
 * Checks array/row caps BEFORE row loops, verifies referential integrity, sort order,
 * NFC / case-fold uniqueness, absence of absolute paths, stats consistency, and graph_id checksum.
 */
export function validateCodeGraph(data: unknown): CodeGraphValidationResult {
  const errors: CodeGraphValidationError[] = [];
  let truncated = false;

  const pushErr = (section: string, index: number, message: string): boolean => {
    if (errors.length >= CODE_LIMITS.maxErrors) {
      truncated = true;
      return false;
    }
    errors.push({
      section,
      index,
      message: sanitizeDisplayText(message, 240),
    });
    return true;
  };

  if (!isPlainObject(data)) {
    pushErr('root', 0, 'Expected a plain JSON object');
    return { ok: false, errors, truncated };
  }

  if (data.schema !== CODEGRAPH_SCHEMA) {
    pushErr(
      'root',
      0,
      `Invalid schema "${clipErr(String(data.schema ?? ''))}" (expected "${CODEGRAPH_SCHEMA}")`
    );
  }

  const graphId = data.graph_id;
  if (typeof graphId !== 'string' || !GRAPH_ID_RE.test(graphId)) {
    pushErr('root', 0, `Invalid graph_id "${clipErr(String(graphId ?? ''))}" (expected cg-<12 hex>)`);
  }

  const rootLabel = data.root_label;
  if (
    typeof rootLabel !== 'string' ||
    rootLabel.trim().length === 0 ||
    rootLabel.length > CODE_LIMITS.maxStringLength ||
    CTRL_RE.test(rootLabel) ||
    isAbsolutePathLike(rootLabel) ||
    containsAbsolutePath(rootLabel)
  ) {
    pushErr('root', 0, 'root_label must be a non-empty relative label without control chars or absolute paths');
  }

  const scannedAt = data.scanned_at;
  if (typeof scannedAt !== 'string' || scannedAt.trim().length === 0 || CTRL_RE.test(scannedAt)) {
    pushErr('root', 0, 'scanned_at must be an ISO date string');
  }

  // source
  if (!isPlainObject(data.source)) {
    pushErr('source', 0, 'source must be an object');
  } else {
    if (
      typeof data.source.kind !== 'string' ||
      !VALID_SOURCE_KINDS.has(data.source.kind as CodeGraphSource['kind'])
    ) {
      pushErr('source', 0, `Invalid source.kind "${clipErr(String(data.source.kind ?? ''))}"`);
    }
    for (const optKey of ['url', 'ref', 'commit'] as const) {
      const v = data.source[optKey];
      if (v !== undefined && (typeof v !== 'string' || CTRL_RE.test(v) || v.length > CODE_LIMITS.maxStringLength)) {
        pushErr('source', 0, `source.${optKey} must be a clean string (<= ${CODE_LIMITS.maxStringLength} chars)`);
      }
    }
  }

  // extractor
  if (!isPlainObject(data.extractor)) {
    pushErr('extractor', 0, 'extractor must be an object');
  } else {
    if (data.extractor.name !== CODE_EXTRACTOR_NAME) {
      pushErr('extractor', 0, `Invalid extractor.name "${clipErr(String(data.extractor.name ?? ''))}"`);
    }
    for (const key of ['version', 'typescript', 'node'] as const) {
      const v = data.extractor[key];
      if (typeof v !== 'string' || v.trim().length === 0 || CTRL_RE.test(v)) {
        pushErr('extractor', 0, `extractor.${key} must be a non-empty clean string`);
      }
    }
  }

  // config
  if (!isPlainObject(data.config)) {
    pushErr('config', 0, 'config must be an object');
  } else {
    const cfg = data.config;
    if (cfg.tsconfig !== null) {
      if (
        typeof cfg.tsconfig !== 'string' ||
        cfg.tsconfig.length > CODE_LIMITS.maxFileIdLength ||
        CTRL_RE.test(cfg.tsconfig) ||
        isAbsolutePathLike(cfg.tsconfig) ||
        hasParentTraversal(cfg.tsconfig)
      ) {
        pushErr('config', 0, 'config.tsconfig must be null or a relative POSIX path');
      }
    }
    if (typeof cfg.paths_aliases_applied !== 'boolean') {
      pushErr('config', 0, 'config.paths_aliases_applied must be boolean');
    }
    if (typeof cfg.workspaces_detected !== 'boolean') {
      pushErr('config', 0, 'config.workspaces_detected must be boolean');
    }
    for (const arrKey of [
      'tsconfig_errors',
      'project_references_not_followed',
      'workspace_packages',
    ] as const) {
      const arr = cfg[arrKey];
      if (!Array.isArray(arr)) {
        pushErr('config', 0, `config.${arrKey} must be an array`);
      } else {
        let prev: string | null = null;
        for (let i = 0; i < arr.length; i++) {
          const item = arr[i];
          if (
            typeof item !== 'string' ||
            item.length > CODE_LIMITS.maxStringLength ||
            CTRL_RE.test(item) ||
            containsAbsolutePath(item)
          ) {
            if (!pushErr('config', i + 1, `Invalid entry in config.${arrKey}`)) break;
            continue;
          }
          if (prev !== null && compareLex(prev, item) > 0) {
            if (!pushErr('config', i + 1, `config.${arrKey} must be sorted ascending`)) break;
          }
          prev = item;
        }
      }
    }
  }

  // skipped
  if (!isPlainObject(data.skipped)) {
    pushErr('skipped', 0, 'skipped must be an object');
  } else {
    for (const k of ['symlinks', 'over_file_cap', 'declaration_files', 'unsupported_names'] as const) {
      if (!isNonNegInt(data.skipped[k])) {
        pushErr('skipped', 0, `skipped.${k} must be a non-negative integer`);
      }
    }
    if (!Array.isArray(data.skipped.unsupported)) {
      pushErr('skipped', 0, 'skipped.unsupported must be an array');
    } else if (data.skipped.unsupported.length > CODE_LIMITS.maxUnsupportedExts) {
      pushErr(
        'skipped',
        0,
        `skipped.unsupported has ${data.skipped.unsupported.length} rows, exceeding limit of ${CODE_LIMITS.maxUnsupportedExts}`
      );
      return { ok: false, errors, truncated };
    }
  }

  // warnings
  if (!Array.isArray(data.warnings)) {
    pushErr('warnings', 0, 'warnings must be an array');
  } else if (data.warnings.length > CODE_LIMITS.maxWarnings + 1) {
    // Allow up to maxWarnings plus 1 summary "(+N more warnings)" line.
    pushErr('warnings', 0, `warnings exceeds cap of ${CODE_LIMITS.maxWarnings}`);
    return { ok: false, errors, truncated };
  }

  // limits
  if (!isPlainObject(data.limits)) {
    pushErr('limits', 0, 'limits must be an object');
  } else {
    const reqLimits: Array<keyof CodeLimitValues> = [
      'max_file_bytes',
      'max_files',
      'max_dir_entries',
      'max_total_bytes_read',
      'max_edges',
      'max_resolver_calls',
      'max_unresolved',
      'max_external',
      'max_serialized_bytes',
      'scan_deadline_ms',
    ];
    for (const k of reqLimits) {
      if (!isPosInt(data.limits[k])) {
        pushErr('limits', 0, `limits.${k} must be a positive integer`);
      }
    }
  }

  // Top-level array type & size checks BEFORE row loops
  const arraySpecs = [
    { key: 'files', max: CODE_LIMITS.maxFiles },
    { key: 'edges', max: CODE_LIMITS.maxEdges },
    { key: 'external', max: CODE_LIMITS.maxExternal },
    { key: 'unresolved', max: CODE_LIMITS.maxUnresolved },
  ] as const;

  let arrayCapFailed = false;
  let totalRows = 0;

  for (const spec of arraySpecs) {
    const arr = data[spec.key];
    if (!Array.isArray(arr)) {
      pushErr(spec.key, 0, `"${spec.key}" must be an array`);
      arrayCapFailed = true;
      continue;
    }
    if (arr.length > spec.max) {
      pushErr(
        spec.key,
        0,
        `"${spec.key}" has ${arr.length} rows, exceeding limit of ${spec.max}`
      );
      arrayCapFailed = true;
      continue;
    }
    totalRows += arr.length;
  }

  if (Array.isArray((data.skipped as Record<string, unknown> | undefined)?.unsupported)) {
    totalRows += ((data.skipped as Record<string, unknown>).unsupported as unknown[]).length;
  }

  if (totalRows > CODE_LIMITS.maxTotalRows) {
    pushErr(
      'root',
      0,
      `Total rows (${totalRows}) exceeds maximum of ${CODE_LIMITS.maxTotalRows}`
    );
    arrayCapFailed = true;
  }

  if (arrayCapFailed) {
    return { ok: false, errors, truncated };
  }

  // Validate warnings strings
  if (Array.isArray(data.warnings)) {
    for (let i = 0; i < data.warnings.length; i++) {
      const w = data.warnings[i];
      if (
        typeof w !== 'string' ||
        w.length > CODE_LIMITS.maxStringLength ||
        CTRL_RE.test(w) ||
        containsAbsolutePath(w)
      ) {
        if (!pushErr('warnings', i + 1, 'Warning must be a clean relative string <= 300 chars')) break;
      }
    }
  }

  // Validate skipped.unsupported
  if (isPlainObject(data.skipped) && Array.isArray(data.skipped.unsupported)) {
    let prevExt: string | null = null;
    for (let i = 0; i < data.skipped.unsupported.length; i++) {
      if (truncated) break;
      const item = data.skipped.unsupported[i];
      if (!isPlainObject(item) || typeof item.ext !== 'string' || !isPosInt(item.count) || CTRL_RE.test(item.ext)) {
        if (!pushErr('skipped.unsupported', i + 1, 'Invalid unsupported extension row')) break;
        continue;
      }
      if (prevExt !== null && compareLex(prevExt, item.ext) >= 0) {
        if (!pushErr('skipped.unsupported', i + 1, 'skipped.unsupported must be strictly sorted by ext')) break;
      }
      prevExt = item.ext;
    }
  }

  // Validate files
  const rawFiles = data.files as unknown[];
  const fileIds = new Set<string>();
  const foldedFileIds = new Set<string>();
  let prevFileId: string | null = null;
  let parseErrorFilesCount = 0;

  for (let i = 0; i < rawFiles.length; i++) {
    if (truncated) break;
    const row = rawFiles[i];
    if (!isPlainObject(row)) {
      if (!pushErr('files', i + 1, 'File entry must be a plain object')) break;
      continue;
    }
    const id = row.id;
    if (
      typeof id !== 'string' ||
      id.length === 0 ||
      id.length > CODE_LIMITS.maxFileIdLength ||
      CTRL_RE.test(id)
    ) {
      if (!pushErr('files', i + 1, `Invalid file id "${clipErr(String(id ?? ''))}"`)) break;
      continue;
    }
    if (id !== id.normalize('NFC')) {
      if (!pushErr('files', i + 1, `File id "${clipErr(id)}" is not NFC normalised`)) break;
      continue;
    }
    if (isAbsolutePathLike(id) || id.includes('\\') || hasParentTraversal(id)) {
      if (!pushErr('files', i + 1, `File id "${clipErr(id)}" must be a relative POSIX path without ".."`) ) break;
      continue;
    }
    if (fileIds.has(id)) {
      if (!pushErr('files', i + 1, `Duplicate file id "${clipErr(id)}"`)) break;
      continue;
    }
    const folded = id.normalize('NFC').toLowerCase();
    if (foldedFileIds.has(folded)) {
      if (!pushErr('files', i + 1, `Case/NFC collision on file id "${clipErr(id)}"`)) break;
      continue;
    }
    if (prevFileId !== null && compareLex(prevFileId, id) >= 0) {
      if (!pushErr('files', i + 1, `files array is not sorted ascending at "${clipErr(id)}"`)) break;
    }
    prevFileId = id;
    fileIds.add(id);
    foldedFileIds.add(folded);

    if (typeof row.ext !== 'string' || !row.ext.startsWith('.') || CTRL_RE.test(row.ext)) {
      if (!pushErr('files', i + 1, `Invalid ext "${clipErr(String(row.ext ?? ''))}"`)) break;
    }
    if (!isNonNegInt(row.bytes) || !isNonNegInt(row.lines) || !isNonNegInt(row.parse_errors)) {
      if (!pushErr('files', i + 1, `Invalid numeric counts for file "${clipErr(id)}"`)) break;
    } else if (row.parse_errors > 0) {
      parseErrorFilesCount += 1;
    }
    if (typeof row.digest !== 'string' || !DIGEST_RE.test(row.digest)) {
      if (!pushErr('files', i + 1, `Invalid digest for file "${clipErr(id)}" (expected 16 hex chars)`)) break;
    }
  }

  // Validate edges
  const rawEdges = data.edges as unknown[];
  let prevEdge: CodeGraphEdge | null = null;
  let typeOnlyCount = 0;
  let dynamicCount = 0;

  for (let i = 0; i < rawEdges.length; i++) {
    if (truncated) break;
    const row = rawEdges[i];
    if (!isPlainObject(row)) {
      if (!pushErr('edges', i + 1, 'Edge entry must be a plain object')) break;
      continue;
    }
    const { from, to, kind, type_only, line } = row;
    if (typeof from !== 'string' || !fileIds.has(from)) {
      if (!pushErr('edges', i + 1, `Unknown edge.from "${clipErr(String(from ?? ''))}"`)) break;
      continue;
    }
    if (typeof to !== 'string' || !fileIds.has(to)) {
      if (!pushErr('edges', i + 1, `Unknown edge.to "${clipErr(String(to ?? ''))}"`)) break;
      continue;
    }
    if (typeof kind !== 'string' || !VALID_EDGE_KINDS.has(kind as EdgeKind)) {
      if (!pushErr('edges', i + 1, `Invalid edge.kind "${clipErr(String(kind ?? ''))}"`)) break;
      continue;
    }
    if (typeof type_only !== 'boolean') {
      if (!pushErr('edges', i + 1, 'edge.type_only must be boolean')) break;
      continue;
    }
    if (!isPosInt(line)) {
      if (!pushErr('edges', i + 1, 'edge.line must be a positive integer')) break;
      continue;
    }
    const edgeObj: CodeGraphEdge = {
      from,
      to,
      kind: kind as EdgeKind,
      type_only,
      line,
    };
    if (prevEdge !== null && compareEdges(prevEdge, edgeObj) >= 0) {
      if (!pushErr('edges', i + 1, 'edges array must be strictly sorted and deduplicated')) break;
    }
    prevEdge = edgeObj;
    if (type_only) typeOnlyCount += 1;
    if (kind === 'dynamic-import') dynamicCount += 1;
  }

  // Validate external
  const rawExternal = data.external as unknown[];
  let prevPkg: string | null = null;
  for (let i = 0; i < rawExternal.length; i++) {
    if (truncated) break;
    const row = rawExternal[i];
    if (!isPlainObject(row)) {
      if (!pushErr('external', i + 1, 'External entry must be a plain object')) break;
      continue;
    }
    const pkg = row.package;
    if (
      typeof pkg !== 'string' ||
      pkg.length === 0 ||
      pkg.length > CODE_LIMITS.maxSpecifierLength ||
      CTRL_RE.test(pkg) ||
      isAbsolutePathLike(pkg)
    ) {
      if (!pushErr('external', i + 1, `Invalid external package "${clipErr(String(pkg ?? ''))}"`)) break;
      continue;
    }
    if (!isPosInt(row.importers)) {
      if (!pushErr('external', i + 1, `Invalid importers count for "${clipErr(pkg)}"`)) break;
    }
    if (
      typeof row.declared !== 'string' ||
      !VALID_EXTERNAL_DECLARED.has(row.declared as ExternalDeclared)
    ) {
      if (!pushErr('external', i + 1, `Invalid declared class for "${clipErr(pkg)}"`)) break;
    }
    if (prevPkg !== null && compareLex(prevPkg, pkg) >= 0) {
      if (!pushErr('external', i + 1, 'external array must be strictly sorted by package')) break;
    }
    prevPkg = pkg;
  }

  // Validate unresolved
  const rawUnresolved = data.unresolved as unknown[];
  let prevUnres: CodeGraphUnresolved | null = null;
  let computedDynamicCount = 0;

  for (let i = 0; i < rawUnresolved.length; i++) {
    if (truncated) break;
    const row = rawUnresolved[i];
    if (!isPlainObject(row)) {
      if (!pushErr('unresolved', i + 1, 'Unresolved entry must be a plain object')) break;
      continue;
    }
    const { from, specifier, class: cls, line } = row;
    if (typeof from !== 'string' || !fileIds.has(from)) {
      if (!pushErr('unresolved', i + 1, `Unknown unresolved.from "${clipErr(String(from ?? ''))}"`)) break;
      continue;
    }
    if (
      typeof specifier !== 'string' ||
      specifier.length > CODE_LIMITS.maxSpecifierLength ||
      CTRL_RE.test(specifier) ||
      isAbsolutePathLike(specifier) ||
      containsAbsolutePath(specifier)
    ) {
      if (!pushErr('unresolved', i + 1, `Invalid unresolved.specifier at row ${i + 1}`)) break;
      continue;
    }
    if (typeof cls !== 'string' || !VALID_UNRESOLVED_CLASSES.has(cls as UnresolvedClass)) {
      if (!pushErr('unresolved', i + 1, `Invalid unresolved.class "${clipErr(String(cls ?? ''))}"`)) break;
      continue;
    }
    if (!isPosInt(line)) {
      if (!pushErr('unresolved', i + 1, 'unresolved.line must be a positive integer')) break;
      continue;
    }
    const uObj: CodeGraphUnresolved = {
      from,
      specifier,
      class: cls as UnresolvedClass,
      line,
    };
    if (prevUnres !== null && compareUnresolved(prevUnres, uObj) > 0) {
      if (!pushErr('unresolved', i + 1, 'unresolved array must be sorted ascending')) break;
    }
    prevUnres = uObj;
    if (cls === 'computed-dynamic') computedDynamicCount += 1;
  }

  // Validate stats consistency
  if (!isPlainObject(data.stats)) {
    pushErr('stats', 0, 'stats must be an object');
  } else {
    const s = data.stats;
    if (typeof s.truncated !== 'boolean') pushErr('stats', 0, 'stats.truncated must be boolean');
    if (s.files !== rawFiles.length) {
      pushErr('stats', 0, `stats.files (${String(s.files)}) does not match files.length (${rawFiles.length})`);
    }
    if (s.edges !== rawEdges.length) {
      pushErr('stats', 0, `stats.edges (${String(s.edges)}) does not match edges.length (${rawEdges.length})`);
    }
    if (s.type_only_edges !== typeOnlyCount) {
      pushErr('stats', 0, `stats.type_only_edges (${String(s.type_only_edges)}) does not match edges (${typeOnlyCount})`);
    }
    if (s.dynamic_edges !== dynamicCount) {
      pushErr('stats', 0, `stats.dynamic_edges (${String(s.dynamic_edges)}) does not match edges (${dynamicCount})`);
    }
    if (s.computed_dynamic !== computedDynamicCount) {
      pushErr(
        'stats',
        0,
        `stats.computed_dynamic (${String(s.computed_dynamic)}) does not match unresolved (${computedDynamicCount})`
      );
    }
    if (s.unresolved !== rawUnresolved.length) {
      pushErr(
        'stats',
        0,
        `stats.unresolved (${String(s.unresolved)}) does not match unresolved.length (${rawUnresolved.length})`
      );
    }
    if (s.parse_error_files !== parseErrorFilesCount) {
      pushErr(
        'stats',
        0,
        `stats.parse_error_files (${String(s.parse_error_files)}) does not match files (${parseErrorFilesCount})`
      );
    }
    if (!isNonNegInt(s.declaration_imports)) {
      pushErr('stats', 0, 'stats.declaration_imports must be a non-negative integer');
    }
    if (!isNonNegInt(s.json_imports)) {
      pushErr('stats', 0, 'stats.json_imports must be a non-negative integer');
    }
  }

  if (errors.length > 0) {
    return { ok: false, errors, truncated };
  }

  // Construct clean normalized CodeGraph object (dropping any unknown keys) and verify graph_id checksum.
  const graph = data as unknown as CodeGraph;
  const expectedId = computeCodeGraphId(graph);
  if (graph.graph_id !== expectedId) {
    pushErr(
      'root',
      0,
      `graph_id checksum mismatch: got "${graph.graph_id}", expected "${expectedId}"`
    );
    return { ok: false, errors, truncated };
  }

  return { ok: true, graph };
}

export function formatCodeGraphErrorSummary(
  errors: readonly CodeGraphValidationError[],
  truncated: boolean,
  maxDisplay = 10
): string {
  const shown = errors
    .slice(0, maxDisplay)
    .map((e) => (e.index > 0 ? `[${e.section} #${e.index}] ${e.message}` : `[${e.section}] ${e.message}`));
  const hidden = Math.max(0, errors.length - shown.length);
  const parts: string[] = [];
  if (hidden > 0) parts.push(`+${hidden} more`);
  if (truncated) parts.push(`truncated at ${CODE_LIMITS.maxErrors}`);
  const suffix = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  return `Invalid codegraph: ${shown.join('; ')}${suffix}`;
}
