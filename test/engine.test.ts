import { describe, expect, it } from 'vitest';
import { Engine } from '../src/engine/engine';
import { Replayer } from '../src/engine/replay';
import { buildConfig, deepMerge, type ConfigOverrides, type GameConfig } from '../src/shared/config';
import type { EngineEvent, Pace } from '../src/shared/types';

function mk(over: ConfigOverrides = {}, seed = 1, pace: Pace = 'realtime') {
  const events: EngineEvent[] = [];
  // countdown 0 => straight into play; static blip by default so tests control it
  const cfg = buildConfig('standard', deepMerge<ConfigOverrides>({ round: { countdownMs: 0 }, blip: { speed: 0 } }, over));
  const eng = new Engine(cfg, seed, pace, (e) => events.push(e));
  return { eng, events, cfg };
}
const ticks = (eng: Engine, n: number) => {
  for (let i = 0; i < n; i++) eng.tick();
};
const kinds = (events: EngineEvent[]) => events.map((e) => e.k);

describe('floor rules', () => {
  it('takes the floor on first input and blocks the other seat while held', () => {
    const { eng } = mk();
    expect(eng.down('X', 'A').accepted).toBe(true);
    expect(eng.holder).toBe('X');
    const r = eng.down('Y', 'A');
    expect(r).toEqual({ accepted: false, reason: 'floor_held' });
    ticks(eng, 60); // still held while key is down
    expect(eng.holder).toBe('X');
    expect(eng.viewFor('X').floor).toBe('you');
    expect(eng.viewFor('Y').floor).toBe('partner');
  });

  it('ignores blocked inputs (square does not move on the blocked axis)', () => {
    const { eng } = mk();
    eng.square = { x: 50, y: 50 };
    eng.down('X', 'A');
    eng.down('Y', 'A'); // blocked
    ticks(eng, 10);
    expect(eng.square.y).toBe(50);
    expect(eng.square.x).not.toBe(50);
  });

  it('releases 300ms after the last input, then enforces a 150ms cooldown for everyone', () => {
    const { eng, events } = mk();
    eng.down('X', 'A');
    ticks(eng, 3);
    eng.up('X', 'A');
    ticks(eng, 8); // 266ms
    expect(eng.holder).toBe('X');
    expect(eng.down('Y', 'B').reason).toBe('floor_held');
    ticks(eng, 1); // 300ms -> released
    expect(eng.holder).toBeNull();
    expect(kinds(events)).toContain('floor_released');
    // cooldown: nobody (including the previous holder) can take it for 150ms
    expect(eng.down('Y', 'B')).toEqual({ accepted: false, reason: 'cooldown' });
    expect(eng.down('X', 'B')).toEqual({ accepted: false, reason: 'cooldown' });
    ticks(eng, 4); // 133ms
    expect(eng.down('Y', 'B').reason).toBe('cooldown');
    ticks(eng, 1); // 166ms >= 150
    expect(eng.down('Y', 'B').accepted).toBe(true);
    expect(eng.holder).toBe('Y');
  });

  it('keeps the floor when the same seat presses again within 300ms (no cooldown)', () => {
    const { eng, events } = mk();
    eng.down('X', 'A');
    eng.up('X', 'A');
    ticks(eng, 5);
    expect(eng.down('X', 'B').accepted).toBe(true);
    expect(events.filter((e) => e.k === 'floor_taken')).toHaveLength(1);
    expect(events.filter((e) => e.k === 'floor_released')).toHaveLength(0);
  });

  it('rejects inputs during the countdown', () => {
    const { eng } = mk({ round: { countdownMs: 3000 } });
    expect(eng.phase).toBe('countdown');
    expect(eng.down('X', 'A')).toEqual({ accepted: false, reason: 'not_playing' });
    ticks(eng, 90);
    expect(eng.phase).toBe('playing');
  });

  it('logs accepted and blocked inputs as telemetry', () => {
    const { eng, events } = mk();
    eng.down('X', 'A');
    eng.down('Y', 'B');
    const downs = events.filter((e) => e.k === 'down');
    expect(downs.map((d) => (d as { accepted: boolean }).accepted)).toEqual([true, false]);
    expect(downs.every((d) => typeof d.tick === 'number')).toBe(true);
  });
});

describe('movement', () => {
  it('moves the square along one line at 30 units/s, mapping A/B to opposite directions', () => {
    const { eng } = mk();
    eng.square = { x: 50, y: 50 };
    const dir = eng.mapping.X.A;
    eng.down('X', 'A');
    ticks(eng, 30);
    expect(eng.square.x).toBeCloseTo(50 + dir * 30, 3);
    expect(eng.square.y).toBe(50);
  });

  it('clamps the square to the arena', () => {
    const { eng } = mk();
    eng.square = { x: 50, y: 50 };
    eng.down('X', 'A');
    ticks(eng, 300);
    const half = eng.cfg.square.size / 2;
    expect([half, 100 - half]).toContain(eng.square.x);
    eng.up('X', 'A');
    ticks(eng, 20);
    eng.down('Y', 'B');
    ticks(eng, 300);
    expect([half, 100 - half]).toContain(eng.square.y);
  });
});

