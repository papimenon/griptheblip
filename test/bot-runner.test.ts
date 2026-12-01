import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runBot } from '../scripts/bot-agent';

describe('bot runner hardening', () => {
  it('the overall deadline aborts requests that never answer (no hang), for both strategies', async () => {
    const sockets = new Set<import('node:net').Socket>();
    const srv = createServer(() => {
      /* accept and never respond */
    });
    srv.on('connection', (s) => sockets.add(s));
    await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    try {
      for (const strategy of ['explore', 'scripted'] as const) {
        const t0 = Date.now();
        const r = await runBot({ baseUrl, apiKey: 'k', name: 'Hang', code: 'ABCD', strategy, maxSeconds: 1 });
        expect(r.outcome).toBe('timeout');
        expect(Date.now() - t0).toBeLessThan(5000);
      }
    } finally {
      for (const s of sockets) s.destroy();
      await new Promise<void>((r) => srv.close(() => r()));
    }
  }, 20_000);

  it('the CLI rejects a join code that is not [A-Za-z0-9_-] before creating any directory or file', () => {
    const cwd = mkdtempSync(join(tmpdir(), 'gtb-cli-'));
    const tsx = resolve(__dirname, '../node_modules/.bin/tsx');
    const script = resolve(__dirname, '../scripts/bot-agent.ts');
    for (const bad of ['../../etc/x', 'AB/CD', 'A B', 'x'.repeat(40)]) {
      const r = spawnSync(tsx, [script, '--url', 'http://127.0.0.1:9', '--code', bad, '--name', '../evil'], { cwd, encoding: 'utf8' });
      expect(r.status, bad).not.toBe(0);
      expect(r.stderr, bad).toMatch(/invalid join code/);
    }
    expect(existsSync(join(cwd, 'data'))).toBe(false);
  }, 30_000);
});
