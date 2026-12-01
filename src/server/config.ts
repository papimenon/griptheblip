import { resolve } from 'node:path';

export interface ServerConfig {
  port: number;
  host: string;
  apiKeys: string[];
  logDir: string;
  dev: boolean;
}

export class ConfigError extends Error {}

/**
 * Resolve server settings from the environment. Fail closed: without GTB_API_KEYS the server
 * refuses to start unless development mode is explicitly requested (GTB_DEV=1 or --dev), and
 * development mode only binds to localhost.
 */
export function resolveServerConfig(env: NodeJS.ProcessEnv, argv: string[] = [], cwd = process.cwd()): ServerConfig {
  const dev = env.GTB_DEV === '1' || argv.includes('--dev');
  let apiKeys = (env.GTB_API_KEYS ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (apiKeys.length === 0) {
    if (!dev) {
      throw new ConfigError(
        'GTB_API_KEYS is not set. Set it to one or more comma-separated API keys, or set GTB_DEV=1 for local development (binds to localhost with the key "dev-key").',
      );
    }
    apiKeys = ['dev-key'];
  }
  const port = env.PORT === undefined || env.PORT === '' ? 3000 : Number(env.PORT);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`invalid PORT: ${env.PORT}`);
  // Dev mode is localhost only, whatever HOST says.
  const host = dev ? '127.0.0.1' : (env.HOST ?? '0.0.0.0');
  return { port, host, apiKeys, logDir: env.GTB_LOG_DIR ?? resolve(cwd, 'data/matches'), dev };
}
