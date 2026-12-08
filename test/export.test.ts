import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type App } from '../src/server/app';
import { buildExport, toCsv, toMarkdown } from '../src/server/exportMatch';
import type { Match } from '../src/server/match';

const KEY = 'export-key';
let app: App;
beforeAll(async () => {
  app = await startApp({ port: 0, apiKeys: [KEY], publicDir: join(tmpdir(), 'gtb-none'), logDir: mkdtempSync(join(tmpdir(), 'gtb-x-')) });
});
afterAll(async () => {
  await app.close();
});

function playing(chat = true): { m: Match; a: string; b: string } {
  const m = app.manager.create({ preset: 'easy', chat, overrides: { round: { countdownMs: 0 } } });
  const ra = m.addParticipant({ name: 'Ann', kind: 'human', role: 'player' });
  const rb = m.addParticipant({ name: '=Bo,"x"', kind: 'agent', role: 'player' });
  if (!ra.ok || !rb.ok) throw new Error('join');
  return { m, a: ra.participant.id, b: rb.participant.id };
}
const get = (m: Match, qs = '', headers: Record<string, string> = {}) => fetch(`${app.url}/api/matches/${m.id}/export${qs}`, { headers });

describe('GET /api/matches/:id/export', () => {
  it('404 for an unknown match', async () => {
    const r = await fetch(`${app.url}/api/matches/nope/export`, { headers: { authorization: `Bearer ${KEY}` } });
    expect(r.status).toBe(404);
  });

  it('401 without a credential, 403 with a wrong one (even before the match ends)', async () => {
    const { m } = playing();
    m.abandon();
    expect((await get(m)).status).toBe(401);
    expect((await get(m, '', { authorization: 'Bearer wrong' })).status).toBe(403);
    expect((await get(m, '', { 'x-player-id': 'not-a-participant' })).status).toBe(403);
    expect((await get(m, '', { 'x-spectator-token': 'nope' })).status).toBe(403);
    // another match's player id does not work here
    const other = playing();
    expect((await get(m, '', { 'x-player-id': other.a })).status).toBe(403);
    other.m.abandon();
  });

  it('409 while the match is unfinished', async () => {
    const { m, a } = playing();
    const r = await get(m, '', { 'x-player-id': a });
    expect(r.status).toBe(409);
    expect(((await r.json()) as { error: string }).error).toBe('not_ended');
    const lobby = app.manager.create({ preset: 'easy' });
    expect((await get(lobby, '', { authorization: `Bearer ${KEY}` })).status).toBe(409);
    m.abandon();
  });

  it('serves JSON to a participant, an API key or the spectator token, as an attachment', async () => {
    const { m, a, b } = playing();
    expect(m.say(a, 'hello <b>there</b>').ok).toBe(true);
    expect(m.say(b, 'hi').ok).toBe(true);
    m.abandon();
    const creds: Record<string, string>[] = [{ 'x-player-id': a }, { 'x-player-id': b }, { authorization: `Bearer ${KEY}` }, { 'x-api-key': KEY }, { 'x-spectator-token': m.spectatorToken }];
    for (const h of creds) {
      const r = await get(m, '?format=json', h);
      expect(r.status).toBe(200);
      expect(r.headers.get('content-type')).toMatch(/application\/json/);
      expect(r.headers.get('content-disposition')).toBe(`attachment; filename="gtb-${m.joinCode}.json"`);
      const j = (await r.json()) as ReturnType<typeof buildExport>;
      expect(j).toMatchObject({ matchId: m.id, difficulty: 'easy', outcome: 'abandoned', chatEnabled: true });
      expect(j.rounds.total).toBeGreaterThan(0);
      expect(j.chat.map((c) => [c.name, c.text])).toEqual([['Ann', 'hello <b>there</b>'], ['=Bo,"x"', 'hi']]);
      expect(j.players.map((p) => p.name)).toEqual(['Ann', '=Bo,"x"']);
      // no capabilities or secrets
      const raw = JSON.stringify(j);
      for (const secret of [a, b, m.spectatorToken, m.joinCode]) expect(raw).not.toContain(secret);
    }
    // default format is json
    expect((await get(m, '', { 'x-player-id': a })).headers.get('content-type')).toMatch(/json/);
  });

  it('markdown and csv formats, escaped; bad format is 400', async () => {
    const { m, a, b } = playing();
    m.say(a, '*bold* <script>');
    m.say(b, 'ok');
    m.abandon();
    const md = await get(m, '?format=md', { 'x-player-id': a });
    expect(md.headers.get('content-type')).toMatch(/text\/markdown/);
    expect(md.headers.get('content-disposition')).toContain(`gtb-${m.joinCode}.md`);
    const mdText = await md.text();
    expect(mdText).toContain('## Chat transcript');
    expect(mdText).toContain('\\*bold\\* \\<script\\>');
    expect(mdText).not.toContain('<script>');
    expect(mdText).toContain('- Outcome: abandoned');

    const csv = await get(m, '?format=csv', { 'x-player-id': a });
    expect(csv.headers.get('content-type')).toMatch(/text\/csv/);
    expect(csv.headers.get('content-disposition')).toContain('.csv"');
    const csvText = await csv.text();
    expect(csvText.startsWith('metric,value\n')).toBe(true);
    expect(csvText).toContain('outcome,abandoned');
    expect(csvText).toContain('chat_messages,2');
    expect(csvText).toMatch(/player_2,.*Bo/);

    expect((await get(m, '?format=xml', { 'x-player-id': a })).status).toBe(400);
  });

  it('chat-disabled matches export an empty transcript', async () => {
    const { m, a } = playing(false);
    expect(m.say(a, 'nope').ok).toBe(false);
    m.abandon();
    const j = (await (await get(m, '', { 'x-player-id': a })).json()) as ReturnType<typeof buildExport>;
    expect(j.chatEnabled).toBe(false);
    expect(j.chat).toEqual([]);
    expect(toMarkdown(j)).toContain('Chat was disabled');
  });
});

describe('export formatting', () => {
  it('csv defuses spreadsheet formulas and quotes fields', () => {
    const { m } = playing();
    m.abandon();
    const csv = toCsv(buildExport(m));
    expect(csv).toMatch(/player_2,"'=Bo,""x"" \(agent\)"/);
  });
  it('buildExport refuses an unfinished match', () => {
    const { m } = playing();
    expect(() => buildExport(m)).toThrow();
    m.abandon();
  });
});
