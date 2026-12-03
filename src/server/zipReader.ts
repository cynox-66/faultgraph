export const MAX_ZIP_ARCHIVE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MAX_EOCD_SEARCH_BYTES = 65_557;
export const MAX_CD_BYTES = 8 * 1024 * 1024; // 8 MiB
export const MAX_ZIP_ENTRIES = 20_000;
export const MAX_DECLARED_UNCOMPRESSED_TOTAL = 250 * 1024 * 1024; // 250 MiB

const EOCD_SIG = 0x06054b50;
const ZIP64_LOCATOR_SIG = 0x07064b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_EXTRA_ID = 0x0001;

const COMMIT_40_RE = /-([0-9a-f]{40})$/i;
const CTRL_RE = /[\x00-\x1f\x7f]/;

export interface ZipSkippedByReason {
  encrypted: number;
  unsupported_method: number;
  invalid_name: number;
  symlink: number;
  other: number;
}

export interface PreparedZipEntry {
  relPath: string;
  kind: 'file' | 'symlink' | 'other';
  method: number;
  flags: number;
  compressedSize: number;
  uncompressedSize: number;
  crc32: number;
  localOffset: number;
  dataStart: number;
  dataEnd: number;
}

export interface PreparedZipArchive {
  buffer: Buffer;
  entries: PreparedZipEntry[];
  topFolderStripped: boolean;
  commit?: string;
  skippedByReason: ZipSkippedByReason;
}

interface RawCdEntry {
  rawName: string;
  flags: number;
  method: number;
  crc32: number;
  compressedSize: number;
  uncompressedSize: number;
  localOffset: number;
  kind: 'file' | 'dir' | 'symlink' | 'other';
  trailingSlash: boolean;
}

function isInvalidPathRaw(raw: string): boolean {
  if (!raw || CTRL_RE.test(raw)) return true;
  if (raw.startsWith('/') || raw.startsWith('\\') || raw.includes('\\')) return true;
  if (/^[A-Za-z]:/.test(raw)) return true;
  const trimmed = raw.endsWith('/') ? raw.slice(0, -1) : raw;
  if (!trimmed) return false;
  const segs = trimmed.split('/');
  for (const s of segs) {
    if (!s || s === '.' || s === '..') return true;
  }
  return false;
}

function classifyUnixKind(
  versionMadeBy: number,
  externalAttrs: number,
  trailingSlash: boolean
): 'file' | 'dir' | 'symlink' | 'other' {
  const creatorOs = versionMadeBy >>> 8;
  if (creatorOs === 3) {
    const modeType = (externalAttrs >>> 16) & 0o170000;
    if (modeType === 0o120000) return 'symlink';
    if (modeType === 0o040000) return 'dir';
    if (modeType === 0o100000 || modeType === 0) return trailingSlash ? 'dir' : 'file';
    return 'other';
  }
  return trailingSlash ? 'dir' : 'file';
}

function hasZip64ExtraField(buf: Buffer, extraStart: number, extraLen: number): boolean {
  let cursor = extraStart;
  const extraEnd = extraStart + extraLen;
  while (cursor + 4 <= extraEnd) {
    const headerId = buf.readUInt16LE(cursor);
    const dataSize = buf.readUInt16LE(cursor + 2);
    if (headerId === ZIP64_EXTRA_ID) return true;
    cursor += 4 + dataSize;
  }
  return false;
}

/**
 * Bounds-checked central-directory parser for an already-buffered ZIP archive.
 * Refuses Zip64, multi-disk archives, oversize central directories, excessive entry counts,
 * overlapping entry ranges, local-vs-CD mismatches, duplicate paths, and file/dir collisions
 * BEFORE any entry is inflated.
 */
