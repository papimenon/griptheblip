import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startApp } from './app';

const here = dirname(fileURLToPath(import.meta.url));
// bundled: dist/server.js -> dist/public ; dev (tsx): src/server -> dist/public
const publicDir = [resolve(here, 'public'), resolve(here, '../../dist/public')].find((p) => existsSync(p)) ?? resolve(here, 'public');

const port = Number(process.env.PORT ?? 3000);
const logDir = process.env.GTB_LOG_DIR ?? resolve(process.cwd(), 'data/matches');
let apiKeys = (process.env.GTB_API_KEYS ?? '')
  .split(',')
  .map((s) => s.trim())
  .filter(Boolean);
if (apiKeys.length === 0) {
  apiKeys = ['dev-key'];
  console.warn('[auth] GTB_API_KEYS not set: agent API accepts the insecure development key "dev-key"');
}

const app = await startApp({ port, logDir, apiKeys, publicDir });
console.log(`Grip the Blip listening on http://localhost:${app.port}`);
console.log(`  browser client : http://localhost:${app.port}/`);
console.log(`  agent HTTP API : POST http://localhost:${app.port}/api/agent/<tool>   (Authorization: Bearer <key>)`);
console.log(`  MCP endpoint   : http://localhost:${app.port}/mcp   (Authorization: Bearer <key>)`);
console.log(`  match logs     : ${logDir}`);

const shutdown = () => {
  void app.close().finally(() => process.exit(0));
  setTimeout(() => process.exit(0), 1500).unref();
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
