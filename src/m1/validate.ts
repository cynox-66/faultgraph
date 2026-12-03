import { createHash } from 'node:crypto';
import type { Snapshot, ValidationResult } from '../types.js';
import {
  createErrorCollector,
  validateChanges,
  validateComponents,
  validateDependencies,
  validateTelemetry,
  type RawWorkbookData,
} from './snapshotValidate.js';

export * from './snapshotValidate.js';

export function validateWorkbookData(raw: RawWorkbookData): ValidationResult {
  const collector = createErrorCollector({ maxErrors: null, sanitizeValues: false });

  const { components, componentIds } = validateComponents(raw.components, collector);
  const dependencies = validateDependencies(raw.dependencies, componentIds, collector);
  const telemetry = validateTelemetry(raw.telemetry, componentIds, collector);
  const changes = validateChanges(raw.changes, componentIds, collector);

  if (collector.errors.length > 0) {
    return { ok: false, errors: collector.errors };
  }

  const payload = { components, dependencies, telemetry, changes };
  const hash = createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 12);
  const snapshot: Snapshot = {
    snapshot_id: `ps04-${hash}`,
    ...payload,
  };

  return { ok: true, snapshot };
}
