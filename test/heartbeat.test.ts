import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket, { type WebSocketServer } from 'ws';
import { MatchManager } from '../src/server/matchManager';
import { attachWebSocket } from '../src/server/ws';

let server: Server;
let wss: WebSocketServer;
const clients: WebSocket[] = [];
afterEach(async () => {
  clients.splice(0).forEach((c) => c.terminate());
  wss?.close();
  await new Promise<void>((r) => server.close(() => r()));
});

async function boot(heartbeatMs: number): Promise<string> {
  server = createServer();
  wss = attachWebSocket(server, new MatchManager(), { heartbeatMs });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return `ws://127.0.0.1:${(server.address() as AddressInfo).port}/ws`;
}
const open = (url: string, opts: WebSocket.ClientOptions = {}) =>
  new Promise<WebSocket>((resolve, reject) => {
    const c = new WebSocket(url, opts);
    clients.push(c);
    c.once('open', () => resolve(c));
    c.once('error', reject);
  });
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

describe('server heartbeat', () => {
  it('pings connected sockets and keeps ones that answer', async () => {
    const url = await boot(50);
    const c = await open(url);
    let pings = 0;
    c.on('ping', () => pings++);
    await sleep(300);
    expect(pings).toBeGreaterThanOrEqual(2);
    expect(c.readyState).toBe(WebSocket.OPEN);
    expect(wss.clients.size).toBe(1);
  });

  it('terminates a socket that stops answering pings', async () => {
    const url = await boot(50);
    const dead = await open(url, { autoPong: false });
    const closed = new Promise<void>((r) => dead.once('close', () => r()));
    await Promise.race([closed, sleep(1000)]);
    expect(dead.readyState).toBe(WebSocket.CLOSED);
    await sleep(50);
    expect(wss.clients.size).toBe(0);
  });

  it('clears the heartbeat interval when the server closes', async () => {
    const created: unknown[] = [];
    const cleared: unknown[] = [];
    const realSet = globalThis.setInterval;
    const realClear = globalThis.clearInterval;
    globalThis.setInterval = ((fn: () => void, ms?: number) => {
      const h = realSet(fn, ms);
      if (ms === 50) created.push(h);
      return h;
    }) as typeof setInterval;
    globalThis.clearInterval = ((h: Parameters<typeof clearInterval>[0]) => {
      cleared.push(h);
      realClear(h);
    }) as typeof clearInterval;
    try {
      await boot(50);
      expect(created).toHaveLength(1);
      await new Promise<void>((r) => wss.close(() => r()));
      expect(cleared).toContain(created[0]);
    } finally {
      globalThis.setInterval = realSet;
      globalThis.clearInterval = realClear;
    }
  });
});

describe('close logging', () => {
  it('quotes and truncates the client-controlled close reason (no log injection)', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    try {
      const url = await boot(10_000);
      const c = await open(url);
      c.close(1000, `bye\nFAKE LOG LINE ${'x'.repeat(200)}`.slice(0, 120));
      await sleep(100);
      const line = log.mock.calls.map((a) => String(a[0])).find((l) => l.startsWith('ws close'));
      expect(line).toBeDefined();
      expect(line).not.toContain('\n');
      expect(line).toContain('reason="bye\\nFAKE');
    } finally {
      log.mockRestore();
    }
  });
});
