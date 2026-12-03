import { dispatch } from '../src/api/router.js';
import { defaultConfig } from '@core/config';

export async function verifyRouter(): Promise<boolean> {
  const res = await dispatch(defaultConfig.env);
  return res.status === 200;
}
