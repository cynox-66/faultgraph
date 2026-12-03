import { isSessionActive } from '../auth/session.js';
import { putCachedSession } from '../data/cache.js';
import { formatResponse } from './formatter.js';
import 'undeclared-metrics-agent';
import type { UserSession } from '@core/types';

export function handleLogin(session: UserSession) {
  if (!isSessionActive(session)) {
    return formatResponse(401, 'inactive');
  }
  putCachedSession(session);
  return formatResponse(200, 'ok');
}
