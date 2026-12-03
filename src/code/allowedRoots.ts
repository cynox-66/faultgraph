import fs from 'node:fs';
import path from 'node:path';
import { sanitizeDisplayText } from './validate.js';

export function isFilesystemRoot(p: string): boolean {
  const parsed = path.parse(p);
  return p === parsed.root;
}

/**
 * Resolves configured root directories, skipping missing/unreadable entries,
 * non-directories, and filesystem roots, preserving first-seen order.
 */
export function resolveAllowedRoots(rawRoots: readonly string[]): string[] {
  const resolved: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawRoots) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    try {
      const real = fs.realpathSync(path.resolve(trimmed));
      if (isFilesystemRoot(real)) continue;
      if (!fs.statSync(real).isDirectory()) continue;
      if (!seen.has(real)) {
        seen.add(real);
        resolved.push(real);
      }
    } catch {
      // Skip unreadable or missing allowed roots at startup.
    }
  }
  return resolved;
}

/**
 * Parses repeatable `--allow-root <dir>` CLI flags and `FAULTLINE_ALLOWED_ROOTS`
 * environment variable (delimited by `path.delimiter`).
 */
export function parseAllowedRootsArgs(
  argv: readonly string[],
  envValue: string | undefined = process.env.FAULTLINE_ALLOWED_ROOTS
): string[] {
  const roots: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--allow-root' && argv[i + 1]) {
      roots.push(argv[i + 1]);
      i += 1;
    }
  }
  const envRoots = envValue?.trim();
  if (envRoots) {
    for (const part of envRoots.split(path.delimiter)) {
      const trimmed = part.trim();
      if (trimmed) roots.push(trimmed);
    }
  }
  return roots;
}

export function isInsideRoot(targetReal: string, allowedReal: string): boolean {
  if (targetReal === allowedReal) return true;
  const prefix = allowedReal.endsWith(path.sep)
    ? allowedReal
    : `${allowedReal}${path.sep}`;
  return targetReal.startsWith(prefix);
}

/**
 * Verifies no path segment between `allowedReal` and `candidate` is a symlink.
 */
export function assertNoSymlinkBetween(allowedReal: string, candidate: string): void {
  const relCandidate = path.relative(allowedReal, candidate);
  if (!relCandidate || relCandidate.startsWith('..') || path.isAbsolute(relCandidate)) {
    return;
  }
  const parts = relCandidate.split(path.sep).filter(Boolean);
  let cur = allowedReal;
  for (const part of parts) {
    cur = path.join(cur, part);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) {
        throw new Error('Requested path traverses a symlink, which is not permitted.');
      }
    } catch (err) {
      if (err instanceof Error && err.message.includes('symlink')) throw err;
      break;
    }
  }
}

export function resolveRequestedScanDir(
  requestedPath: string,
  rootIndex: number | undefined,
  allowedRoots: readonly string[]
): { targetReal: string; rootLabel: string } {
  const trimmed = requestedPath.trim();
  if (!trimmed) {
    throw new Error('Requested scan path must not be empty.');
  }

  let candidate: string;
  if (path.isAbsolute(trimmed)) {
    candidate = path.resolve(trimmed);
  } else {
    const idx = rootIndex ?? 0;
    if (!Number.isInteger(idx) || idx < 0 || idx >= allowedRoots.length) {
      throw new Error(`Invalid root_index ${String(rootIndex)}.`);
    }
    const baseRoot = allowedRoots[idx];
    const joined = path.resolve(baseRoot, trimmed);
    if (!isInsideRoot(joined, baseRoot)) {
      throw new Error('Requested path escapes allowed root.');
    }
    candidate = joined;
  }

  let targetReal: string;
  try {
    targetReal = fs.realpathSync(candidate);
  } catch {
    throw new Error('Requested folder does not exist or is not readable.');
  }

  if (isFilesystemRoot(targetReal)) {
    throw new Error('Scanning the filesystem root is not permitted.');
  }

  const matchingRoot = allowedRoots.find((r) => isInsideRoot(targetReal, r));
  if (!matchingRoot) {
    throw new Error('Requested folder is outside the configured allowed roots.');
  }

  assertNoSymlinkBetween(matchingRoot, candidate);

  let st: fs.Stats;
  try {
    st = fs.statSync(targetReal);
  } catch {
    throw new Error('Requested folder is not accessible.');
  }
  if (!st.isDirectory()) {
    throw new Error('Requested path is not a directory.');
  }

  const label = sanitizeDisplayText(path.basename(targetReal) || 'project', 120);
  return { targetReal, rootLabel: label };
}

/**
 * Resolves an optional relative POSIX subpath inside one pre-resolved allowed root
 * for the companion server, rejecting absolute forms, `..`, backslashes, control chars,
 * and symlinks leaving or traversing within the root.
 */
export function resolveAllowedSubpath(
  rootReal: string,
  subpath?: string
): { targetReal: string; rootLabel: string } {
  const rootBase = sanitizeDisplayText(path.basename(rootReal) || 'project', 80);
  const raw = subpath?.trim() ?? '';
  if (!raw || raw === '.') {
    return { targetReal: rootReal, rootLabel: rootBase };
  }

  if (
    raw.startsWith('/') ||
    raw.startsWith('\\') ||
    raw.includes('\\') ||
    /[\x00-\x1f\x7f]/.test(raw) ||
    /^[A-Za-z]:/.test(raw)
  ) {
    throw new Error('Subpath must be a clean relative POSIX path.');
  }

  const normalized = raw.replace(/\/+$/, '');
  const segments = normalized.split('/').filter(Boolean);
  if (segments.some((s) => s === '..' || s === '.')) {
    throw new Error('Subpath cannot contain parent traversal or dot segments.');
  }

  const candidate = path.resolve(rootReal, ...segments);
  if (!isInsideRoot(candidate, rootReal)) {
    throw new Error('Subpath escapes allowed root.');
  }

  assertNoSymlinkBetween(rootReal, candidate);

  let targetReal: string;
  try {
    targetReal = fs.realpathSync(candidate);
  } catch {
    throw new Error('Requested subfolder does not exist or is not readable.');
  }

  if (isFilesystemRoot(targetReal) || !isInsideRoot(targetReal, rootReal)) {
    throw new Error('Requested subfolder is outside the allowed root.');
  }

  let st: fs.Stats;
  try {
    st = fs.statSync(targetReal);
  } catch {
    throw new Error('Requested subfolder is not accessible.');
  }
  if (!st.isDirectory()) {
    throw new Error('Requested subfolder is not a directory.');
  }

  const label = sanitizeDisplayText(`${rootBase}/${segments.join('/')}`, 120);
  return { targetReal, rootLabel: label };
}

export function scrubPublicText(raw: string, realRoot?: string): string {
  let out = raw;
  if (realRoot) {
    const esc = realRoot.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    out = out.replace(new RegExp(esc, 'g'), '<root>');
  }
  out = out.replace(/file:\/\/[^\s'"`)]+/gi, '<path>');
  out = out.replace(/[A-Za-z]:\\[^\s'"`)]+/g, '<path>');
  out = out.replace(
    /(^|[\s'"`(])\/(?:Users|home|var|tmp|etc|opt|usr|System|Library|private|mnt|root|srv|proc|Volumes)\/[^\s'"`)]*/g,
    '$1<path>'
  );
  return out.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, '');
}
