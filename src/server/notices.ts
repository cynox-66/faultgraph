import { INCOMPLETE_SCAN_PREFIX } from '../core/mapSession.js';
import { CODE_LIMITS } from '../code/limits.js';
import type { CodeGraph } from '../code/types.js';
import {
  containsAbsolutePath,
  formatCodeGraphErrorSummary,
  sanitizeDisplayText,
  validateCodeGraph,
} from '../code/validate.js';

export const MAX_SERVER_NOTICES = 20;
const MORE_WARNINGS_RE = /^\(\+(\d+) more warnings\)$/;

function scrubNoticeText(raw: string): string {
  let text = sanitizeDisplayText(raw, CODE_LIMITS.maxStringLength);
  text = text.replace(/file:\/\/[^\s'"`)]+/gi, '<path>');
  text = text.replace(/[A-Za-z]:\\[^\s'"`)]+/g, '<path>');
  text = text.replace(
    /(^|[\s'"`(])\/(?:Users|home|var|tmp|etc|opt|usr|System|Library|private|mnt|root|srv|proc|Volumes)\/[^\s'"`)]*/g,
    '$1<path>'
  );
  if (containsAbsolutePath(text) || text.startsWith('/')) {
    text = text.replace(/(^|\s)\/[^\s'"`)]+/g, '$1<path>');
  }
  return sanitizeDisplayText(text, CODE_LIMITS.maxStringLength);
}

export interface ServerEnvelope {
  graph: CodeGraph;
  notices: string[];
  incomplete: boolean;
}

/**
 * Attaches sanitized server/archive notices both to the response envelope and to the
 * front of `graph.warnings` with the `INCOMPLETE SCAN: ` prefix so exported codegraph.json
 * files carry incomplete markers across reloads while preserving `graph_id` and warning caps.
 */
export function attachServerNoticesToGraph(
  graph: CodeGraph,
  rawNotices: readonly string[]
): ServerEnvelope {
  const notices: string[] = [];
  const seen = new Set<string>();
  for (const raw of rawNotices) {
    if (notices.length >= MAX_SERVER_NOTICES) break;
    const clean = scrubNoticeText(raw);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    notices.push(clean);
  }

  let updatedWarnings = [...graph.warnings];
  if (notices.length > 0) {
    let existingOverflow = 0;
    const realWarnings: string[] = [];
    for (const w of graph.warnings) {
      const m = MORE_WARNINGS_RE.exec(w);
      if (m) {
        existingOverflow += Number(m[1]);
      } else {
        realWarnings.push(w);
      }
    }

    const prefixedNotices = notices.map((n) =>
      sanitizeDisplayText(`${INCOMPLETE_SCAN_PREFIX}${n}`, CODE_LIMITS.maxStringLength)
    );
    const merged = [...prefixedNotices, ...realWarnings];
    if (merged.length > CODE_LIMITS.maxWarnings) {
      const dropped = merged.length - CODE_LIMITS.maxWarnings;
      const totalOverflow = dropped + existingOverflow;
      updatedWarnings = [
        ...merged.slice(0, CODE_LIMITS.maxWarnings),
        `(+${totalOverflow} more warnings)`,
      ];
    } else if (existingOverflow > 0) {
      updatedWarnings = [...merged, `(+${existingOverflow} more warnings)`];
    } else {
      updatedWarnings = merged;
    }
  }

  const candidate: CodeGraph = {
    ...graph,
    warnings: updatedWarnings,
  };

  const check = validateCodeGraph(candidate);
  if (!check.ok) {
    throw new Error(formatCodeGraphErrorSummary(check.errors, check.truncated, 5));
  }

  const incomplete =
    notices.length > 0 ||
    check.graph.stats.truncated ||
    check.graph.warnings.some((w) => w.startsWith(INCOMPLETE_SCAN_PREFIX));

  return {
    graph: check.graph,
    notices,
    incomplete,
  };
}