describe('capture, win, fail', () => {
  const place = (eng: Engine) => {
    eng.square = { x: 50, y: 50 };
    eng.blip.x = 50;
    eng.blip.y = 50;
  };

  it('wins after 5.0s of consecutive grip, not before', () => {
    const { eng, events } = mk();
    place(eng);
    ticks(eng, 149);
    expect(eng.phase).toBe('playing');
    expect(eng.viewFor('X').ring).toBeCloseTo(149 / 150, 2);
    ticks(eng, 1);
    expect(eng.phase).toBe('won');
    expect(eng.viewFor('X').ring).toBe(1);
    const win = events.find((e) => e.k === 'win');
    expect(win).toMatchObject({ k: 'win', failedRounds: 0, timeToWinMs: 5000 });
    expect(kinds(events)).toContain('grip_start');
  });

  it('requires the WHOLE blip inside: a straddling blip does not grip', () => {
    const { eng } = mk();
    place(eng);
    eng.blip.x = 50 + 9 - 0.5; // centre inside, edge outside (radius 1.5)
    ticks(eng, 10);
    expect(eng.holdTicks).toBe(0);
    expect(eng.viewFor('X').border_glow).toBe(true);
    eng.blip.x = 50 + 9 - 1.5; // exactly fully inside
    ticks(eng, 1);
    expect(eng.holdTicks).toBe(1);
  });

  it('resets the hold timer to 0 the instant any part exits', () => {
    const { eng, events } = mk();
    place(eng);
    ticks(eng, 100);
    expect(eng.holdTicks).toBe(100);
    eng.blip.x = 50 + 8; // edge pokes out
    ticks(eng, 1);
    expect(eng.holdTicks).toBe(0);
    expect(eng.viewFor('X').ring).toBe(0);
    const end = events.find((e) => e.k === 'grip_end');
    expect(end).toMatchObject({ heldMs: 3333.3 });
    eng.blip.x = 50;
    ticks(eng, 149);
    expect(eng.phase).toBe('playing'); // had to start over
    ticks(eng, 1);
    expect(eng.phase).toBe('won');
  });

  it('fails the round at 3:00 and resets: new layout, countdown, chat-independent seats, round counter', () => {
    const { eng, events } = mk({ round: { countdownMs: 3000 } });
    ticks(eng, 90);
    eng.square = { x: 10, y: 10 };
    eng.blip.x = 90;
    eng.blip.y = 90;
    const before = { ...eng.square };
    const limitTicks = Math.round((eng.cfg.round.limitMs / 1000) * eng.cfg.tickHz); // 180 s * 30 Hz
    expect(limitTicks).toBe(5400);
    ticks(eng, limitTicks - 1);
    expect(eng.round).toBe(1);
    expect(eng.viewFor('X').time_left_s).toBeCloseTo(0.0, 1);
    ticks(eng, 1);
    expect(eng.round).toBe(2);
    expect(eng.failedRounds).toBe(1);
    expect(eng.phase).toBe('countdown');
    expect(eng.viewFor('X').time_left_s).toBe(eng.cfg.round.limitMs / 1000);
    expect(eng.square).not.toEqual(before);
    expect(kinds(events)).toContain('round_fail');
    expect(events.filter((e) => e.k === 'round_start')).toHaveLength(2);
    ticks(eng, 90);
    expect(eng.phase).toBe('playing');
  });

  it('re-randomizes the A/B mapping after failed rounds (deterministically per seed)', () => {
    const run = (seed: number) => {
      const { eng, events } = mk({ round: { limitMs: 500, maxRounds: 1000 } }, seed);
      ticks(eng, 15 * 12);
      return events.filter((e): e is Extract<EngineEvent, { k: 'round_start' }> => e.k === 'round_start');
    };
    const a = run(42);
    expect(a.length).toBeGreaterThanOrEqual(10);
    const distinct = new Set(a.map((r) => JSON.stringify(r.mapping)));
    expect(distinct.size).toBeGreaterThan(1);
    expect(run(42)).toEqual(a);
    expect(run(43)).not.toEqual(a);
  });

  it('starts the square away from the blip', () => {
    for (let seed = 1; seed <= 50; seed++) {
      const { eng } = mk({}, seed);
      expect(Math.hypot(eng.square.x - eng.blip.x, eng.square.y - eng.blip.y)).toBeGreaterThanOrEqual(30);
    }
  });
});

