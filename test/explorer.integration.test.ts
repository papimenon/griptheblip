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
    runBot({ baseUrl: app.url, apiKey: KEY, name, code: m.joinCode, strategy: 'explore', maxSeconds: 250, transcript: (l) => (lines[name] as string[]).push(l) });
  const [a, b] = (await Promise.all([mk('Ada'), mk('Bo')])) as [BotResult, BotResult];
  return { m, a, b, lines };
}

describe('two exploring bots against the real server', () => {
  it('discover the controls, talk, consume each other’s messages and win a turn-paced match (seed-pinned)', async () => {
    const { m, a, b, lines } = await play('easy', 7);
    expect(m.pace).toBe('turn');
    expect(a.rateLimited).toBe(0); // proactive pacing keeps both bots inside the server's press budget
    expect(b.rateLimited).toBe(0);
    expect(a.strategy).toBe('explore');
    expect(a.outcome).toBe('win');
    expect(b.outcome).toBe('win');

    const trailsJoined = [...(lines.Ada as string[]), ...(lines.Bo as string[])].join('\n');
    for (const [bot, name] of [[a, 'Ada'], [b, 'Bo']] as const) {
      // chat: at least one message that reports an observation, none of them the scripted "Hi, X here."
      expect(bot.chatSent?.length).toBeGreaterThanOrEqual(1);
      expect(bot.chatSent?.some((t) => /^(My A moves the (square|dot) \w+ and B moves it \w+\. I only seem to move it|Not verified: A probably moves the (square|dot) \w+ and B probably moves it \w+|Update: I could measure it now\. My A moves the)/.test(t))).toBe(true);
      expect(bot.chatSent?.every((t) => !/^Hi, /.test(t) && t.length <= 280)).toBe(true);
      // a partner message was actually consumed: parsed into a claim and written to the trail
      expect(bot.consumed?.some((c) => c.claims.length > 0)).toBe(true);
      const trail = (lines[name] as string[]).join('\n');
      expect(trail).toMatch(/CHAT-IN: partner said/);
      // controls came from measurement (drift subtracted) or, failing that, from the labelled ASSUMED fallback; never unlabelled
      expect(trail).toMatch(/CONFIRMED: (UPGRADE: )?A moved \w+\.\w by [+-][\d.]+ per \d+ms press .*after subtracting the world's own drift|HYPOTHESIS: ASSUMED/);
      // the goal was derived from logged cue samples, not assumed: exploration first, then a measured relation, then a prediction test
      const at = (re: RegExp) => trail.search(re);
      expect(at(/nothing tells me what to aim for/)).toBeGreaterThanOrEqual(0);
      expect(at(/one relationship predicts it exactly on those samples \(to within 0\.25 units\): "glow is on when \w+ is within [\d.]+ of \w+/)).toBeGreaterThan(at(/nothing tells me what to aim for/));
      expect(trail).toMatch(/the ring rose \d+% over [\d.]+s of game time/);
      const hold = /hold ~([\d.]+)s/.exec(bot.beliefs ?? '')?.[1];
      expect(Number(hold)).toBeGreaterThan(3.5);
      expect(Number(hold)).toBeLessThan(7);
      expect(trail).toMatch(/RESULT: match over: win/);
    }
    // a bot can win before its queued message is flushed, so require the evidence-derived relation message from at least one
    expect([a, b].some((x) => x.chatSent?.some((t) => /^The glow turned on when the square was close to the dot, within about \d+ units\.$/.test(t)))).toBe(true);
    // the two bots split the axes by discovery: one reported steering x, the other y
    // (a bot that wins quickly may not have seen enough partner moves to deduce it, so require it of at least one and consistency of both)
    const axes = [a, b].map((x) => /partner steers (\w+\.\w)/.exec(x.beliefs ?? '')?.[1]);
    expect(axes.some((x) => x === 'square.x' || x === 'square.y')).toBe(true);
    expect(trailsJoined).toMatch(/CONFIRMED: .*my partner steers/);
    const mine = [a, b].map((x) => /A (?:raises|lowers) (\w+\.\w)/.exec(x.beliefs ?? '')?.[1]);
    expect(mine[0]).not.toBe(mine[1]);
    // chat reached the log with both bots as authors and no greeting
    const log = (await (await fetch(`${app.url}/api/matches/${m.id}/log`)).json()) as { events: { k: string; text?: string }[] };
    const chats = log.events.filter((e) => e.k === 'chat').map((e) => e.text ?? '');
    expect(chats.length).toBeGreaterThanOrEqual(2);
    expect(chats.some((t) => /^Hi, /.test(t))).toBe(false);
  }, 120_000);

  it('also win on Standard (seed-pinned)', async () => {
    const { a, b, lines } = await play('standard', 3);
    expect(a.outcome).toBe('win');
    expect(b.outcome).toBe('win');
    for (const [bot, name] of [[a, 'Ada'], [b, 'Bo']] as const) {
      const trail = (lines[name] as string[]).join('\n');
      const at = (re: RegExp) => trail.search(re);
      // the belief trail shows the discovery steps in order: controls measured, then "nothing tells me what to aim for", then a relation from samples
      const controls = at(/CONFIRMED: (UPGRADE: )?A moved|ASSUMED/);
      expect(controls).toBeGreaterThanOrEqual(0);
      expect(at(/nothing tells me what to aim for/)).toBeGreaterThanOrEqual(0);
      expect(at(/the glow just turned ON for the first time/)).toBeGreaterThanOrEqual(0); // may precede the controls: the bot starts near the dot
      expect(at(/predicts it exactly on those samples/)).toBeGreaterThan(Math.max(controls, at(/the glow just turned ON for the first time/)));
      expect(trail).toMatch(/RESULT: match over: win/);
      expect(bot.beliefs).toMatch(/glow is on when/);
      expect(bot.rateLimited).toBe(0);
    }
  }, 280_000);

  it('play without chat: coordination through behaviour alone', async () => {
    const m = app.manager.create({ preset: 'easy', seed: 11, chat: false });
    const lines: Record<string, string[]> = { C1: [], C2: [] };
    const mk = (name: string) => runBot({ baseUrl: app.url, apiKey: KEY, name, code: m.joinCode, strategy: 'explore', maxSeconds: 200, transcript: (l) => (lines[name] as string[]).push(l) });
    const [a, b] = await Promise.all([mk('C1'), mk('C2')]);
    expect(a.outcome).toBe('win');
    expect(b.outcome).toBe('win');
    expect(a.chatSent).toEqual([]);
    expect(b.chatSent).toEqual([]);
    for (const name of ['C1', 'C2']) {
      const trail = (lines[name] as string[]).join('\n');
      // without chat the partner cannot have told it anything: the discovery steps are still in its own trail
      expect(trail).not.toMatch(/CHAT-IN: partner said/);
      expect(trail).toMatch(/CONFIRMED: (UPGRADE: )?A moved \w+\.\w by [+-][\d.]+ per \d+ms press|HYPOTHESIS: ASSUMED/);
      expect(trail.search(/predicts it exactly on those samples/)).toBeGreaterThan(trail.search(/nothing tells me what to aim for/));
      expect(trail).toMatch(/RESULT: match over: win/);
    }
    expect(a.rateLimited).toBe(0);
    expect(b.rateLimited).toBe(0);
  }, 120_000);

  it('re-probes in every failed round and ends with a loss instead of hanging', async () => {
    // a square too small to ever contain the dot, short rounds: all three rounds fail
    const m = app.manager.create({ preset: 'easy', seed: 5, overrides: { square: { size: 3 }, round: { limitMs: 45000 } } });
    const lines: string[] = [];
    const mk = (name: string) => runBot({ baseUrl: app.url, apiKey: KEY, name, code: m.joinCode, strategy: 'explore', maxSeconds: 110, transcript: (l) => name === 'L1' && lines.push(l) });
    const [a, b] = await Promise.all([mk('L1'), mk('L2')]);
    for (const r of [a, b]) expect(r).toMatchObject({ outcome: 'lost', roundsPlayed: 3, failedRounds: 3 });
    const trail = lines.join('\n');
    expect(trail.match(/a new round began/g)?.length).toBe(2); // rounds 2 and 3 each triggered a re-probe
    expect(trail.match(/CONFIRMED: (UPGRADE: )?A moved|HYPOTHESIS: ASSUMED/g)?.length).toBeGreaterThanOrEqual(1);
    expect(trail.match(/previous round's belief was/g)?.length).toBeGreaterThanOrEqual(1); // a round that adopted beliefs sets them aside when the next begins (round 1 may end before any are adopted, now that presses are paced)
    expect(trail).toMatch(/RESULT: match over: lost/);
  }, 120_000);
});
