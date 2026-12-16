/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { startApp, type App } from '../src/server/app';
import { wsMessageSchema } from '../src/server/schemas';
import type { ServerMsg } from '../src/shared/types';
import { createMatch } from '../scripts/bot-agent';

const KEY_A = 'key-alpha';
const KEY_B = 'key-bravo';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let app: App;
beforeAll(async () => {
  app = await startApp({
    port: 0,
    apiKeys: [KEY_A, KEY_B],
    publicDir: join(tmpdir(), 'gtb-none'),
    logDir: mkdtempSync(join(tmpdir(), 'gtb-h-')),
    maxPollsPerAgent: 2,
    maxPollsGlobal: 3,
    createsPerMinute: 1000,
    codeFailuresPerMinute: 100_000,
  });
});
afterAll(async () => {
  await app.close();
});

const post = (path: string, body: unknown, key: string | null = KEY_A, extra: Record<string, string> = {}) =>
  fetch(app.url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(key ? { authorization: `Bearer ${key}` } : {}), ...extra },
    body: typeof body === 'string' ? body : JSON.stringify(body),
  });
const call = (tool: string, body: unknown, key: string | null = KEY_A) => post(`/api/agent/${tool}`, body, key);
const reg = async (name: string, key = KEY_A) => ((await (await call('register_agent', { display_name: name }, key)).json()) as any).agent_id as string;

async function ready(matchKinds: ('A' | 'B')[] = ['A', 'B']) {
  const m = await createMatch(app.url, 'standard');
  const ids = [await reg('P1'), await reg('P2')];
  for (const [i, id] of ids.entries()) expect((await call('join_match', { agent_id: id, join_code: m.joinCode })).status, String(matchKinds[i])).toBe(200);
  // wait out the real-time countdown
  for (let i = 0; i < 40; i++) {
    const o = (await (await call('observe', { agent_id: ids[0], match_id: m.matchId })).json()) as any;
    if (o.status === 'playing') break;
    await sleep(150);
  }
  return { m, a: ids[0] as string, b: ids[1] as string };
}

describe('malformed input never crashes the server (WebSocket)', () => {
  it('rejects bad payloads with an error message and keeps serving', async () => {
    const ws = new WebSocket(app.url.replace('http', 'ws') + '/ws');
    const msgs: ServerMsg[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once('open', r));
    const payloads = [
      'null', '[]', '1', '"join"', '{}', '{"t":"nope"}', 'not json at all', '{"t":"join"}', '{"t":"join","code":123}',
      '{"t":"join","code":{"a":1}}', '{"t":"join","code":"ABCD","name":{}}', '{"t":"spectate","token":null}',
      '{"t":"rejoin","matchId":[],"playerId":{}}', '{"t":"input","input":"Z","state":"down"}',
      '{"t":"press","input":"A","duration_ms":"100"}', '{"t":"press","input":"A","duration_ms":1e9}',
      '{"t":"chat","text":{"x":1}}', '{"t":"chat","text":null}', '{"t":"leave"}', '{"t":"input","input":"A","state":"down"}',
    ];
    for (const p of payloads) ws.send(p);
    await sleep(300);
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(msgs.filter((m) => m.t === 'error').length).toBeGreaterThanOrEqual(payloads.length - 3);
    expect(msgs.every((m) => m.t === 'error')).toBe(true);
    // oversized frame closes only that socket
    ws.send('x'.repeat(10_000));
    await sleep(200);
    expect((await fetch(app.url + '/healthz')).status).toBe(200);
    ws.close();
    // a fresh client can still play
    const m = await createMatch(app.url);
    const ws2 = new WebSocket(app.url.replace('http', 'ws') + '/ws');
    const got: ServerMsg[] = [];
    ws2.on('message', (d) => got.push(JSON.parse(d.toString())));
    await new Promise((r) => ws2.once('open', r));
    ws2.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'ok' }));
    await sleep(200);
    expect(got.find((x) => x.t === 'joined')).toBeTruthy();
    ws2.close();
  });
});