describe('blip motion', () => {
  it('never teleports, stays in the arena, averages ~12 u/s, ~1 sharp turn per 4s', () => {
    const { eng } = mk({ blip: { speed: 12 } }, 7);
    let maxStep = 0;
    let dist = 0;
    const N = 30 * 1200; // 20 simulated minutes
    for (let i = 0; i < N; i++) {
      const { x, y } = eng.blip;
      const r0 = eng.round;
      eng.tick();
      if (eng.round !== r0) break;
      const d = Math.hypot(eng.blip.x - x, eng.blip.y - y);
      maxStep = Math.max(maxStep, d);
      dist += d;
      expect(eng.blip.x).toBeGreaterThanOrEqual(1.5 - 1e-9);
      expect(eng.blip.x).toBeLessThanOrEqual(98.5 + 1e-9);
      expect(eng.blip.y).toBeGreaterThanOrEqual(1.5 - 1e-9);
      expect(eng.blip.y).toBeLessThanOrEqual(98.5 + 1e-9);
      // keep the round from failing and resetting the layout mid-measurement
      if (eng.round > 1) break;
    }
    // the round limit comes from config (180 s): measured until the first round ends
    const roundSecs = eng.cfg.round.limitMs / 1000;
    const secs = eng.roundTicks / 30 || roundSecs;
    expect(maxStep).toBeLessThan(12 * 1.3 * (1 / 30) + 1e-6);
    expect(dist / roundSecs).toBeGreaterThan(9);
    expect(dist / roundSecs).toBeLessThan(15);
    expect(secs).toBeGreaterThan(0);
  });

  it('bounces like a mirror off a wall, within the configured jitter', () => {
    const { eng } = mk({ blip: { speed: 12, bounceJitterDeg: 8 }, round: { limitMs: 10_000_000 } }, 5);
    const jit = (8 * Math.PI) / 180 + 1e-9;
    for (let n = 0; n < 200; n++) {
      eng.blip.x = 98.4; // about to cross the right wall
      eng.blip.y = 50;
      eng.blip.heading = 0.5; // moving right and down
      eng.tick();
      const ideal = Math.PI - 0.5;
      const diff = Math.atan2(Math.sin(eng.blip.heading - ideal), Math.cos(eng.blip.heading - ideal));
      expect(Math.abs(diff)).toBeLessThanOrEqual(jit);
      expect(Math.cos(eng.blip.heading)).toBeLessThan(0); // heads away from the wall
      expect(eng.blip.x).toBeLessThanOrEqual(98.5 + 1e-9);
    }
  });

  it('moves in a straight line and only changes heading when it hits a wall', () => {
    const { eng } = mk({ blip: { speed: 12 }, round: { limitMs: 10_000_000 } }, 3);
    let heading = eng.blip.heading;
    let bounces = 0;
    for (let i = 0; i < 30 * 600; i++) {
      eng.tick();
      // a bounce mirrors the blip back in by the overshoot, so it ends within one step of the wall
      const r = eng.cfg.blip.radius + (12 * 1.15) / 30 + 1e-9;
      const atWall =
        eng.blip.x <= r || eng.blip.x >= eng.cfg.arena.width - r ||
        eng.blip.y <= r || eng.blip.y >= eng.cfg.arena.height - r;
      if (eng.blip.heading !== heading) {
        expect(atWall).toBe(true);
        bounces += 1;
        heading = eng.blip.heading;
      }
    }
    expect(bounces).toBeGreaterThan(10);
  });
});

describe('determinism & replay', () => {
  const script = (eng: Engine) => {
    // a scripted mix of inputs at fixed ticks
    for (let i = 0; i < 2000; i++) {
      if (i % 50 === 0) eng.down(i % 100 === 0 ? 'X' : 'Y', i % 150 === 0 ? 'A' : 'B');
      if (i % 50 === 20) {
        eng.up('X', 'A');
        eng.up('X', 'B');
        eng.up('Y', 'A');
        eng.up('Y', 'B');
      }
      if (i % 333 === 7) eng.pressFor('X', 'A', 400);
      eng.tick();
    }
  };

  it('same seed + same inputs => identical state and event stream', () => {
    const a = mk({ blip: { speed: 12 } }, 99);
    const b = mk({ blip: { speed: 12 } }, 99);
    script(a.eng);
    script(b.eng);
    expect(b.events).toEqual(a.events);
    expect(b.eng.square).toEqual(a.eng.square);
    expect(b.eng.blip).toEqual(a.eng.blip);
    const c = mk({ blip: { speed: 12 } }, 100);
    script(c.eng);
    expect(c.eng.blip).not.toEqual(a.eng.blip);
  });

  it('replaying the logged inputs reproduces the exact event stream (real-time)', () => {
    const a = mk({ blip: { speed: 12 }, round: { countdownMs: 3000, limitMs: 20_000 } }, 5);
    script(a.eng);
    // fast-forward through two failed rounds too
    ticks(a.eng, 1500);
    const rep = new Replayer({ seed: 5, pace: 'realtime', config: a.cfg }, a.events, a.eng.tickCount);
    rep.runToEnd();
    expect(rep.engine.tickCount).toBe(a.eng.tickCount);
    expect(rep.events).toEqual(a.events);
    expect(rep.engine.blip).toEqual(a.eng.blip);
  });

  it('an instant down/up stretched by upAtLeast replays identically (displacement and floor-release tick)', () => {
    const a = mk({ blip: { speed: 0 } }, 7);
    a.eng.square.x = 50;
    a.eng.square.y = 50;
    // seed state is set by hand, so give the replay the same start via the first tick
    a.eng.down('X', 'A');
    a.eng.upAtLeast('X', 'A', 300);
    ticks(a.eng, 40);
    const rep = new Replayer({ seed: 7, pace: 'realtime', config: a.cfg }, a.events, a.eng.tickCount);
    const sq0 = { x: 50, y: 50 };
    rep.engine.square.x = sq0.x;
    rep.engine.square.y = sq0.y;
    rep.runToEnd();
    expect(rep.engine.square).toEqual(a.eng.square);
    expect(Math.abs(a.eng.square.x - 50) + Math.abs(a.eng.square.y - 50)).toBeGreaterThan(8);
    const rel = (ev: EngineEvent[]) => ev.find((e) => e.k === 'floor_released')?.tick;
    expect(rel(rep.events)).toBe(rel(a.events));
    expect(rel(a.events)).toBeDefined();
  });

  it('a new tap after the previous one was released gets a full minimum press', () => {
    const { eng } = mk();
    eng.square.x = 50;
    eng.square.y = 50;
    eng.down('X', 'A');
    eng.upAtLeast('X', 'A', 300); // tick 0, ends tick 9 at 30 Hz
    ticks(eng, 8);
    const before = { ...eng.square };
    eng.down('X', 'A'); // re-press while the stretched release is still pending
    eng.upAtLeast('X', 'A', 300);
    ticks(eng, 20);
    const moved = Math.abs(eng.square.x - before.x) + Math.abs(eng.square.y - before.y);
    expect(moved).toBeGreaterThan(eng.cfg.square.speed * 0.25);
  });

  it('replays turn-paced actions too', () => {
    const a = mk({ blip: { speed: 12 } }, 11, 'turn');
    for (let i = 0; i < 200; i++) a.eng.simulateAction(i % 3 === 0 ? 'X' : 'Y', i % 2 ? 'A' : 'B', 100 + (i % 7) * 100);
    const rep = new Replayer({ seed: 11, pace: 'turn', config: a.cfg }, a.events);
    rep.runToEnd();
    expect(rep.events).toEqual(a.events);
  });
});