export function prepareZipArchive(buf: Buffer): PreparedZipArchive {
  if (!Buffer.isBuffer(buf) || buf.length < 22) {
    throw new Error('Archive is truncated or not a valid ZIP file.');
  }
  if (buf.length > MAX_ZIP_ARCHIVE_BYTES) {
    throw new Error('Archive exceeds the 50 MiB compressed limit.');
  }

  // Locate EOCD scanning backwards within the last 65,557 bytes.
  const searchFloor = Math.max(0, buf.length - MAX_EOCD_SEARCH_BYTES);
  let eocdOffset = -1;
  for (let pos = buf.length - 22; pos >= searchFloor; pos--) {
    if (buf.readUInt32LE(pos) === EOCD_SIG) {
      const commentLen = buf.readUInt16LE(pos + 20);
      if (pos + 22 + commentLen === buf.length) {
        eocdOffset = pos;
        break;
      }
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Not a valid ZIP archive (end-of-central-directory record not found).');
  }

  // Check for Zip64 EOCD locator immediately preceding EOCD.
  if (eocdOffset >= 20 && buf.readUInt32LE(eocdOffset - 20) === ZIP64_LOCATOR_SIG) {
    throw new Error('Zip64 archives are not supported.');
  }

  const diskNumber = buf.readUInt16LE(eocdOffset + 4);
  const cdStartDisk = buf.readUInt16LE(eocdOffset + 6);
  const diskEntries = buf.readUInt16LE(eocdOffset + 8);
  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdSize = buf.readUInt32LE(eocdOffset + 12);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);

  if (
    diskNumber === 0xffff ||
    cdStartDisk === 0xffff ||
    diskEntries === 0xffff ||
    totalEntries === 0xffff ||
    cdSize === 0xffffffff ||
    cdOffset === 0xffffffff
  ) {
    throw new Error('Zip64 archives are not supported.');
  }
  if (diskNumber !== 0 || cdStartDisk !== 0 || diskEntries !== totalEntries) {
    throw new Error('Multi-disk ZIP archives are not supported.');
  }
  if (totalEntries > MAX_ZIP_ENTRIES) {
    throw new Error(`Archive contains ${totalEntries} entries, exceeding the limit of ${MAX_ZIP_ENTRIES}.`);
  }
  if (cdSize > MAX_CD_BYTES) {
    throw new Error('Archive central directory exceeds the 8 MiB limit.');
  }
  if (cdOffset + cdSize > eocdOffset || cdOffset > eocdOffset) {
    throw new Error('Archive central directory extends outside the buffer.');
  }

  const skippedByReason: ZipSkippedByReason = {
    encrypted: 0,
    unsupported_method: 0,
    invalid_name: 0,
    symlink: 0,
    other: 0,
  };

  let declaredTotalBytes = 0;
  let cursor = cdOffset;
  const cdEnd = cdOffset + cdSize;
  const rawEntries: RawCdEntry[] = [];

  for (let i = 0; i < totalEntries; i++) {
    if (cursor + 46 > cdEnd) {
      throw new Error('Truncated central directory entry.');
    }
    if (buf.readUInt32LE(cursor) !== CD_SIG) {
      throw new Error('Invalid central directory entry signature.');
    }

    const versionMadeBy = buf.readUInt16LE(cursor + 4);
    const flags = buf.readUInt16LE(cursor + 8);
    const method = buf.readUInt16LE(cursor + 10);
    const crc32 = buf.readUInt32LE(cursor + 16);
    const compressedSize = buf.readUInt32LE(cursor + 20);
    const uncompressedSize = buf.readUInt32LE(cursor + 24);
    const nameLen = buf.readUInt16LE(cursor + 28);
    const extraLen = buf.readUInt16LE(cursor + 30);
    const commentLen = buf.readUInt16LE(cursor + 32);
    const diskNoStart = buf.readUInt16LE(cursor + 34);
    const externalAttrs = buf.readUInt32LE(cursor + 38);
    const localOffset = buf.readUInt32LE(cursor + 42);

    const recordEnd = cursor + 46 + nameLen + extraLen + commentLen;
    if (recordEnd > cdEnd) {
      throw new Error('Central directory entry variable fields extend past central directory.');
    }

    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localOffset === 0xffffffff ||
      diskNoStart === 0xffff ||
      hasZip64ExtraField(buf, cursor + 46 + nameLen, extraLen)
    ) {
      throw new Error('Zip64 entry metadata is not supported.');
    }
    if (diskNoStart !== 0) {
      throw new Error('Multi-disk ZIP archives are not supported.');
    }

    declaredTotalBytes += uncompressedSize;
    if (declaredTotalBytes > MAX_DECLARED_UNCOMPRESSED_TOTAL) {
      throw new Error(
        `Archive declared uncompressed total exceeds ${MAX_DECLARED_UNCOMPRESSED_TOTAL / (1024 * 1024)} MiB.`
      );
    }

    const rawName = buf.toString('utf8', cursor + 46, cursor + 46 + nameLen);
    const trailingSlash = rawName.endsWith('/');
    const kind = classifyUnixKind(versionMadeBy, externalAttrs, trailingSlash);

    cursor = recordEnd;

    if (isInvalidPathRaw(rawName)) {
      skippedByReason.invalid_name += 1;
      continue;
    }

    rawEntries.push({
      rawName,
      flags,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      localOffset,
      kind,
      trailingSlash,
    });
  }

  if (cursor !== cdEnd) {
    throw new Error('Central directory length does not match entry count.');
  }

  // Detect whether all valid entries live under a single top-level directory `<repo>-<ref>/`.
  let singleTopFolder: string | null = null;
  if (rawEntries.length > 0) {
    const topSegments = new Set<string>();
    let allUnderFolder = true;
    for (const e of rawEntries) {
      const trimmed = e.rawName.endsWith('/') ? e.rawName.slice(0, -1) : e.rawName;
      const slash = trimmed.indexOf('/');
      if (slash === -1 && e.kind !== 'dir') {
        allUnderFolder = false;
        break;
      }
      const firstSeg = slash === -1 ? trimmed : trimmed.slice(0, slash);
      if (!firstSeg) {
        allUnderFolder = false;
        break;
      }
      topSegments.add(firstSeg);
    }
    if (allUnderFolder && topSegments.size === 1) {
      singleTopFolder = [...topSegments][0];
    }
  }

  let commit: string | undefined;
  if (singleTopFolder) {
    const m = COMMIT_40_RE.exec(singleTopFolder);
    if (m) commit = m[1].toLowerCase();
  }

  const normalizeEntryPath = (rawName: string): string => {
    let trimmed = rawName.endsWith('/') ? rawName.slice(0, -1) : rawName;
    if (singleTopFolder) {
      if (trimmed === singleTopFolder) return '';
      if (trimmed.startsWith(`${singleTopFolder}/`)) {
        trimmed = trimmed.slice(singleTopFolder.length + 1);
      }
    }
    return trimmed.normalize('NFC');
  };

  const seenPaths = new Set<string>();
  const filePaths = new Set<string>();
  const dirPrefixes = new Set<string>();
  const retained: PreparedZipEntry[] = [];
  const usedRanges: Array<{ start: number; end: number }> = [];

  for (const e of rawEntries) {
    const relPath = normalizeEntryPath(e.rawName);
    if (relPath === '' && e.kind === 'dir') {
      continue;
    }
    if (relPath === '' || isInvalidPathRaw(relPath)) {
      skippedByReason.invalid_name += 1;
      continue;
    }

    if (seenPaths.has(relPath)) {
      throw new Error(`Duplicate archive entry path: ${relPath}`);
    }
    seenPaths.add(relPath);

    // Track directory prefixes for file/directory collision checks.
    const parts = relPath.split('/');
    for (let pLen = 1; pLen < parts.length; pLen++) {
      dirPrefixes.add(parts.slice(0, pLen).join('/'));
    }
    if (e.kind === 'dir') {
      dirPrefixes.add(relPath);
      continue;
    }

    filePaths.add(relPath);

    if (e.kind === 'symlink') {
      skippedByReason.symlink += 1;
      retained.push({
        relPath,
        kind: 'symlink',
        method: e.method,
        flags: e.flags,
        compressedSize: e.compressedSize,
        uncompressedSize: e.uncompressedSize,
        crc32: e.crc32,
        localOffset: e.localOffset,
        dataStart: 0,
        dataEnd: 0,
      });
      continue;
    }

    if (e.kind === 'other') {
      skippedByReason.other += 1;
      retained.push({
        relPath,
        kind: 'other',
        method: e.method,
        flags: e.flags,
        compressedSize: e.compressedSize,
        uncompressedSize: e.uncompressedSize,
        crc32: e.crc32,
        localOffset: e.localOffset,
        dataStart: 0,
        dataEnd: 0,
      });
      continue;
    }

    // Regular file checks: encrypted or unsupported method are skipped & counted.
    if ((e.flags & 0x0001) !== 0) {
      skippedByReason.encrypted += 1;
      continue;
    }
    if (e.method !== 0 && e.method !== 8) {
      skippedByReason.unsupported_method += 1;
      continue;
    }
    if (e.method === 0 && e.compressedSize !== e.uncompressedSize) {
      throw new Error(`Stored archive entry has mismatched compressed/declared size: ${relPath}`);
    }

    // Verify local header eagerly (without inflating payload).
    if (e.localOffset + 30 > cdOffset) {
      throw new Error(`Local header out of bounds for archive entry: ${relPath}`);
    }
    if (buf.readUInt32LE(e.localOffset) !== LOCAL_SIG) {
      throw new Error(`Invalid local file header signature for archive entry: ${relPath}`);
    }

    const localFlags = buf.readUInt16LE(e.localOffset + 6);
    const localMethod = buf.readUInt16LE(e.localOffset + 8);
    const localNameLen = buf.readUInt16LE(e.localOffset + 26);
    const localExtraLen = buf.readUInt16LE(e.localOffset + 28);

    // Require encryption (bit 0) and data-descriptor (bit 3) flags plus method to match CD.
    if ((localFlags & 0x0009) !== (e.flags & 0x0009) || localMethod !== e.method) {
      throw new Error(`Local header disagrees with central directory for entry: ${relPath}`);
    }

    const localNameStart = e.localOffset + 30;
    const dataStart = localNameStart + localNameLen + localExtraLen;
    const dataEnd = dataStart + e.compressedSize;
    if (dataStart > cdOffset || dataEnd > cdOffset || dataEnd < dataStart) {
      throw new Error(`Compressed payload out of bounds for archive entry: ${relPath}`);
    }

    const localRawName = buf.toString('utf8', localNameStart, localNameStart + localNameLen);
    if (normalizeEntryPath(localRawName) !== relPath) {
      throw new Error(`Local filename disagrees with central directory for entry: ${relPath}`);
    }

    usedRanges.push({ start: e.localOffset, end: dataEnd });
    retained.push({
      relPath,
      kind: 'file',
      method: e.method,
      flags: e.flags,
      compressedSize: e.compressedSize,
      uncompressedSize: e.uncompressedSize,
      crc32: e.crc32,
      localOffset: e.localOffset,
      dataStart,
      dataEnd,
    });
  }

  for (const fp of filePaths) {
    if (dirPrefixes.has(fp)) {
      throw new Error(`File and directory name collision in archive: ${fp}`);
    }
  }

  // Ensure no two entries overlap in local header + payload byte ranges.
  usedRanges.sort((a, b) => (a.start !== b.start ? a.start - b.start : a.end - b.end));
  for (let i = 1; i < usedRanges.length; i++) {
    if (usedRanges[i - 1].end > usedRanges[i].start) {
      throw new Error('Archive entries have overlapping compressed byte ranges.');
    }
  }

  return {
    buffer: buf,
    entries: retained,
    topFolderStripped: singleTopFolder !== null,
    commit,
    skippedByReason,
  };
}
