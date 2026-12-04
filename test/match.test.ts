import { describe, expect, it } from 'vitest';
import { MatchManager } from '../src/server/matchManager';
import type { Match, Participant } from '../src/server/match';
import type { ServerMsg } from '../src/shared/types';
import { FakeClock } from './helpers';

function setup(opts: Parameters<MatchManager['create']>[0] = {}) {
  const clock = new FakeClock();
  const mgr = new MatchManager({ clock, autoTick: false });
  const match = mgr.create({ overrides: { blip: { speed: 0 }, round: { countdownMs: 0 } }, ...opts });
  return { clock, mgr, match };
}
const join = (m: Match, name: string, kind: 'human' | 'agent' = 'human', role: 'player' | 'spectator' = 'player') => {
  const r = m.addParticipant({ name, kind, role });
  if (!r.ok) throw new Error(r.error);
  return r.participant;
};
const capture = (m: Match, p: Participant) => {
  const msgs: ServerMsg[] = [];
  m.attach(p, (x) => msgs.push(x));
  return msgs;
};

describe('match lifecycle', () => {
  it('starts when two players have claimed seats; seats are distinct and hidden from views', () => {
    const { match } = setup();
    const a = join(match, 'Ann');
    expect(match.status).toBe('lobby');
    const b = join(match, 'Bo');
    expect(match.status).toBe('running');
    expect(new Set([a.seat, b.seat])).toEqual(new Set(['X', 'Y']));
    for (const p of [a, b]) {
      const v = JSON.stringify(match.view(p.id));
      expect(v).not.toMatch(/seat|axis|"X"|"Y"|mapping/);
    }
  });

  it('assignment is random per match seed (both outcomes occur)', () => {
    const firstSeats = new Set<string | null>();
    for (let seed = 1; seed < 40; seed++) {
      const { match } = setup({ seed });
      const a = join(match, 'a');
      join(match, 'b');
      firstSeats.add(a.seat);
    }
    expect(firstSeats).toEqual(new Set(['X', 'Y']));
  });

  it('rejects a third player and late joiners; spectators can always watch', () => {
    const { match } = setup();
    join(match, 'a');
    join(match, 'b');
    expect(match.addParticipant({ name: 'c', kind: 'human', role: 'player' })).toEqual({ ok: false, error: 'match_started' });
    expect(match.addParticipant({ name: 's', kind: 'human', role: 'spectator' }).ok).toBe(true);
  });

  it('every match runs in real time, whether the seats are humans or agents', () => {
    for (const kinds of [['human', 'human'], ['human', 'agent'], ['agent', 'agent']] as const) {
      const { match } = setup();
      join(match, 'a', kinds[0]);
      join(match, 'b', kinds[1]);
      expect(match.pace).toBe('realtime');
      match.dispose();
    }
  });

  it('real-time matches begin with a 3 second countdown during which inputs are ignored', () => {
    const clock = new FakeClock();
    const mgr = new MatchManager({ clock, autoTick: false });
    const match = mgr.create({ overrides: { blip: { speed: 0 } } });
    const a = join(match, 'a');
    join(match, 'b');
    expect((match.view(a.id) as { status: string }).status).toBe('countdown');
    expect(match.input(a.id, 'A', 'down')?.accepted).toBe(false);
    for (let i = 0; i < 90; i++) match.tickOnce();
    expect((match.view(a.id) as { status: string }).status).toBe('playing');
  });

  it('a win ends the match and records result + replay link', () => {
    const { match } = setup();
    const a = join(match, 'a');
    const b = join(match, 'b');
    const e = match.engine!;
    e.square = { x: 50, y: 50 };
    e.blip.x = 50;
    e.blip.y = 50;
    const msgs = capture(match, a);
    for (let i = 0; i < 150; i++) match.tickOnce();
    expect(match.status).toBe('ended');
    expect(match.result).toMatchObject({ result: 'win', failedRounds: 0, timeToWinMs: 5000 });
    expect(match.result?.replay).toContain(match.id);
    expect(msgs.some((m) => m.t === 'ended')).toBe(true);
    expect(match.log.lines.map((l) => l.k)).toContain('end');
    expect(b.pending.has('match_ended')).toBe(true);
  });

  it('explicit leave frees a lobby slot, and abandons a running match', () => {
    const { match } = setup();
    const a = join(match, 'a');
    match.leave(a);
    join(match, 'a2');
    const b = join(match, 'b');
    expect(match.status).toBe('running');
    match.leave(b);
    expect(match.status).toBe('ended');
    expect(match.result?.result).toBe('abandoned');
  });
});