describe('chat ids (WebSocket)', () => {
  it('echoes the client id on the ack and on the rejection, and stays silent without one', async () => {
    const m = await createMatch(app.url);
    const open = async () => {
      const ws = new WebSocket(app.url.replace('http', 'ws') + '/ws');
      const got: any[] = [];
      ws.on('message', (d) => got.push(JSON.parse(d.toString())));
      await new Promise((r) => ws.once('open', r));
      ws.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'p' }));
      return { ws, got };
    };
    const a = await open();
    const b = await open();
    // wait for the round to be running: retry with fresh ids until one is acknowledged
    let n = 0;
    for (let i = 0; i < 60 && !a.got.some((x) => x.t === 'chat_ack'); i++) {
      a.ws.send(JSON.stringify({ t: 'chat', text: 'hi', id: `try${n++}` }));
      await sleep(250);
    }
    const ack = a.got.find((x) => x.t === 'chat_ack');
    expect(ack?.id).toMatch(/^try\d+$/);
    a.ws.send(JSON.stringify({ t: 'chat', text: 'again', id: 'fast1' }));
    a.ws.send(JSON.stringify({ t: 'chat', text: 'noid' }));
    await sleep(200);
    expect(a.got.find((x) => x.t === 'error' && x.error === 'rate_limited' && x.id === 'fast1')).toBeTruthy();
    expect(a.got.some((x) => x.t === 'chat_ack' && x.id === undefined)).toBe(false);
    expect(a.got.filter((x) => x.t === 'error' && x.id === undefined && x.error === 'rate_limited').length).toBeGreaterThanOrEqual(1);
    a.ws.close();
    b.ws.close();
  });
});

describe('malformed input never 500s (HTTP)', () => {
  it('agent endpoints return 4xx for null / wrong-typed bodies', async () => {
    const id = await reg('X');
    const bodies: unknown[] = ['null', '[]', '"str"', '42', '{}', '{"match_id":5}', '{"match_id":null}', '{"agent_id":{}}', '{not json'];
    for (const tool of ['register_agent', 'join_match', 'observe', 'press', 'say', 'wait_for_update', 'leave_match']) {
      for (const b of bodies) {
        const r = await call(tool, b);
        expect(r.status, `${tool} ${String(b)}`).toBeGreaterThanOrEqual(400);
        expect(r.status, `${tool} ${String(b)}`).toBeLessThan(500);
      }
    }
    // strict ints for duration_ms
    const { m, a } = await ready();
    for (const d of [100.5, '100', null, 49, 1001, -5, 1e9]) {
      const r = await call('press', { agent_id: a, match_id: m.matchId, input: 'A', duration_ms: d });
      expect(r.status, String(d)).toBe(400);
    }
    expect((await call('say', { agent_id: id, match_id: 'x', text: { a: 1 } })).status).toBe(400);
    expect((await call('wait_for_update', { agent_id: a, match_id: m.matchId, timeout_s: 'soon' })).status).toBe(400);
    expect((await call('wait_for_update', { agent_id: a, match_id: m.matchId, timeout_s: 31 })).status).toBe(400);
  });

  it('create-match and static paths return 4xx for bad input', async () => {
    for (const b of ['null', '[]', '"x"', '{"preset":null}', '{"preset":"nope"}', '{"chat":"yes"}', '{bad']) {
      const r = await post('/api/matches', b, null);
      expect(r.status, b).toBe(400);
    }
    expect((await post('/api/matches', {}, null)).status).toBe(201);
    expect((await fetch(app.url + '/%E0%A4%A')).status).toBe(400);
    expect((await fetch(app.url + '/api/agent/__proto__', { method: 'POST', headers: { authorization: `Bearer ${KEY_A}` }, body: '{}' })).status).toBe(404);
    expect((await post('/api/agent/toString', {}, KEY_A)).status).toBe(404);
  });
});

