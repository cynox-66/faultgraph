import path from 'node:path';
import zlib from 'node:zlib';
import type { ScanFs, ScanFsEntry } from '../code/fs.js';
import { CODE_LIMITS } from '../code/limits.js';
import type { PreparedZipArchive, PreparedZipEntry, ZipSkippedByReason } from './zipReader.js';

const MAX_CONFIG_CACHE_BYTES = 8 * 1024 * 1024; // 8 MiB
const MAX_CONFIG_CACHE_ENTRIES = 256;

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

export interface ZipFsCounters {
  inflate_calls: number;
  skipped_by_reason: ZipSkippedByReason;
  size_mismatch: number;
  corrupt: number;
  budget_refused: number;
}

export interface ZipScanFs extends ScanFs {
  getCounters(): ZipFsCounters;
}

function isCacheableConfigFile(relPath: string): boolean {
  const base = path.posix.basename(relPath).toLowerCase();
  if (base === 'package.json') return true;
  if (base === 'tsconfig.json' || base === 'jsconfig.json') return true;
  return (
    (base.startsWith('tsconfig.') || base.startsWith('jsconfig.')) &&
    base.endsWith('.json')
  );
}

function decodeText(bytes: Uint8Array): string {
  const decoded = utf8Decoder.decode(bytes);
  return decoded.charCodeAt(0) === 0xfeff ? decoded.slice(1) : decoded;
}

function normalizeLookupPath(relPath: string): string | null {
  if (!relPath || relPath === '.') return '';
  const cleaned = relPath.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) return '';
  const parts = cleaned.split('/');
  for (const part of parts) {
    if (!part || part === '.' || part === '..') return null;
  }
  return parts.join('/');
}

/**
 * Synchronous, lazy, bounded in-memory ScanFs over a PreparedZipArchive.
 * Inflates only the entries requested by scanCodebase via zlib.inflateRawSync with maxOutputLength.
 */