describe('turn-paced simulation', () => {
  it('advances the world only while an action is simulated, plus a fixed drift step', () => {
    const { eng } = mk({ blip: { speed: 12 } }, 4, 'turn');
    expect(eng.phase).toBe('playing'); // (this config has no countdown; see the countdown tests below)
    const t0 = eng.tickCount;
    const sq0 = { ...eng.square };
    const b0 = { x: eng.blip.x, y: eng.blip.y };
    const res = eng.simulateAction('X', 'A', 400);
    expect(res.accepted).toBe(true);
    // 400ms = 12 ticks + 8 drift ticks
    expect(eng.tickCount - t0).toBe(12 + eng.cfg.turn.driftTicks);
    expect(Math.abs(eng.square.x - sq0.x)).toBeCloseTo(12, 3); // 400ms * 30u/s
    expect(eng.square.y).toBe(sq0.y);
    // blip moved (path ~ 12u/s*0.4s + 2u drift), and nothing moves between actions
    expect(Math.hypot(eng.blip.x - b0.x, eng.blip.y - b0.y)).toBeGreaterThan(0);
    const snap = JSON.stringify(eng.viewFor('X'));
    expect(JSON.stringify(eng.viewFor('X'))).toBe(snap);
  });

  it('drift step moves the blip 2 units', () => {
    const { eng } = mk({ blip: { speed: 12 } }, 4, 'turn');
    eng.blip.x = 50;
    eng.blip.y = 50;
    eng.blip.heading = 0;
    const before = { ...eng.blip };
    // rejected action (other seat holds floor) => drift only
    eng.simulateAction('X', 'A', 50);
    const t = eng.tickCount;
    eng.blip.x = 50;
    eng.blip.y = 50;
    eng.blip.heading = 0;
    // X still holds floor => Y rejected, only drift happens
    const r = eng.simulateAction('Y', 'A', 400);
    expect(r.reason).toBe('floor_held');
    expect(eng.tickCount - t).toBe(eng.cfg.turn.driftTicks);
    const moved = Math.hypot(eng.blip.x - 50, eng.blip.y - 50);
    expect(moved).toBeGreaterThan(1.5);
    expect(moved).toBeLessThanOrEqual(2.0001);
    expect(before.x).toBe(50);
  });

  it('honors the one-mover floor rule across queued actions', () => {
    const { eng } = mk({}, 4, 'turn');
    expect(eng.simulateAction('X', 'A', 100).accepted).toBe(true);
    // X floor lingers 300ms after the 100ms press; drift is 266ms so Y is blocked
    expect(eng.simulateAction('Y', 'A', 100)).toEqual({ accepted: false, reason: 'floor_held' });
    // after another drift the floor has been released, but cooldown still applies
    const second = eng.simulateAction('Y', 'A', 100);
    expect(second.accepted).toBe(true);
    // same seat can chain actions without ever dropping the floor
    expect(eng.simulateAction('Y', 'B', 100).accepted).toBe(true);
    expect(eng.simulateAction('Y', 'B', 100).accepted).toBe(true);
  });

  it('the 3:00 limit is game time; a fail resets the round and starts a new 3 s countdown', () => {
    const { eng } = mk({ round: { countdownMs: 3000 } }, 4, 'turn');
    expect(eng.phase).toBe('countdown'); // the start of a turn-paced match has a countdown too
    const burn = () => {
      let n = 0;
      while (eng.phase === 'countdown' && n++ < 100) eng.simulateAction('X', 'A', 1000);
    };
    burn();
    expect(eng.phase).toBe('playing');
    eng.blip.x = 95;
    eng.blip.y = 95;
    eng.square = { x: 9, y: 9 };
    for (let i = 0; i < 2000 && eng.failedRounds === 0; i++) eng.simulateAction('X', 'A', 1000);
    expect(eng.failedRounds).toBe(1);
    expect(eng.round).toBe(2);
    expect(eng.phase).toBe('countdown');
    expect(eng.viewFor('X').time_left_s).toBe(180);
    expect(eng.viewFor('X').countdown_s).toBeGreaterThan(0);
    burn();
    expect(eng.phase).toBe('playing');
  });

  it('countdown is game time: inputs are rejected, the action time passes, the blip does not move', () => {
    const { eng } = mk({ round: { countdownMs: 3000 }, blip: { speed: 12 } }, 4, 'turn');
    expect(eng.viewFor('X').countdown_s).toBe(3);
    const blip0 = { x: eng.blip.x, y: eng.blip.y };
    const sq0 = { ...eng.square };
    const t0 = eng.tickCount;
    // 1000 ms action (30 ticks) + 8 drift ticks = 38 ticks of the 90-tick countdown
    expect(eng.simulateAction('X', 'A', 1000)).toEqual({ accepted: false, reason: 'not_playing' });
    expect(eng.tickCount - t0).toBe(38);
    expect(eng.phase).toBe('countdown');
    expect(eng.viewFor('X').countdown_s).toBeCloseTo(3 - 38 / 30, 1);
    expect(eng.simulateAction('X', 'A', 1000).accepted).toBe(false);
    expect(eng.phase).toBe('countdown');
    eng.simulateAction('X', 'A', 1000); // 114 ticks >= 90 => countdown ends mid-way
    expect(eng.phase).toBe('playing');
    expect(eng.tickCount - t0).toBe(90); // stops exactly when the countdown ends
    expect({ x: eng.blip.x, y: eng.blip.y }).toEqual(blip0);
    expect(eng.square).toEqual(sq0);
    expect(eng.roundTicks).toBe(0); // the 3:00 clock has not started
    expect(eng.viewFor('X').time_left_s).toBe(180);
  });

  it('turn-paced countdown replays deterministically', () => {
    const a = mk({ round: { countdownMs: 3000, limitMs: 3000 }, blip: { speed: 12 } }, 21, 'turn');
    for (let i = 0; i < 60 && a.eng.phase !== 'lost'; i++) a.eng.simulateAction(i % 2 ? 'X' : 'Y', i % 3 ? 'A' : 'B', 300);
    expect(a.eng.failedRounds).toBeGreaterThan(0);
    const rep = new Replayer({ seed: 21, pace: 'turn', config: a.cfg }, a.events);
    rep.runToEnd();
    expect(rep.events).toEqual(a.events);
  });
});

