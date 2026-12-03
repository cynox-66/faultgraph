import path from 'node:path';
import { defaultConfig } from '@core/config';
import { dispatch } from './api/router.js';
import { runSync } from './jobs/sync.js';

export async function startApp(userId: string) {
  const name = path.basename(defaultConfig.region);
  runSync(userId);
  return dispatch(`${name}-${userId}`);
}
