import { createHash } from 'node:crypto';
import { builtinModules } from 'node:module';
import path from 'node:path';
import ts from 'typescript';
import {
  extractSourceReferences,
  TYPESCRIPT_VERSION,
} from './extract.js';
import { decodeUtf8Text, type ScanFs } from './fs.js';
import {
  buildWorkspaceMap,
  workspaceCandidates,
  type WorkspaceManifest,
} from './workspaces.js';
import {
  CODE_EXTRACTOR_NAME,
  CODE_EXTRACTOR_VERSION,
  CODE_LIMITS,
  CODEGRAPH_SCHEMA,
  defaultGraphLimits,
  type CodeLimitValues,
} from './limits.js';
import type {
  CodeGraph,
  CodeGraphConfig,
  CodeGraphEdge,
  CodeGraphExternal,
  CodeGraphFile,
  CodeGraphSource,
  CodeGraphUnresolved,
  ExternalDeclared,
} from './types.js';
import {
  compareEdges,
  compareLex,
  compareUnresolved,
  computeCodeGraphId,
  containsAbsolutePath,
  isAbsolutePathLike,
  sanitizeDisplayText,
} from './validate.js';

const VIRTUAL_ROOT = '/__faultgraph_root__';

const IGNORED_DIRS = new Set<string>([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  'coverage',
  '.next',
  '.turbo',
  '.cache',
]);

