import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type App } from '../src/server/app';
import { runBot, type BotResult } from '../scripts/bot-agent';

const KEY = 'test-key';
let app: App;
beforeAll(async () => {
  const logDir = mkdtempSync(join(tmpdir(), 'gtb-explore-'));
  app = await startApp({ port: 0, apiKeys: [KEY], publicDir: join(logDir, 'nope'), logDir });
});
afterAll(async () => {
  await app.close();
});

async function play(preset: 'easy' | 'standard', seed: number) {
  const m = app.manager.create({ preset, seed }); // turn-paced by default: both seats are agents
  const lines: Record<string, string[]> = { Ada: [], Bo: [] };
  const mk = (name: string) =>
    runBot({ baseUrl: app.url, apiKey: KEY, name, code: m.joinCode, strategy: 'explore', maxSeconds: 100, transcript: (l) => (lines[name] as string[]).push(l) });
  const [a, b] = (await Promise.all([mk('Ada'), mk('Bo')])) as [BotResult, BotResult];
  return { m, a, b, lines };
}

describe('two exploring bots against the real server', () => {
  it('discover the controls, talk, consume each other’s messages and win a turn-paced match (seed-pinned)', async () => {
    const { m, a, b, lines } = await play('easy', 7);
    expect(m.pace).toBe('turn');
    expect(a.strategy).toBe('explore');
    expect(a.outcome).toBe('win');
    expect(b.outcome).toBe('win');

    for (const [bot, name] of [[a, 'Ada'], [b, 'Bo']] as const) {
      // chat: at least one message that reports an observation, none of them the scripted "Hi, X here."
      expect(bot.chatSent?.length).toBeGreaterThanOrEqual(1);
      expect(bot.chatSent?.some((t) => /^My A moves the (square|dot) \w+ and B moves it \w+\. I only seem to move it/.test(t))).toBe(true);
      expect(bot.chatSent?.every((t) => !/^Hi, /.test(t) && t.length <= 280)).toBe(true);
      // a partner message was actually consumed: parsed into a claim and written to the trail
      expect(bot.consumed?.some((c) => c.claims.length > 0)).toBe(true);
      const trail = (lines[name] as string[]).join('\n');
      expect(trail).toMatch(/CHAT-IN: partner said/);
      expect(trail).toMatch(/CONFIRMED: A changed \w+\.\w by/);
      expect(trail).toMatch(/CONFIRMED: .*(my partner steers|Division of labour agreed)/);
      expect(trail).toMatch(/RESULT: match over: win/);
    }
    // the two bots split the axes by discovery: one reported steering x, the other y
    const axes = [a, b].map((x) => /partner steers (\w+\.\w)/.exec(x.beliefs ?? '')?.[1]).sort();
    expect(axes[0]).not.toBe(axes[1]);
    expect(axes.every((x) => x === 'square.x' || x === 'square.y')).toBe(true);
    // chat reached the log with both bots as authors and no greeting
    const log = (await (await fetch(`${app.url}/api/matches/${m.id}/log`)).json()) as { events: { k: string; text?: string }[] };
    const chats = log.events.filter((e) => e.k === 'chat').map((e) => e.text ?? '');
    expect(chats.length).toBeGreaterThanOrEqual(2);
    expect(chats.some((t) => /^Hi, /.test(t))).toBe(false);
  }, 120_000);

  it('also win on Standard (seed-pinned)', async () => {
    const { a, b } = await play('standard', 3);
    expect(a.outcome).toBe('win');
    expect(b.outcome).toBe('win');
  }, 120_000);

  it('play without chat: coordination through behaviour alone', async () => {
    const m = app.manager.create({ preset: 'easy', seed: 11, chat: false });
    const mk = (name: string) => runBot({ baseUrl: app.url, apiKey: KEY, name, code: m.joinCode, strategy: 'explore', maxSeconds: 100 });
    const [a, b] = await Promise.all([mk('C1'), mk('C2')]);
    expect(a.outcome).toBe('win');
    expect(b.outcome).toBe('win');
    expect(a.chatSent).toEqual([]);
    expect(b.chatSent).toEqual([]);
  }, 120_000);
});
