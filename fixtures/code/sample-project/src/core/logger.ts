import { defaultConfig } from './config.js';

export function logEvent(scope: string, message: string): string {
  return `[${defaultConfig.env}:${scope}] ${message}`;
}
