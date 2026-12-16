/* eslint-disable @typescript-eslint/no-explicit-any */
import { mkdtempSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { Replayer } from '../src/engine/replay';
import { Solver, type Obs } from '../src/bot/solver';
import { startApp, type App } from '../src/server/app';
import { TOOL_NAMES } from '../src/server/mcp';
import type { EngineEvent, MatchResult, PlayerView, ServerMsg } from '../src/shared/types';
import { createMatch, runBot } from '../scripts/bot-agent';

const KEY = 'test-key';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let app: App;
let logDir: string;

beforeAll(async () => {
  logDir = mkdtempSync(join(tmpdir(), 'gtb-'));
  app = await startApp({ port: 0, apiKeys: [KEY], publicDir: join(logDir, 'nope'), logDir });
});
afterAll(async () => {
  await app.close();
});

/** A browser-equivalent client: only sees `state` messages, only sends down/up/chat. */
class WsPlayer {
  msgs: ServerMsg[] = [];
  view: PlayerView | null = null;
  playerId = '';
  result: MatchResult | null = null;
  readonly solver = new Solver();
  private constructor(readonly ws: WebSocket) {}

  /** `codeOrToken` is the player join code, or the spectator token when role is 'spectator'. */
  static async connect(baseUrl: string, codeOrToken: string, role: 'player' | 'spectator', name: string, kind?: 'human' | 'agent', userAgent?: string): Promise<WsPlayer> {
    const ws = new WebSocket(baseUrl.replace('http', 'ws') + '/ws', userAgent ? { headers: { 'user-agent': userAgent } } : undefined);
    const p = new WsPlayer(ws);
    ws.on('message', (d) => {
      const m = JSON.parse(d.toString()) as ServerMsg;
      p.msgs.push(m);
      if (m.t === 'state') p.view = m.view;
      if (m.t === 'joined') p.playerId = m.playerId;
      if (m.t === 'ended') p.result = m.result;
    });
    await new Promise<void>((res, rej) => {
      ws.once('open', () => res());
      ws.once('error', rej);
    });
    ws.send(JSON.stringify(role === 'player' ? { t: 'join', code: codeOrToken, name, kind } : { t: 'spectate', token: codeOrToken, name, kind }));
    await p.waitFor((m) => m.t === 'joined' || m.t === 'error');
    return p;
  }

  async waitFor(pred: (m: ServerMsg) => boolean, ms = 5000): Promise<ServerMsg> {
    const end = Date.now() + ms;
    for (;;) {
      const hit = this.msgs.find(pred);
      if (hit) return hit;
      if (Date.now() > end) throw new Error('timeout waiting for message');
      await sleep(10);
    }
  }

  send(m: object): void {
    this.ws.send(JSON.stringify(m));
  }

  async play(timeoutMs = 90_000): Promise<MatchResult> {
    const end = Date.now() + timeoutMs;
    let said = false;
    while (!this.result && Date.now() < end) {
      const v = this.view;
      if (!v || v.status !== 'playing') {
        await sleep(40);
        continue;
      }
      if (!said) {
        said = true;
        this.send({ t: 'chat', text: 'on it' });
      }
      const act = this.solver.next(v as Obs);
      if (act.kind === 'wait' || v.floor === 'partner') {
        await sleep(50);
        continue;
      }
      const before = this.view as PlayerView;
      this.send({ t: 'input', input: act.input, state: 'down' });
      await sleep(act.ms);
      this.send({ t: 'input', input: act.input, state: 'up' });
      await sleep(90);
      // The floor stays with the mover for 300 ms after release, so seeing 'you' now means the
      // press was accepted (a blocked press leaves the floor with the partner) even if the state
      // stream lags under load.
      const mine = this.view?.floor === 'you';
      if (mine && this.view) this.solver.learn(act.input, act.ms, before as Obs, this.view as Obs);
    }
    if (!this.result) throw new Error(`did not finish in time: view=${JSON.stringify(this.view)} model=${JSON.stringify(this.solver.model)} speed=${this.solver.speed}`);
    return this.result;
  }

  close(): void {
    this.ws.close();
  }
}

const post = (path: string, body: object, headers: Record<string, string> = {}) =>
  fetch(app.url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body) });

