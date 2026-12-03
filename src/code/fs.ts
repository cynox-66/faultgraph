import fs from 'node:fs';
import path from 'node:path';

export interface ScanFsEntry {
  name: string;
  kind: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
}

export interface ScanFsStat {
  kind: 'file' | 'dir' | 'symlink' | 'other';
  size: number;
  mtimeMs: number;
}

export interface ScanFs {
  /** Display label only (folder base name or owner/repo). Never an absolute path. */
  root: string;
  /** Optional realpath of the root used only for scrubbing diagnostics (never stored in graph). */
  readonly realRootPath?: string;
  list(dir: string): ScanFsEntry[];
  /** Reads at most maxBytes + 1 bytes; returns null if missing, symlink, non-regular, or outside root. */
  readBytes(relPath: string, maxBytes: number): Uint8Array | null;
  /** Decodes UTF-8 from readBytes (strips BOM, replaces invalid bytes); returns null if missing or > maxBytes. */
  readText(relPath: string, maxBytes: number): string | null;
  exists(relPath: string): boolean;
  isDir(relPath: string): boolean;
  /** Optional metadata helper used for MCP staleness checks (size + mtimeMs only). */
  statEntry?(relPath: string): ScanFsStat | null;
}

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export function decodeUtf8Text(bytes: Uint8Array): string {
  const decoded = utf8Decoder.decode(bytes);
  return decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
}

function normalizeRelPosix(relPath: string): string | null {
  if (relPath === '' || relPath === '.') return '';
  if (
    relPath.startsWith('/') ||
    relPath.startsWith('\\') ||
    /^[A-Za-z]:[/\\]/.test(relPath) ||
    relPath.includes('\0')
  ) {
    return null;
  }
  const parts = relPath.split('/').filter((seg) => seg.length > 0 && seg !== '.');
  for (const seg of parts) {
    if (seg === '..' || seg.includes('\\')) {
      return null;
    }
  }
  return parts.join('/');
}

export interface NodeFsOptions {
  rootLabel?: string;
  onSymlinkOrRace?: (relPath: string) => void;
}

/**
 * Read-only local filesystem adapter rooted at `rootDir`.
 * Resolves the root realpath once, rejects absolute paths and `..` segments,
 * checks every path component via `lstatSync` to avoid following symlinks, and opens files
 * with `O_NOFOLLOW` where available plus `fstatSync` regular-file verification.
 *
 * Best effort only against concurrent modification: not a sandbox against hostile local processes.
 */
