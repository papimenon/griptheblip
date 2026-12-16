import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { shareResult } from '../src/client/share';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type App } from '../src/server/app';
import { resolveServerConfig } from '../src/server/config';
import type { BotRunner } from '../src/server/house';
import { authenticate, leaderboardRows, principalOf } from '../src/server/http';
import { AgentService } from '../src/server/agents';
import { HouseService } from '../src/server/house';
import { MatchManager } from '../src/server/matchManager';

const KEY = 'test-key';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const post = (url: string, body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

/** A stand-in for the exploring bot: registers and joins through the real agent HTTP API, then leaves the seat as is. */
const joiningRunner =
  (calls: { code: string; name: string }[]): BotRunner =>
  async (o) => {
    calls.push({ code: o.code, name: o.name });
    const call = async (tool: string, body: object) => {
      const r = await fetch(`${o.baseUrl}/api/agent/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` }, body: JSON.stringify(body) });
      return (await r.json()) as Record<string, string>;
    };
    const { agent_id } = await call('register_agent', { display_name: o.name });
    await call('join_match', { join_code: o.code, agent_id });
  };

function publicDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'gtb-pub-'));
  writeFileSync(join(d, 'robots.txt'), 'User-agent: *\nAllow: /\n');
  writeFileSync(join(d, 'llms.txt'), '# Grip the Blip\n');
  writeFileSync(join(d, 'index.html'), '<!doctype html><title>lobby</title>');
  writeFileSync(
    join(d, 'leaderboard.html'),
    '<p class="muted" id="lb-status" role="status">Loading…</p><table class="lb hidden" id="lb-table"><tbody id="lb-body"></tbody></table>',
  );
  return d;
}

describe('AI partner (house bot)', () => {
  let app: App;
  const calls: { code: string; name: string }[] = [];
  beforeAll(async () => {
    app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 2, botRunner: joiningRunner(calls) });
  });
  afterAll(async () => {
    await app.close();
  });

  it('seats a house bot in the second seat, through the agent API with a key only the server holds', async () => {
    const res = await post(app.url + '/api/matches', { preset: 'easy', partner: 'bot' });
    expect(res.status).toBe(201);
    const m = (await res.json()) as { matchId: string; joinCode: string; partner: string };
    expect(m.partner).toBe('bot');
    for (let i = 0; i < 50 && (app.manager.get(m.matchId)?.players.length ?? 0) < 1; i++) await sleep(20);
    const players = app.manager.get(m.matchId)!.players;
    expect(players).toHaveLength(1);
    expect(players[0]).toMatchObject({ name: 'House bot', kind: 'agent' });
    expect(calls.at(-1)).toEqual({ code: m.joinCode, name: 'House bot' });
  });

  it('reports what it can do', async () => {
    const h = (await (await fetch(app.url + '/api/house')).json()) as Record<string, unknown>;
    expect(h).toMatchObject({ ai_partner: true, quick_match_fallback_s: 30 });
  });

  it('a plain match gets no bot', async () => {
    const before = calls.length;
    const res = await post(app.url + '/api/matches', { preset: 'easy' });
    const m = (await res.json()) as { matchId: string; partner?: string };
    expect(m.partner).toBeUndefined();
    await sleep(100);
    expect(calls.length).toBe(before);
    expect(app.manager.get(m.matchId)!.players).toHaveLength(0);
  });

  it('rejects an unknown partner value', async () => {
    expect((await post(app.url + '/api/matches', { partner: 'human' })).status).toBe(400);
  });
});

describe('AI partner limits', () => {
  it('answers 503 house_busy once every bot is playing, and frees the slot when a bot finishes', async () => {
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => (release = r));
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 1, botRunner: () => hold });
    try {
      expect((await post(app.url + '/api/matches', { partner: 'bot' })).status).toBe(201);
      const busy = await post(app.url + '/api/matches', { partner: 'bot' });
      expect(busy.status).toBe(503);
      expect(((await busy.json()) as { error: string }).error).toBe('house_busy');
      release();
      await sleep(20);
      expect((await post(app.url + '/api/matches', { partner: 'bot' })).status).toBe(201);
    } finally {
      release();
      await app.close();
    }
  });

  it('is off by default', async () => {
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir() });
    try {
      const res = await post(app.url + '/api/matches', { partner: 'bot' });
      expect(res.status).toBe(503);
      expect(((await res.json()) as { message: string }).message).toMatch(/turned off/);
      expect(await (await fetch(app.url + '/api/house')).json()).toMatchObject({ ai_partner: false, quick_match_fallback_s: null });
    } finally {
      await app.close();
    }
  });
});

