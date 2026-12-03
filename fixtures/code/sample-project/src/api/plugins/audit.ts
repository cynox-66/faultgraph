import { logEvent } from '@core/logger';

export function recordAudit(action: string): string {
  return logEvent('audit', action);
}