describe('chat in a match', () => {
  it('players see You/Partner with seconds timestamps; spectators see names, seats and kinds', () => {
    const { match, clock } = setup();
    const a = join(match, 'Ann', 'human');
    const b = join(match, 'Bot', 'agent');
    const s = join(match, 'Sam', 'human', 'spectator');
    const aMsgs = capture(match, a);
    const bMsgs = capture(match, b);
    const sMsgs = capture(match, s);
    clock.advance(7500);
    expect(match.say(a.id, 'hello')).toEqual({ ok: true });
    const fromA = aMsgs.find((m) => m.t === 'chat');
    const fromB = bMsgs.find((m) => m.t === 'chat');
    expect(fromA).toMatchObject({ entry: { from: 'you', text: 'hello', t: 7 } });
    expect(fromB).toMatchObject({ entry: { from: 'partner', text: 'hello', t: 7 } });
    expect(sMsgs.find((m) => m.t === 'schat')).toMatchObject({ entry: { from: 'Ann', seat: a.seat, kind: 'human', text: 'hello' } });
  });

  it('is rate limited and length limited through the match API', () => {
    const { match, clock } = setup();
    const a = join(match, 'a');
    join(match, 'b');
    expect(match.say(a.id, 'x'.repeat(281))).toEqual({ ok: false, error: 'too_long' });
    expect(match.say(a.id, 'one')).toEqual({ ok: true });
    expect(match.say(a.id, 'two')).toEqual({ ok: false, error: 'rate_limited' });
    clock.advance(1000);
    expect(match.say(a.id, 'three')).toEqual({ ok: true });
  });

  it('when the host disables chat, nothing can be said', () => {
    const { match } = setup({ chat: false });
    const a = join(match, 'a');
    join(match, 'b');
    expect(match.say(a.id, 'hello')).toEqual({ ok: false, error: 'disabled' });
    expect(match.chat.records).toHaveLength(0);
  });

  it('spectators cannot chat', () => {
    const { match } = setup();
    join(match, 'a');
    join(match, 'b');
    const s = join(match, 's', 'human', 'spectator');
    expect(match.say(s.id, 'hi')).toEqual({ ok: false, error: 'not_a_player' });
  });
});

describe('spectator event markers (never sent to players)', () => {
  it('reports floor and grip events to spectators only', () => {
    const { match } = setup();
    const a = join(match, 'Ann');
    const b = join(match, 'Bea');
    const s = join(match, 'Sam', 'human', 'spectator');
    const aMsgs = capture(match, a);
    const sMsgs = capture(match, s);
    const e = match.engine!;
    e.square = { x: 50, y: 50 };
    e.blip.x = 50;
    e.blip.y = 50;
    match.input(a.id, 'A', 'down');
    match.tickOnce();
    match.input(a.id, 'A', 'up');
    // knock the blip out: grip lost
    e.blip.x = 80;
    match.tickOnce();
    const texts = sMsgs.filter((m): m is Extract<ServerMsg, { t: 'marker' }> => m.t === 'marker').map((m) => m.text);
    expect(texts.some((t) => /took the floor/.test(t) && t.includes('Ann') && t.includes(`seat ${a.seat}`))).toBe(true);
    expect(texts).toContain('Grip started');
    expect(texts.some((t) => /^Grip lost at 0\.0 s$/.test(t) || /^Grip lost at \d/.test(t))).toBe(true);
    expect(aMsgs.some((m) => m.t === 'marker')).toBe(false);
    expect(b.seat).not.toBe(a.seat);
  });
});

