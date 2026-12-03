import { createSession, isSessionActive } from '../src/auth/session.js';
import { refreshSession } from '../src/auth/tokens.js';

export function verifySession(): boolean {
  const s = createSession('u1');
  const r = refreshSession('u1');
  return isSessionActive(s) && isSessionActive(r);
}