describe('self-declared participant kind over WebSocket', () => {
  it('records agent vs human in the log (defaulting to human) and pace follows', async () => {
    const m = await createMatch(app.url, 'easy');
    const a = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Robo', 'agent');
    const b = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Bea');
    const spec = await WsPlayer.connect(app.url, m.spectatorToken, 'spectator', 'Sam', 'human');
    await a.waitFor((x) => x.t === 'state');
    a.ws.send(JSON.stringify({ t: 'chat', text: 'hi' }));
    b.ws.send(JSON.stringify({ t: 'chat', text: 'hello' }));
    await spec.waitFor((x) => x.t === 'schat' && x.entry.text === 'hello');
    const entries = spec.msgs.filter((x): x is Extract<ServerMsg, { t: 'schat' }> => x.t === 'schat').map((x) => [x.entry.text, x.entry.kind]);
    expect(entries).toEqual(expect.arrayContaining([['hi', 'agent'], ['hello', 'human']]));
    spec.close();
    a.close();
    b.close();
  });

  it('classifies an automated browser as agent even when it declares human (or nothing)', async () => {
    const m = await createMatch(app.url, 'easy');
    const codex = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Codex', 'human', 'Mozilla/5.0 HeadlessChrome/130.0 Safari/537.36');
    const person = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Bea', undefined, 'Mozilla/5.0 (Macintosh) Chrome/130.0 Safari/537.36');
    const spec = await WsPlayer.connect(app.url, m.spectatorToken, 'spectator', 'Sam');
    await codex.waitFor((x) => x.t === 'state');
    codex.ws.send(JSON.stringify({ t: 'chat', text: 'hi' }));
    person.ws.send(JSON.stringify({ t: 'chat', text: 'hello' }));
    await spec.waitFor((x) => x.t === 'schat' && x.entry.text === 'hello');
    const entries = spec.msgs.filter((x): x is Extract<ServerMsg, { t: 'schat' }> => x.t === 'schat').map((x) => [x.entry.text, x.entry.kind]);
    expect(entries).toEqual(expect.arrayContaining([['hi', 'agent'], ['hello', 'human']]));
    spec.close();
    codex.close();
    person.close();
  });
});