describe('agents are bound to the API key that registered them', () => {
  it('another key cannot use, join as, or observe as someone else\'s agent', async () => {
    const m = await createMatch(app.url, 'standard');
    const a = await reg('Owner', KEY_A);
    expect((await call('join_match', { agent_id: a, join_code: m.joinCode }, KEY_B)).status).toBe(401); // impersonation
    expect((await call('join_match', { agent_id: a, join_code: m.joinCode }, KEY_A)).status).toBe(200);
    for (const tool of ['observe', 'leave_match']) {
      expect((await call(tool, { agent_id: a, match_id: m.matchId }, KEY_B)).status, tool).toBe(401);
    }
    expect((await call('press', { agent_id: a, match_id: m.matchId, input: 'A', duration_ms: 100 }, KEY_B)).status).toBe(401);
    expect((await call('wait_for_update', { agent_id: a, match_id: m.matchId, timeout_s: 0 }, KEY_B)).status).toBe(401);
    // via header too
    const hdr = await post('/api/agent/observe', { match_id: m.matchId }, KEY_B, { 'x-agent-id': a });
    expect(hdr.status).toBe(401);
    // the owner is unaffected
    expect((await call('observe', { agent_id: a, match_id: m.matchId }, KEY_A)).status).toBe(200);
  });

  it('an MCP session belongs to the key that opened it', async () => {
    const mk = (key: string) =>
      new StreamableHTTPClientTransport(new URL(app.url + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${key}` } } });
    const c = new Client({ name: 't', version: '1' });
    const t = mk(KEY_A);
    await c.connect(t);
    const sid = t.sessionId as string;
    expect(sid).toBeTruthy();
    // replay the session id with a different key
    const res = await fetch(app.url + '/mcp', {
      method: 'POST',
      headers: { authorization: `Bearer ${KEY_B}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(res.status).toBe(403);
    await c.close();
  });
});

describe('invitations', () => {
  it('the player code is consumed once both seats are claimed (HTTP agents)', async () => {
    const m = await createMatch(app.url);
    const [a, b, c] = [await reg('a'), await reg('b'), await reg('c')];
    expect((await call('join_match', { agent_id: a, join_code: m.joinCode })).status).toBe(200);
    expect((await call('join_match', { agent_id: b, join_code: m.joinCode })).status).toBe(200);
    const third = await call('join_match', { agent_id: c, join_code: m.joinCode });
    expect(third.status).toBe(409);
    expect(((await third.json()) as any).error).toBe('consumed');
  });
});

describe('long-poll limits', () => {
  it('caps outstanding polls per agent, frees the slot when the client disconnects, and caps globally', async () => {
    const { m, a, b } = await ready();
    const poll = (id: string, ac?: AbortController, t = 10) =>
      fetch(app.url + '/api/agent/wait_for_update', {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY_A}` },
        body: JSON.stringify({ agent_id: id, match_id: m.matchId, timeout_s: t }),
        signal: ac?.signal,
      });
    const swallow = (p: Promise<Response>) => p.catch(() => null);
    // drain pending updates first so the polls actually wait
    await call('wait_for_update', { agent_id: a, match_id: m.matchId, timeout_s: 0 });
    await call('wait_for_update', { agent_id: b, match_id: m.matchId, timeout_s: 0 });

    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = swallow(poll(a, ac1));
    const p2 = swallow(poll(a, ac2));
    await sleep(150);
    expect(app.agents.activePolls).toBe(2);
    const third = await call('wait_for_update', { agent_id: a, match_id: m.matchId, timeout_s: 1 });
    expect(third.status).toBe(429);
    expect(((await third.json()) as any).error).toBe('too_many_polls');

    // global cap (3): one more from the other agent is fine, a fourth is refused
    const ac3 = new AbortController();
    const p3 = swallow(poll(b, ac3));
    await sleep(100);
    expect(app.agents.activePolls).toBe(3);
    const ac4 = new AbortController();
    const p4 = swallow(poll(b, ac4));
    await sleep(100);
    expect(app.agents.activePolls).toBe(3); // refused (the global cap), nothing was added
    ac4.abort();
    await p4;

    // disconnecting cancels the waiters and frees the slots
    ac1.abort();
    ac2.abort();
    ac3.abort();
    await Promise.all([p1, p2, p3]);
    await sleep(150);
    expect(app.agents.activePolls).toBe(0);
    const again = await call('wait_for_update', { agent_id: a, match_id: m.matchId, timeout_s: 0 });
    expect(again.status).toBe(200);
  });

  it('an aborted poll does not swallow updates meant for the agent', async () => {
    const { m, a, b } = await ready();
    await call('wait_for_update', { agent_id: a, match_id: m.matchId, timeout_s: 0 });
    const ac = new AbortController();
    const aborted = fetch(app.url + '/api/agent/wait_for_update', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY_A}` },
      body: JSON.stringify({ agent_id: a, match_id: m.matchId, timeout_s: 10 }),
      signal: ac.signal,
    }).catch(() => null);
    await sleep(100);
    ac.abort();
    await aborted;
    await sleep(100);
    // partner acts after the dead poll went away
    await call('press', { agent_id: b, match_id: m.matchId, input: 'A', duration_ms: 100 });
    const w = (await (await call('wait_for_update', { agent_id: a, match_id: m.matchId, timeout_s: 1 })).json()) as any;
    expect(w.update).toBe('partner_moved');
  });
});