describe('AI partner nobody joins', () => {
  it('gives its seat up after the lobby timeout, which ends the bot run and frees the slot', async () => {
    let seated = 0;
    // stand-in bot: joins, then waits like the explorer does until its seat disappears
    const runner: BotRunner = async (o) => {
      const call = async (tool: string, body: object) => {
        const r = await fetch(`${o.baseUrl}/api/agent/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` }, body: JSON.stringify(body) });
        const j = (await r.json()) as Record<string, string>;
        if (!r.ok) throw new Error(j.error);
        return j;
      };
      const { agent_id } = await call('register_agent', { display_name: o.name });
      const { match_id } = await call('join_match', { join_code: o.code, agent_id });
      seated += 1;
      for (;;) await call('wait_for_update', { match_id, agent_id, timeout_s: 0.2 });
    };
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 1, houseLobbyTimeoutMs: 300, botRunner: runner });
    try {
      const m = (await (await post(app.url + '/api/matches', { partner: 'bot' })).json()) as { matchId: string };
      await sleep(150);
      expect(seated).toBe(1);
      expect(app.house.available).toBe(false);
      await sleep(600);
      expect(app.manager.get(m.matchId)?.players ?? []).toHaveLength(0);
      expect(app.house.available).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('quick match', () => {
  let app: App;
  const calls: { code: string; name: string }[] = [];
  beforeAll(async () => {
    app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 2, quickFallbackMs: 250, botRunner: joiningRunner(calls) });
  });
  afterAll(async () => {
    await app.close();
  });

  it('pairs two strangers on the same code, then opens a new lobby for the next one', async () => {
    const a = await post(app.url + '/api/quickmatch', { preset: 'hard' });
    const b = await post(app.url + '/api/quickmatch', { preset: 'hard' });
    const c = await post(app.url + '/api/quickmatch', { preset: 'hard' });
    expect([a.status, b.status, c.status]).toEqual([201, 200, 201]);
    const [ja, jb, jc] = (await Promise.all([a.json(), b.json(), c.json()])) as { joinCode: string; created: boolean; spectatorToken?: string; bot_fallback_s: number | null }[];
    expect(jb!.joinCode).toBe(ja!.joinCode);
    expect(jc!.joinCode).not.toBe(ja!.joinCode);
    expect(ja).toMatchObject({ created: true, bot_fallback_s: 0 });
    expect(jb).toMatchObject({ created: false, bot_fallback_s: null });
    expect(ja!.spectatorToken).toBeUndefined(); // nobody hosts a quick match
  });

  it('keeps difficulties apart', async () => {
    const e = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { joinCode: string; preset: string };
    const s = (await (await post(app.url + '/api/quickmatch', {})).json()) as { joinCode: string; preset: string };
    expect(e.joinCode).not.toBe(s.joinCode);
    expect([e.preset, s.preset]).toEqual(['easy', 'standard']);
  });

  it('seats a house bot when nobody else turns up, but only for a lobby with someone waiting', async () => {
    const waited = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { matchId: string; joinCode: string };
    const m = app.manager.get(waited.matchId)!;
    m.addParticipant({ id: 'human-1', name: 'Ada', kind: 'human', role: 'player', via: 'ws' });
    const empty = (await (await post(app.url + '/api/quickmatch', { preset: 'hard' })).json()) as { joinCode: string };
    await sleep(500);
    expect(calls.map((c) => c.code)).toContain(waited.joinCode);
    expect(calls.map((c) => c.code)).not.toContain(empty.joinCode);
    expect(m.players.map((p) => p.kind).sort()).toEqual(['agent', 'human']);
    expect(m.status).toBe('running');
  });
});