describe('press (agent verb)', () => {
  it('is rate limited to 5 per second per participant', () => {
    const { match, clock } = setup();
    const a = join(match, 'a', 'agent');
    join(match, 'b', 'agent');
    const results = Array.from({ length: 7 }, () => match.press(a.id, 'A', 50));
    expect(results.slice(0, 5).every((r) => r.reason !== 'rate_limited')).toBe(true);
    expect(results[5]).toMatchObject({ accepted: false, reason: 'rate_limited' });
    expect(results[6]?.reason).toBe('rate_limited');
    clock.advance(1000);
    expect(match.press(a.id, 'A', 50).reason).not.toBe('rate_limited');
  });

  it('validates input and duration', () => {
    const { match } = setup();
    const a = join(match, 'a', 'agent');
    join(match, 'b', 'agent');
    expect(match.press(a.id, 'C' as 'A', 100).reason).toBe('invalid_input');
    expect(match.press(a.id, 'A', 49).reason).toBe('invalid_duration');
    expect(match.press(a.id, 'A', 1001).reason).toBe('invalid_duration');
    expect(match.press(a.id, 'A', 1000).accepted).toBe(true);
  });
});

describe('browser input from an agent', () => {
  const moveOf = (match: Match, ms: number, hold: (a: Participant) => void) => {
    const a = join(match, 'a', 'agent');
    join(match, 'b', 'human');
    const eng = match.engine!;
    eng.square.x = 50; // away from the walls so movement is never clamped
    eng.square.y = 50;
    const sq0 = { ...eng.square };
    hold(a);
    for (let i = 0; i < Math.round(ms / eng.dtMs); i++) match.tickOnce();
    return Math.hypot(eng.square.x - sq0.x, eng.square.y - sq0.y);
  };

  it('an instant down/up pair is stretched to a visible tapMs press, then stops', () => {
    const { match } = setup();
    const moved = moveOf(match, 1000, (a) => {
      expect(match.input(a.id, 'A', 'down')?.accepted).toBe(true);
      match.input(a.id, 'A', 'up');
    });
    const sp = match.engine!.cfg.square.speed;
    const tap = match.engine!.cfg.turn.tapMs / 1000;
    expect(moved).toBeGreaterThan(sp * tap * 0.8);
    expect(moved).toBeLessThan(sp * tap * 1.3);
  });

  it('a held key keeps moving the square until key-up (regression: held key was a single 100 ms nudge)', () => {
    const { match } = setup();
    const a = join(match, 'a', 'agent');
    join(match, 'b', 'human');
    const eng = match.engine!;
    const seat = a.seat!;
    const axis = seat === 'X' ? 'x' : 'y';
    eng.square.x = 50;
    eng.square.y = 50;
    const start = eng.square[axis];
    const dir = eng.mapping[seat].A;
    match.input(a.id, 'A', 'down');
    const disp: number[] = [];
    for (let k = 0; k < 4; k++) {
      for (let i = 0; i < 10; i++) match.tickOnce(); // 4 x ~0.33 s held
      disp.push(dir * (eng.square[axis] - start));
    }
    expect(disp[0]).toBeGreaterThan(5);
    for (let k = 1; k < disp.length; k++) expect(disp[k]!).toBeGreaterThan(disp[k - 1]! + 5);
    expect(eng.held[seat]?.autoUpTick).toBeNull();
    match.input(a.id, 'A', 'up');
    for (let i = 0; i < 2; i++) match.tickOnce();
    const after = eng.square[axis];
    for (let i = 0; i < 20; i++) match.tickOnce();
    expect(eng.square[axis]).toBe(after);
    expect(eng.held[seat]).toBeNull();
  });
});