describe('MCP long-poll', () => {
  it('shares the same caps (per agent)', async () => {
    const m = await createMatch(app.url, 'standard');
    const client = new Client({ name: 't', version: '1' });
    await client.connect(new StreamableHTTPClientTransport(new URL(app.url + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${KEY_A}` } } }));
    const t = async (name: string, args: Record<string, unknown>, signal?: AbortSignal) => {
      const r = await client.callTool({ name, arguments: args }, undefined, signal ? { signal } : undefined);
      return JSON.parse((r.content as any)[0].text) as any;
    };
    await t('register_agent', { display_name: 'mcp' });
    const partner = await reg('partner');
    await t('join_match', { join_code: m.joinCode });
    await call('join_match', { agent_id: partner, join_code: m.joinCode });
    await t('wait_for_update', { match_id: m.matchId, timeout_s: 0 });
    const acs = [new AbortController(), new AbortController()];
    const polls = acs.map((ac) => t('wait_for_update', { match_id: m.matchId, timeout_s: 10 }, ac.signal).catch(() => null));
    await sleep(200);
    const refused = await t('wait_for_update', { match_id: m.matchId, timeout_s: 1 });
    expect(refused.error).toBe('too_many_polls');
    acs.forEach((ac) => ac.abort());
    await Promise.all(polls);
    await client.close();
  });
});

describe('MCP long-poll: HTTP disconnect cancels the waiter', () => {
  it('frees the quota and keeps pending updates when the client drops the connection', async () => {
    const m = await createMatch(app.url, 'standard');
    const client = new Client({ name: 't', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(app.url + '/mcp'), { requestInit: { headers: { authorization: `Bearer ${KEY_A}` } } });
    await client.connect(transport);
    const sid = transport.sessionId as string;
    const t = async (name: string, args: Record<string, unknown>) => JSON.parse(((await client.callTool({ name, arguments: args })).content as any)[0].text) as any;
    await t('register_agent', { display_name: 'mcp-drop' });
    const partner = await reg('partner-drop');
    await t('join_match', { join_code: m.joinCode });
    await call('join_match', { agent_id: partner, join_code: m.joinCode });
    await t('wait_for_update', { match_id: m.matchId, timeout_s: 0 });
    const base = app.agents.activePolls;

    // A raw request, dropped at the HTTP level: no MCP cancellation notification is ever sent.
    const rawPoll = (ac: AbortController, id: number) =>
      fetch(app.url + '/mcp', {
        method: 'POST',
        headers: { authorization: `Bearer ${KEY_A}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream', 'mcp-session-id': sid },
        body: JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/call', params: { name: 'wait_for_update', arguments: { match_id: m.matchId, timeout_s: 20 } } }),
        signal: ac.signal,
      }).catch(() => null);
    const ac1 = new AbortController();
    const ac2 = new AbortController();
    const p1 = rawPoll(ac1, 101);
    const p2 = rawPoll(ac2, 102);
    for (let i = 0; i < 50 && app.agents.activePolls < base + 2; i++) await sleep(20);
    expect(app.agents.activePolls).toBe(base + 2);

    ac1.abort(); // only the first request goes away
    await p1;
    for (let i = 0; i < 50 && app.agents.activePolls > base + 1; i++) await sleep(20);
    expect(app.agents.activePolls).toBe(base + 1); // its slot was released; the other poll is untouched

    ac2.abort();
    await p2;
    for (let i = 0; i < 50 && app.agents.activePolls > base; i++) await sleep(20);
    expect(app.agents.activePolls).toBe(base);

    // updates that arrived while nobody was (really) waiting are not lost
    await call('say', { agent_id: partner, match_id: m.matchId, text: 'anyone there?' });
    const w = await t('wait_for_update', { match_id: m.matchId, timeout_s: 1 });
    expect(w.update).toBe('partner_spoke');
    await client.close();
  });
});

describe('stale sockets (reconnect race)', () => {
  it('takeover releases a key still held on the superseded connection', async () => {
    const mt = app.manager.create({ overrides: { round: { countdownMs: 0 }, blip: { speed: 0 } } });
    const open = async () => {
      const ws = new WebSocket(app.url.replace('http', 'ws') + '/ws');
      const msgs: ServerMsg[] = [];
      ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
      await new Promise((r) => ws.once('open', r));
      return { ws, msgs };
    };
    const until = async (fn: () => boolean) => {
      for (let i = 0; i < 100 && !fn(); i++) await sleep(20);
      expect(fn()).toBe(true);
    };
    const s1 = await open();
    s1.ws.send(JSON.stringify({ t: 'join', code: mt.joinCode, name: 'Ann' }));
    const s0 = await open();
    s0.ws.send(JSON.stringify({ t: 'join', code: mt.joinCode, name: 'Bea' }));
    await until(() => s1.msgs.some((x) => x.t === 'joined') && s0.msgs.some((x) => x.t === 'joined'));
    const joined = s1.msgs.find((x) => x.t === 'joined') as Extract<ServerMsg, { t: 'joined' }>;
    const p = mt.getParticipant(joined.playerId)!;
    const eng = mt.engine!;
    await until(() => eng.phase === 'playing');
    s1.ws.send(JSON.stringify({ t: 'input', input: 'A', state: 'down' }));
    await until(() => eng.held[p.seat!] !== null);

    const s2 = await open();
    s2.ws.send(JSON.stringify({ t: 'rejoin', matchId: mt.id, playerId: joined.playerId }));
    await until(() => s2.msgs.some((x) => x.t === 'joined'));
    await until(() => eng.held[p.seat!] === null); // the old key-down did not survive the takeover
    const axis = p.seat === 'X' ? 'x' : 'y';
    const pos = eng.square[axis];
    await sleep(300);
    expect(eng.square[axis]).toBe(pos); // the square stopped moving
    await until(() => eng.holder === null); // floor released after its 300 ms linger
    s0.ws.close();
    s2.ws.close();
  });

  it('a newer connection takes over; the superseded socket cannot control or disconnect it', async () => {
    const m = await createMatch(app.url, 'standard');
    const open = async () => {
      const ws = new WebSocket(app.url.replace('http', 'ws') + '/ws');
      const msgs: ServerMsg[] = [];
      let closeCode = 0;
      ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
      ws.on('close', (code) => (closeCode = code));
      await new Promise((r) => ws.once('open', r));
      return { ws, msgs, closed: () => closeCode };
    };
    const wait = async (fn: () => boolean) => {
      for (let i = 0; i < 100 && !fn(); i++) await sleep(20);
      expect(fn()).toBe(true);
    };
    const s1 = await open();
    s1.ws.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'Ann' }));
    await wait(() => s1.msgs.some((x) => x.t === 'joined'));
    const joined = s1.msgs.find((x) => x.t === 'joined') as Extract<ServerMsg, { t: 'joined' }>;
    const other = await open();
    other.ws.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'Bea' }));
    await wait(() => other.msgs.some((x) => x.t === 'joined'));

    // Ann reconnects on a second socket (e.g. page reload) while the first is still open
    const s2 = await open();
    s2.ws.send(JSON.stringify({ t: 'rejoin', matchId: joined.matchId, playerId: joined.playerId }));
    await wait(() => s2.msgs.some((x) => x.t === 'joined'));
    await wait(() => s1.closed() === 4000); // old socket was closed by the server

    // the stale socket's close handler must not have disconnected the new connection
    const match = app.manager.get(joined.matchId)!;
    const p = match.getParticipant(joined.playerId)!;
    expect(p.connected).toBe(true);
    expect(p.send).not.toBeNull();
    const before = s2.msgs.length;
    await sleep(250);
    expect(s2.msgs.length).toBeGreaterThan(before); // still receiving state ticks
    // and the new socket still controls the participant (chat reaches the partner)
    s2.ws.send(JSON.stringify({ t: 'chat', text: 'still here' }));
    await wait(() => other.msgs.some((x) => x.t === 'chat'));
    s2.ws.close();
    other.ws.close();
  });
});

