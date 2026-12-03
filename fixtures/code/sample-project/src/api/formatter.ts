import { defaultConfig } from '@core/config';
import type { ApiResponse } from '@core/types';

export function formatResponse(status: number, text: string): ApiResponse {
  return {
    status,
    body: `[${defaultConfig.region}] ${text}`,
  };
}
