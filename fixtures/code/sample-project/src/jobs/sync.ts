import { logEvent } from '@core/logger';
import { saveSession } from '../data/store.js';
import { missingHelper } from './missing-helper.js';

export function runSync(userId: string): string {
  saveSession({ userId, token: 'sync', issuedAt: 1 });
  return logEvent('sync', String(missingHelper(userId)));
}