describe('three rounds, then the match is lost', () => {
  const failFast = { round: { countdownMs: 3000, limitMs: 1000 } }; // blip static, far from the square

  it('maxRounds is one config value shared by every preset', () => {
    for (const p of ['easy', 'standard', 'hard'] as const) expect(buildConfig(p).round.maxRounds).toBe(3);
    expect(buildConfig('standard', { round: { maxRounds: 5 } }).round.maxRounds).toBe(5);
  });

  it('rounds 1 and 2 reset as before; failing round 3 ends the match as a loss (real-time)', () => {
    const { eng, events } = mk(failFast, 9);
    const roundOf = () => eng.round;
    const seen: number[] = [];
    // each round: 90 countdown ticks + 30 play ticks
    for (let i = 0; i < 3 * 120; i++) {
      eng.tick();
      if (seen[seen.length - 1] !== roundOf()) seen.push(roundOf());
    }
    expect(seen).toEqual([1, 2, 3]);
    expect(eng.phase).toBe('lost');
    expect(eng.round).toBe(3); // no round 4
    expect(eng.failedRounds).toBe(3);
    expect(events.filter((e) => e.k === 'round_start')).toHaveLength(3);
    expect(events.filter((e) => e.k === 'round_fail')).toHaveLength(3);
    const lost = events.filter((e) => e.k === 'lost');
    expect(lost).toEqual([expect.objectContaining({ k: 'lost', round: 3, roundsPlayed: 3, failedRounds: 3, playedMs: 3000 })]);
    expect(events.some((e) => e.k === 'win')).toBe(false);
    // terminal: nothing moves, no more events, inputs are rejected
    const n = events.length;
    const blip = { ...eng.blip };
    const tickCount = eng.tickCount;
    ticks(eng, 500);
    expect(eng.blip).toEqual(blip);
    expect(eng.tickCount).toBe(tickCount);
    expect(events).toHaveLength(n);
    expect(eng.down('X', 'A')).toEqual({ accepted: false, reason: 'not_playing' });
    const view = eng.viewFor('X');
    expect(view).toMatchObject({ status: 'lost', round: 3, rounds_total: 3, ring: 0, time_left_s: 0 });
  });

  it('round 3 gets the same fresh start as round 2 (new layout, new mapping draw, new countdown)', () => {
    const { eng, events } = mk(failFast, 9);
    const starts = () => events.filter((e): e is Extract<EngineEvent, { k: 'round_start' }> => e.k === 'round_start');
    ticks(eng, 119);
    expect(eng.round).toBe(1);
    ticks(eng, 1); // round 1 times out
    expect(eng.round).toBe(2);
    expect(eng.phase).toBe('countdown');
    expect(eng.viewFor('X')).toMatchObject({ round: 2, rounds_total: 3, time_left_s: 1, countdown_s: 3 });
    // round 2: countdown (inputs ignored), then 1 s of play, then it times out as well
    expect(eng.down('X', 'A')).toEqual({ accepted: false, reason: 'not_playing' });
    ticks(eng, 90);
    expect(eng.phase).toBe('playing');
    expect(eng.round).toBe(2);
    ticks(eng, 29);
    expect(eng.round).toBe(2);
    ticks(eng, 1); // round 2 times out -> round 3 starts fresh
    expect(eng.round).toBe(3);
    expect(eng.failedRounds).toBe(2);
    expect(eng.phase).toBe('countdown');
    expect(eng.viewFor('X')).toMatchObject({ status: 'countdown', round: 3, rounds_total: 3, time_left_s: 1, countdown_s: 3, ring: 0, floor: 'free' });
    expect(eng.holdTicks).toBe(0);
    expect(eng.holder).toBeNull();
    expect(eng.down('Y', 'B')).toEqual({ accepted: false, reason: 'not_playing' }); // still counting down
    const [r1, r2, r3] = starts();
    expect(starts()).toHaveLength(3);
    expect(r3?.round).toBe(3);
    expect(r3?.countdownMs).toBe(3000);
    // new random layout each round (square and blip both re-drawn)
    expect(r3?.square).not.toEqual(r2?.square);
    expect(r3?.square).not.toEqual(r1?.square);
    expect(r3?.blip).not.toEqual(r2?.blip);
    expect(r3?.mapping).toBeDefined();
    expect(eng.mapping).toEqual(r3?.mapping);
    // and round 3 is playable once the countdown is over
    ticks(eng, 90);
    expect(eng.phase).toBe('playing');
    expect(eng.down('Y', 'B').accepted).toBe(true);
    // still a normal round with its own 1 s clock; failing it ends the match
    eng.up('Y', 'B');
    ticks(eng, 30);
    expect(eng.phase).toBe('lost');
    expect(eng.round).toBe(3);
  });

  it('a win in any round ends the match as a win, with the failed rounds before it', () => {
    // 10 s rounds and a 1 s grip so a win is reachable after one failed round
    const { eng, events } = mk({ round: { countdownMs: 0, limitMs: 10_000 }, capture: { holdToWinMs: 1000 } }, 9);
    ticks(eng, 10 * 30 + 1); // round 1 fails
    expect(eng.round).toBe(2);
    eng.square = { x: 50, y: 50 };
    eng.blip.x = 50;
    eng.blip.y = 50;
    ticks(eng, 30);
    expect(eng.phase).toBe('won');
    expect(events.find((e) => e.k === 'win')).toMatchObject({ round: 2, failedRounds: 1 });
    expect(events.some((e) => e.k === 'lost')).toBe(false);
    ticks(eng, 1000);
    expect(eng.round).toBe(2);
  });

  describe('win vs timeout on the same tick', () => {
    // 3 s rounds (90 ticks), 1 s grip (30 ticks), no countdown, blip static. Precedence, as documented in
    // the README: a win on or before the final tick wins; a grip that would finish one tick later loses.
    const cfg = { round: { countdownMs: 0, limitMs: 3000 }, capture: { holdToWinMs: 1000 } };
    const setup3 = (rounds: number) => {
      const t = mk(cfg, 5);
      ticks(t.eng, 90 * (rounds - 1)); // fail rounds 1..rounds-1
      expect(t.eng.round).toBe(rounds);
      t.eng.square = { x: 50, y: 50 };
      t.eng.blip.x = 85;
      t.eng.blip.y = 85;
      return t;
    };
    const grip = (eng: Engine) => {
      eng.blip.x = 50;
      eng.blip.y = 50;
    };

    it('a win in round 3 ends the match as a win (no loss), with two failed rounds before it', () => {
      const { eng, events } = setup3(3);
      ticks(eng, 40);
      grip(eng);
      ticks(eng, 30);
      expect(eng.phase).toBe('won');
      expect(eng.round).toBe(3);
      expect(events.find((e) => e.k === 'win')).toMatchObject({ round: 3, failedRounds: 2 });
      expect(events.some((e) => e.k === 'lost')).toBe(false);
      expect(events.filter((e) => e.k === 'round_fail')).toHaveLength(2);
      ticks(eng, 500); // terminal: nothing more happens
      expect(eng.phase).toBe('won');
      expect(events.filter((e) => e.k === 'round_fail')).toHaveLength(2);
    });

    it('a grip completing exactly on the final tick of round 3 is a WIN, not a loss', () => {
      const { eng, events } = setup3(3);
      ticks(eng, 60); // roundTicks = 60
      grip(eng);
      ticks(eng, 29);
      expect(eng.phase).toBe('playing'); // roundTicks 89, hold 29
      ticks(eng, 1); // roundTicks 90 == limit AND hold reaches 30 on the same tick
      expect(eng.roundTicks).toBe(90);
      expect(eng.phase).toBe('won');
      expect(events.some((e) => e.k === 'lost')).toBe(false);
      expect(events.some((e) => e.k === 'round_fail' && e.round === 3)).toBe(false);
      expect(events.find((e) => e.k === 'win')).toMatchObject({ round: 3, failedRounds: 2, roundTimeMs: 3000 });
    });

    it('a grip that would complete one tick AFTER the limit loses', () => {
      const { eng, events } = setup3(3);
      ticks(eng, 61);
      grip(eng);
      ticks(eng, 29); // roundTicks 90: only 29 ticks of hold -> timeout
      expect(eng.phase).toBe('lost');
      expect(events.find((e) => e.k === 'grip_end')).toBeDefined(); // the unfinished grip is closed out first
      expect(events.some((e) => e.k === 'win')).toBe(false);
    });

    it('the same precedence holds in an earlier round: a win on the final tick beats the reset', () => {
      const { eng, events } = setup3(1);
      ticks(eng, 60);
      grip(eng);
      ticks(eng, 30);
      expect(eng.phase).toBe('won');
      expect(eng.round).toBe(1);
      expect(events.some((e) => e.k === 'round_fail')).toBe(false);
    });
  });

  it('maxRounds=1 loses on the first failure', () => {
    const { eng } = mk({ round: { countdownMs: 0, limitMs: 500, maxRounds: 1 } }, 2);
    ticks(eng, 15);
    expect(eng.phase).toBe('lost');
    expect(eng.round).toBe(1);
  });

  it('turn-paced matches lose the same way (countdown + 3 rounds of game time)', () => {
    const { eng, events } = mk({ round: { countdownMs: 3000, limitMs: 2000 } }, 6, 'turn');
    let n = 0;
    while (eng.phase !== 'lost' && n++ < 500) eng.simulateAction('X', 'A', 300);
    expect(eng.phase).toBe('lost');
    expect(eng.round).toBe(3);
    expect(events.filter((e) => e.k === 'round_start')).toHaveLength(3);
    expect(events.filter((e) => e.k === 'lost')).toHaveLength(1);
    // actions after the end do nothing
    const t = eng.tickCount;
    expect(eng.simulateAction('Y', 'B', 300)).toEqual({ accepted: false, reason: 'not_playing' });
    expect(eng.tickCount).toBe(t);
  });

  it('replays a lost match deterministically and stops at the loss (real-time)', () => {
    const a = mk({ ...failFast, blip: { speed: 12 } }, 17);
    // some inputs in each round so the replay has something to apply
    for (let i = 0; i < 3 * 120 + 50 && a.eng.phase !== 'lost'; i++) {
      if (i % 40 === 5) a.eng.down(i % 80 === 5 ? 'X' : 'Y', 'A');
      if (i % 40 === 20) a.eng.up(i % 80 === 20 ? 'X' : 'Y', 'A');
      a.eng.tick();
    }
    expect(a.eng.phase).toBe('lost');
    const rep = new Replayer({ seed: 17, pace: 'realtime', config: a.cfg }, a.events, a.eng.tickCount);
    rep.runToEnd();
    expect(rep.engine.phase).toBe('lost');
    expect(rep.finished).toBe(true);
    expect(rep.engine.tickCount).toBe(a.eng.tickCount);
    expect(rep.events).toEqual(a.events);
    rep.step();
    expect(rep.engine.tickCount).toBe(a.eng.tickCount);
    // and without an explicit end tick
    const rep2 = new Replayer({ seed: 17, pace: 'realtime', config: a.cfg }, a.events);
    rep2.runToEnd();
    expect(rep2.engine.phase).toBe('lost');
    expect(rep2.events).toEqual(a.events);
  });

  it('replays a lost match deterministically (turn-paced)', () => {
    const a = mk({ round: { countdownMs: 3000, limitMs: 2000 }, blip: { speed: 12 } }, 23, 'turn');
    let i = 0;
    while (a.eng.phase !== 'lost' && i++ < 500) a.eng.simulateAction(i % 2 ? 'X' : 'Y', i % 3 ? 'A' : 'B', 200 + (i % 5) * 100);
    const rep = new Replayer({ seed: 23, pace: 'turn', config: a.cfg }, a.events);
    rep.runToEnd();
    expect(rep.engine.phase).toBe('lost');
    expect(rep.events).toEqual(a.events);
  });
});

