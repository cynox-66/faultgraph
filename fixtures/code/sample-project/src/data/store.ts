import { defaultConfig } from '@core/config';
import { logEvent } from '@core/logger';
import type { UserSession } from '@core/types';
import { z } from 'zod';

export const sessionSchema = z.object({ userId: z.string() });

export function saveSession(session: UserSession): string {
  return logEvent('store', `${defaultConfig.env}:${session.userId}`);
}
