import type { UserSession } from '@core/types';
import { saveSession } from './store.js';

const entries = new Map<string, UserSession>();

export function putCachedSession(session: UserSession): void {
  entries.set(session.userId, session);
  saveSession(session);
}