describe('wait_for_update after the match is over', () => {
  const lossy = { blip: { speed: 0 }, round: { countdownMs: 0, limitMs: 1000 } };
  const fast = (p: Promise<unknown>) => Promise.race([p, new Promise((r) => setTimeout(() => r('TIMED_OUT'), 1500))]);

  it('two concurrent polls both get match_ended (the first one must not consume it)', async () => {
    const { match } = setup();
    const a = join(match, 'a', 'agent');
    join(match, 'b', 'agent');
    const polls = [match.waitForUpdate(a.id, 5000), match.waitForUpdate(a.id, 5000), match.waitForUpdate(a.id, 5000)];
    match.abandon();
    expect(await fast(Promise.all(polls))).toEqual([['match_ended'], ['match_ended'], ['match_ended']]);
  });

  it('polls that arrive after the end return match_ended immediately, every time', async () => {
    const { match } = setup();
    const a = join(match, 'a', 'agent');
    const b = join(match, 'b', 'agent');
    const first = match.waitForUpdate(a.id, 5000);
    match.abandon();
    expect(await first).toEqual(['match_ended']);
    for (let i = 0; i < 3; i++) {
      expect(await fast(match.waitForUpdate(a.id, 60_000))).toEqual(['match_ended']);
      expect(await fast(match.waitForUpdate(b.id, 60_000))).toEqual(['match_ended']); // the partner too
    }
  });

  it('works for a loss and for a win, with concurrent and late polls', async () => {
    // loss (real-time, driven by ticks)
    const lost = setup({ overrides: lossy });
    const a = join(lost.match, 'a');
    join(lost.match, 'b');
    const early = [lost.match.waitForUpdate(a.id, 5000), lost.match.waitForUpdate(a.id, 5000)];
    for (let i = 0; i < 400 && lost.match.status === 'running'; i++) lost.match.tickOnce();
    expect(lost.match.result?.result).toBe('lost');
    expect(await fast(Promise.all(early))).toEqual([['match_ended'], ['match_ended']]);
    expect(await fast(lost.match.waitForUpdate(a.id, 60_000))).toEqual(['match_ended']);
    // win
    const won = setup({ overrides: { blip: { speed: 0 }, round: { countdownMs: 0 } } });
    const w = join(won.match, 'a');
    join(won.match, 'b');
    const e = won.match.engine!;
    e.square = { x: 50, y: 50 };
    e.blip.x = 50;
    e.blip.y = 50;
    const early2 = [won.match.waitForUpdate(w.id, 5000), won.match.waitForUpdate(w.id, 5000)];
    for (let i = 0; i < 200 && won.match.status === 'running'; i++) won.match.tickOnce();
    expect(won.match.result?.result).toBe('win');
    expect(await fast(Promise.all(early2))).toEqual([['match_ended'], ['match_ended']]);
    expect(await fast(won.match.waitForUpdate(w.id, 60_000))).toEqual(['match_ended']);
  });

  it('still reports other updates alongside match_ended, and an aborted poll stays empty', async () => {
    const { match } = setup();
    const a = join(match, 'a', 'agent');
    const b = join(match, 'b', 'agent');
    match.say(b.id, 'gg');
    match.abandon();
    expect(await match.waitForUpdate(a.id, 50)).toEqual(['match_ended', 'partner_spoke']);
    expect(await match.waitForUpdate(a.id, 50)).toEqual(['match_ended']); // chat was consumed, the end is sticky
    const ac = new AbortController();
    ac.abort();
    expect(await match.waitForUpdate(a.id, 50, ac.signal)).toEqual([]); // aborted: the client is gone
  });
});

describe('wait_for_update', () => {
  it('returns immediately with partner_moved when the partner acted, and times out otherwise', async () => {
    const { match } = setup();
    const a = join(match, 'a', 'agent');
    const b = join(match, 'b', 'agent');
    expect(await match.waitForUpdate(a.id, 20)).toEqual([]);
    match.press(b.id, 'A', 100);
    expect(await match.waitForUpdate(a.id, 20)).toEqual(['partner_moved']);
    expect(await match.waitForUpdate(a.id, 20)).toEqual([]);
  });

  it('wakes a pending long-poll when the partner speaks', async () => {
    const { match } = setup();
    const a = join(match, 'a', 'agent');
    const b = join(match, 'b', 'agent');
    const waiting = match.waitForUpdate(a.id, 5000);
    match.say(b.id, 'hey');
    expect(await waiting).toEqual(['partner_spoke']);
  });

  it('reports match_ended', async () => {
    const { match } = setup();
    const a = join(match, 'a', 'agent');
    join(match, 'b', 'agent');
    const waiting = match.waitForUpdate(a.id, 5000);
    match.abandon();
    expect(await waiting).toEqual(['match_ended']);
  });
});

