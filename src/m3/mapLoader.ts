import {
  createUploadedServiceSession,
  type ServiceMapSession,
} from '../core/mapSession.js';
import {
  SNAPSHOT_LIMITS,
  validateSnapshotObject,
} from '../m1/snapshotValidate.js';
import type { ValidationErrorItem } from '../types.js';

export type MapLoadOutcome =
  | {
      ok: true;
      session: ServiceMapSession;
      warnings: string[];
    }
  | {
      ok: false;
      headline: string;
      lines: string[];
      moreCount: number;
      truncated: boolean;
    };

export function checkFileSizeBeforeRead(
  fileName: string,
  sizeBytes: number,
  maxBytes = SNAPSHOT_LIMITS.maxBytes
): string | null {
  if (sizeBytes > maxBytes) {
    const mib = (sizeBytes / (1024 * 1024)).toFixed(2);
    const limitMib = (maxBytes / (1024 * 1024)).toFixed(0);
    return `File "${fileName}" is ${mib} MiB, exceeding the ${limitMib} MiB limit.`;
  }
  return null;
}

export function formatLoadErrorList(
  errors: readonly ValidationErrorItem[],
  truncated: boolean,
  maxDisplay = 20
): { lines: string[]; moreCount: number } {
  const shown = errors
    .slice(0, maxDisplay)
    .map((e) => `${e.sheet} row ${e.row}: ${e.message}`);
  const moreCount = Math.max(0, errors.length - shown.length);
  if (moreCount > 0 || truncated) {
    const suffix = truncated
      ? `(+${moreCount} more; error list truncated at ${SNAPSHOT_LIMITS.maxErrors})`
      : `(+${moreCount} more)`;
    shown.push(suffix);
  }
  return { lines: shown, moreCount };
}

/**
 * Pure browser-side map parser & strict validator.
 * Rejects oversized files before parsing and keeps no state on failure.
 */
export function parseAndValidateUploadedMap(
  fileName: string,
  fileSizeBytes: number,
  text: string,
  loadedAt = new Date().toISOString()
): MapLoadOutcome {
  const sizeErr = checkFileSizeBeforeRead(fileName, fileSizeBytes, SNAPSHOT_LIMITS.maxBytes);
  if (sizeErr) {
    return {
      ok: false,
      headline: 'Map file could not be loaded.',
      lines: [sizeErr],
      moreCount: 0,
      truncated: false,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (err: unknown) {
    return {
      ok: false,
      headline: `Invalid JSON in "${fileName}".`,
      lines: [err instanceof Error ? err.message : String(err)],
      moreCount: 0,
      truncated: false,
    };
  }

  if (
    typeof parsed === 'object' &&
    parsed !== null &&
    !Array.isArray(parsed) &&
    (parsed as Record<string, unknown>).schema === 'faultline.codegraph/1'
  ) {
    return {
      ok: false,
      headline: `Wrong map type for Service map ("${fileName}").`,
      lines: ['This looks like a codegraph. Switch to Codebase map.'],
      moreCount: 0,
      truncated: false,
    };
  }

  const res = validateSnapshotObject(parsed);
  if (!res.ok) {
    const formatted = formatLoadErrorList(res.errors, res.truncated, 20);
    return {
      ok: false,
      headline: `Validation failed for "${fileName}" (${res.errors.length}${res.truncated ? '+' : ''} issue(s)).`,
      lines: formatted.lines,
      moreCount: formatted.moreCount,
      truncated: res.truncated,
    };
  }

  return {
    ok: true,
    session: createUploadedServiceSession(res.snapshot, fileName, loadedAt),
    warnings: res.warnings,
  };
}