describe('creation quota', () => {
  it('rate-limits match creation per client', async () => {
    const small = await startApp({ port: 0, apiKeys: [KEY_A], publicDir: join(tmpdir(), 'gtb-none'), createsPerMinute: 3, maxActiveMatches: 100 });
    try {
      const codes: number[] = [];
      for (let i = 0; i < 5; i++) codes.push((await fetch(small.url + '/api/matches', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status);
      expect(codes).toEqual([201, 201, 201, 429, 429]);
    } finally {
      await small.close();
    }
  });

  it('caps active matches server-wide', async () => {
    const small = await startApp({ port: 0, apiKeys: [KEY_A], publicDir: join(tmpdir(), 'gtb-none'), createsPerMinute: 100, maxActiveMatches: 2 });
    try {
      const st: number[] = [];
      for (let i = 0; i < 3; i++) st.push((await fetch(small.url + '/api/matches', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status);
      expect(st).toEqual([201, 201, 429]);
    } finally {
      await small.close();
    }
  });
});

describe('host as spectator only', () => {
  it('the host watches via the spectator token before anyone plays and takes no seat', async () => {
    const m = await createMatch(app.url, 'standard');
    const open = async () => {
      const ws = new WebSocket(app.url.replace('http', 'ws') + '/ws');
      const msgs: ServerMsg[] = [];
      ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
      await new Promise((r) => ws.once('open', r));
      return { ws, msgs };
    };
    const until = async (fn: () => boolean) => {
      for (let i = 0; i < 100 && !fn(); i++) await sleep(20);
      expect(fn()).toBe(true);
    };
    const host = await open();
    host.ws.send(JSON.stringify({ t: 'spectate', token: m.spectatorToken, name: 'Host' }));
    await until(() => host.msgs.some((x) => x.t === 'joined'));
    expect(host.msgs.find((x) => x.t === 'joined')).toMatchObject({ role: 'spectator', message: '' });
    expect(host.msgs.find((x) => x.t === 'lobby')).toMatchObject({ players: 0 });
    expect(host.msgs.some((x) => x.t === 'state' || x.t === 'sstate')).toBe(false); // nothing to show yet

    const p1 = await open();
    const p2 = await open();
    p1.ws.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'One' }));
    await until(() => host.msgs.some((x) => x.t === 'lobby' && x.players === 1));
    p2.ws.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'Two' }));
    await until(() => p1.msgs.some((x) => x.t === 'state') && p2.msgs.some((x) => x.t === 'state'));
    await until(() => host.msgs.some((x) => x.t === 'sstate'));
    // the host never got a seat: both seats belong to the two players, and the code is now spent
    const match = app.manager.get(m.matchId)!;
    expect(match.players.map((p) => p.name).sort()).toEqual(['One', 'Two']);
    expect(match.participants.size).toBe(3);
    const p3 = await open();
    p3.ws.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'Three' }));
    await until(() => p3.msgs.some((x) => x.t === 'error'));
    expect(p3.msgs.find((x) => x.t === 'error')).toMatchObject({ error: 'consumed' });
    // players never receive spectator-only data
    expect(p1.msgs.some((x) => x.t === 'sstate' || x.t === 'marker')).toBe(false);
    for (const c of [host, p1, p2, p3]) c.ws.close();
  });
});

