import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { PressPacer, runBot } from '../scripts/bot-agent';

describe('press pacing (fake clock)', () => {
  it('the reviewer’s burst (6 attempts at once) is held to 4 per second, an idle bot is not delayed, and presses under budget go out immediately', async () => {
    let clock = 0;
    const pacer = new PressPacer(4, 1000, () => clock, async (ms) => void (clock += ms));
    const sentAt: number[] = [];
    for (let i = 0; i < 12; i++) {
      await pacer.slot();
      sentAt.push(clock);
    }
    expect(sentAt.slice(0, 4)).toEqual([0, 0, 0, 0]); // under budget: no artificial spacing
    expect(sentAt[4]).toBe(1000);
    for (const t of sentAt) expect(sentAt.filter((u) => u >= t && u < t + 1000).length).toBeLessThanOrEqual(4); // server limit is 5 per second
    clock += 5000; // idle: the next press goes straight away
    const t = clock;
    await pacer.slot();
    expect(clock).toBe(t);
  });

  it('ready() waits for budget without reserving it, so a decision made after it is on a fresh snapshot', async () => {
    let clock = 0;
    const pacer = new PressPacer(2, 1000, () => clock, async (ms) => void (clock += ms));
    await pacer.slot();
    await pacer.slot();
    await pacer.ready(); // budget exhausted: waits for the window
    expect(clock).toBe(1000);
    await pacer.ready(); // not reserved by ready(): no further waiting
    expect(clock).toBe(1000);
    await pacer.slot(); // and the press itself now goes out at once
    expect(clock).toBe(1000);
  });

  it('concurrent callers reserve distinct slots', async () => {
    const waits: number[] = [];
    const pacer = new PressPacer(2, 1000, () => 0, async (ms) => void waits.push(ms));
    await Promise.all([pacer.slot(), pacer.slot(), pacer.slot(), pacer.slot()]);
    expect(waits).toEqual([1000, 1000]); // two go straight away; the others wait for the window to roll
  });
});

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