describe('log redaction', () => {
  it('never writes participant ids (capabilities) to the log; uses public handles', () => {
    const { match } = setup();
    const a = join(match, 'Ann', 'agent');
    const b = join(match, 'Bea', 'human');
    match.say(a.id, 'hello');
    match.press(b.id, 'A', 100);
    match.leave(a);
    const dump = JSON.stringify(match.log.lines);
    expect(dump).not.toContain(a.id);
    expect(dump).not.toContain(b.id);
    expect(dump).toContain(a.handle);
    expect(match.log.lines.find((l) => l.k === 'chat')).toMatchObject({ who: a.handle });
    expect(match.log.lines.find((l) => l.k === 'start')).toMatchObject({ seats: expect.any(Object) });
    expect(a.handle).not.toBe(b.handle);
  });
});

describe('connection generations (stale sockets)', () => {
  it('a newer connection supersedes and closes the old one; the stale close does not clear the new one', () => {
    const { match } = setup();
    const a = join(match, 'a');
    join(match, 'b');
    const got1: ServerMsg[] = [];
    const got2: ServerMsg[] = [];
    let closed1 = 0;
    const gen1 = match.attach(a, (m) => got1.push(m), () => closed1++);
    const gen2 = match.attach(a, (m) => got2.push(m), null);
    expect(gen2).toBeGreaterThan(gen1);
    expect(closed1).toBe(1);
    expect(a.connGen).toBe(gen2);
    // the old socket's close event arrives late
    match.disconnect(a, gen1);
    expect(a.connected).toBe(true);
    expect(a.send).not.toBeNull();
    match.tickOnce();
    expect(got2.some((m) => m.t === 'state')).toBe(true);
    expect(got1.filter((m) => m.t === 'state').length).toBe(1); // only the snapshot from its own attach
    // the current socket's close does take effect
    match.disconnect(a, gen2);
    expect(a.connected).toBe(false);
  });

  it('takeover releases inputs the previous connection was holding', () => {
    const { match } = setup();
    const a = join(match, 'a');
    join(match, 'b');
    match.engine!.phase = 'playing';
    const eng = match.engine!;
    eng.square = { x: 50, y: 50 };
    const gen1 = match.attach(a, () => {});
    expect(match.input(a.id, 'A', 'down')?.accepted).toBe(true); // key held on the old connection
    match.tickOnce();
    const moved = eng.square[a.seat === 'X' ? 'x' : 'y'];
    expect(moved).not.toBe(50);
    // the page reloads: a new connection takes over; the old close event will be ignored
    match.attach(a, () => {});
    expect(eng.held[a.seat!]).toBeNull();
    match.disconnect(a, gen1); // stale close: ignored
    for (let i = 0; i < 5; i++) match.tickOnce();
    expect(eng.square[a.seat === 'X' ? 'x' : 'y']).toBe(moved + 0); // no further movement
    // and the floor is released 300 ms later instead of being held forever
    for (let i = 0; i < 12; i++) match.tickOnce();
    expect(eng.holder).toBeNull();
    // the new connection can press again
    for (let i = 0; i < 6; i++) match.tickOnce();
    expect(match.input(a.id, 'B', 'down')?.accepted).toBe(true);
  });

  it('a stale disconnect must not release inputs held by the new connection', () => {
    const { match } = setup();
    const a = join(match, 'a');
    join(match, 'b');
    match.engine!.phase = 'playing';
    const gen1 = match.attach(a, () => {});
    match.attach(a, () => {});
    match.input(a.id, 'A', 'down');
    expect(match.engine!.held[a.seat!]).not.toBeNull();
    match.disconnect(a, gen1);
    expect(match.engine!.held[a.seat!]).not.toBeNull();
  });
});