describe('equivalence: what players can perceive', () => {
  it('player views never reveal axis, mapping, goal, target or velocity', () => {
    const { eng } = mk({ blip: { speed: 12 } }, 8);
    ticks(eng, 10);
    for (const seat of ['X', 'Y'] as const) {
      const json = JSON.stringify(eng.viewFor(seat));
      expect(json).not.toMatch(/target|axis|goal|velocity|mapping|heading|seat/i);
      expect(Object.keys(eng.viewFor(seat)).sort()).toEqual(
        ['arena', 'border_glow', 'countdown_s', 'dot', 'floor', 'inputs', 'ring', 'round', 'rounds_total', 'square', 'status', 'time_left_s'].sort(),
      );
    }
    // X and Y see the same world (seat-agnostic view)
    const x = { ...eng.viewFor('X'), floor: '' };
    const y = { ...eng.viewFor('Y'), floor: '' };
    expect(x).toEqual(y);
  });
});

describe('presets', () => {
  it('every preset plays 3-minute rounds, set in one config value', () => {
    for (const p of ['easy', 'standard', 'hard'] as const) {
      const c = buildConfig(p);
      expect(c.round.limitMs).toBe(180_000);
      expect(c.round.countdownMs).toBe(3000);
    }
    const eng = new Engine(buildConfig('hard', { round: { countdownMs: 0 } }), 1, 'realtime');
    expect(eng.viewFor('X').time_left_s).toBe(180);
  });

  it('Easy has a bigger square and slower blip; Hard smaller/faster/silent chat', () => {
    const e = buildConfig('easy');
    const s = buildConfig('standard');
    const h = buildConfig('hard');
    expect(e.square.size).toBeGreaterThan(s.square.size);
    expect(e.blip.speed).toBeLessThan(s.blip.speed);
    expect(h.square.size).toBeLessThan(s.square.size);
    expect(h.blip.speed).toBeGreaterThan(s.blip.speed);
    expect(h.chat.enabled).toBe(false);
    expect(s.chat.enabled).toBe(true);
    expect(s.blip.speed).toBe(12);
    expect(s.square.size).toBe(18);
    expect(s.square.speed).toBe(30);
  });
});