describe('real-time match: two browser (WebSocket) clients + spectator', () => {
  it('plays to a win with a scripted solver, with a replayable log', async () => {
    const m = await createMatch(app.url, 'easy');
    const a = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Ann');
    // the player code is NOT a spectator capability; the separate token is
    const noSpec = await WsPlayer.connect(app.url, m.joinCode, 'spectator', 'Mallory');
    expect(noSpec.msgs.find((x) => x.t === 'error')).toMatchObject({ error: 'not_found' });
    noSpec.close();
    // (spectating *by code* is a separate, restricted path; see hardening.test.ts)
    const lobbyCount = (c: WsPlayer) => c.msgs.filter((x) => x.t === 'lobby').pop();
    expect(lobbyCount(a)).toMatchObject({ players: 1 }); // the refused token-field attempt took no seat
    const spec = await WsPlayer.connect(app.url, m.spectatorToken, 'spectator', 'Sam');
    const b = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Bea');

    // players are told only "Work together."; third player is refused
    const joined = a.msgs.find((x) => x.t === 'joined');
    expect(joined).toMatchObject({ message: 'Work together.', chat: true, role: 'player' });
    const extra = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Eve');
    expect(extra.msgs.find((x) => x.t === 'error')).toMatchObject({ error: 'consumed' }); // invitation spent
    extra.close();

    // the log is withheld while the match is live (it contains seats + mappings)
    expect((await fetch(`${app.url}/api/matches/${m.matchId}/log`)).status).toBe(403);

    const [ra, rb] = await Promise.all([a.play(), b.play()]);
    expect(ra.result).toBe('win');
    expect(rb.result).toBe('win');
    expect(ra.timeToWinMs).toBeGreaterThanOrEqual(5000);
    expect(ra.replay).toContain(m.matchId);
    await spec.waitFor((x) => x.t === 'ended');

    // players never saw spectator-only markers or labelled chat; the spectator did
    expect(a.msgs.some((x) => x.t === 'marker' || x.t === 'schat' || x.t === 'sstate')).toBe(false);
    const markers = spec.msgs.filter((x): x is Extract<ServerMsg, { t: 'marker' }> => x.t === 'marker').map((x) => x.text);
    expect(markers.some((t) => /took the floor/.test(t))).toBe(true);
    expect(markers).toContain('Grip started');
    const chats = spec.msgs.filter((x): x is Extract<ServerMsg, { t: 'schat' }> => x.t === 'schat');
    expect(chats.length).toBeGreaterThanOrEqual(2);
    expect(chats[0]?.entry).toMatchObject({ kind: 'human', text: 'on it' });
    expect(['X', 'Y']).toContain(chats[0]?.entry.seat);
    // players see You / Partner
    const aChat = a.msgs.filter((x): x is Extract<ServerMsg, { t: 'chat' }> => x.t === 'chat').map((x) => x.entry.from);
    expect(new Set(aChat)).toEqual(new Set(['you', 'partner']));
    // nothing in a player's state stream reveals axis / mapping / goal
    expect(JSON.stringify(a.msgs.filter((x) => x.t === 'state'))).not.toMatch(/axis|mapping|target|goal|velocity/i);

    // log endpoint + JSONL file; deterministic replay reproduces the outcome
    const logRes = await fetch(`${app.url}/api/matches/${m.matchId}/log`);
    expect(logRes.status).toBe(200);
    const { events } = (await logRes.json()) as { events: ({ k: string } & Record<string, unknown>)[] };
    const file = join(logDir, `${m.matchId}.jsonl`);
    expect(existsSync(file)).toBe(true);
    const fileLines = readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { k: string });
    expect(fileLines).toEqual(events);
    // participant capabilities never reach the public log or the file
    for (const pid of [a.playerId, b.playerId, spec.playerId]) {
      expect(JSON.stringify(events)).not.toContain(pid);
      expect(readFileSync(file, 'utf8')).not.toContain(pid);
    }
    const meta = events.find((e) => e.k === 'meta') as unknown as { seed: number; config: never };
    const start = events.find((e) => e.k === 'start') as unknown as { pace: 'realtime' };
    const end = events.find((e) => e.k === 'end') as unknown as { tick: number };
    const engineEvents = events.filter((e) => 'tick' in e && e.k !== 'chat' && e.k !== 'end') as unknown as EngineEvent[];
    const rep = new Replayer({ seed: meta.seed, pace: start.pace, config: meta.config }, engineEvents, end.tick);
    rep.runToEnd();
    expect(rep.engine.phase).toBe('won');
    expect(rep.events).toEqual(engineEvents);
    // telemetry: accepted + blocked inputs are both recorded
    const downs = engineEvents.filter((e) => e.k === 'down') as Extract<EngineEvent, { k: 'down' }>[];
    expect(downs.length).toBeGreaterThan(0);
    expect(events.some((e) => e.k === 'chat')).toBe(true);
    a.close();
    b.close();
    spec.close();
  }, 120_000);
});