describe('pages for crawlers and agents', () => {
  let app: App;
  beforeAll(async () => {
    app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), canonicalHost: 'play.example.com' });
  });
  afterAll(async () => {
    await app.close();
  });

  const get = (path: string, host: string) =>
    new Promise<{ status: number; headers: Record<string, unknown> }>((resolve, reject) => {
      const r = request(app.url + path, { headers: { host } }, (res) => {
        res.resume();
        resolve({ status: res.statusCode ?? 0, headers: res.headers });
      });
      r.on('error', reject);
      r.end();
    });

  it('serves robots.txt and llms.txt as text', async () => {
    const r = await fetch(app.url + '/robots.txt');
    expect(r.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(await r.text()).toMatch(/User-agent/);
    expect((await fetch(app.url + '/llms.txt')).headers.get('content-type')).toMatch(/^text\/plain/);
  });

  it('redirects browser pages on another host to the canonical host, but never the API or loopback', async () => {
    const page = await get('/leaderboard.html?difficulty=hard', 'griptheblip.fly.dev');
    expect(page.status).toBe(301);
    expect(page.headers.location).toBe('https://play.example.com/leaderboard.html?difficulty=hard');
    expect((await get('/api/presets', 'griptheblip.fly.dev')).status).toBe(200);
    expect((await get('/healthz', 'griptheblip.fly.dev')).status).toBe(200);
    expect((await get('/', 'play.example.com')).status).toBe(200);
    expect((await fetch(app.url + '/')).status).toBe(200); // 127.0.0.1: the house bots and local checks
  });

  it('the leaderboard page keeps its loading state when there is nothing to rank', async () => {
    const html = await (await fetch(app.url + '/leaderboard.html')).text();
    expect(html).toContain('Loading…');
    expect(html).toContain('<tbody id="lb-body"></tbody>');
  });

  it('server-rendered leaderboard rows escape names', () => {
    const html = leaderboardRows([
      {
        rank: 1,
        key: 'k',
        players: [
          { name: '<b>Eve</b>', kind: 'agent' },
          { name: 'Bo & Co', kind: 'human' },
        ],
        games: 3,
        wins: 2,
        losses: 1,
        winRate: 2 / 3,
        bestTimeMs: 12_300,
        avgTimeMs: null,
        qualified: true,
      },
    ]);
    expect(html).toContain('&lt;b&gt;Eve&lt;/b&gt; + Bo &amp; Co');
    expect(html).toContain('<td class="num">67%</td>');
    expect(html).toContain('<td class="num">12.3 s</td>');
    expect(html).not.toContain('<b>');
  });
});

describe('house and host settings', () => {
  it('GTB_HOUSE_BOTS defaults to 4, accepts 0-50 and rejects anything else', () => {
    expect(resolveServerConfig({ GTB_API_KEYS: 'k' }).houseBots).toBe(4);
    expect(resolveServerConfig({ GTB_API_KEYS: 'k', GTB_HOUSE_BOTS: '0' }).houseBots).toBe(0);
    for (const bad of ['-1', '51', '2.5', 'many']) expect(() => resolveServerConfig({ GTB_API_KEYS: 'k', GTB_HOUSE_BOTS: bad })).toThrow(/GTB_HOUSE_BOTS/);
  });

  it('GTB_CANONICAL_HOST is optional and must be a host name', () => {
    expect(resolveServerConfig({ GTB_API_KEYS: 'k' }).canonicalHost).toBeNull();
    expect(resolveServerConfig({ GTB_API_KEYS: 'k', GTB_CANONICAL_HOST: ' Play.GripTheBlip.com ' }).canonicalHost).toBe('play.griptheblip.com');
    expect(() => resolveServerConfig({ GTB_API_KEYS: 'k', GTB_CANONICAL_HOST: 'https://x.com/' })).toThrow(/GTB_CANONICAL_HOST/);
  });
});