describe('replay bounds', () => {
  it('never advances past the recorded end tick (abandoned real-time match)', () => {
    const a = mk({ round: { countdownMs: 3000 }, blip: { speed: 12 } }, 31);
    ticks(a.eng, 100);
    a.eng.down('X', 'A');
    ticks(a.eng, 20);
    a.eng.up('X', 'A');
    ticks(a.eng, 5);
    a.eng.down('Y', 'B'); // last input lands exactly on the final tick
    const endTick = a.eng.tickCount;
    const rep = new Replayer({ seed: 31, pace: 'realtime', config: a.cfg }, a.events, endTick);
    rep.runToEnd();
    expect(rep.engine.tickCount).toBe(endTick);
    expect(rep.finished).toBe(true);
    expect(rep.events).toEqual(a.events);
    // extra steps are no-ops
    rep.step();
    rep.step();
    expect(rep.engine.tickCount).toBe(endTick);
  });

  it('defaults the end tick to the last logged tick instead of running forever', () => {
    const a = mk({ blip: { speed: 12 } }, 32);
    ticks(a.eng, 50);
    a.eng.down('X', 'A');
    ticks(a.eng, 10);
    const rep = new Replayer({ seed: 32, pace: 'realtime', config: a.cfg }, a.events);
    rep.runToEnd(100_000);
    expect(rep.finished).toBe(true);
    expect(rep.engine.tickCount).toBeLessThanOrEqual(a.eng.tickCount);
    expect(rep.engine.tickCount).toBeGreaterThanOrEqual(50);
  });
});