describe('real-time match: two HTTP agents', () => {
  it('both agents learn the controls by probing and win; log is replayable', async () => {
    const m = await createMatch(app.url, 'easy');
    const logs: string[] = [];
    const [r1, r2] = await Promise.all([
      runBot({ baseUrl: app.url, apiKey: KEY, strategy: 'scripted', name: 'Bot1', code: m.joinCode, log: (s) => logs.push(s) }),
      runBot({ baseUrl: app.url, apiKey: KEY, strategy: 'scripted', name: 'Bot2', code: m.joinCode, log: (s) => logs.push(s) }),
    ]);
    expect(r1.outcome).toBe('win');
    expect(r2.outcome).toBe('win');
    expect(r1.presses + r2.presses).toBeGreaterThan(10);
    const { events } = (await (await fetch(`${app.url}/api/matches/${m.matchId}/log`)).json()) as { events: ({ k: string } & Record<string, unknown>)[] };
    const meta = events.find((e) => e.k === 'meta') as unknown as { seed: number; config: never };
    const start = events.find((e) => e.k === 'start') as unknown as { pace: 'realtime'; seats: Record<string, { kind: string }> };
    expect(start.pace).toBe('realtime');
    // agent ids are bearer-style capabilities: never in the public log
    expect(JSON.stringify(events)).not.toContain(r1.agentId);
    expect(JSON.stringify(events)).not.toContain(r2.agentId);
    // the match began with a countdown
    expect(events.find((e) => e.k === 'round_start')).toMatchObject({ countdownMs: 3000 });
    expect(Object.values(start.seats).map((s) => s.kind)).toEqual(['agent', 'agent']);
    const end = events.find((e) => e.k === 'end') as unknown as { tick: number };
    const engineEvents = events.filter((e) => 'tick' in e && e.k !== 'chat' && e.k !== 'end') as unknown as EngineEvent[];
    const rep = new Replayer({ seed: meta.seed, pace: 'realtime', config: meta.config }, engineEvents, end.tick);
    rep.runToEnd();
    expect(rep.engine.phase).toBe('won');
    expect(rep.events).toEqual(engineEvents);
  }, 120_000);
});