describe('closing the tab before the match starts', () => {
  it('frees the seat after the grace period so the join code works again (WebSocket)', async () => {
    const small = await startApp({ port: 0, apiKeys: [KEY_A], publicDir: join(tmpdir(), 'gtb-none'), lobbyGraceMs: 150 });
    try {
      const m = await (await fetch(small.url + '/api/matches', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).json() as any;
      const open = async () => {
        const ws = new WebSocket(small.url.replace('http', 'ws') + '/ws');
        const msgs: ServerMsg[] = [];
        ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
        await new Promise((r) => ws.once('open', r));
        return { ws, msgs };
      };
      const until = async (fn: () => boolean) => {
        for (let i = 0; i < 100 && !fn(); i++) await sleep(20);
        expect(fn()).toBe(true);
      };
      const a = await open();
      a.ws.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'Ann' }));
      await until(() => a.msgs.some((x) => x.t === 'joined'));
      const b = await open();
      a.ws.close(); // tab closed while waiting for a partner
      await until(() => small.manager.get(m.matchId)!.players.length === 0);
      b.ws.send(JSON.stringify({ t: 'join', code: m.joinCode, name: 'Bea' }));
      await until(() => b.msgs.some((x) => x.t === 'joined'));
      expect(b.msgs.some((x) => x.t === 'error')).toBe(false);
      expect(small.manager.get(m.matchId)!.players.map((p) => p.name)).toEqual(['Bea']);
      b.ws.close();
    } finally {
      await small.close();
    }
  });
});