export const SUPPORTED_EXTENSIONS = new Set<string>([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

const UNSUPPORTED_SOURCE_LIKE_EXTENSIONS = new Set<string>([
  '.vue',
  '.svelte',
  '.astro',
  '.py',
  '.go',
  '.java',
  '.rb',
  '.rs',
  '.php',
  '.cs',
  '.cpp',
  '.c',
  '.h',
  '.hpp',
  '.kt',
  '.swift',
  '.scala',
  '.ex',
  '.exs',
  '.elm',
  '.clj',
  '.lua',
  '.sh',
  '.sql',
  '.graphql',
  '.gql',
  '.prisma',
  '.sass',
  '.scss',
  '.less',
  '.css',
  '.html',
  '.mdx',
]);

const NODE_BUILTIN_SET = new Set<string>(
  builtinModules.map((m) => (m.startsWith('node:') ? m.slice(5) : m))
);

const CTRL_RE = /[\x00-\x1f\x7f]/;

export interface ScanOptions {
  rootLabel?: string;
  source?: CodeGraphSource;
  /** Optional relative POSIX subdirectories to restrict discovery (used for golden checks). */
  includeDirs?: readonly string[];
  /** Fixture-only option: writes artificial scanned_at 1970-01-01T00:00:00.000Z and extractor.node "fixed". */
  fixedMeta?: boolean;
  limits?: Partial<CodeLimitValues>;
  signal?: AbortSignal;
  now?: () => number;
}

export interface FileStalenessRecord {
  size: number;
  mtimeMs: number;
}

export interface ScanOutput {
  graph: CodeGraph;
  /** Walked relative POSIX directories ("" for root) for MCP staleness checks. */
  walkedDirs: string[];
  /** Private side-table of scanned file (size, mtimeMs); never stored inside CodeGraph. */
  fileStats: Map<string, FileStalenessRecord>;
}

function isDeclarationFileName(name: string): boolean {
  const lower = name.toLowerCase();
  return lower.endsWith('.d.ts') || lower.endsWith('.d.mts') || lower.endsWith('.d.cts');
}

function getFileExtension(name: string): string {
  const idx = name.lastIndexOf('.');
  if (idx <= 0) return '';
  return name.slice(idx).toLowerCase();
}

function extractPackageName(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const slash = specifier.indexOf('/');
  return slash === -1 ? specifier : specifier.slice(0, slash);
}

function isNodeCoreSpecifier(specifier: string): boolean {
  if (specifier.startsWith('node:')) return true;
  if (NODE_BUILTIN_SET.has(specifier)) return true;
  const base = specifier.split('/')[0];
  return NODE_BUILTIN_SET.has(base);
}

function normalizeNodeCoreName(specifier: string): string {
  const stripped = specifier.startsWith('node:') ? specifier.slice(5) : specifier;
  return `node:${stripped.split('/')[0]}`;
}

function toVirtualPath(relPosix: string): string {
  return relPosix === '' ? VIRTUAL_ROOT : `${VIRTUAL_ROOT}/${relPosix}`;
}

function fromVirtualPath(virtualPath: string): string | null {
  const norm = path.posix.normalize(virtualPath.replace(/\\/g, '/'));
  if (norm === VIRTUAL_ROOT) return '';
  if (norm.startsWith(`${VIRTUAL_ROOT}/`)) {
    return norm.slice(VIRTUAL_ROOT.length + 1);
  }
  return null;
}

function scrubMessage(
  raw: string,
  realRootPath: string | undefined,
  maxLen: number = CODE_LIMITS.maxStringLength
): string {
  let text = raw;
  if (realRootPath) {
    const escaped = realRootPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    text = text.replace(new RegExp(escaped, 'g'), '<root>');
  }
  text = text.replace(new RegExp(VIRTUAL_ROOT.replace(/\//g, '\\/'), 'g'), '<root>');
  text = text.replace(/file:\/\/[^\s'"`)]+/gi, '<path>');
  text = text.replace(/[A-Za-z]:\\[^\s'"`)]+/g, '<path>');
  text = text.replace(
    /(^|[\s'"`(])\/(?:Users|home|var|tmp|etc|opt|usr|System|Library|private|mnt|root|srv|proc|Volumes)\/[^\s'"`)]*/g,
    '$1<path>'
  );
  // Final guard: if it still starts with a leading slash, scrub it.
  let cleaned = sanitizeDisplayText(text, maxLen);
  if (cleaned.startsWith('/')) {
    cleaned = `<path>${cleaned.slice(1)}`;
  }
  if (containsAbsolutePath(cleaned)) {
    cleaned = cleaned.replace(/(^|\s)\/[^\s'"`)]+/g, '$1<path>');
  }
  return sanitizeDisplayText(cleaned, maxLen);
}

function yieldEventLoop(): Promise<void> {
  return new Promise<void>((resolve) => {
    setImmediate(resolve);
  });
}

function countLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) lines += 1;
  }
  return lines;
}

function parseJsonSafe(text: string | null): Record<string, unknown> | null {
  if (!text) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function extractDeclaredDeps(
  pkg: Record<string, unknown> | null
): Map<string, ExternalDeclared> {
  const map = new Map<string, ExternalDeclared>();
  if (!pkg) return map;

  const sections: Array<[string, ExternalDeclared]> = [
    ['dependencies', 'dependency'],
    ['peerDependencies', 'peerDependency'],
    ['optionalDependencies', 'optionalDependency'],
    ['devDependencies', 'devDependency'],
  ];

  for (const [field, kind] of sections) {
    const section = pkg[field];
    if (typeof section === 'object' && section !== null && !Array.isArray(section)) {
      for (const name of Object.keys(section as Record<string, unknown>)) {
        if (!map.has(name)) {
          map.set(name, kind);
        }
      }
    }
  }
  return map;
}

/**
 * Cooperative, bounded, deterministic TypeScript/JavaScript static import scanner.
 * All file and config reads go exclusively through `scanFs`.
 */
export async function scanCodebase(
  scanFs: ScanFs,
  options: ScanOptions = {}
): Promise<ScanOutput> {
  const limits: CodeLimitValues = {
    ...defaultGraphLimits(),
    ...options.limits,
  };
  const nowFn = options.now ?? (() => Date.now());
  const startMs = nowFn();

  const rawWarnings: string[] = [];
  const warningSet = new Set<string>();
  const addWarning = (msg: string): void => {
    const clean = scrubMessage(msg, scanFs.realRootPath, CODE_LIMITS.maxStringLength);
    if (!clean || warningSet.has(clean)) return;
    warningSet.add(clean);
    rawWarnings.push(clean);
  };

  let truncated = false;
  let stopProcessing = false;
  let totalBytesRead = 0;
  let dirEntriesVisited = 0;
  let resolverCalls = 0;
  let symlinksSkipped = 0;
  let overFileCapSkipped = 0;
  let declarationFilesSkipped = 0;
  let unsupportedNamesSkipped = 0;
  let declarationImports = 0;
  let jsonImports = 0;

  const unsupportedExtCounts = new Map<string, number>();

  const markTruncated = (capLabel: string): void => {
    truncated = true;
    addWarning(`Scan stopped early: ${capLabel}.`);
  };

  const checkStop = (capLabel?: string): boolean => {
    if (stopProcessing) return true;
    if (options.signal?.aborted) {
      truncated = true;
      stopProcessing = true;
      addWarning('Scan stopped early: aborted by caller signal.');
      return true;
    }
    if (nowFn() - startMs >= limits.scan_deadline_ms) {
      truncated = true;
      stopProcessing = true;
      addWarning(
        `Scan stopped early: cooperative deadline of ${limits.scan_deadline_ms}ms reached.`
      );
      return true;
    }
    if (totalBytesRead >= limits.max_total_bytes_read) {
      truncated = true;
      stopProcessing = true;
      addWarning(
        `Scan stopped early: max_total_bytes_read (${limits.max_total_bytes_read}) reached.`
      );
      return true;
    }
    if (capLabel) {
      markTruncated(capLabel);
      return true;
    }
    return false;
  };

  // Budgeted ScanFs helpers
  const budgetedReadBytes = (relPath: string, maxBytes: number): Uint8Array | null => {
    if (checkStop()) return null;
    const remaining = limits.max_total_bytes_read - totalBytesRead;
    if (remaining <= 0) {
      checkStop(`max_total_bytes_read (${limits.max_total_bytes_read}) reached`);
      return null;
    }
    const readCap = Math.min(maxBytes, remaining);
    const bytes = scanFs.readBytes(relPath, readCap);
    if (!bytes) return null;
    totalBytesRead += bytes.byteLength;
    if (totalBytesRead >= limits.max_total_bytes_read && bytes.byteLength > remaining) {
      checkStop(`max_total_bytes_read (${limits.max_total_bytes_read}) reached`);
      return null;
    }
    return bytes;
  };

  const budgetedReadText = (relPath: string, maxBytes: number): string | null => {
    const bytes = budgetedReadBytes(relPath, maxBytes);
    if (!bytes || bytes.byteLength > maxBytes) return null;
    return decodeUtf8Text(bytes);
  };

  // Read root package.json for declared dependencies and workspaces
  const rootPkgText = budgetedReadText('package.json', limits.max_file_bytes);
  const rootPkg = parseJsonSafe(rootPkgText);
  const declaredDeps = extractDeclaredDeps(rootPkg);
  const hasNodeModulesAtRoot = scanFs.isDir('node_modules');

  // Workspace packages: names, directories and manifests, from both the
  // package.json `workspaces` field and pnpm-workspace.yaml (immich, formbricks
  // and supabase declare the list only in the yaml).
  const workspaceMap = buildWorkspaceMap(
    {
      list: (dir) => scanFs.list(dir),
      readText: (rel) => budgetedReadText(rel, limits.max_file_bytes),
      isDir: (dir) => scanFs.isDir(dir),
    },
    { rootManifest: rootPkg }
  );
  const workspacesDetected = workspaceMap.detected;
  const workspacePackageSet = new Set<string>(workspaceMap.packages.keys());
  if (workspacesDetected) {
    addWarning(
      `Workspaces detected (${workspaceMap.sources.join(' + ')}); workspace imports are resolved through each package's exports map, its types/main entry, or a direct subpath.`
    );
  }
  if (workspaceMap.truncated) {
    addWarning(
      'Workspace package list stopped at the directory walk cap; some workspace packages may be missing.'
    );
  }

  // Step 1: Cooperative deterministic directory discovery
  const walkedDirs: string[] = [];
  const discoveredFiles: Array<{ id: string; ext: string; size: number }> = [];
  const foldedFileIds = new Set<string>();

  const queue: string[] = [];
  if (options.includeDirs && options.includeDirs.length > 0) {
    const sortedRoots = [...options.includeDirs]
      .map((d) => d.replace(/^\.\//, '').replace(/^\/+|\/+$/g, ''))
      .sort(compareLex);
    for (const d of sortedRoots) {
      if (scanFs.isDir(d)) {
        queue.push(d);
      }
    }
  } else {
    queue.push('');
  }

  let dirsProcessed = 0;
  let entriesSinceCheck = 0;
  let discoveryStopped = false;

  while (queue.length > 0 && !discoveryStopped) {
    if (checkStop()) break;

    const dir = queue.shift()!;
    walkedDirs.push(dir);
    dirsProcessed += 1;
    if (dirsProcessed % 50 === 0) {
      await yieldEventLoop();
      if (checkStop()) break;
    }

    const entries = scanFs.list(dir).sort((a, b) => compareLex(a.name, b.name));
    for (const entry of entries) {
      dirEntriesVisited += 1;
      entriesSinceCheck += 1;
      if (entriesSinceCheck >= 200) {
        entriesSinceCheck = 0;
        if (checkStop()) {
          discoveryStopped = true;
          break;
        }
      }
      if (dirEntriesVisited > limits.max_dir_entries) {
        markTruncated(`max_dir_entries (${limits.max_dir_entries}) reached`);
        discoveryStopped = true;
        break;
      }

      if (entry.kind === 'symlink') {
        symlinksSkipped += 1;
        continue;
      }
      if (entry.kind === 'other') {
        continue;
      }

      const relPath = dir ? `${dir}/${entry.name}` : entry.name;

      if (entry.kind === 'dir') {
        if (IGNORED_DIRS.has(entry.name)) {
          continue;
        }
        if (CTRL_RE.test(entry.name)) {
          unsupportedNamesSkipped += 1;
          addWarning(
            `Skipped directory with control characters in name: ${sanitizeDisplayText(relPath, 80)}`
          );
          continue;
        }
        queue.push(relPath);
        continue;
      }

      // entry.kind === 'file'
      if (isDeclarationFileName(entry.name)) {
        declarationFilesSkipped += 1;
        continue;
      }

      const ext = getFileExtension(entry.name);
      if (!SUPPORTED_EXTENSIONS.has(ext)) {
        if (ext && UNSUPPORTED_SOURCE_LIKE_EXTENSIONS.has(ext)) {
          if (
            unsupportedExtCounts.has(ext) ||
            unsupportedExtCounts.size < CODE_LIMITS.maxUnsupportedExts
          ) {
            unsupportedExtCounts.set(ext, (unsupportedExtCounts.get(ext) ?? 0) + 1);
          }
        }
        continue;
      }

      if (
        CTRL_RE.test(relPath) ||
        relPath.length > CODE_LIMITS.maxFileIdLength ||
        relPath !== relPath.normalize('NFC')
      ) {
        unsupportedNamesSkipped += 1;
        addWarning(
          `Skipped file with unsupported/non-NFC/control-char name: ${sanitizeDisplayText(relPath, 80)}`
        );
        continue;
      }

      const folded = relPath.normalize('NFC').toLowerCase();
      if (foldedFileIds.has(folded)) {
        unsupportedNamesSkipped += 1;
        addWarning(
          `Skipped file colliding after case-folding: ${sanitizeDisplayText(relPath, 80)}`
        );
        continue;
      }

      if (entry.size > limits.max_file_bytes) {
        overFileCapSkipped += 1;
        continue;
      }

      if (discoveredFiles.length >= limits.max_files) {
        markTruncated(`max_files (${limits.max_files}) reached`);
        discoveryStopped = true;
        break;
      }

      foldedFileIds.add(folded);
      discoveredFiles.push({ id: relPath, ext, size: entry.size });
    }
  }

  discoveredFiles.sort((a, b) => compareLex(a.id, b.id));
  walkedDirs.sort(compareLex);

  // Step 2: Load root tsconfig.json / jsconfig.json through ScanFs ONLY
  let configPath: string | null = null;
  if (scanFs.exists('tsconfig.json')) {
    configPath = 'tsconfig.json';
  } else if (scanFs.exists('jsconfig.json')) {
    configPath = 'jsconfig.json';
  }

  const tsconfigErrors: string[] = [];
  const projectRefsNotFollowed: string[] = [];
  let compilerOptions: ts.CompilerOptions = {
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    allowJs: true,
    noEmit: true,
  };

  const parseConfigHost: ts.ParseConfigHost = {
    useCaseSensitiveFileNames: true,
    readDirectory: () => [],
    fileExists: (fileName: string) => {
      const rel = fromVirtualPath(fileName);
      if (rel === null) return false;
      return scanFs.exists(rel);
    },
    readFile: (fileName: string) => {
      const rel = fromVirtualPath(fileName);
      if (rel === null) return undefined;
      return budgetedReadText(rel, limits.max_file_bytes) ?? undefined;
    },
  };

  if (configPath && !checkStop()) {
    const virtualCfgPath = toVirtualPath(configPath);
    const readRes = ts.readConfigFile(virtualCfgPath, parseConfigHost.readFile);
    if (readRes.error) {
      const msg = ts.flattenDiagnosticMessageText(readRes.error.messageText, ' ');
      tsconfigErrors.push(scrubMessage(`TS${readRes.error.code}: ${msg}`, scanFs.realRootPath));
    } else if (readRes.config) {
      const parsed = ts.parseJsonConfigFileContent(
        readRes.config,
        parseConfigHost,
        VIRTUAL_ROOT,
        undefined,
        virtualCfgPath
      );
      compilerOptions = {
        ...parsed.options,
        allowJs: true,
        noEmit: true,
      };
      for (const diag of parsed.errors) {
        // Skip TS18003 ("No inputs were found in config file") because readDirectory is intentionally empty.
        if (diag.code === 18003) continue;
        const msg = ts.flattenDiagnosticMessageText(diag.messageText, ' ');
        tsconfigErrors.push(scrubMessage(`TS${diag.code}: ${msg}`, scanFs.realRootPath));
      }
      if (parsed.errors.some((d) => d.code === 6053 || d.code === 5083)) {
        addWarning('Options from an extended config were not applied.');
      }
      if (parsed.projectReferences && parsed.projectReferences.length > 0) {
        for (const ref of parsed.projectReferences) {
          const rel = fromVirtualPath(ref.path) ?? ref.originalPath ?? ref.path;
          projectRefsNotFollowed.push(scrubMessage(rel, scanFs.realRootPath));
        }
        addWarning(
          'TypeScript project references detected; v1 uses the root config only and does not follow project references.'
        );
      }
    }
  } else if (!configPath) {
    addWarning(
      'No tsconfig.json or jsconfig.json found at root; using default ESNext/Bundler settings.'
    );
  }

  tsconfigErrors.sort(compareLex);
  projectRefsNotFollowed.sort(compareLex);
  const pathsAliasesApplied = Boolean(
    compilerOptions.paths && Object.keys(compilerOptions.paths).length > 0
  );

  // ModuleResolutionHost exclusively backed by budgeted ScanFs (never reads outside root)
  const fileExistsCache = new Map<string, boolean>();
  const dirExistsCache = new Map<string, boolean>();
  const textReadCache = new Map<string, string | undefined>();

  const resolutionHost: ts.ModuleResolutionHost = {
    fileExists: (fileName: string) => {
      const rel = fromVirtualPath(fileName);
      if (rel === null || rel === '') return false;
      const cached = fileExistsCache.get(rel);
      if (cached !== undefined) return cached;
      const res = scanFs.exists(rel) && !scanFs.isDir(rel);
      fileExistsCache.set(rel, res);
      return res;
    },
    readFile: (fileName: string) => {
      const rel = fromVirtualPath(fileName);
      if (rel === null || rel === '') return undefined;
      if (textReadCache.has(rel)) return textReadCache.get(rel);
      const txt = budgetedReadText(rel, limits.max_file_bytes) ?? undefined;
      textReadCache.set(rel, txt);
      return txt;
    },
    directoryExists: (dirName: string) => {
      const rel = fromVirtualPath(dirName);
      if (rel === null) return false;
      const cached = dirExistsCache.get(rel);
      if (cached !== undefined) return cached;
      const res = scanFs.isDir(rel);
      dirExistsCache.set(rel, res);
      return res;
    },
    realpath: (p: string) => p,
    getCurrentDirectory: () => VIRTUAL_ROOT,
  };

  // Nearest package.json "type" cache for Node16/NodeNext resolution mode
  const nearestPkgTypeCache = new Map<string, 'module' | 'commonjs'>();
  const getNearestPkgType = (relDir: string): 'module' | 'commonjs' => {
    const cached = nearestPkgTypeCache.get(relDir);
    if (cached) return cached;
    let cur = relDir;
    while (true) {
      const pkgRel = cur ? `${cur}/package.json` : 'package.json';
      if (scanFs.exists(pkgRel) && !scanFs.isDir(pkgRel)) {
        const txt = resolutionHost.readFile(toVirtualPath(pkgRel)) ?? null;
        const parsed = parseJsonSafe(txt);
        const typeVal: 'module' | 'commonjs' =
          parsed && parsed.type === 'module' ? 'module' : 'commonjs';
        nearestPkgTypeCache.set(relDir, typeVal);
        return typeVal;
      }
      if (!cur) break;
      const slash = cur.lastIndexOf('/');
      cur = slash === -1 ? '' : cur.slice(0, slash);
    }
    nearestPkgTypeCache.set(relDir, 'commonjs');
    return 'commonjs';
  };

  const usesNodeNext =
    compilerOptions.moduleResolution === ts.ModuleResolutionKind.Node16 ||
    compilerOptions.moduleResolution === ts.ModuleResolutionKind.NodeNext;

  const moduleResolutionCache = ts.createModuleResolutionCache(
    VIRTUAL_ROOT,
    (f) => f,
    compilerOptions
  );

  // A monorepo's packages each carry their own tsconfig, and that config is
  // where `baseUrl`/`paths` live: immich's server imports `src/utils/misc.js`,
  // which only resolves through server/tsconfig.json `paths`. Reading the root
  // config alone makes every such import unresolvable when the scan root is the
  // repository root, which is exactly how `scan .` went blind on a monorepo.
  //
  // A nested config is used only when it parses without errors, so a config
  // that extends a workspace package that is not installed (documenso's
  // `@documenso/tsconfig/*`) leaves the root settings in place instead of
  // silently resolving with half a config.
  interface PackageConfig {
    path: string;
    options: ts.CompilerOptions;
    usesNodeNext: boolean;
    cache: ts.ModuleResolutionCache;
  }
  const packageConfigCache = new Map<string, PackageConfig | null>();
  const packageConfigsApplied = new Set<string>();

  const parsePackageConfig = (relConfigPath: string): PackageConfig | null => {
    const virtualPath = toVirtualPath(relConfigPath);
    const readRes = ts.readConfigFile(virtualPath, parseConfigHost.readFile);
    if (readRes.error || !readRes.config) return null;
    const dir = path.posix.dirname(relConfigPath);
    const parsed = ts.parseJsonConfigFileContent(
      readRes.config,
      parseConfigHost,
      toVirtualPath(dir === '.' ? '' : dir),
      undefined,
      virtualPath
    );
    for (const diag of parsed.errors) {
      if (diag.code === 18003) continue;
      return null;
    }
    const options: ts.CompilerOptions = {
      ...parsed.options,
      allowJs: true,
      noEmit: true,
    };
    if (!options.paths && !options.baseUrl) return null;
    return {
      path: relConfigPath,
      options,
      usesNodeNext:
        options.moduleResolution === ts.ModuleResolutionKind.Node16 ||
        options.moduleResolution === ts.ModuleResolutionKind.NodeNext,
      cache: ts.createModuleResolutionCache(
        VIRTUAL_ROOT,
        (f) => f,
        options
      ),
    };
  };

  const getPackageConfig = (relDir: string): PackageConfig | null => {
    const cached = packageConfigCache.get(relDir);
    if (cached !== undefined) return cached;
    let result: PackageConfig | null = null;
    let cur = relDir;
    while (cur) {
      const candidate = `${cur}/tsconfig.json`;
      if (scanFs.exists(candidate) && !scanFs.isDir(candidate)) {
        result = parsePackageConfig(candidate);
        break;
      }
      const slash = cur.lastIndexOf('/');
      cur = slash === -1 ? '' : cur.slice(0, slash);
    }
    packageConfigCache.set(relDir, result);
    if (result) packageConfigsApplied.add(result.path);
    return result;
  };

  // Step 3: Read each discovered file ONCE (digest + decode + AST extract)
  const files: CodeGraphFile[] = [];
  const fileSet = new Set<string>();
  const fileStats = new Map<string, FileStalenessRecord>();
  const extractedByFile = new Map<
    string,
    ReturnType<typeof extractSourceReferences>
  >();

  for (let i = 0; i < discoveredFiles.length; i++) {
    if (i > 0 && i % 50 === 0) {
      await yieldEventLoop();
    }
    if (checkStop()) break;

    const item = discoveredFiles[i];
    const rawBytes = budgetedReadBytes(item.id, limits.max_file_bytes);
    if (!rawBytes) {
      continue;
    }
    if (rawBytes.byteLength > limits.max_file_bytes) {
      overFileCapSkipped += 1;
      continue;
    }

    const digest = createHash('sha256').update(rawBytes).digest('hex').slice(0, 16);
    const text = decodeUtf8Text(rawBytes);
    const lines = countLines(text);
    const extracted = extractSourceReferences(toVirtualPath(item.id), text);

    const st = scanFs.statEntry?.(item.id);
    if (st && st.kind === 'file') {
      fileStats.set(item.id, { size: st.size, mtimeMs: st.mtimeMs });
    } else {
      fileStats.set(item.id, { size: rawBytes.byteLength, mtimeMs: 0 });
    }

    fileSet.add(item.id);
    files.push({
      id: item.id,
      ext: item.ext,
      bytes: rawBytes.byteLength,
      lines,
      parse_errors: extracted.parseErrors,
      digest,
      module: extracted.summary,
    });
    extractedByFile.set(item.id, extracted);
  }

  // Step 4: Resolve references using mutually exclusive 11-class priority order
  const edgeDedup = new Map<string, CodeGraphEdge>();
  const externalImporters = new Map<string, { importers: Set<string>; declared: ExternalDeclared }>();
  const unresolvedList: CodeGraphUnresolved[] = [];

  const recordExternal = (pkg: string, fromFile: string, declared: ExternalDeclared): void => {
    const cleanPkg = sanitizeDisplayText(pkg, CODE_LIMITS.maxSpecifierLength);
    if (!cleanPkg || isAbsolutePathLike(cleanPkg)) return;
    const existing = externalImporters.get(cleanPkg);
    if (existing) {
      existing.importers.add(fromFile);
      return;
    }
    if (externalImporters.size >= limits.max_external) {
      checkStop(`max_external (${limits.max_external}) reached`);
      return;
    }
    externalImporters.set(cleanPkg, { importers: new Set([fromFile]), declared });
  };

  const recordUnresolved = (
    from: string,
    specifier: string,
    cls: CodeGraphUnresolved['class'],
    line: number
  ): void => {
    if (unresolvedList.length >= limits.max_unresolved) {
      checkStop(`max_unresolved (${limits.max_unresolved}) reached`);
      return;
    }
    const cleanSpec =
      cls === 'absolute'
        ? '<absolute-path-removed>'
        : scrubMessage(specifier, scanFs.realRootPath, CODE_LIMITS.maxSpecifierLength);
    unresolvedList.push({
      from,
      specifier: cleanSpec,
      class: cls,
      line,
    });
  };

  const recordEdge = (edge: CodeGraphEdge): void => {
    const key = `${edge.from}\0${edge.to}\0${edge.kind}\0${edge.type_only ? '1' : '0'}\0${edge.line}`;
    if (edgeDedup.has(key)) return;
    if (edgeDedup.size >= limits.max_edges) {
      checkStop(`max_edges (${limits.max_edges}) reached`);
      return;
    }
    edgeDedup.set(key, edge);
  };

  // A workspace import names a package, not a path. Turn it into the files it
  // could mean and take the first one this scan actually read, so a candidate
  // that is not in the graph can never become an edge. Cached per specifier:
  // a monorepo repeats the same import thousands of times.
  const workspaceResolutionCache = new Map<string, string | null>();
  const resolveWorkspaceImport = (
    spec: string,
    pkg: WorkspaceManifest
  ): string | null => {
    const cacheKey = `${pkg.dir}\u0000${spec}`;
    const cached = workspaceResolutionCache.get(cacheKey);
    if (cached !== undefined) return cached;
    let hit: string | null = null;
    for (const candidate of workspaceCandidates(spec, pkg)) {
      if (fileSet.has(candidate)) {
        hit = candidate;
        break;
      }
      if (scanFs.exists(candidate) && !scanFs.isDir(candidate)) {
        hit = candidate;
        break;
      }
    }
    workspaceResolutionCache.set(cacheKey, hit);
    return hit;
  };

  for (let i = 0; i < files.length; i++) {
    if (i > 0 && i % 50 === 0) {
      await yieldEventLoop();
    }
    if (checkStop()) break;

    const file = files[i];
    const extracted = extractedByFile.get(file.id);
    if (!extracted) continue;

    const containingVirtual = toVirtualPath(file.id);
    const containingDir = path.posix.dirname(file.id);
    const relDir = containingDir === '.' ? '' : containingDir;

    for (const ref of extracted.references) {
      if (checkStop()) break;

      // Computed dynamic import: never guess a target
      if (ref.isComputedDynamic) {
        recordUnresolved(file.id, ref.specifier, 'computed-dynamic', ref.line);
        continue;
      }

      // Triple-slash /// <reference types="x" />
      if (ref.isTripleSlashTypes) {
        const pkgName = extractPackageName(ref.specifier);
        const decl: ExternalDeclared =
          pkgName === 'node' ? 'node-core' : (declaredDeps.get(pkgName) ?? 'undeclared');
        recordExternal(pkgName, file.id, decl);
        continue;
      }

      // Triple-slash /// <reference path="..." />
      if (ref.kind === 'triple-slash') {
        if (isAbsolutePathLike(ref.specifier)) {
          recordUnresolved(file.id, ref.specifier, 'absolute', ref.line);
          continue;
        }
        const joined = path.posix.normalize(
          relDir ? `${relDir}/${ref.specifier}` : ref.specifier
        );
        if (joined.startsWith('..')) {
          recordUnresolved(file.id, '<outside-root>', 'outside-root', ref.line);
          continue;
        }
        if (fileSet.has(joined)) {
          recordEdge({
            from: file.id,
            to: joined,
            kind: 'triple-slash',
            type_only: true,
            line: ref.line,
          });
        } else if (isDeclarationFileName(joined) && scanFs.exists(joined)) {
          declarationImports += 1;
        } else {
          recordUnresolved(file.id, ref.specifier, 'relative', ref.line);
        }
        continue;
      }

      const spec = ref.specifier;

      // (1) node: prefix or Node core module
      if (isNodeCoreSpecifier(spec)) {
        recordExternal(normalizeNodeCoreName(spec), file.id, 'node-core');
        continue;
      }

      // (7 early guard) Absolute specifier: never pass real OS absolute paths to resolver
      if (isAbsolutePathLike(spec)) {
        recordUnresolved(file.id, spec, 'absolute', ref.line);
        continue;
      }

      // Check relative path escaping root before calling TS resolver
      if (spec.startsWith('.')) {
        const targetNorm = path.posix.normalize(relDir ? `${relDir}/${spec}` : spec);
        if (targetNorm.startsWith('..') || targetNorm === '..') {
          recordUnresolved(file.id, '<outside-root>', 'outside-root', ref.line);
          continue;
        }
      }

      // Resolve with ts.resolveModuleName over ScanFs
      resolverCalls += 1;
      if (resolverCalls > limits.max_resolver_calls) {
        checkStop(`max_resolver_calls (${limits.max_resolver_calls}) reached`);
        break;
      }

      const packageConfig = getPackageConfig(relDir);
      const fileCompilerOptions = packageConfig ? packageConfig.options : compilerOptions;
      const fileUsesNodeNext = packageConfig ? packageConfig.usesNodeNext : usesNodeNext;

      let resolutionMode: ts.ResolutionMode = undefined;
      if (fileUsesNodeNext) {
        if (file.ext === '.cts' || file.ext === '.cjs' || ref.kind === 'require' || ref.kind === 'import-equals') {
          resolutionMode = ts.ModuleKind.CommonJS;
        } else if (file.ext === '.mts' || file.ext === '.mjs') {
          resolutionMode = ts.ModuleKind.ESNext;
        } else {
          resolutionMode =
            getNearestPkgType(relDir) === 'module'
              ? ts.ModuleKind.ESNext
              : ts.ModuleKind.CommonJS;
        }
      }

      const resolved = ts.resolveModuleName(
        spec,
        containingVirtual,
        fileCompilerOptions,
        resolutionHost,
        packageConfig ? packageConfig.cache : moduleResolutionCache,
        undefined,
        resolutionMode
      );

      const resolvedFileName = resolved.resolvedModule?.resolvedFileName;

      if (resolvedFileName) {
        const relTarget = fromVirtualPath(resolvedFileName);
        if (relTarget === null) {
          // (6) Resolved outside root
          recordUnresolved(file.id, '<outside-root>', 'outside-root', ref.line);
          continue;
        }

        // (3) Resolved into node_modules
        if (relTarget === 'node_modules' || relTarget.startsWith('node_modules/') || relTarget.includes('/node_modules/')) {
          const pkgName = extractPackageName(spec);
          const decl = declaredDeps.get(pkgName) ?? 'undeclared';
          recordExternal(pkgName, file.id, decl);
          continue;
        }

        // (2) Supported file inside root and in files
        if (fileSet.has(relTarget)) {
          recordEdge({
            from: file.id,
            to: relTarget,
            kind: ref.kind,
            type_only: ref.type_only,
            line: ref.line,
          });
          continue;
        }

        // (4) .d.ts inside root (outside node_modules)
        if (isDeclarationFileName(relTarget)) {
          declarationImports += 1;
          continue;
        }

        // (5) .json inside root
        if (relTarget.toLowerCase().endsWith('.json')) {
          jsonImports += 1;
          continue;
        }
      }

      // Check direct relative .json import even when resolveJsonModule is false
      if (spec.startsWith('.') && spec.toLowerCase().endsWith('.json')) {
        const jsonRel = path.posix.normalize(relDir ? `${relDir}/${spec}` : spec);
        if (!jsonRel.startsWith('..') && scanFs.exists(jsonRel) && !scanFs.isDir(jsonRel)) {
          jsonImports += 1;
          continue;
        }
      }

      // (8) Relative specifier not resolved
      if (spec.startsWith('.')) {
        recordUnresolved(file.id, spec, 'relative', ref.line);
        continue;
      }

      const pkgName = extractPackageName(spec);

      // (9) Workspace package (checked BEFORE declared/undeclared)
      const workspacePkg = workspaceMap.packages.get(pkgName);
      if (workspacePkg) {
        const resolvedRel = resolveWorkspaceImport(spec, workspacePkg);
        if (resolvedRel !== null) {
          if (fileSet.has(resolvedRel)) {
            recordEdge({
              from: file.id,
              to: resolvedRel,
              kind: ref.kind,
              type_only: ref.type_only,
              line: ref.line,
            });
            continue;
          }
          if (isDeclarationFileName(resolvedRel)) {
            declarationImports += 1;
            continue;
          }
          if (resolvedRel.toLowerCase().endsWith('.json')) {
            jsonImports += 1;
            continue;
          }
        }
        recordUnresolved(file.id, spec, 'workspace-package', ref.line);
        continue;
      }

      // (10) Bare specifier declared in root package.json
      const declaredKind = declaredDeps.get(pkgName);
      if (declaredKind) {
        recordExternal(pkgName, file.id, declaredKind);
        recordUnresolved(file.id, spec, 'bare-declared', ref.line);
        continue;
      }

      // (11) Any other bare specifier
      recordExternal(pkgName, file.id, 'undeclared');
      recordUnresolved(file.id, spec, 'bare-undeclared', ref.line);
    }
  }

  if (packageConfigsApplied.size > 0) {
    const applied = [...packageConfigsApplied].sort(compareLex);
    addWarning(
      `Resolution used ${applied.length} package tsconfig(s) in addition to the scan root: ${applied.slice(0, 5).join(', ')}${applied.length > 5 ? ', ...' : ''}.`
    );
  }

  // An empty graph must not look like a healthy one. A scan that resolved no
  // edge at all says so, because "nothing depends on anything" is never the
  // right reading of a graph that could not follow a single import.
  const resolvedEdgeCount = edgeDedup.size;
  if (files.length > 0 && resolvedEdgeCount === 0 && unresolvedList.length > 0) {
    addWarning(
      `No import edge resolved across ${files.length} scanned file(s) (${unresolvedList.length} import(s) unresolved). This graph is empty: it means the imports could not be followed, not that nothing depends on anything.`
    );
  } else if (
    files.length >= 50 &&
    resolvedEdgeCount > 0 &&
    resolvedEdgeCount * 20 < files.length
  ) {
    addWarning(
      `Only ${resolvedEdgeCount} import edge(s) resolved across ${files.length} scanned file(s) (${unresolvedList.length} unresolved). Coverage is low; treat this graph as incomplete.`
    );
  }

  if (overFileCapSkipped > 0) {
    addWarning(
      `Skipped ${overFileCapSkipped} file(s) exceeding the ${Math.round(limits.max_file_bytes / (1024 * 1024))} MiB per-file cap.`
    );
  }
  if (symlinksSkipped > 0) {
    addWarning(`Skipped ${symlinksSkipped} symlink(s) during scan.`);
  }
  if (!hasNodeModulesAtRoot && declaredDeps.size > 0) {
    // Helpful note when bare-declared unresolved entries exist without node_modules installed.
    if (unresolvedList.some((u) => u.class === 'bare-declared')) {
      addWarning(
        'node_modules is not present at root; declared packages appear as external and bare-declared unresolved.'
      );
    }
  }

  // Canonical sorting
  const sortedEdges = [...edgeDedup.values()].sort(compareEdges);
  const sortedExternal: CodeGraphExternal[] = [...externalImporters.entries()]
    .map(([pkg, info]) => ({
      package: pkg,
      importers: info.importers.size,
      declared: info.declared,
    }))
    .sort((a, b) => compareLex(a.package, b.package));
  const sortedUnresolved = unresolvedList.sort(compareUnresolved);
  const sortedUnsupported = [...unsupportedExtCounts.entries()]
    .map(([ext, count]) => ({ ext, count }))
    .sort((a, b) => compareLex(a.ext, b.ext));

  // Enforce total rows cap & serialized 25 MiB cap so output ALWAYS passes validateCodeGraph.
  const trimRowsToFit = (): void => {
    const countTotal = () =>
      files.length +
      sortedEdges.length +
      sortedExternal.length +
      sortedUnresolved.length +
      sortedUnsupported.length;

    if (countTotal() > CODE_LIMITS.maxTotalRows) {
      truncated = true;
      addWarning(`Total graph rows trimmed to ${CODE_LIMITS.maxTotalRows} cap.`);
      while (countTotal() > CODE_LIMITS.maxTotalRows && sortedUnresolved.length > 0) {
        sortedUnresolved.pop();
      }
      while (countTotal() > CODE_LIMITS.maxTotalRows && sortedEdges.length > 0) {
        sortedEdges.pop();
      }
    }
  };
  trimRowsToFit();

  const buildWarningsList = (): string[] => {
    if (rawWarnings.length <= CODE_LIMITS.maxWarnings) {
      return [...rawWarnings];
    }
    const extra = rawWarnings.length - CODE_LIMITS.maxWarnings;
    return [
      ...rawWarnings.slice(0, CODE_LIMITS.maxWarnings),
      `(+${extra} more warnings)`,
    ];
  };

  const buildGraphObj = (): CodeGraph => {
    const config: CodeGraphConfig = {
      tsconfig: configPath,
      tsconfig_errors: [...tsconfigErrors],
      paths_aliases_applied: pathsAliasesApplied,
      project_references_not_followed: [...projectRefsNotFollowed],
      workspaces_detected: workspacesDetected,
      workspace_packages: [...workspacePackageSet].sort(compareLex),
    };

    const stats = {
      files: files.length,
      edges: sortedEdges.length,
      type_only_edges: sortedEdges.filter((e) => e.type_only).length,
      dynamic_edges: sortedEdges.filter((e) => e.kind === 'dynamic-import').length,
      computed_dynamic: sortedUnresolved.filter((u) => u.class === 'computed-dynamic').length,
      unresolved: sortedUnresolved.length,
      parse_error_files: files.filter((f) => f.parse_errors > 0).length,
      declaration_imports: declarationImports,
      json_imports: jsonImports,
      truncated,
    };

    const rootLabelClean = scrubMessage(
      options.rootLabel ?? scanFs.root,
      scanFs.realRootPath,
      CODE_LIMITS.maxStringLength
    ) || 'project';

    const source: CodeGraphSource = options.source ?? { kind: 'local-folder' };
    const extractor = {
      name: CODE_EXTRACTOR_NAME,
      version: CODE_EXTRACTOR_VERSION,
      typescript: TYPESCRIPT_VERSION,
      node: options.fixedMeta ? 'fixed' : process.version,
    };

    const skipped = {
      symlinks: symlinksSkipped,
      over_file_cap: overFileCapSkipped,
      declaration_files: declarationFilesSkipped,
      unsupported_names: unsupportedNamesSkipped,
      unsupported: sortedUnsupported,
    };

    const baseWithoutId = {
      schema: CODEGRAPH_SCHEMA,
      root_label: rootLabelClean,
      source,
      extractor,
      config,
      files,
      edges: sortedEdges,
      external: sortedExternal,
      unresolved: sortedUnresolved,
      skipped,
      stats,
      limits,
    };

    const graph_id = computeCodeGraphId(baseWithoutId);
    return {
      schema: CODEGRAPH_SCHEMA,
      graph_id,
      root_label: rootLabelClean,
      source,
      scanned_at: options.fixedMeta
        ? '1970-01-01T00:00:00.000Z'
        : new Date(nowFn()).toISOString(),
      extractor,
      config,
      files,
      edges: sortedEdges,
      external: sortedExternal,
      unresolved: sortedUnresolved,
      skipped,
      stats,
      limits,
      warnings: buildWarningsList(),
    };
  };

  let graph = buildGraphObj();

  // Final serialized size check (25 MiB cap): trim unresolved/edges if needed so graph is ALWAYS loadable.
  while (Buffer.byteLength(JSON.stringify(graph), 'utf8') > limits.max_serialized_bytes) {
    truncated = true;
    addWarning(`Serialized graph trimmed to stay under ${limits.max_serialized_bytes} bytes.`);
    if (sortedUnresolved.length > 0) {
      sortedUnresolved.splice(Math.floor(sortedUnresolved.length / 2));
    } else if (sortedEdges.length > 0) {
      sortedEdges.splice(Math.floor(sortedEdges.length / 2));
    } else if (files.length > 0) {
      const keepCount = Math.floor(files.length / 2);
      files.splice(keepCount);
      const remainingIds = new Set(files.map((f) => f.id));
      for (let k = sortedEdges.length - 1; k >= 0; k--) {
        if (!remainingIds.has(sortedEdges[k].from) || !remainingIds.has(sortedEdges[k].to)) {
          sortedEdges.splice(k, 1);
        }
      }
      for (let k = sortedUnresolved.length - 1; k >= 0; k--) {
        if (!remainingIds.has(sortedUnresolved[k].from)) {
          sortedUnresolved.splice(k, 1);
        }
      }
    } else {
      break;
    }
    graph = buildGraphObj();
  }

  return { graph, walkedDirs, fileStats };
}
