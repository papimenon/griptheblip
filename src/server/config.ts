import { resolve } from 'node:path';

export interface ServerConfig {
  port: number;
  host: string;
  apiKeys: string[];
  logDir: string;
  dev: boolean;
  /** house bots (AI partners) allowed at once; 0 turns the AI partner and the quick-match fallback off */
  houseBots: number;
  /** if set, browser page requests on any other host are redirected here (for example play.griptheblip.com) */
  canonicalHost: string | null;
  /** number of reverse proxies in front of the server whose X-Forwarded-For entries are trusted (0 = none, the default) */
  trustProxy: number;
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
  const houseBots = env.GTB_HOUSE_BOTS === undefined || env.GTB_HOUSE_BOTS === '' ? 4 : Number(env.GTB_HOUSE_BOTS);
  if (!Number.isInteger(houseBots) || houseBots < 0 || houseBots > 50) throw new ConfigError(`invalid GTB_HOUSE_BOTS: ${env.GTB_HOUSE_BOTS} (an integer 0-50)`);
  const canonicalHost = (env.GTB_CANONICAL_HOST ?? '').trim().toLowerCase() || null;
  if (canonicalHost !== null && !/^[a-z0-9.-]+(:\d+)?$/.test(canonicalHost)) throw new ConfigError(`invalid GTB_CANONICAL_HOST: ${env.GTB_CANONICAL_HOST} (a host name such as play.example.com)`);
  const trustProxy = env.GTB_TRUST_PROXY === undefined || env.GTB_TRUST_PROXY === '' ? 0 : Number(env.GTB_TRUST_PROXY);
  if (!Number.isInteger(trustProxy) || trustProxy < 0 || trustProxy > 10) throw new ConfigError(`invalid GTB_TRUST_PROXY: ${env.GTB_TRUST_PROXY} (the number of trusted proxy hops, an integer 0-10)`);
  return { port, host, apiKeys, logDir: env.GTB_LOG_DIR ?? resolve(cwd, 'data/matches'), dev, houseBots, canonicalHost, trustProxy };
}
