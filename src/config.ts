export type LogLevel = 'fatal' | 'error' | 'warn' | 'info' | 'debug' | 'trace' | 'silent';
export interface Config { databaseUrl: string; publicUrl: string; promiseUrl: string; port: number; logLevel: LogLevel; nodeEnv: string | undefined }
export class ConfigError extends Error {
  constructor(readonly variables: readonly string[]) { super('stub'); }
}
export function loadConfig(_env: NodeJS.ProcessEnv): Config { throw new Error('not implemented'); }