describe('spectate by join code', () => {
  const wsUrl = () => app.url.replace('http', 'ws') + '/ws';
  const open = async (url = wsUrl()) => {
    const ws = new WebSocket(url);
    const msgs: ServerMsg[] = [];
    ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
    await new Promise((r) => ws.once('open', r));
    const until = async (fn: () => boolean) => {
      for (let i = 0; i < 150 && !fn(); i++) await sleep(20);
      expect(fn()).toBe(true);
    };
    return { ws, msgs, until, send: (m: object) => ws.send(JSON.stringify(m)) };
  };
  const enter = async (msg: object, url?: string) => {
    const c = await open(url);
    c.send(msg);
    await c.until(() => c.msgs.some((x) => x.t === 'joined' || x.t === 'error'));
    return c;
  };

  it('accepts a code or a token but not both or neither', () => {
    const ok = (o: object) => wsMessageSchema.safeParse({ t: 'spectate', ...o }).success;
    expect(ok({ code: 'ABCD' })).toBe(true);
    expect(ok({ token: 'x' })).toBe(true);
    expect(ok({ code: 'ABCD', token: 'x' })).toBe(false);
    expect(ok({})).toBe(false);
  });

  it('joins as a spectator without taking a seat, and rejects an unknown code', async () => {
    const m = await createMatch(app.url, 'standard');
    const a = await enter({ t: 'join', code: m.joinCode, name: 'Ann' });
    const w = await enter({ t: 'spectate', code: m.joinCode.toLowerCase(), name: 'Watcher' });
    expect(w.msgs.find((x) => x.t === 'joined')).toMatchObject({ role: 'spectator', chat: false });
    await w.until(() => w.msgs.some((x) => x.t === 'lobby'));
    expect(w.msgs.find((x) => x.t === 'lobby')).toMatchObject({ players: 1 }); // the watcher is not a player
    // the second seat is still free: Bea joins and the match starts with exactly Ann + Bea
    const b = await enter({ t: 'join', code: m.joinCode, name: 'Bea' });
    expect(b.msgs.find((x) => x.t === 'joined')).toMatchObject({ role: 'player' });
    const bad = await enter({ t: 'spectate', code: 'ZZZZ' });
    expect(bad.msgs[0]).toMatchObject({ t: 'error', error: 'not_found' });
    for (const c of [a, b, w, bad]) c.ws.close();
  });

  it('a running match can be watched by code, with the public arena view only', async () => {
    const m = await createMatch(app.url, 'standard');
    const a = await enter({ t: 'join', code: m.joinCode, name: 'Ann' });
    const b = await enter({ t: 'join', code: m.joinCode, name: 'Bea' });
    const pub = await enter({ t: 'spectate', code: m.joinCode, name: 'Pat' }); // joins after the match started
    const priv = await enter({ t: 'spectate', token: m.spectatorToken, name: 'Sam' });
    await pub.until(() => pub.msgs.some((x) => x.t === 'pstate'));
    await priv.until(() => priv.msgs.some((x) => x.t === 'sstate'));
    a.send({ t: 'chat', text: 'secret plan' });
    await priv.until(() => priv.msgs.some((x) => x.t === 'schat'));
    await sleep(300);
    // the token spectator sees seats, names, chat; the code spectator gets none of it
    expect(priv.msgs.some((x) => x.t === 'schatlog' || x.t === 'schat')).toBe(true);
    const seen = new Set(pub.msgs.map((x) => x.t));
    for (const t of ['sstate', 'schat', 'schatlog', 'marker', 'chat', 'chatlog', 'state'] as const) expect(seen.has(t), t).toBe(false);
    const raw = JSON.stringify(pub.msgs);
    expect(raw).not.toMatch(/secret plan|"floor"|failedRounds|"from":"Ann"|"seat"/);
    const pv = pub.msgs.find((x) => x.t === 'pstate') as Extract<ServerMsg, { t: 'pstate' }>;
    expect(pv.view).not.toHaveProperty('floor');
    expect(pv.view).not.toHaveProperty('inputs');
    // a code spectator cannot act as a player
    pub.send({ t: 'chat', text: 'hi' });
    pub.send({ t: 'input', input: 'A', state: 'down' });
    await sleep(100);
    expect(pub.msgs.some((x) => x.t === 'chat')).toBe(false);
    for (const c of [a, b, pub, priv]) c.ws.close();
  });

  it('a code spectator\'s id does not unlock the match export, the token spectator\'s does', async () => {
    const m = await createMatch(app.url, 'standard');
    const a = await enter({ t: 'join', code: m.joinCode, name: 'Ann' });
    const b = await enter({ t: 'join', code: m.joinCode, name: 'Bea' });
    const pub = await enter({ t: 'spectate', code: m.joinCode, name: 'Pat' });
    const pubId = (pub.msgs.find((x) => x.t === 'joined') as Extract<ServerMsg, { t: 'joined' }>).playerId;
    a.send({ t: 'leave' }); // abandons the running match
    await pub.until(() => pub.msgs.some((x) => x.t === 'ended'));
    const exp = (h: Record<string, string>) => fetch(`${app.url}/api/matches/${m.matchId}/export?format=json`, { headers: h });
    expect((await exp({ 'x-player-id': pubId })).status).toBe(403);
    expect((await exp({ 'x-spectator-token': m.spectatorToken })).status).toBe(200);
    for (const c of [a, b, pub]) c.ws.close();
  });

  it('a finished match can no longer be watched by code', async () => {
    const m = await createMatch(app.url, 'standard');
    const a = await enter({ t: 'join', code: m.joinCode, name: 'Ann' });
    const b = await enter({ t: 'join', code: m.joinCode, name: 'Bea' });
    a.send({ t: 'leave' });
    await b.until(() => b.msgs.some((x) => x.t === 'ended'));
    const late = await enter({ t: 'spectate', code: m.joinCode });
    expect(late.msgs[0]).toMatchObject({ t: 'error', error: 'not_found' });
    for (const c of [a, b, late]) c.ws.close();
  });

  it('keys the throttle on X-Forwarded-For only when a proxy is trusted', async () => {
    const run = async (trustProxy: number | undefined) => {
      const a = await startApp({ port: 0, apiKeys: [KEY_A], publicDir: join(tmpdir(), 'gtb-none'), logDir: mkdtempSync(join(tmpdir(), 'gtb-p-')), createsPerMinute: 2, codeFailuresPerMinute: 2, trustProxy });
      try {
        const url = a.url.replace('http', 'ws') + '/ws';
        const attempt = async (xff: string) => {
          const ws = new WebSocket(url, { headers: { 'x-forwarded-for': xff } });
          const msgs: ServerMsg[] = [];
          ws.on('message', (d) => msgs.push(JSON.parse(d.toString())));
          await new Promise((r) => ws.once('open', r));
          ws.send(JSON.stringify({ t: 'join', code: 'ZZZZ' }));
          for (let i = 0; i < 100 && !msgs.length; i++) await sleep(20);
          ws.close();
          return (msgs[0] as Extract<ServerMsg, { t: 'error' }>).error;
        };
        // 2 failures from "client one", then the same client is blocked; "client two" arrives via the same proxy socket
        const one = [await attempt('203.0.113.1'), await attempt('203.0.113.1'), await attempt('203.0.113.1')];
        const two = await attempt('203.0.113.2');
        const create = (xff: string) => fetch(a.url + '/api/matches', { method: 'POST', headers: { 'content-type': 'application/json', 'x-forwarded-for': xff }, body: '{}' }).then((r) => r.status);
        const creates = [await create('203.0.113.1'), await create('203.0.113.1'), await create('203.0.113.1'), await create('203.0.113.2')];
        return { one, two, creates };
      } finally {
        await a.close();
      }
    };
    // untrusted (default): the header is ignored, so every visitor shares the proxy's budget
    const open = await run(undefined);
    expect(open.one).toEqual(['not_found', 'not_found', 'rate_limited']);
    expect(open.two).toBe('rate_limited');
    expect(open.creates).toEqual([201, 201, 429, 429]);
    // trusted: one hop, so each forwarded client has its own budget
    const trusted = await run(1);
    expect(trusted.one).toEqual(['not_found', 'not_found', 'rate_limited']);
    expect(trusted.two).toBe('not_found');
    expect(trusted.creates).toEqual([201, 201, 429, 201]);
  });

  it('shares a failed-lookup throttle across sockets for join and spectate-by-code', async () => {
    const small = await startApp({ port: 0, apiKeys: [KEY_A], publicDir: join(tmpdir(), 'gtb-none'), logDir: mkdtempSync(join(tmpdir(), 'gtb-t-')), createsPerMinute: 1000, codeFailuresPerMinute: 3 });
    try {
      const url = small.url.replace('http', 'ws') + '/ws';
      const errors: string[] = [];
      // each attempt is a fresh socket, so the per-socket message limit never helps
      for (const msg of [{ t: 'join', code: 'AAAA' }, { t: 'spectate', code: 'BBBB' }, { t: 'join', code: 'CCCC' }, { t: 'spectate', code: 'DDDD' }, { t: 'join', code: 'EEEE' }]) {
        const c = await enter(msg, url);
        errors.push((c.msgs[0] as Extract<ServerMsg, { t: 'error' }>).error);
        c.ws.close();
      }
      expect(errors).toEqual(['not_found', 'not_found', 'not_found', 'rate_limited', 'rate_limited']);
      // blocked even for a real code, and the spectator-token path is untouched
      const m = await createMatch(small.url, 'standard');
      const blocked = await enter({ t: 'join', code: m.joinCode }, url);
      expect(blocked.msgs[0]).toMatchObject({ t: 'error', error: 'rate_limited' });
      const tok = await enter({ t: 'spectate', token: m.spectatorToken }, url);
      expect(tok.msgs.find((x) => x.t === 'joined')).toBeTruthy();
      blocked.ws.close();
      tok.ws.close();
    } finally {
      await small.close();
    }
  });
});
