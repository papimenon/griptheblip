import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp } from './app';
import { ConfigError, resolveServerConfig } from './config';

const here = dirname(fileURLToPath(import.meta.url));
// bundled: dist/server.js -> dist/public ; dev (tsx): src/server -> dist/public
const publicDir = [resolve(here, 'public'), resolve(here, '../../dist/public')].find((p) => existsSync(p)) ?? resolve(here, 'public');

// bundled: dist/server.js -> ../showcase ; dev (tsx): src/server -> ../../showcase
const showcaseDir =
  process.env.GTB_SHOWCASE_DIR ?? ([resolve(here, '../showcase'), resolve(here, '../../showcase')].find((p) => existsSync(p)) ?? null);

let cfg;
try {
  cfg = resolveServerConfig(process.env, process.argv.slice(2));
} catch (e) {
  if (e instanceof ConfigError) {
    console.error(`[config] ${e.message}`);
    process.exit(1);
  }
  throw e;
}
if (cfg.dev) console.warn(`[auth] development mode: bound to ${cfg.host} only${cfg.apiKeys.includes('dev-key') ? ', insecure key "dev-key" accepted' : ''}`);

const app = await startApp({
  port: cfg.port,
  host: cfg.host,
  logDir: cfg.logDir,
  apiKeys: cfg.apiKeys,
  publicDir,
  showcaseDir,
  houseBots: cfg.houseBots,
  canonicalHost: cfg.canonicalHost,
  trustProxy: cfg.trustProxy,
});
console.log(`Grip the Blip listening on http://${cfg.host}:${app.port}`);
console.log(`  browser client : http://localhost:${app.port}/`);
console.log(`  agent HTTP API : POST http://localhost:${app.port}/api/agent/<tool>   (Authorization: Bearer <key>)`);
console.log(`  MCP endpoint   : http://localhost:${app.port}/mcp   (Authorization: Bearer <key>)`);
console.log(`  match logs     : ${cfg.logDir}`);
console.log(`  house bots     : ${cfg.houseBots === 0 ? 'off' : `up to ${cfg.houseBots} at once (AI partner, quick-match fallback)`}`);
if (cfg.canonicalHost) console.log(`  canonical host : ${cfg.canonicalHost} (browser pages on other hosts redirect there)`);

const shutdown = () => {
  void app.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