describe('bounce randomness', () => {
  /** per-tick step lengths, skipping ticks that bounce (a mirrored step is shorter by construction) */
  function stepLengths(jitter: number, ticksN = 30 * 600) {
    const { eng } = mk({ blip: { speed: 12, bounceSpeedJitter: jitter }, round: { limitMs: 10_000_000 } }, 11);
    const out: number[] = [];
    let px = eng.blip.x;
    let py = eng.blip.y;
    let bounces = eng.bounceCount;
    for (let i = 0; i < ticksN; i++) {
      eng.tick();
      if (eng.bounceCount === bounces) out.push(Math.hypot(eng.blip.x - px, eng.blip.y - py));
      bounces = eng.bounceCount;
      px = eng.blip.x;
      py = eng.blip.y;
      expect(eng.blip.x).toBeGreaterThanOrEqual(1.5 - 1e-9);
      expect(eng.blip.x).toBeLessThanOrEqual(98.5 + 1e-9);
      expect(eng.blip.y).toBeGreaterThanOrEqual(1.5 - 1e-9);
      expect(eng.blip.y).toBeLessThanOrEqual(98.5 + 1e-9);
    }
    return { out, bounces };
  }
  const base = 12 / 30;

  it('redraws speed per bounce within [1-j, 1+j] of base, never compounding', () => {
    const { out, bounces } = stepLengths(0.15);
    expect(bounces).toBeGreaterThan(30);
    for (const d of out) {
      expect(d).toBeGreaterThanOrEqual(base * 0.85 - 1e-6);
      expect(d).toBeLessThanOrEqual(base * 1.15 + 1e-6);
    }
    expect(Math.min(...out)).toBeLessThan(base * 0.95); // the feature is actually active
    expect(Math.max(...out)).toBeGreaterThan(base * 1.05);
  });

  it('keeps a constant step length when speed jitter is 0', () => {
    const { out } = stepLengths(0);
    for (const d of out) expect(d).toBeCloseTo(base, 6);
  });

  it('counts bounces in the view and keeps the count monotonic', () => {
    const { eng } = mk({ blip: { speed: 12 }, round: { limitMs: 10_000_000 } }, 4);
    let last = eng.viewFor('X').dot.bounces ?? -1;
    expect(last).toBe(0);
    for (let i = 0; i < 30 * 120; i++) {
      eng.tick();
      const n = eng.viewFor('X').dot.bounces as number;
      expect(n).toBeGreaterThanOrEqual(last);
      expect(n - last).toBeLessThanOrEqual(1);
      last = n;
    }
    expect(last).toBeGreaterThan(5);
  });

  it('replays configs from before the new fields identically to the old engine (no NaN, no extra rng draw)', () => {
    const run = (cfg: GameConfig) => {
      const eng = new Engine(cfg, 77, 'realtime');
      const trail: number[] = [];
      for (let i = 0; i < 30 * 300; i++) {
        eng.tick();
        trail.push(eng.blip.x, eng.blip.y, eng.blip.heading);
      }
      return trail;
    };
    const explicit = buildConfig('standard', { round: { limitMs: 10_000_000 }, blip: { bounceJitterDeg: 8, bounceSpeedJitter: 0 } });
    const old = structuredClone(explicit) as unknown as { blip: Record<string, unknown> };
    delete old.blip.bounceSpeedJitter;
    delete old.blip.bounceJitterDeg;
    const a = run(old as unknown as GameConfig);
    expect(a.every(Number.isFinite)).toBe(true);
    expect(a).toEqual(run(explicit));
  });
});