describe('abandoned match replay', () => {
  it('replaying an abandoned real-time match stops at the recorded end tick', async () => {
    const { Replayer } = await import('../src/engine/replay');
    const { match } = setup({ overrides: { blip: { speed: 5 }, round: { countdownMs: 0 } } });
    const a = join(match, 'a');
    join(match, 'b');
    for (let i = 0; i < 20; i++) match.tickOnce();
    match.input(a.id, 'A', 'down');
    for (let i = 0; i < 15; i++) match.tickOnce();
    match.input(a.id, 'A', 'up');
    match.abandon();
    const lines = match.log.lines;
    const meta = lines.find((l) => l.k === 'meta') as unknown as { seed: number; config: never };
    const end = lines.find((l) => l.k === 'end') as unknown as { tick: number; result: string };
    expect(end.result).toBe('abandoned');
    const events = lines.filter((l) => 'tick' in l && l.k !== 'chat' && l.k !== 'end') as never[];
    const rep = new Replayer({ seed: meta.seed, pace: 'realtime', config: meta.config }, events, end.tick);
    rep.runToEnd();
    expect(rep.engine.tickCount).toBe(end.tick);
    expect(rep.events).toEqual(events);
  });
});

describe('lobby seats on disconnect', () => {
  const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
  const mk = (graceMs: number) => {
    const mgr = new MatchManager({ autoTick: false, lobbyGraceMs: graceMs });
    return { mgr, match: mgr.create() };
  };

  it('frees the seat of a player who closes the tab before the match starts, so the code works again', async () => {
    const { mgr, match } = mk(40);
    const a = join(match, 'a');
    const gen = match.attach(a, () => {});
    match.disconnect(a, gen); // tab closed
    expect(match.players).toHaveLength(1); // still held during the grace period (a reload may come back)
    await sleep(120);
    expect(match.players).toHaveLength(0);
    expect(match.getParticipant(a.id)).toBeUndefined();
    expect(mgr.resolveCode(match.joinCode).ok).toBe(true);
    // two new players can now take both seats and the match starts normally
    join(match, 'b');
    join(match, 'c');
    expect(match.status).toBe('running');
    expect(match.log.lines.some((l) => l.k === 'unseat' && l.who === a.handle)).toBe(true);
  });

  it('a quick reload (rejoin within the grace period) keeps the seat', async () => {
    const { match } = mk(80);
    const a = join(match, 'a');
    const gen = match.attach(a, () => {});
    match.disconnect(a, gen);
    await sleep(20);
    match.attach(a, () => {}); // rejoin
    await sleep(150);
    expect(match.players).toHaveLength(1);
    expect(a.connected).toBe(true);
  });

  it('a stale socket closing after a takeover does not start the grace timer', async () => {
    const { match } = mk(30);
    const a = join(match, 'a');
    const gen1 = match.attach(a, () => {});
    match.attach(a, () => {});
    match.disconnect(a, gen1);
    await sleep(100);
    expect(match.players).toHaveLength(1);
  });

  it('once both seats are claimed the match runs on; a later disconnect does not free a seat', async () => {
    const { match } = mk(30);
    const a = join(match, 'a');
    join(match, 'b');
    const gen = match.attach(a, () => {});
    match.disconnect(a, gen);
    await sleep(100);
    expect(match.players).toHaveLength(2);
    expect(match.status).toBe('running');
    match.dispose();
  });

  it('spectators can watch a lobby and see the player count; they never occupy a seat', () => {
    const { match } = mk(1000);
    const s = join(match, 'host', 'human', 'spectator');
    const msgs = capture(match, s);
    join(match, 'a');
    join(match, 'b'); // both seats still available to players
    expect(match.status).toBe('running');
    const counts = msgs.filter((m): m is Extract<ServerMsg, { t: 'lobby' }> => m.t === 'lobby').map((m) => m.players);
    expect(counts).toEqual([0, 1]);
    expect(msgs.some((m) => m.t === 'sstate')).toBe(true);
    match.dispose();
  });
});

