import { defaultConfig } from '@core/config';
import type { UserSession } from '@core/types';
import { verifyToken } from './tokens.js';

export function createSession(userId: string): UserSession {
  return {
    userId,
    token: `${defaultConfig.region}-${userId}`,
    issuedAt: 1,
  };
}

export function isSessionActive(session: UserSession): boolean {
  return verifyToken(session.token);
}
