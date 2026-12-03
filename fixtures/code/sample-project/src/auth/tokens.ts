import { logEvent } from '@core/logger';
import { createSession } from './session.js';

export function verifyToken(token: string): boolean {
  logEvent('tokens', `verify ${token.length}`);
  return token.length > 0;
}

export function refreshSession(userId: string) {
  return createSession(userId);
}