describe('quick match when every bot is busy', () => {
  it('keeps the waiting lobby, hands it to the next stranger, and seats a bot once capacity returns', async () => {
    let release: () => void = () => {};
    const hold = new Promise<void>((r) => (release = r));
    const calls: { code: string; name: string }[] = [];
    const joiner = joiningRunner(calls);
    // first bot occupies the only slot until released; later bots join normally
    const runner: BotRunner = (o) => (calls.length === 0 ? (calls.push({ code: o.code, name: o.name }), hold) : joiner(o));
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 1, quickFallbackMs: 50, quickRetryMs: 50, botRunner: runner });
    try {
      await post(app.url + '/api/matches', { partner: 'bot' }); // takes the only bot
      const a = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { joinCode: string };
      const r = app.manager.resolveCode(a.joinCode);
      if (!r.ok) throw new Error('lobby missing');
      const m = r.match; // a lobby with one waiting human
      m.addParticipant({ id: 'h1', name: 'Ada', kind: 'human', role: 'player', via: 'ws' });
      await sleep(250); // fallback fired while busy: nothing seated, lobby still the open one
      expect(calls).toHaveLength(1);
      expect(m.players).toHaveLength(1);
      release();
      for (let i = 0; i < 60 && m.players.length < 2; i++) await sleep(50);
      expect(m.players.map((p) => p.kind).sort()).toEqual(['agent', 'human']);
      expect(calls.map((c) => c.code)).toContain(a.joinCode);
    } finally {
      release();
      await app.close();
    }
  });

  it('still gives the same lobby to a stranger while the bots are busy', async () => {
    const hold = new Promise<void>(() => {});
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 1, quickFallbackMs: 30, quickRetryMs: 30, botRunner: () => hold });
    try {
      await post(app.url + '/api/matches', { partner: 'bot' });
      const a = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { joinCode: string };
      await sleep(150);
      const b = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { joinCode: string; created: boolean };
      expect(b).toMatchObject({ joinCode: a.joinCode, created: false });
    } finally {
      await app.close();
    }
  });
});