describe('agent HTTP API', () => {
  const call = async (tool: string, body: object, key: string | null = KEY) =>
    post(`/api/agent/${tool}`, body, key ? { authorization: `Bearer ${key}` } : {});

  it('requires the static API key', async () => {
    expect((await call('register_agent', { display_name: 'x' }, null)).status).toBe(401);
    expect((await call('register_agent', { display_name: 'x' }, 'wrong')).status).toBe(401);
    const viaHeader = await post('/api/agent/register_agent', { display_name: 'x' }, { 'x-api-key': KEY });
    expect(viaHeader.status).toBe(200);
  });

  const observe = async (agentId: string, matchId: string) =>
    (await (await call('observe', { agent_id: agentId, match_id: matchId })).json()) as Record<string, any>;

  it('observe returns only perceivable fields and labels partner chat; press reports floor rejection', async () => {
    const m = await createMatch(app.url, 'standard');
    const reg = async (n: string) => ((await (await call('register_agent', { display_name: n })).json()) as { agent_id: string }).agent_id;
    const [a, b] = [await reg('A1'), await reg('B1')];
    const ja = (await (await call('join_match', { agent_id: a, join_code: m.joinCode })).json()) as Record<string, unknown>;
    expect(ja).toMatchObject({ message: 'Work together.', chat: 'on', match_id: m.matchId });
    const early = (await (await call('observe', { agent_id: a, match_id: m.matchId })).json()) as Record<string, unknown>;
    expect(early.status).toBe('waiting_for_partner');
    await call('join_match', { agent_id: b, join_code: m.joinCode });

    // matches start with a 3 s countdown: inputs are ignored until it ends
    const early2 = (await (await call('observe', { agent_id: a, match_id: m.matchId })).json()) as Record<string, any>;
    expect(early2.status).toBe('countdown');
    const cd = (await (await call('press', { agent_id: a, match_id: m.matchId, input: 'A', duration_ms: 1000 })).json()) as Record<string, any>;
    expect(cd).toMatchObject({ accepted: false, reason: 'not_playing' });
    expect(cd.snapshot.countdown_s).toBeLessThanOrEqual(3);
    for (let i = 0; i < 40 && (await observe(a, m.matchId)).status === 'countdown'; i++) await sleep(150);
    expect((await observe(a, m.matchId)).status).toBe('playing');

    const obs = (await (await call('observe', { agent_id: a, match_id: m.matchId })).json()) as Record<string, unknown>;
    expect(Object.keys(obs).sort()).toEqual(
      ['arena', 'border_glow', 'chat', 'countdown_s', 'dot', 'floor', 'inputs', 'ring', 'round', 'rounds_total', 'square', 'status', 'time_left_s'].sort(),
    );
    expect(obs.inputs).toEqual(['A', 'B']);
    expect(obs.floor).toBe('free');
    expect(JSON.stringify(obs)).not.toMatch(/target|axis|goal|velocity|seat|mapping/i);

    // chat: partner text is labelled
    expect((await call('say', { agent_id: b, match_id: m.matchId, text: 'hello partner' })).status).toBe(200);
    const withChat = (await (await call('observe', { agent_id: a, match_id: m.matchId })).json()) as { chat: { from: string; text: string }[] };
    expect(withChat.chat).toMatchObject([{ from: 'partner', text: 'hello partner' }]);
    expect((await call('say', { agent_id: b, match_id: m.matchId, text: 'again' })).status).toBe(429);
    expect((await call('say', { agent_id: b, match_id: m.matchId, text: 'x'.repeat(281) })).status).toBe(400);

    // press: accepted for the first mover, rejected (floor held) for the other, snapshot included
    const p1 = (await (await call('press', { agent_id: a, match_id: m.matchId, input: 'A', duration_ms: 100 })).json()) as Record<string, any>;
    expect(p1.accepted).toBe(true);
    expect(p1.snapshot.floor).toBe('you');
    const p2 = (await (await call('press', { agent_id: b, match_id: m.matchId, input: 'A', duration_ms: 100 })).json()) as Record<string, any>;
    expect(p2).toMatchObject({ accepted: false, reason: 'floor_held' });
    expect((await call('press', { agent_id: a, match_id: m.matchId, input: 'C', duration_ms: 100 })).status).toBe(400);
    expect((await call('press', { agent_id: a, match_id: m.matchId, input: 'A', duration_ms: 5000 })).status).toBe(400);

    // rate limit: 5 presses/s per agent => 429 with retry hint
    const statuses: number[] = [];
    for (let i = 0; i < 6; i++) statuses.push((await call('press', { agent_id: a, match_id: m.matchId, input: 'B', duration_ms: 50 })).status);
    expect(statuses).toContain(429);

    // long-poll: partner moved (b's rejected press does not count; a's accepted one does for b)
    const w = (await (await call('wait_for_update', { agent_id: b, match_id: m.matchId, timeout_s: 1 })).json()) as Record<string, any>;
    expect(['partner_moved', 'partner_spoke']).toContain(w.update);
    const w2 = (await (await call('wait_for_update', { agent_id: b, match_id: m.matchId, timeout_s: 0.1 })).json()) as Record<string, any>;
    expect(['nothing', 'partner_moved']).toContain(w2.update);

    // leave => match ends for partner
    expect((await call('leave_match', { agent_id: a, match_id: m.matchId })).status).toBe(200);
    const w3 = (await (await call('wait_for_update', { agent_id: b, match_id: m.matchId, timeout_s: 1 })).json()) as Record<string, any>;
    expect(w3.update).toBe('match_ended');
  });

  it('rejects unknown agents and bad join codes', async () => {
    expect((await call('observe', { agent_id: 'nope', match_id: 'x' })).status).toBe(401);
    const reg = (await (await call('register_agent', { display_name: 'Z' })).json()) as { agent_id: string };
    expect((await call('join_match', { agent_id: reg.agent_id, join_code: 'ZZZZ' })).status).toBe(404);
  });
});

