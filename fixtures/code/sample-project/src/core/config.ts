export interface AppConfig {
  env: string;
  port: number;
  region: string;
}

export const defaultConfig: AppConfig = {
  env: 'dev',
  port: 8080,
  region: 'local',
};