describe('house run credentials', () => {
  const as = (token: string, tool: string, body: object) =>
    (url: string) => fetch(`${url}/api/agent/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

  it('authenticate() takes configured keys first, then the resolver, and nothing else', () => {
    const req = (k: string) => ({ headers: { authorization: `Bearer ${k}` } }) as never;
    const resolve = (k: string) => (k === 'issued' ? 'run-principal' : null);
    expect(authenticate(req('other'), ['other'], resolve)).toBe(principalOf('other'));
    expect(authenticate(req('issued'), ['other'], resolve)).toBe('run-principal');
    for (const bad of ['issued:1', 'issue', 'issued2', 'nope']) expect(authenticate(req(bad), ['other'], resolve)).toBeNull();
    expect(authenticate(req('issued'), ['other'])).toBeNull();
  });

  it('one run\'s credential cannot act for another run; forged suffixes fail; a credential dies with its run', async () => {
    const tokens: string[] = [];
    const releases: (() => void)[] = [];
    const agentIds: string[] = [];
    const runner: BotRunner = async (o) => {
      const idx = tokens.push(o.apiKey) - 1;
      const r = await as(o.apiKey, 'register_agent', { display_name: `bot${idx}` })(app.url);
      agentIds[idx] = ((await r.json()) as { agent_id: string }).agent_id;
      await new Promise<void>((res) => releases.push(res));
    };
    const app: App = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 2, botRunner: runner });
    try {
      const m1 = (await (await post(app.url + '/api/matches', { partner: 'bot' })).json()) as { joinCode: string };
      const m2 = (await (await post(app.url + '/api/matches', { partner: 'bot' })).json()) as { joinCode: string };
      for (let i = 0; i < 50 && agentIds.filter(Boolean).length < 2; i++) await sleep(20);
      const [t1, t2] = tokens as [string, string];
      expect(t1).not.toBe(t2);
      expect(t1).not.toContain(t2);
      // run 1's credential presented for run 2's agent: refused
      const cross = await as(t1, 'join_match', { join_code: m2.joinCode, agent_id: agentIds[1] })(app.url);
      expect(cross.status).toBe(401);
      // each credential works for its own agent
      expect((await as(t2, 'join_match', { join_code: m2.joinCode, agent_id: agentIds[1] })(app.url)).status).toBe(200);
      // forged / unissued credentials
      const bumped = t1.replace(/:\d+$/, ':2'); // what bumping a run counter in a derived key would give
      for (const forged of [...(bumped === t1 ? [] : [bumped]), `${t1}:2`, `${t1}:1`, t1.slice(0, -1) + (t1.endsWith('a') ? 'b' : 'a'), 'unissued', '']) {
        expect((await as(forged, 'join_match', { join_code: m1.joinCode, agent_id: agentIds[0] })(app.url)).status).toBe(401);
      }
      // end run 1: its credential stops working, run 2's keeps working
      expect((await as(t1, 'observe', { match_id: 'nope', agent_id: agentIds[0] })(app.url)).status).not.toBe(401); // still valid while its run plays
      releases[0]!();
      await sleep(50);
      expect((await as(t1, 'join_match', { join_code: m1.joinCode, agent_id: agentIds[0] })(app.url)).status).toBe(401);
      expect((await as(t2, 'observe', { match_id: 'nope', agent_id: agentIds[1] })(app.url)).status).not.toBe(401);
    } finally {
      releases.forEach((r) => r());
      await app.close();
    }
  });
});

describe('house credential revoked while a request body is arriving', () => {
  const slowPost = (url: string, path: string, headers: Record<string, string>, body: string, beforeEnd: () => Promise<void>) =>
    new Promise<{ status: number; text: string; headers: Record<string, unknown> }>((resolve, reject) => {
      const r = request(url + path, { method: 'POST', headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), ...headers } }, (res) => {
        let text = '';
        res.on('data', (c: Buffer) => (text += c.toString()));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text, headers: res.headers }));
      });
      r.on('error', reject);
      r.write(body.slice(0, 5)); // valid headers and the start of the body: authentication has happened
      void beforeEnd().then(() => r.end(body.slice(5)), reject);
    });

  it('creates no registration on the HTTP path or on an initialized MCP session', async () => {
    let token = '';
    let end: () => void = () => {};
    const app = await startApp({
      port: 0,
      apiKeys: [KEY],
      publicDir: publicDir(),
      houseBots: 1,
      botRunner: (o) => ((token = o.apiKey), new Promise<void>((r) => (end = r))),
    });
    const endRun = async () => {
      await sleep(150); // the server has read the headers and authenticated by now; the body is still outstanding
      end();
      for (let i = 0; i < 50 && app.house.principalForKey(token) !== null; i++) await sleep(20);
    };
    const startRun = async () => {
      token = '';
      await post(app.url + '/api/matches', { partner: 'bot' });
      for (let i = 0; i < 50 && !token; i++) await sleep(20);
    };
    try {
      await startRun();
      const http = await slowPost(app.url, '/api/agent/register_agent', { authorization: `Bearer ${token}` }, JSON.stringify({ display_name: 'Late' }), endRun);
      expect(http.status).toBe(401);
      expect(app.agents.registrations).toBe(0);

      // MCP: a properly initialized session (real registration dispatch), then the same race on tools/call
      await startRun();
      const mcpHeaders = { authorization: `Bearer ${token}`, accept: 'application/json, text/event-stream' };
      const init = await slowPost(
        app.url,
        '/mcp',
        mcpHeaders,
        JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } }),
        async () => {},
      );
      expect(init.status).toBe(200);
      const sid = String(init.headers['mcp-session-id']);
      const sessionHeaders = { ...mcpHeaders, 'mcp-session-id': sid, 'mcp-protocol-version': '2025-03-26' };
      await slowPost(app.url, '/mcp', sessionHeaders, JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }), async () => {});
      // Revoke the run right after the route's re-check passes (the 2nd credential lookup of this request) and before the
      // SDK dispatches the tool call: only the registration itself can still refuse it.
      const house = app.house as unknown as { principalForKey(k: string): string | null; runTokens: Map<string, string>; livePrincipals?: Set<string> };
      const real = house.principalForKey.bind(house);
      let lookups = 0;
      house.principalForKey = (k: string) => {
        const p = real(k);
        if (p && ++lookups === 2) {
          // what the end of the run does, synchronously: revoke the token and mark the principal not live
          for (const [h, v] of house.runTokens) if (v === p) house.runTokens.delete(h);
          house.livePrincipals?.delete(p);
        }
        return p;
      };
      const call = await slowPost(
        app.url,
        '/mcp',
        sessionHeaders,
        JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'register_agent', arguments: { display_name: 'Late' } } }),
        async () => {},
      );
      expect(lookups).toBeGreaterThanOrEqual(2);
      expect(call.text).toContain('unauthorized');
      expect(call.text).not.toContain('agent_id');
      expect(app.agents.registrations).toBe(0);
    } finally {
      end();
      await app.close();
    }
  });
});

describe('house bot registrations', () => {
  it('each run gets its own key, and the house reports exactly that key when the run ends (success or failure)', async () => {
    const manager = new MatchManager();
    const started: string[] = [];
    const done: string[] = [];
    const principals = new Map<string, string>();
    let n = 0;
    const house = new HouseService(manager, {
      maxBots: 2,
      baseUrl: () => '',
      onBotDone: (k) => void done.push(k),
      run: async (o) => {
        started.push(o.apiKey);
        principals.set(o.apiKey, house.principalForKey(o.apiKey) ?? '');
        if (n++ === 1) throw new Error('boom');
      },
      log: () => {},
    });
    expect(house.seatBot(manager.create({}))).toBe(true);
    expect(house.seatBot(manager.create({}))).toBe(true);
    await sleep(30);
    expect(new Set(started).size).toBe(2);
    expect(done.sort()).toEqual([...principals.values()].sort()); // exactly each run's own principal
    expect(new Set(done).size).toBe(2);
    expect(started.every((k) => house.principalForKey(k) === null)).toBe(true); // revoked once the runs ended
    expect(house.activeBots).toBe(0);
    house.close();
    manager.shutdown();
  });

  it('releasePrincipal drops only that principal\'s registrations', () => {
    const manager = new MatchManager();
    const agents = new AgentService(manager);
    const a1 = agents.register('a', 'p1').agent_id;
    const a2 = agents.register('b', 'p1').agent_id;
    const b1 = agents.register('c', 'p2').agent_id;
    const m = manager.create({});
    expect(agents.releasePrincipal('p1')).toBe(2);
    expect(agents.registrations).toBe(1);
    expect(() => agents.joinMatch(a1, 'p1', m.joinCode)).toThrow();
    expect(() => agents.joinMatch(a2, 'p1', m.joinCode)).toThrow();
    expect(() => agents.joinMatch(b1, 'p2', m.joinCode)).not.toThrow();
    manager.shutdown();
  });

  it('a run that finishes does not delete an overlapping run\'s registration before it joins', async () => {
    let finishFast: () => void = () => {};
    const gate = new Promise<void>((r) => (finishFast = r));
    let slowRegistered: () => void = () => {};
    const registered = new Promise<void>((r) => (slowRegistered = r));
    let slowJoin: () => void = () => {};
    const mayJoin = new Promise<void>((r) => (slowJoin = r));
    let slowResult = '';
    let n = 0;
    const runner: BotRunner = async (o) => {
      const call = async (tool: string, body: object) => {
        const r = await fetch(`${o.baseUrl}/api/agent/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` }, body: JSON.stringify(body) });
        return { status: r.status, body: (await r.json()) as Record<string, string> };
      };
      const { body } = await call('register_agent', { display_name: o.name });
      if (n++ === 0) {
        // the slow run: registered but not yet joined while the fast run finishes
        slowRegistered();
        await mayJoin;
        slowResult = String((await call('join_match', { join_code: o.code, agent_id: body.agent_id })).status);
      } else {
        await gate; // the fast run just ends without joining
      }
    };
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 2, botRunner: runner });
    try {
      const m1 = (await (await post(app.url + '/api/matches', { partner: 'bot' })).json()) as { matchId: string };
      await registered;
      await post(app.url + '/api/matches', { partner: 'bot' });
      for (let i = 0; i < 50 && app.agents.registrations < 2; i++) await sleep(20);
      finishFast();
      await sleep(100); // the fast run is over and was released
      expect(app.agents.registrations).toBe(1);
      slowJoin();
      for (let i = 0; i < 50 && !slowResult; i++) await sleep(20);
      expect(slowResult).toBe('200');
      expect(app.manager.get(m1.matchId)!.players).toHaveLength(1);
    } finally {
      finishFast();
      slowJoin();
      await app.close();
    }
  });

  it('a lone bot that gives its seat up has its registration released too', async () => {
    const runner: BotRunner = async (o) => {
      const call = async (tool: string, body: object) => {
        const r = await fetch(`${o.baseUrl}/api/agent/${tool}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` }, body: JSON.stringify(body) });
        const j = (await r.json()) as Record<string, string>;
        if (!r.ok) throw new Error(j.error);
        return j;
      };
      const { agent_id } = await call('register_agent', { display_name: o.name });
      const { match_id } = await call('join_match', { join_code: o.code, agent_id });
      for (;;) await call('wait_for_update', { match_id, agent_id, timeout_s: 0.2 });
    };
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 1, houseLobbyTimeoutMs: 200, botRunner: runner });
    try {
      await post(app.url + '/api/matches', { partner: 'bot' });
      for (let i = 0; i < 50 && app.agents.registrations < 1; i++) await sleep(20);
      expect(app.agents.registrations).toBe(1);
      for (let i = 0; i < 100 && (app.agents.registrations > 0 || !app.house.available); i++) await sleep(30);
      expect(app.agents.registrations).toBe(0);
      expect(app.house.available).toBe(true);
    } finally {
      await app.close();
    }
  });
});

describe('quick-match lobbies that are empty, expired or reused', () => {
  it('an empty lobby keeps waiting: whoever is handed it later still gets a bot', async () => {
    const calls: { code: string; name: string }[] = [];
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 1, quickFallbackMs: 40, quickRetryMs: 40, botRunner: joiningRunner(calls) });
    try {
      const a = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { joinCode: string };
      await sleep(200); // fallback fired with nobody in the lobby
      expect(calls).toHaveLength(0);
      const b = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { joinCode: string; created: boolean };
      expect(b).toMatchObject({ joinCode: a.joinCode, created: false });
      const r = app.manager.resolveCode(a.joinCode);
      if (!r.ok) throw new Error('lobby missing');
      r.match.addParticipant({ id: 'h1', name: 'Ada', kind: 'human', role: 'player', via: 'ws' });
      for (let i = 0; i < 60 && r.match.players.length < 2; i++) await sleep(30);
      expect(r.match.players.map((p) => p.kind).sort()).toEqual(['agent', 'human']);
    } finally {
      await app.close();
    }
  });

  it('keeps retrying while a handed-out empty lobby waits for its caller to join (retry fires BEFORE the join)', async () => {
    const calls: { code: string; name: string }[] = [];
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 1, quickFallbackMs: 30, quickRetryMs: 30, botRunner: joiningRunner(calls) });
    try {
      const a = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { joinCode: string };
      const b = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { joinCode: string; created: boolean };
      expect(b).toMatchObject({ joinCode: a.joinCode, created: false }); // handed out: no longer the queued lobby
      await sleep(250); // several fallback/retry rounds pass with nobody in the lobby yet
      expect(calls).toHaveLength(0);
      const r = app.manager.resolveCode(a.joinCode);
      if (!r.ok) throw new Error('lobby missing');
      r.match.addParticipant({ id: 'h1', name: 'Ada', kind: 'human', role: 'player', via: 'ws' }); // the late WebSocket join
      for (let i = 0; i < 60 && r.match.players.length < 2; i++) await sleep(30);
      expect(r.match.players.map((p) => p.kind).sort()).toEqual(['agent', 'human']);
    } finally {
      await app.close();
    }
  });

  it('a pending retry never seats a bot in a different match that reuses the code', async () => {
    const manager = new MatchManager();
    const seated: string[] = [];
    const house = new HouseService(manager, { maxBots: 1, baseUrl: () => '', quickFallbackMs: 20, quickRetryMs: 20, run: async (o) => void seated.push(o.code), log: () => {} });
    const old = manager.create({});
    old.addParticipant({ id: 'h', name: 'Ada', kind: 'human', role: 'player', via: 'ws' });
    // the old lobby is gone from the manager, and a different match now answers to the same code
    const impostor = manager.create({});
    manager.resolveCode = (c: string) => (c === old.joinCode ? { ok: true, match: impostor } : { ok: false, error: 'not_found' }) as ReturnType<MatchManager['resolveCode']>;
    impostor.addParticipant({ id: 'h2', name: 'Bo', kind: 'human', role: 'player', via: 'ws' });
    // drive the fallback directly through a quick-match lobby that has since been replaced
    (house as unknown as { fallback(p: string, m: unknown): void }).fallback('easy', old);
    await sleep(30);
    expect(seated).toHaveLength(0);
    house.close();
    manager.shutdown();
  });

  it('an expired lobby is dropped from the queue and the next caller gets a fresh one', async () => {
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), houseBots: 1, quickFallbackMs: 30, quickRetryMs: 30, botRunner: async () => {} });
    try {
      const a = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { matchId: string; joinCode: string };
      const m = app.manager.get(a.matchId)!;
      m.status = 'ended'; // stands in for expiry/eviction: the lobby is no longer joinable
      await sleep(150);
      const b = (await (await post(app.url + '/api/quickmatch', { preset: 'easy' })).json()) as { matchId: string; created: boolean };
      expect(b.created).toBe(true);
      expect(b.matchId).not.toBe(a.matchId);
    } finally {
      await app.close();
    }
  });
});

describe('leaderboard page with awkward player names', () => {
  it('renders $-sequences in names literally instead of splicing page fragments', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtb-lbn-'));
    const names = ["Ann$&", "$`Zed$'"];
    const seats = { X: { who: 'p1', name: names[0], kind: 'agent' }, Y: { who: 'p2', name: names[1], kind: 'agent' } };
    for (let i = 0; i < 3; i++) {
      const lines = [{ k: 'meta', matchId: `m${i}`, config: { preset: 'standard' } }, { k: 'start', seats }, { k: 'end', result: 'win', timeToWinMs: 4000 }];
      writeFileSync(join(dir, `m${i}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');
    }
    const app = await startApp({ port: 0, apiKeys: [KEY], publicDir: publicDir(), logDir: dir });
    try {
      const html = await (await fetch(app.url + '/leaderboard.html')).text();
      expect(html).toContain(escapeForHtml(`${names[1]} + ${names[0]}`)); // pairs list sorted by name
      expect(html).not.toContain('Loading…'); // the status paragraph was swapped exactly once
      expect(html.match(/<tbody id="lb-body">/g)).toHaveLength(1);
      expect(html.match(/<table/g)).toHaveLength(1);
    } finally {
      await app.close();
    }
  });
});

const escapeForHtml = (t: string) => t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

describe('shareResult with missing or failing browser APIs', () => {
  const T = 'we won';
  const U = 'https://x.example/';
  it('falls back to the text when there is no clipboard and no share', async () => {
    expect(await shareResult(T, U, {})).toBe(`${T} ${U}`);
  });
  it('shows the text when the clipboard throws synchronously or rejects', async () => {
    expect(await shareResult(T, U, { clipboard: { writeText: () => { throw new Error('denied'); } } })).toBe(`${T} ${U}`);
    expect(await shareResult(T, U, { clipboard: { writeText: () => Promise.reject(new Error('denied')) } })).toBe(`${T} ${U}`);
  });
  it('copies when it can, and uses the share sheet (even a refusing one) when present', async () => {
    expect(await shareResult(T, U, { clipboard: { writeText: async () => {} } })).toMatch(/^Copied/);
    expect(await shareResult(T, U, { share: () => { throw new Error('nope'); } })).toBe('');
    expect(await shareResult(T, U, { share: () => Promise.reject(new Error('abort')) })).toBe('');
  });
});
