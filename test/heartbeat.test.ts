import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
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

  it('stops the timer when the server closes', async () => {
    await boot(50);
    wss.close();
    // no throw / no leaked interval keeping the process busy; closing twice via afterEach must be safe
    await sleep(120);
    expect(wss.clients.size).toBe(0);
  });
});