describe('MCP endpoint (streamable HTTP)', () => {
  const connect = async () => {
    const client = new Client({ name: 'test', version: '1' });
    const transport = new StreamableHTTPClientTransport(new URL(app.url + '/mcp'), {
      requestInit: { headers: { authorization: `Bearer ${KEY}` } },
    });
    await client.connect(transport);
    return client;
  };
  const tool = async (c: Client, name: string, args: Record<string, unknown>) => {
    const r = await c.callTool({ name, arguments: args });
    const text = (r.content as { text: string }[])[0]?.text ?? '{}';
    return { isError: Boolean(r.isError), data: JSON.parse(text) as Record<string, any> };
  };

  it('rejects requests without the API key', async () => {
    const res = await fetch(app.url + '/mcp', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
    expect(res.status).toBe(401);
  });

  it('exposes exactly the 7 tools with vague, rule-free descriptions', async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([...TOOL_NAMES].sort());
    expect(tools).toHaveLength(7);
    // argument schemas come from the shared zod shapes: strict integer duration in 50..1000
    const press = tools.find((t) => t.name === 'press');
    expect(press?.inputSchema.properties).toMatchObject({ duration_ms: { type: 'integer', minimum: 50, maximum: 1000 } });
    for (const t of tools) {
      expect(t.description ?? '').not.toMatch(/target|axis|goal|floor|cooldown|capture|grip|blip|square|seat/i);
    }
    await c.close();
  });

  it('plays a mixed match: an MCP agent and an HTTP bot win together', async () => {
    const m = await createMatch(app.url, 'easy');
    const c = await connect();
    const reg = await tool(c, 'register_agent', { display_name: 'McpBot' });
    expect(reg.data.agent_id).toBeTruthy();
    const httpBot = runBot({ baseUrl: app.url, apiKey: KEY, strategy: 'scripted', name: 'HttpBot', code: m.joinCode });
    await sleep(100);
    const joined = await tool(c, 'join_match', { join_code: m.joinCode });
    expect(joined.data).toMatchObject({ match_id: m.matchId, message: 'Work together.', chat: 'on' });

    const solver = new Solver();
    const matchId = m.matchId;
    const deadline = Date.now() + 90_000;
    let outcome = '';
    while (Date.now() < deadline) {
      const obs = (await tool(c, 'observe', { match_id: matchId })).data;
      if (obs.result || obs.status === 'won') {
        outcome = obs.result?.outcome ?? 'win';
        expect(JSON.stringify(obs)).not.toMatch(/target|axis|goal|velocity|mapping/i);
        break;
      }
      if (obs.status === 'waiting_for_partner') {
        await tool(c, 'wait_for_update', { match_id: matchId, timeout_s: 1 });
        continue;
      }
      if (obs.status === 'countdown') {
        await tool(c, 'press', { match_id: matchId, input: 'A', duration_ms: 1000 }); // spends game time
        await sleep(250);
        continue;
      }
      const act = solver.next(obs as unknown as Obs);
      if (act.kind === 'wait') {
        await tool(c, 'wait_for_update', { match_id: matchId, timeout_s: 0.1 });
        continue;
      }
      const r = await tool(c, 'press', { match_id: matchId, input: act.input, duration_ms: act.ms });
      if (r.data.accepted) solver.learn(act.input, act.ms, obs as unknown as Obs, r.data.snapshot as Obs);
      else await sleep(r.data.reason === 'rate_limited' ? 200 : 40);
    }
    expect(outcome).toBe('win');
    expect((await httpBot).outcome).toBe('win');
    // unknown match -> tool error, not a crash
    const bad = await tool(c, 'observe', { match_id: 'nope' });
    expect(bad.isError).toBe(true);
    await c.close();
  }, 120_000);
});

