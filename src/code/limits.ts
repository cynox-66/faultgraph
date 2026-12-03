/**
 * Shared Codebase Map limits used identically by the scanner and the browser-safe validator.
 * Browser-safe: zero node: or typescript imports.
 */

export const CODEGRAPH_SCHEMA = 'faultline.codegraph/1' as const;

export const CODE_EXTRACTOR_NAME = 'faultline-ts-extractor' as const;
export const CODE_EXTRACTOR_VERSION = '0.1.0' as const;

export const CODE_LIMITS = {
  /** Skip rule: single file over 1 MiB is skipped (counted in skipped.over_file_cap, does not set truncated). */
  maxFileBytes: 1 * 1024 * 1024,
  /** Hard stops (set stats.truncated = true when hit): */
  maxFiles: 5_000,
  maxDirEntries: 100_000,
  maxTotalBytesRead: 200 * 1024 * 1024,
  maxEdges: 200_000,
  maxResolverCalls: 400_000,
  maxUnresolved: 100_000,
  maxExternal: 10_000,
  maxUnsupportedExts: 200,
  maxTotalRows: 400_000,
  maxWarnings: 100,
  maxStringLength: 300,
  maxSpecifierLength: 200,
  maxFileIdLength: 1_024,
  maxSerializedBytes: 25 * 1024 * 1024,
  maxErrors: 200,
  maxErrorCellLength: 80,
  scanDeadlineMs: 60_000,
  maxListOutput: 500,
} as const;

export type CodeLimitValues = {
  max_file_bytes: number;
  max_files: number;
  max_dir_entries: number;
  max_total_bytes_read: number;
  max_edges: number;
  max_resolver_calls: number;
  max_unresolved: number;
  max_external: number;
  max_serialized_bytes: number;
  scan_deadline_ms: number;
};

export function defaultGraphLimits(): CodeLimitValues {
  return {
    max_file_bytes: CODE_LIMITS.maxFileBytes,
    max_files: CODE_LIMITS.maxFiles,
    max_dir_entries: CODE_LIMITS.maxDirEntries,
    max_total_bytes_read: CODE_LIMITS.maxTotalBytesRead,
    max_edges: CODE_LIMITS.maxEdges,
    max_resolver_calls: CODE_LIMITS.maxResolverCalls,
    max_unresolved: CODE_LIMITS.maxUnresolved,
    max_external: CODE_LIMITS.maxExternal,
    max_serialized_bytes: CODE_LIMITS.maxSerializedBytes,
    scan_deadline_ms: CODE_LIMITS.scanDeadlineMs,
  };
}
