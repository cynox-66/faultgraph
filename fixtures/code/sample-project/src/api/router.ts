import { createSession } from '../auth/session.js';
import { handleLogin } from './handlers.js';

export async function dispatch(userId: string, dynamicPluginName?: string) {
  const audit = await import('./plugins/audit.js');
  audit.recordAudit(`login:${userId}`);

  if (dynamicPluginName) {
    await import(`./plugins/${dynamicPluginName}.js`);
  }

  return handleLogin(createSession(userId));
}