describe('losing: all three rounds fail', () => {
  /** a square too small to ever contain the blip, so no one can win */
  const hopeless = (extra: object = {}) => ({ square: { size: 3 }, ...extra });

  it('real-time: two WebSocket players and a spectator all see round 1..3 and then a loss', async () => {
    const m = app.manager.create({ overrides: hopeless({ round: { countdownMs: 300, limitMs: 1000 } }) });
    const a = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Ann');
    const b = await WsPlayer.connect(app.url, m.joinCode, 'player', 'Bea');
    const spec = await WsPlayer.connect(app.url, m.spectatorToken, 'spectator', 'Sam');
    await Promise.all([a, b, spec].map((c) => c.waitFor((x) => x.t === 'ended', 20_000)));
    for (const c of [a, b, spec]) {
      const ended = c.msgs.find((x) => x.t === 'ended') as Extract<ServerMsg, { t: 'ended' }>;
      expect(ended.result).toMatchObject({ result: 'lost', round: 3, roundsTotal: 3, failedRounds: 3, timeToWinMs: 0 });
      expect(ended.result.replay).toContain(m.id);
    }
    const roundsSeen = (c: WsPlayer) =>
      new Set(c.msgs.flatMap((x) => (x.t === 'state' || x.t === 'sstate' ? [x.view.round] : [])));
    expect(roundsSeen(a)).toEqual(new Set([1, 2, 3]));
    expect(roundsSeen(spec)).toEqual(new Set([1, 2, 3]));
    expect(a.view?.status).toBe('lost');
    const markers = spec.msgs.filter((x): x is Extract<ServerMsg, { t: 'marker' }> => x.t === 'marker').map((x) => x.text);
    expect(markers).toContain('Match lost: all 3 rounds failed');
    // log + replay
    const { events } = (await (await fetch(`${app.url}/api/matches/${m.id}/log`)).json()) as { events: ({ k: string } & Record<string, unknown>)[] };
    expect(events.find((e) => e.k === 'end')).toMatchObject({ result: 'lost', round: 3 });
    const meta = events.find((e) => e.k === 'meta') as unknown as { seed: number; config: never };
    const end = events.find((e) => e.k === 'end') as unknown as { tick: number };
    const engineEvents = events.filter((e) => 'tick' in e && e.k !== 'chat' && e.k !== 'end') as unknown as EngineEvent[];
    const rep = new Replayer({ seed: meta.seed, pace: 'realtime', config: meta.config }, engineEvents, end.tick);
    rep.runToEnd();
    expect(rep.engine.phase).toBe('lost');
    expect(rep.events).toEqual(engineEvents);
    for (const c of [a, b, spec]) c.close();
  }, 60_000);

  it('two HTTP bots finish with a loss instead of hanging', async () => {
    const m = app.manager.create({ overrides: hopeless({ round: { limitMs: 4000 } }) });
    const [r1, r2] = await Promise.all([
      runBot({ baseUrl: app.url, apiKey: KEY, strategy: 'scripted', name: 'L1', code: m.joinCode, maxSeconds: 60 }),
      runBot({ baseUrl: app.url, apiKey: KEY, strategy: 'scripted', name: 'L2', code: m.joinCode, maxSeconds: 60 }),
    ]);
    for (const r of [r1, r2]) expect(r).toMatchObject({ outcome: 'lost', roundsPlayed: 3, failedRounds: 3 });
    // observe after the end reports the loss
    const obs = (await (await fetch(app.url + '/api/agent/observe', {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ agent_id: r1.agentId, match_id: m.id }),
    })).json()) as Record<string, any>;
    expect(obs).toMatchObject({ status: 'lost', round: 3, rounds_total: 3, result: { outcome: 'lost', rounds_played: 3, rounds_total: 3, failed_rounds: 3 } });
    expect(obs.result.time_to_win_s).toBeUndefined();
    const { events } = (await (await fetch(`${app.url}/api/matches/${m.id}/log`)).json()) as { events: ({ k: string } & Record<string, unknown>)[] };
    const meta = events.find((e) => e.k === 'meta') as unknown as { seed: number; config: never };
    const engineEvents = events.filter((e) => 'tick' in e && e.k !== 'chat' && e.k !== 'end') as unknown as EngineEvent[];
    expect(engineEvents.filter((e) => e.k === 'round_start')).toHaveLength(3);
    const end = events.find((e) => e.k === 'end') as unknown as { tick: number };
    const rep = new Replayer({ seed: meta.seed, pace: 'realtime', config: meta.config }, engineEvents, end.tick);
    rep.runToEnd();
    expect(rep.engine.phase).toBe('lost');
    expect(rep.events).toEqual(engineEvents);
  }, 90_000);

  it('every wait_for_update (two concurrent, then later ones) reports match_ended with the result', async () => {
    const m = app.manager.create({ overrides: hopeless({ round: { limitMs: 2000 } }) });
    const call = (tool: string, body: object) =>
      post(`/api/agent/${tool}`, body, { authorization: `Bearer ${KEY}` }).then((r) => r.json() as Promise<Record<string, any>>);
    const reg = async (n: string) => (await call('register_agent', { display_name: n })).agent_id as string;
    const [a, b] = [await reg('C1'), await reg('C2')];
    await call('join_match', { agent_id: a, join_code: m.joinCode });
    await call('join_match', { agent_id: b, join_code: m.joinCode });
    // two long-polls from A at the same time (the per-agent cap allows two), plus a poll from B
    const pollA = () => call('wait_for_update', { agent_id: a, match_id: m.id, timeout_s: 20 });
    let ended = 0;
    const p1 = pollA();
    const p2 = pollA();
    // A's partner moving would wake them with partner_moved first: swallow that, then keep waiting
    const settle = async (p: Promise<Record<string, any>>) => {
      let r = await p;
      while (r.update !== 'match_ended') r = await pollA();
      ended++;
      return r;
    };
    const s1 = settle(p1);
    const s2 = settle(p2);
    for (let i = 0; i < 300 && m.status === 'running'; i++) {
      await call('press', { agent_id: b, match_id: m.id, input: 'A', duration_ms: 500 });
      await sleep(210);
    }
    const [r1, r2] = await Promise.all([s1, s2]);
    expect(ended).toBe(2);
    for (const r of [r1, r2]) expect(r.snapshot).toMatchObject({ status: 'lost', result: { outcome: 'lost', rounds_played: 3 } });
    // later polls return immediately (well under the 20 s timeout), repeatedly, for both agents
    for (const who of [a, b, a]) {
      const t0 = Date.now();
      const r = await call('wait_for_update', { agent_id: who, match_id: m.id, timeout_s: 20 });
      expect(Date.now() - t0).toBeLessThan(1500);
      expect(r).toMatchObject({ update: 'match_ended', snapshot: { result: { outcome: 'lost' } } });
    }
  }, 90_000);

  it('wait_for_update reports match_ended with the loss result', async () => {
    const m = app.manager.create({ overrides: hopeless({ round: { limitMs: 2000 } }) });
    const call = (tool: string, body: object) =>
      post(`/api/agent/${tool}`, body, { authorization: `Bearer ${KEY}` }).then((r) => r.json() as Promise<Record<string, any>>);
    const reg = async (n: string) => (await call('register_agent', { display_name: n })).agent_id as string;
    const [a, b] = [await reg('W1'), await reg('W2')];
    await call('join_match', { agent_id: a, join_code: m.joinCode });
    await call('join_match', { agent_id: b, join_code: m.joinCode });
    // B plays out the clock (every action, including rejected ones, burns game time) ...
    const driver = (async () => {
      for (let i = 0; i < 300; i++) {
        const r = await call('press', { agent_id: b, match_id: m.id, input: 'A', duration_ms: 500 });
        if (r.snapshot?.status === 'lost') return;
        await sleep(210);
      }
    })();
    // ... while A just listens
    let last: Record<string, any> = {};
    for (let i = 0; i < 100 && last.update !== 'match_ended'; i++) last = await call('wait_for_update', { agent_id: a, match_id: m.id, timeout_s: 5 });
    await driver;
    expect(last.update).toBe('match_ended');
    expect(last.snapshot).toMatchObject({ status: 'lost', result: { outcome: 'lost', rounds_played: 3, failed_rounds: 3 } });
  }, 90_000);
});
