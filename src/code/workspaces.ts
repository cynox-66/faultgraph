import type { ScanFsEntry } from './fs.js';

/**
 * Workspace packages: the import edge that crosses a package boundary.
 *
 * A monorepo imports its own packages by name (`@acme/lib/server-only/x`), not
 * by relative path. Nothing in `node_modules` answers that specifier until the
 * workspace is installed, so a scan of a fresh checkout used to classify every
 * one of those imports as `workspace-package` and stop there: on documenso that
 * was most of the cross-package graph.
 *
 * This module builds a name -> directory map from the workspace list (both
 * `package.json` `workspaces` and `pnpm-workspace.yaml`, because pnpm-only
 * monorepos have no `workspaces` field at all) and turns a specifier into an
 * ordered list of candidate files inside the repository. It resolves nothing
 * itself: the caller probes the candidates against the files it actually
 * scanned, so a candidate that is not in the graph can never become an edge.
 *
 * What it deliberately does not do is guess. A package whose `exports`/`main`/
 * `types` all point at build output that is not in the checkout (a generated
 * SDK, `prisma generate`) stays unresolved, because there is no file to point
 * at. A specifier it cannot map keeps the `workspace-package` class it had
 * before, which is the honest answer: "not followed", not "nothing depends".
 */

export interface WorkspaceManifest {
  /** The package name its own importers use. */
  name: string;
  /** Repository-relative POSIX directory of the package. */
  dir: string;
  /** The parsed package.json, read for `exports`, `types`, `module` and `main`. */
  json: Record<string, unknown>;
}

export interface WorkspaceMap {
  packages: Map<string, WorkspaceManifest>;
  detected: boolean;
  /** Which manifests declared the workspace list. */
  sources: Array<'package.json' | 'pnpm-workspace.yaml'>;
  /** The raw globs, in the order they were declared, for reporting. */
  patterns: string[];
  /** A cap stopped the directory walk, so some packages may be missing. */
  truncated: boolean;
}

export interface WorkspaceFs {
  list(dir: string): ScanFsEntry[];
  /** Reads one file as UTF-8 text, or null when missing/too large/unreadable. */
  readText(relPath: string): string | null;
  isDir(dir: string): boolean;
}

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

/** Bounds: a workspace list is data from the repository, so it is walked within limits. */
const MAX_WORKSPACE_PACKAGES = 500;
const MAX_WORKSPACE_DIRS = 4000;
const MAX_WORKSPACE_PATTERNS = 200;
const MAX_GLOB_DEPTH = 8;

const SOURCE_EXTENSIONS = new Set<string>([
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
]);

/** Probe order for a specifier with no extension, most-specific first. */
const PROBE_EXTENSIONS: readonly string[] = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.d.ts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
];

/**
 * NodeNext-style sources import `./x.js` and mean `./x.ts`. Each entry lists the
 * extensions to try for a target that already ends in that extension, source
 * before build output, because the graph only ever points at files in the repo.
 */
const EXTENSION_SUBSTITUTIONS: Record<string, readonly string[]> = {
  '.js': ['.ts', '.tsx', '.d.ts', '.js'],
  '.jsx': ['.tsx', '.ts', '.d.ts', '.jsx'],
  '.mjs': ['.mts', '.d.mts', '.mjs'],
  '.cjs': ['.cts', '.d.cts', '.cjs'],
};

/**
 * Conditions in the order this scan prefers them. A runtime file is preferred
 * over a `.d.ts`, because a `.d.ts` is counted as a declaration import rather
 * than a graph edge and would silently drop a real dependency.
 */
const CONDITION_ORDER: readonly string[] = ['import', 'module', 'node', 'require', 'default', 'types'];

