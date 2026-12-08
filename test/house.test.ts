import { mkdtempSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type App } from '../src/server/app';
import { resolveServerConfig } from '../src/server/config';
import type { BotRunner } from '../src/server/house';
import { leaderboardRows } from '../src/server/http';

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
    const page = await get('/leaderboard.html?kind=all', 'griptheblip.fly.dev');
    expect(page.status).toBe(301);
    expect(page.headers.location).toBe('https://play.example.com/leaderboard.html?kind=all');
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
    expect(html).toContain('&lt;b&gt;Eve&lt;/b&gt; + Bo &amp; Co (human)');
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