export function nodeFs(rootDir: string, options: NodeFsOptions = {}): ScanFs {
  const realRoot = fs.realpathSync(rootDir);
  const rootStat = fs.statSync(realRoot);
  if (!rootStat.isDirectory()) {
    throw new Error('Scan root is not a directory.');
  }

  const label = options.rootLabel ?? (path.basename(realRoot) || 'root');
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0);

  function resolveSafe(
    relPath: string
  ): { fullPath: string; relNorm: string } | null {
    const relNorm = normalizeRelPosix(relPath);
    if (relNorm === null) return null;
    if (relNorm === '') return { fullPath: realRoot, relNorm: '' };

    const segments = relNorm.split('/');
    let cur = realRoot;
    for (let i = 0; i < segments.length; i++) {
      cur = path.join(cur, segments[i]);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(cur);
      } catch {
        return null;
      }
      if (st.isSymbolicLink()) {
        options.onSymlinkOrRace?.(segments.slice(0, i + 1).join('/'));
        return null;
      }
      if (i < segments.length - 1 && !st.isDirectory()) {
        return null;
      }
    }
    return { fullPath: cur, relNorm };
  }

  function list(dir: string): ScanFsEntry[] {
    const resolved = resolveSafe(dir);
    if (!resolved) return [];

    let dirents: fs.Dirent[];
    try {
      dirents = fs.readdirSync(resolved.fullPath, { withFileTypes: true });
    } catch {
      return [];
    }

    const entries: ScanFsEntry[] = [];
    for (const d of dirents) {
      const childFull = path.join(resolved.fullPath, d.name);
      if (d.isSymbolicLink()) {
        entries.push({ name: d.name, kind: 'symlink', size: 0 });
        continue;
      }
      let st: fs.Stats;
      try {
        st = fs.lstatSync(childFull);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        entries.push({ name: d.name, kind: 'symlink', size: 0 });
      } else if (st.isDirectory()) {
        entries.push({ name: d.name, kind: 'dir', size: 0 });
      } else if (st.isFile()) {
        entries.push({ name: d.name, kind: 'file', size: st.size });
      } else {
        entries.push({ name: d.name, kind: 'other', size: 0 });
      }
    }
    return entries;
  }

  function readBytes(relPath: string, maxBytes: number): Uint8Array | null {
    const resolved = resolveSafe(relPath);
    if (!resolved || resolved.relNorm === '') return null;

    let fd: number;
    try {
      fd = fs.openSync(resolved.fullPath, openFlags);
    } catch (err: unknown) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (code === 'ELOOP') {
        options.onSymlinkOrRace?.(resolved.relNorm);
      }
      return null;
    }

    try {
      const st = fs.fstatSync(fd);
      if (!st.isFile()) {
        return null;
      }
      const cap = Math.max(0, Math.floor(maxBytes)) + 1;
      const buf = Buffer.allocUnsafe(Math.min(cap, Math.max(1, st.size + 1)));
      let offset = 0;
      while (offset < cap) {
        const toRead = Math.min(65_536, cap - offset);
        if (offset + toRead > buf.length) {
          // File grew after fstat; allocate exact cap buffer once.
          const grown = Buffer.allocUnsafe(cap);
          buf.copy(grown, 0, 0, offset);
          let grownOffset = offset;
          while (grownOffset < cap) {
            const n = fs.readSync(fd, grown, grownOffset, cap - grownOffset, null);
            if (n <= 0) break;
            grownOffset += n;
          }
          return new Uint8Array(grown.buffer, grown.byteOffset, grownOffset);
        }
        const n = fs.readSync(fd, buf, offset, toRead, null);
        if (n <= 0) break;
        offset += n;
      }
      return new Uint8Array(buf.buffer, buf.byteOffset, offset);
    } catch {
      return null;
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors on read-only descriptor.
      }
    }
  }

  function readText(relPath: string, maxBytes: number): string | null {
    const bytes = readBytes(relPath, maxBytes);
    if (!bytes || bytes.byteLength > maxBytes) return null;
    return decodeUtf8Text(bytes);
  }

  function exists(relPath: string): boolean {
    const resolved = resolveSafe(relPath);
    if (!resolved) return false;
    try {
      const st = fs.lstatSync(resolved.fullPath);
      return !st.isSymbolicLink() && (st.isFile() || st.isDirectory());
    } catch {
      return false;
    }
  }

  function isDir(relPath: string): boolean {
    const resolved = resolveSafe(relPath);
    if (!resolved) return false;
    try {
      const st = fs.lstatSync(resolved.fullPath);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  }

  function statEntry(relPath: string): ScanFsStat | null {
    const resolved = resolveSafe(relPath);
    if (!resolved) return null;
    try {
      const st = fs.lstatSync(resolved.fullPath);
      if (st.isSymbolicLink()) return { kind: 'symlink', size: 0, mtimeMs: st.mtimeMs };
      if (st.isDirectory()) return { kind: 'dir', size: 0, mtimeMs: st.mtimeMs };
      if (st.isFile()) return { kind: 'file', size: st.size, mtimeMs: st.mtimeMs };
      return { kind: 'other', size: 0, mtimeMs: st.mtimeMs };
    } catch {
      return null;
    }
  }

  return {
    root: label,
    realRootPath: realRoot,
    list,
    readBytes,
    readText,
    exists,
    isDir,
    statEntry,
  };
}