function stripYamlComment(line: string): string {
  let quote: string | null = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function unquote(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length >= 2) {
    const first = trimmed[0];
    const last = trimmed[trimmed.length - 1];
    if ((first === '"' || first === "'") && first === last) {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

/**
 * Reads the `packages:` list out of a `pnpm-workspace.yaml` without a YAML
 * dependency. Only the block scalar list form is supported, which is what pnpm
 * documents and what every real workspace file uses.
 */
export function parsePnpmWorkspacePatterns(text: string): string[] {
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of text.split(/\r?\n/)) {
    const line = stripYamlComment(rawLine);
    if (line.trim().length === 0) continue;
    const indent = line.length - line.trimStart().length;
    const trimmed = line.trim();
    if (indent === 0) {
      const key = trimmed.replace(/:.*$/, '').trim();
      inPackages = key === 'packages';
      continue;
    }
    if (!inPackages) continue;
    if (!trimmed.startsWith('-')) continue;
    const item = unquote(trimmed.slice(1));
    if (item) patterns.push(item);
  }
  return patterns;
}

function workspacePatternsFromManifest(manifest: Record<string, unknown> | null): string[] {
  if (!manifest) return [];
  const raw = manifest.workspaces;
  if (Array.isArray(raw)) {
    return raw.filter((p): p is string => typeof p === 'string');
  }
  if (typeof raw === 'object' && raw !== null && !Array.isArray(raw)) {
    const packages = (raw as Record<string, unknown>).packages;
    if (Array.isArray(packages)) {
      return packages.filter((p): p is string => typeof p === 'string');
    }
  }
  return [];
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function normalizePattern(pattern: string): string | null {
  const trimmed = unquote(pattern).replace(/\\/g, '/').trim();
  if (!trimmed || trimmed.startsWith('!')) return null;
  const stripped = trimmed.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!stripped) return null;
  if (stripped.startsWith('/')) return null;
  const segments = stripped.split('/').filter((s) => s.length > 0 && s !== '.');
  if (segments.length === 0) return null;
  if (segments.some((s) => s === '..')) return null;
  return segments.join('/');
}

interface WalkBudget {
  dirsVisited: number;
  truncated: boolean;
}

function childDirs(fs: WorkspaceFs, dir: string): string[] {
  const entries = fs.list(dir);
  const out: string[] = [];
  for (const entry of entries) {
    if (entry.kind !== 'dir') continue;
    if (IGNORED_DIRS.has(entry.name)) continue;
    out.push(dir ? `${dir}/${entry.name}` : entry.name);
  }
  return out;
}

function walkDescendantDirs(fs: WorkspaceFs, base: string, budget: WalkBudget): string[] {
  const found: string[] = [];
  const queue: Array<{ dir: string; depth: number }> = [{ dir: base, depth: 0 }];
  while (queue.length > 0) {
    const item = queue.shift();
    if (!item) break;
    found.push(item.dir);
    if (item.depth >= MAX_GLOB_DEPTH) continue;
    for (const child of childDirs(fs, item.dir)) {
      budget.dirsVisited += 1;
      if (budget.dirsVisited > MAX_WORKSPACE_DIRS) {
        budget.truncated = true;
        return found;
      }
      queue.push({ dir: child, depth: item.depth + 1 });
    }
  }
  return found;
}

function expandWorkspacePattern(
  fs: WorkspaceFs,
  pattern: string,
  budget: WalkBudget
): string[] {
  const segments = pattern.split('/');
  let current: string[] = [''];

  for (const segment of segments) {
    if (budget.dirsVisited > MAX_WORKSPACE_DIRS) {
      budget.truncated = true;
      break;
    }
    const next: string[] = [];
    for (const base of current) {
      if (segment === '**') {
        for (const dir of walkDescendantDirs(fs, base, budget)) next.push(dir);
        continue;
      }
      if (segment.includes('*')) {
        const re = new RegExp(`^${segment.split('*').map(escapeRegExp).join('[^/]*')}$`);
        for (const child of childDirs(fs, base)) {
          const name = child.slice(child.lastIndexOf('/') + 1);
          if (re.test(name)) next.push(child);
        }
        continue;
      }
      const candidate = base ? `${base}/${segment}` : segment;
      if (fs.isDir(candidate)) next.push(candidate);
    }
    current = next;
  }

  return current;
}

function parseManifest(text: string | null): Record<string, unknown> | null {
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

export interface BuildWorkspaceMapOptions {
  /** Parsed root package.json, when the scan read one. */
  rootManifest?: Record<string, unknown> | null;
  /** Whether the workspace list should also be read from pnpm-workspace.yaml. */
  readPnpmWorkspace?: boolean;
}

/**
 * Maps every workspace package name to its directory and manifest.
 *
 * Both declaration styles are read because they are disjoint in practice:
 * documenso declares `workspaces` in package.json, while immich, formbricks and
 * supabase only have `pnpm-workspace.yaml` and no `workspaces` field at all.
 */
export function buildWorkspaceMap(
  fs: WorkspaceFs,
  options: BuildWorkspaceMapOptions = {}
): WorkspaceMap {
  const patterns: string[] = [];
  const sources: Array<'package.json' | 'pnpm-workspace.yaml'> = [];

  const manifestPatterns = workspacePatternsFromManifest(options.rootManifest ?? null);
  if (manifestPatterns.length > 0) {
    sources.push('package.json');
    patterns.push(...manifestPatterns);
  }

  if (options.readPnpmWorkspace !== false) {
    const yamlPatterns = parsePnpmWorkspacePatterns(fs.readText('pnpm-workspace.yaml') ?? '');
    if (yamlPatterns.length > 0) {
      sources.push('pnpm-workspace.yaml');
      patterns.push(...yamlPatterns);
    }
  }

  const seenPatterns = new Set<string>();
  const normalized: string[] = [];
  for (const raw of patterns) {
    if (normalized.length >= MAX_WORKSPACE_PATTERNS) break;
    const pattern = normalizePattern(raw);
    if (!pattern || seenPatterns.has(pattern)) continue;
    seenPatterns.add(pattern);
    normalized.push(pattern);
  }

  const packages = new Map<string, WorkspaceManifest>();
  const budget: WalkBudget = { dirsVisited: 0, truncated: false };

  for (const pattern of normalized) {
    const dirs = expandWorkspacePattern(fs, pattern, budget).sort();
    for (const dir of dirs) {
      if (packages.size >= MAX_WORKSPACE_PACKAGES) {
        budget.truncated = true;
        break;
      }
      const manifestPath = dir ? `${dir}/package.json` : 'package.json';
      const manifest = parseManifest(fs.readText(manifestPath));
      if (!manifest) continue;
      const name = typeof manifest.name === 'string' ? manifest.name.trim() : '';
      if (!name) continue;
      if (packages.has(name)) continue;
      packages.set(name, { name, dir, json: manifest });
    }
    if (budget.truncated) break;
  }

  return {
    packages,
    detected: normalized.length > 0,
    sources,
    patterns: normalized,
    truncated: budget.truncated,
  };
}

/** The package name a bare specifier starts with (`@scope/name` or `name`). */
export function packageNameOf(specifier: string): string {
  if (specifier.startsWith('@')) {
    const parts = specifier.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : specifier;
  }
  const slash = specifier.indexOf('/');
  return slash === -1 ? specifier : specifier.slice(0, slash);
}

function resolveConditions(value: unknown): string | null {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    for (const item of value) {
      const resolved = resolveConditions(item);
      if (resolved) return resolved;
    }
    return null;
  }
  if (typeof value !== 'object' || value === null) return null;
  const obj = value as Record<string, unknown>;
  for (const condition of CONDITION_ORDER) {
    if (Object.prototype.hasOwnProperty.call(obj, condition)) {
      const resolved = resolveConditions(obj[condition]);
      if (resolved) return resolved;
    }
  }
  for (const key of Object.keys(obj)) {
    const resolved = resolveConditions(obj[key]);
    if (resolved) return resolved;
  }
  return null;
}

/** Matches one subpath (`"."` or `"./x"`) against an `exports` field. */
function matchExportsField(exportsField: unknown, subpath: string): string | null {
  if (typeof exportsField === 'string') {
    return subpath === '.' ? exportsField : null;
  }
  if (Array.isArray(exportsField)) {
    for (const item of exportsField) {
      const resolved = matchExportsField(item, subpath);
      if (resolved) return resolved;
    }
    return null;
  }
  if (typeof exportsField !== 'object' || exportsField === null) return null;

  const obj = exportsField as Record<string, unknown>;
  const keys = Object.keys(obj);
  const isSubpathMap = keys.some((key) => key === '.' || key.startsWith('./'));
  if (!isSubpathMap) {
    return subpath === '.' ? resolveConditions(obj) : null;
  }

  if (Object.prototype.hasOwnProperty.call(obj, subpath)) {
    const resolved = resolveConditions(obj[subpath]);
    if (resolved) return resolved;
  }

  let bestKey: string | null = null;
  let bestStar = '';
  for (const key of keys) {
    const starIndex = key.indexOf('*');
    if (starIndex === -1) continue;
    const prefix = key.slice(0, starIndex);
    const suffix = key.slice(starIndex + 1);
    if (!subpath.startsWith(prefix) || !subpath.endsWith(suffix)) continue;
    if (subpath.length < prefix.length + suffix.length) continue;
    if (bestKey !== null && prefix.length <= bestKey.indexOf('*')) continue;
    bestKey = key;
    bestStar = subpath.slice(prefix.length, subpath.length - suffix.length);
  }
  if (bestKey !== null) {
    const resolved = resolveConditions(obj[bestKey]);
    if (resolved) return resolved.split('*').join(bestStar);
  }
  return null;
}

function joinRel(dir: string, target: string): string | null {
  const cleaned = target.replace(/\\/g, '/').replace(/^\.\//, '');
  const joined = dir ? `${dir}/${cleaned}` : cleaned;
  const parts: string[] = [];
  for (const segment of joined.split('/')) {
    if (!segment || segment === '.') continue;
    if (segment === '..') return null;
    parts.push(segment);
  }
  return parts.join('/');
}

function extensionCandidates(target: string): string[] {
  const out: string[] = [];
  const dotIndex = target.lastIndexOf('/') === -1 ? target.lastIndexOf('.') : Math.max(target.lastIndexOf('.'), target.lastIndexOf('/'));
  const slashIndex = target.lastIndexOf('/');
  const ext = dotIndex > slashIndex ? target.slice(dotIndex).toLowerCase() : '';

  if (ext === '.json') {
    out.push(target);
    return out;
  }
  if (SOURCE_EXTENSIONS.has(ext)) {
    const substitutions = EXTENSION_SUBSTITUTIONS[ext];
    if (substitutions) {
      for (const alt of substitutions) out.push(`${target.slice(0, -ext.length)}${alt}`);
    }
    out.push(target);
    return out;
  }
  for (const probe of PROBE_EXTENSIONS) out.push(`${target}${probe}`);
  for (const probe of PROBE_EXTENSIONS) out.push(`${target}/index${probe}`);
  return out;
}

/**
 * Every file this specifier could name inside the repository, best first.
 *
 * The caller probes these against the files it actually scanned, so an entry
 * that does not exist can never become an edge. Order: the `exports` target for
 * the exact subpath, then the package's `types`/`module`/`main` entry for a
 * root import, then the subpath itself, each expanded into extension variants.
 */
export function workspaceCandidates(specifier: string, pkg: WorkspaceManifest): string[] {
  const name = pkg.name;
  let subpath: string;
  if (specifier === name) {
    subpath = '.';
  } else if (specifier.startsWith(`${name}/`)) {
    subpath = `./${specifier.slice(name.length + 1)}`;
  } else {
    return [];
  }

  const targets: string[] = [];
  const exportsField = pkg.json.exports;
  if (exportsField !== undefined && exportsField !== null) {
    const matched = matchExportsField(exportsField, subpath);
    if (matched) targets.push(matched);
  }

  if (subpath === '.') {
    for (const field of ['types', 'module', 'main'] as const) {
      const value = pkg.json[field];
      if (typeof value === 'string' && value.trim()) targets.push(value.trim());
    }
    targets.push('index');
  } else {
    targets.push(subpath.slice(2));
  }

  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const target of targets) {
    const joined = joinRel(pkg.dir, target);
    if (joined === null) continue;
    for (const candidate of extensionCandidates(joined)) {
      if (seen.has(candidate)) continue;
      seen.add(candidate);
      candidates.push(candidate);
    }
  }
  return candidates;
}