export function createZipFs(
  archive: PreparedZipArchive,
  rootLabel: string,
  maxBudgetBytes: number = CODE_LIMITS.maxTotalBytesRead
): ZipScanFs {
  const dirChildren = new Map<string, Map<string, ScanFsEntry>>();
  const dirSet = new Set<string>(['']);
  const entryByPath = new Map<string, PreparedZipEntry>();

  const ensureDir = (dirPath: string): Map<string, ScanFsEntry> => {
    let map = dirChildren.get(dirPath);
    if (!map) {
      map = new Map<string, ScanFsEntry>();
      dirChildren.set(dirPath, map);
    }
    dirSet.add(dirPath);
    return map;
  };

  ensureDir('');

  for (const entry of archive.entries) {
    entryByPath.set(entry.relPath, entry);
    const parts = entry.relPath.split('/');
    let curDir = '';
    for (let i = 0; i < parts.length - 1; i++) {
      const seg = parts[i];
      const childDir = curDir ? `${curDir}/${seg}` : seg;
      const parentChildren = ensureDir(curDir);
      if (!parentChildren.has(seg)) {
        parentChildren.set(seg, { name: seg, kind: 'dir', size: 0 });
      }
      ensureDir(childDir);
      curDir = childDir;
    }

    const baseName = parts[parts.length - 1];
    const parentChildren = ensureDir(curDir);
    parentChildren.set(baseName, {
      name: baseName,
      kind: entry.kind,
      size: entry.uncompressedSize,
    });
  }

  let runningBudgetBytes = 0;
  let inflateCalls = 0;
  let sizeMismatchCount = 0;
  let corruptCount = 0;
  let budgetRefusedCount = 0;

  // Config-only LRU cache (8 MiB + 256 entry cap). Source files are never cached.
  const configCache = new Map<string, Uint8Array>();
  let configCacheBytes = 0;

  const setConfigCache = (key: string, data: Uint8Array): void => {
    if (data.byteLength > MAX_CONFIG_CACHE_BYTES) return;
    const prev = configCache.get(key);
    if (prev) {
      configCacheBytes -= prev.byteLength;
      configCache.delete(key);
    }
    while (
      configCache.size > 0 &&
      (configCache.size >= MAX_CONFIG_CACHE_ENTRIES ||
        configCacheBytes + data.byteLength > MAX_CONFIG_CACHE_BYTES)
    ) {
      const oldestKey = configCache.keys().next().value;
      if (oldestKey === undefined) break;
      const oldest = configCache.get(oldestKey);
      configCache.delete(oldestKey);
      if (oldest) configCacheBytes -= oldest.byteLength;
    }
    configCache.set(key, data);
    configCacheBytes += data.byteLength;
  };

  const getConfigCache = (key: string): Uint8Array | undefined => {
    const hit = configCache.get(key);
    if (!hit) return undefined;
    configCache.delete(key);
    configCache.set(key, hit);
    return hit;
  };

  return {
    root: rootLabel,
    realRootPath: undefined,

    list(dir: string): ScanFsEntry[] {
      const norm = normalizeLookupPath(dir);
      if (norm === null) return [];
      const map = dirChildren.get(norm);
      return map ? [...map.values()] : [];
    },

    exists(relPath: string): boolean {
      const norm = normalizeLookupPath(relPath);
      if (norm === null) return false;
      if (dirSet.has(norm)) return true;
      return entryByPath.has(norm);
    },

    isDir(relPath: string): boolean {
      const norm = normalizeLookupPath(relPath);
      if (norm === null) return false;
      return dirSet.has(norm);
    },

    readBytes(relPath: string, maxBytes: number): Uint8Array | null {
      const norm = normalizeLookupPath(relPath);
      if (norm === null || norm === '') return null;
      const entry = entryByPath.get(norm);
      if (!entry || entry.kind !== 'file') return null;

      if (isCacheableConfigFile(norm)) {
        const cached = getConfigCache(norm);
        if (cached) {
          return cached.byteLength > maxBytes ? cached.subarray(0, maxBytes + 1) : cached;
        }
      }

      const cap = maxBytes + 1;
      // Enforce hard cumulative budget BEFORE reading or inflating.
      if (runningBudgetBytes + cap > maxBudgetBytes) {
        budgetRefusedCount += 1;
        return null;
      }

      inflateCalls += 1;
      const compressedSlice = archive.buffer.subarray(entry.dataStart, entry.dataEnd);

      let inflated: Buffer;
      if (entry.method === 0) {
        if (compressedSlice.byteLength > cap) {
          runningBudgetBytes += cap;
          sizeMismatchCount += 1;
          return null;
        }
        inflated = Buffer.from(compressedSlice);
        runningBudgetBytes += inflated.byteLength;
      } else {
        try {
          inflated = zlib.inflateRawSync(compressedSlice, { maxOutputLength: cap });
        } catch (err: unknown) {
          runningBudgetBytes += cap;
          const code = (err as { code?: string })?.code ?? '';
          const msg = err instanceof Error ? err.message : '';
          if (code === 'ERR_BUFFER_TOO_LARGE' || /maxOutputLength|too large|buffer/i.test(msg)) {
            sizeMismatchCount += 1;
          } else {
            corruptCount += 1;
          }
          return null;
        }
        runningBudgetBytes += inflated.byteLength;
      }

      if (inflated.byteLength !== entry.uncompressedSize) {
        if (inflated.byteLength > maxBytes && entry.uncompressedSize <= maxBytes) {
          sizeMismatchCount += 1;
        } else {
          corruptCount += 1;
        }
        return null;
      }

      const actualCrc = zlib.crc32(inflated) >>> 0;
      if (actualCrc !== (entry.crc32 >>> 0)) {
        corruptCount += 1;
        return null;
      }

      const result = new Uint8Array(inflated.buffer, inflated.byteOffset, inflated.byteLength);
      if (isCacheableConfigFile(norm)) {
        setConfigCache(norm, result);
      }
      return result;
    },

    readText(relPath: string, maxBytes: number): string | null {
      const bytes = this.readBytes(relPath, maxBytes);
      if (!bytes || bytes.byteLength > maxBytes) return null;
      return decodeText(bytes);
    },

    getCounters(): ZipFsCounters {
      return {
        inflate_calls: inflateCalls,
        skipped_by_reason: { ...archive.skippedByReason },
        size_mismatch: sizeMismatchCount,
        corrupt: corruptCount,
        budget_refused: budgetRefusedCount,
      };
    },
  };
}

export function buildZipIncompleteNotices(
  counters: ZipFsCounters,
  budgetBytes: number = CODE_LIMITS.maxTotalBytesRead
): string[] {
  const notices: string[] = [];
  if (counters.size_mismatch > 0) {
    notices.push(
      `${counters.size_mismatch} archive file(s) expanded past their declared size limit and were not scanned.`
    );
  }
  if (counters.corrupt > 0) {
    notices.push(
      `${counters.corrupt} archive file(s) failed CRC/deflate integrity checks and were not scanned.`
    );
  }
  if (counters.budget_refused > 0) {
    notices.push(
      `${counters.budget_refused} archive read(s) exceeded the ${Math.round(budgetBytes / (1024 * 1024))} MiB cumulative inflate budget and were skipped.`
    );
  }
  return notices;
}