describe('three rounds, then lost (match level)', () => {
  const lossy = { blip: { speed: 0 }, round: { countdownMs: 0, limitMs: 1000 } };

  it('real-time: ends as a loss after round 3 fails, with result, markers, notifications and log', async () => {
    const { Replayer } = await import('../src/engine/replay');
    const { match } = setup({ overrides: lossy });
    const a = join(match, 'Ann');
    const b = join(match, 'Bea');
    const s = join(match, 'Sam', 'human', 'spectator');
    const aMsgs = capture(match, a);
    const sMsgs = capture(match, s);
    const rounds = new Set<number>();
    for (let i = 0; i < 400 && match.status === 'running'; i++) {
      match.tickOnce();
      rounds.add(match.engine!.round);
    }
    expect([...rounds]).toEqual([1, 2, 3]);
    expect(match.status).toBe('ended');
    expect(match.result).toMatchObject({ result: 'lost', round: 3, roundsTotal: 3, failedRounds: 3, timeToWinMs: 0, playedMs: 3000 });
    expect(match.result?.replay).toContain(match.id);
    // players and spectators are told; a final state shows the terminal status
    for (const msgs of [aMsgs, sMsgs]) {
      expect(msgs.find((m) => m.t === 'ended')).toMatchObject({ result: { result: 'lost', round: 3 } });
    }
    const last = [...aMsgs].reverse().find((m) => m.t === 'state') as Extract<ServerMsg, { t: 'state' }>;
    expect(last.view).toMatchObject({ status: 'lost', round: 3, rounds_total: 3 });
    expect(a.pending.has('match_ended')).toBe(true);
    expect(b.pending.has('match_ended')).toBe(true);
    const markers = sMsgs.filter((m): m is Extract<ServerMsg, { t: 'marker' }> => m.t === 'marker').map((m) => m.text);
    expect(markers.filter((t) => /^Round \d failed/.test(t))).toHaveLength(3);
    expect(markers).toContain('Match lost: all 3 rounds failed');
    // nothing more happens after the end
    const ticks0 = match.engine!.tickCount;
    match.tickOnce();
    expect(match.engine!.tickCount).toBe(ticks0);
    expect(match.press(a.id, 'A', 100)).toMatchObject({ accepted: false, reason: 'not_running' });
    expect(match.say(a.id, 'gg')).toEqual({ ok: false, error: 'not_running' });
    // log: engine 'lost' event + 'end' line; replay reproduces the loss and stops there
    const kinds = match.log.lines.map((l) => l.k);
    expect(kinds).toContain('lost');
    expect(match.log.lines.find((l) => l.k === 'end')).toMatchObject({ result: 'lost', round: 3, roundsTotal: 3 });
    const meta = match.log.lines.find((l) => l.k === 'meta') as unknown as { seed: number; config: never };
    const end = match.log.lines.find((l) => l.k === 'end') as unknown as { tick: number };
    const events = match.log.lines.filter((l) => 'tick' in l && l.k !== 'chat' && l.k !== 'end') as never[];
    const rep = new Replayer({ seed: meta.seed, pace: 'realtime', config: meta.config }, events, end.tick);
    rep.runToEnd();
    expect(rep.engine.phase).toBe('lost');
    expect(rep.events).toEqual(events);
  });

  it('a win in round 2 ends the match as a win and reports the failed round', () => {
    const { match } = setup({ overrides: { blip: { speed: 0 }, round: { countdownMs: 0, limitMs: 6000 }, capture: { holdToWinMs: 1000 } } });
    join(match, 'a');
    join(match, 'b');
    for (let i = 0; i < 6 * 30; i++) match.tickOnce(); // round 1 fails
    expect(match.engine!.round).toBe(2);
    const e = match.engine!;
    e.square = { x: 50, y: 50 };
    e.blip.x = 50;
    e.blip.y = 50;
    for (let i = 0; i < 40; i++) match.tickOnce();
    expect(match.status).toBe('ended');
    expect(match.result).toMatchObject({ result: 'win', round: 2, roundsTotal: 3, failedRounds: 1 });
  });
});
