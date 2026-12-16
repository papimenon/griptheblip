import type { GameConfig } from '../shared/config';
import type {
  EngineEvent,
  InputName,
  Mapping,
  Pace,
  Phase,
  PlayerView,
  Seat,
  SpectatorView,
} from '../shared/types';
import { mulberry32, type Rng } from './rng';

const EPS = 1e-6;

export interface InputResult {
  accepted: boolean;
  reason?: 'not_playing' | 'floor_held' | 'cooldown';
}

interface Held {
  input: InputName;
  /** tick at which a timed press auto-releases; null = held until explicit up */
  autoUpTick: number | null;
  /** tick at which this key went down */
  sinceTick: number;
  /** a release that was requested early and is being delayed to a minimum press length; its 'up' event is logged when it actually happens */
  deferredUp?: boolean;
}

type EventDraft = EngineEvent extends infer E ? (E extends { k: string } ? Omit<E, 'tick' | 'round'> : never) : never;

/**
 * The single game engine. Pure and deterministic: all state advances through fixed ticks
 * and all randomness comes from one seeded RNG. Both the real-time server loop and the
 * turn-paced simulator drive this class; replays re-drive it from the logged inputs.
 */
export class Engine {
  readonly dtMs: number;
  private readonly dtSec: number;
  private readonly rng: Rng;

  tickCount = 0;
  phase: Phase = 'countdown';
  round = 0;
  failedRounds = 0;
  roundTicks = 0;
  totalPlayTicks = 0;
  /** debug stat: number of sharp turns the blip has taken */

  mapping: Mapping = { X: { A: 1, B: -1 }, Y: { A: 1, B: -1 } };
  square = { x: 0, y: 0 };
  blip = { x: 0, y: 0, heading: 0 };

  held: Record<Seat, Held | null> = { X: null, Y: null };
  holder: Seat | null = null;
  private lastInputTick = 0;
  private cooldownUntilMs = 0;
  holdTicks = 0;
  /** multiplier on blip speed, redrawn on every wall bounce (real-time mode) */
  private speedScale = 1;
  /** monotonic count of ticks on which the blip bounced off a wall; exposed in the view so clients can sound each bounce */
  bounceCount = 0;
  private countdownTicks = 0;
  timeToWinMs = 0;
  roundTimeMs = 0;

  constructor(
    readonly cfg: GameConfig,
    readonly seed: number,
    readonly pace: Pace,
    private readonly onEvent: (e: EngineEvent) => void = () => {},
  ) {
    this.dtMs = 1000 / cfg.tickHz;
    this.dtSec = 1 / cfg.tickHz;
    this.rng = mulberry32(seed);
    this.startRound();
  }

  /** total game time played across all rounds (countdowns excluded) */
  get playedMs(): number {
    return round1(this.totalPlayTicks * this.dtMs);
  }

  get nowMs(): number {
    return this.tickCount * this.dtMs;
  }

  // ---- rounds ------------------------------------------------------------
  private emit(e: EventDraft): void {
    this.onEvent({ ...e, tick: this.tickCount, round: this.round } as EngineEvent);
  }

  private startRound(): void {
    const { cfg, rng } = this;
    this.round += 1;
    this.speedScale = 1;
    this.mapping = {
      X: rng() < 0.5 ? { A: 1, B: -1 } : { A: -1, B: 1 },
      Y: rng() < 0.5 ? { A: 1, B: -1 } : { A: -1, B: 1 },
    };
    const r = cfg.blip.radius;
    const margin = Math.min(10, cfg.arena.width / 4);
    this.blip = {
      x: margin + rng() * (cfg.arena.width - 2 * margin),
      y: margin + rng() * (cfg.arena.height - 2 * margin),
      heading: rng() * Math.PI * 2,
    };
    this.blip.x = clamp(this.blip.x, r, cfg.arena.width - r);
    this.blip.y = clamp(this.blip.y, r, cfg.arena.height - r);
    this.placeSquare();
    this.held = { X: null, Y: null };
    this.holder = null;
    this.cooldownUntilMs = 0;
    this.holdTicks = 0;
    this.roundTicks = 0;
    const cd = cfg.round.countdownMs; // game time in both paces
    this.countdownTicks = Math.round(cd / this.dtMs);
    this.phase = this.countdownTicks > 0 ? 'countdown' : 'playing';
    this.emit({
      k: 'round_start',
      countdownMs: cd,
      mapping: structuredClone(this.mapping),
      square: { ...this.square },
      blip: { x: this.blip.x, y: this.blip.y },
    });
    if (this.phase === 'playing') this.emit({ k: 'play_start' });
  }

  private placeSquare(): void {
    const { cfg, rng } = this;
    const half = cfg.square.size / 2;
    const minX = half;
    const maxX = cfg.arena.width - half;
    const minY = half;
    const maxY = cfg.arena.height - half;
    for (let i = 0; i < 200; i++) {
      const x = minX + rng() * (maxX - minX);
      const y = minY + rng() * (maxY - minY);
      if (Math.hypot(x - this.blip.x, y - this.blip.y) >= cfg.square.minStartDistance) {
        this.square = { x, y };
        return;
      }
    }
    // Fallback: farthest corner from the blip.
    this.square = {
      x: this.blip.x < cfg.arena.width / 2 ? maxX : minX,
      y: this.blip.y < cfg.arena.height / 2 ? maxY : minY,
    };
  }

  // ---- inputs (real-time verbs) -------------------------------------------
  private check(seat: Seat): InputResult {
    if (this.phase !== 'playing') return { accepted: false, reason: 'not_playing' };
    if (this.holder !== null && this.holder !== seat) return { accepted: false, reason: 'floor_held' };
    if (this.holder === null && this.nowMs < this.cooldownUntilMs - EPS) {
      return { accepted: false, reason: 'cooldown' };
    }
    return { accepted: true };
  }

  private acquire(seat: Seat): void {
    if (this.holder !== seat) {
      this.holder = seat;
      this.emit({ k: 'floor_taken', seat });
    }
    this.lastInputTick = this.tickCount;
  }

  /** Input pressed (key/button down). Held until `up`. */
  down(seat: Seat, input: InputName): InputResult {
    const res = this.check(seat);
    this.emit({ k: 'down', seat, input, accepted: res.accepted, ...(res.reason ? { reason: res.reason } : {}) });
    if (res.accepted) {
      this.acquire(seat);
      const h = this.held[seat];
      // key auto-repeat / re-press of the same key keeps its original start
      const since = h && h.input === input && h.autoUpTick === null ? h.sinceTick : this.tickCount;
      this.held[seat] = { input, autoUpTick: null, sinceTick: since };
    }
    return res;
  }

  /**
   * Input released, but never before it has been held for `minMs` of game time: a quicker release is
   * stretched into a timed press so even an instant down/up pair produces visible movement.
   */
  upAtLeast(seat: Seat, input: InputName, minMs: number): void {
    const h = this.held[seat];
    if (!h || h.input !== input || h.autoUpTick !== null) return;
    const endTick = h.sinceTick + Math.max(1, Math.round(minMs / this.dtMs));
    if (this.tickCount >= endTick) {
      this.up(seat, input);
    } else {
      // No 'up' event yet: it is logged when the delayed release happens, so replay (which applies logged
      // events as they come) stretches the press identically.
      h.autoUpTick = endTick;
      h.deferredUp = true;
    }
  }

  /** Input released. Floor stays with the seat for `floor.releaseMs`. */
  up(seat: Seat, input: InputName): void {
    const h = this.held[seat];
    if (!h || h.input !== input || h.autoUpTick !== null) return;
    this.emit({ k: 'up', seat, input });
    this.held[seat] = null;
    this.lastInputTick = this.tickCount;
  }

  /** A timed press: held for `durationMs` of game time, then auto-released. */
  pressFor(seat: Seat, input: InputName, durationMs: number): InputResult {
    const dur = clamp(durationMs, this.cfg.turn.minPressMs, this.cfg.turn.maxPressMs);
    const res = this.check(seat);
    this.emit({
      k: 'press',
      seat,
      input,
      durationMs: dur,
      accepted: res.accepted,
      ...(res.reason ? { reason: res.reason } : {}),
    });
    if (res.accepted) {
      this.acquire(seat);
      this.held[seat] = { input, autoUpTick: this.tickCount + Math.max(1, Math.round(dur / this.dtMs)), sinceTick: this.tickCount };
    }
    return res;
  }

  /** Release everything a seat holds (used on disconnect). */
  releaseAll(seat: Seat): void {
    const h = this.held[seat];
    if (h && h.autoUpTick === null) this.up(seat, h.input);
  }

  /**
   * Turn-paced verb: simulate a press of `durationMs`, then one drift step.
   * Rejected actions (floor held) still cost a drift step so the world keeps moving.
   */
  simulateAction(seat: Seat, input: InputName, durationMs: number): InputResult {
    const dur = clamp(durationMs, this.cfg.turn.minPressMs, this.cfg.turn.maxPressMs);
    const round = this.round;
    const res = this.check(seat);
    this.emit({
      k: 'action',
      seat,
      input,
      durationMs: dur,
      accepted: res.accepted,
      ...(res.reason ? { reason: res.reason } : {}),
    });
    if (!res.accepted && res.reason === 'not_playing' && this.phase === 'countdown') {
      // Inputs are ignored during the countdown, but the submitted action's time (plus the
      // usual drift step) still passes, so the 3 s countdown is consumed as game time.
      const n = Math.max(1, Math.round(dur / this.dtMs));
      for (let i = 0; i < n && this.phase === 'countdown'; i++) this.tick();
      for (let i = 0; i < this.cfg.turn.driftTicks && this.phase === 'countdown'; i++) this.tick();
      return res;
    }
    if (res.accepted) {
      this.acquire(seat);
      const n = Math.max(1, Math.round(dur / this.dtMs));
      this.held[seat] = { input, autoUpTick: this.tickCount + n, sinceTick: this.tickCount };
      for (let i = 0; i < n && this.phase === 'playing' && this.round === round; i++) this.tick();
    }
    if (this.phase === 'playing' && this.round === round) {
      const { driftTicks, driftBlipUnits } = this.cfg.turn;
      for (let i = 0; i < driftTicks && this.phase === 'playing' && this.round === round; i++) {
        this.tick(driftBlipUnits / driftTicks);
      }
    }
    return res;
  }

  // ---- simulation -----------------------------------------------------------
  /** Advance one fixed tick. `blipDistance` overrides the blip's per-tick travel (drift steps). */
  tick(blipDistance?: number): void {
    if (this.phase === 'won' || this.phase === 'lost') return;
    if (this.phase === 'countdown') {
      this.tickCount += 1;
      this.countdownTicks -= 1;
      if (this.countdownTicks <= 0) {
        this.phase = 'playing';
        this.emit({ k: 'play_start' });
      }
      return;
    }

    // timed presses expire
    for (const seat of ['X', 'Y'] as const) {
      const h = this.held[seat];
      if (h && h.autoUpTick !== null && this.tickCount >= h.autoUpTick) {
        if (h.deferredUp) this.emit({ k: 'up', seat, input: h.input });
        this.held[seat] = null;
        this.lastInputTick = this.tickCount;
      }
    }

    this.moveSquare();
    this.stepBlip(blipDistance);
    this.tickCount += 1;
    this.roundTicks += 1;
    this.totalPlayTicks += 1;

    // floor release: 300ms after last input, then cooldown
    if (this.holder !== null && this.held[this.holder] === null) {
      if ((this.tickCount - this.lastInputTick) * this.dtMs >= this.cfg.floor.releaseMs - EPS) {
        const seat = this.holder;
        this.holder = null;
        this.cooldownUntilMs = this.nowMs + this.cfg.floor.cooldownMs;
        this.emit({ k: 'floor_released', seat });
      }
    }

    // Precedence: capture is evaluated before the timeout, so a grip that completes on the round's final
    // tick wins; the timeout only applies if the match is still 'playing' afterwards.
    this.checkCapture();
    if (this.phase === 'playing' && this.roundTicks * this.dtMs >= this.cfg.round.limitMs - EPS) {
      if (this.holdTicks > 0) this.endGrip();
      this.failedRounds += 1;
      this.emit({ k: 'round_fail', failedRounds: this.failedRounds });
      if (this.round >= this.cfg.round.maxRounds) {
        // The last round failed: the match is over. No more resets.
        this.phase = 'lost';
        this.held = { X: null, Y: null };
        this.holder = null;
        this.emit({ k: 'lost', failedRounds: this.failedRounds, roundsPlayed: this.round, playedMs: this.playedMs });
      } else {
        this.startRound();
      }
    }
  }

  private moveSquare(): void {
    const half = this.cfg.square.size / 2;
    for (const seat of ['X', 'Y'] as const) {
      const h = this.held[seat];
      if (!h) continue;
      const delta = this.mapping[seat][h.input] * this.cfg.square.speed * this.dtSec;
      if (seat === 'X') {
        this.square.x = clamp(this.square.x + delta, half, this.cfg.arena.width - half);
      } else {
        this.square.y = clamp(this.square.y + delta, half, this.cfg.arena.height - half);
      }
    }
  }

  /** Straight-line motion at constant speed; the heading only changes when a wall is hit (mirror bounce + small jitter). */
  private stepBlip(distanceOverride?: number): void {
    const { cfg, blip: b, dtSec } = this;
    const c = cfg.blip;
    const dist = distanceOverride ?? c.speed * this.speedScale * dtSec;
    b.x += Math.cos(b.heading) * dist;
    b.y += Math.sin(b.heading) * dist;

    const r = c.radius;
    const maxX = cfg.arena.width - r;
    const maxY = cfg.arena.height - r;
    // Natural bounce: mirror the position and heading off each wall that was hit, then add a small random angle.
    let hit = false;
    if (b.x < r || b.x > maxX) {
      b.x = b.x < r ? Math.min(2 * r - b.x, maxX) : Math.max(2 * maxX - b.x, r);
      b.heading = Math.PI - b.heading;
      hit = true;
    }
    if (b.y < r || b.y > maxY) {
      b.y = b.y < r ? Math.min(2 * r - b.y, maxY) : Math.max(2 * maxY - b.y, r);
      b.heading = -b.heading;
      hit = true;
    }
    if (hit) {
      this.bounceCount += 1;
      // configs from older logs may lack the newer fields: default to the old engine's behaviour (8 deg, no speed jitter, no extra rng draw)
      const jitter = (this.rng() * 2 - 1) * (c.bounceJitterDeg ?? 8) * (Math.PI / 180);
      b.heading += jitter;
      const sj = c.bounceSpeedJitter ?? 0;
      if (sj > 0) this.speedScale = 1 + (this.rng() * 2 - 1) * sj;
      // the jitter must never turn the blip back into the wall it just left
      const dx = Math.cos(b.heading);
      const dy = Math.sin(b.heading);
      const nearX = b.x < cfg.arena.width / 2 ? 1 : -1;
      const nearY = b.y < cfg.arena.height / 2 ? 1 : -1;
      const atX = Math.min(b.x - r, maxX - b.x) < 1e-6 + dist;
      const atY = Math.min(b.y - r, maxY - b.y) < 1e-6 + dist;
      if ((atX && dx * nearX < 0) || (atY && dy * nearY < 0)) b.heading -= jitter;
    }
    b.x = clamp(b.x, r, maxX);
    b.y = clamp(b.y, r, maxY);
  }

  /** True when the whole blip (not just its centre) is inside the square. */
  blipFullyInside(): boolean {
    const limit = this.cfg.square.size / 2 - this.cfg.blip.radius;
    return Math.abs(this.blip.x - this.square.x) <= limit && Math.abs(this.blip.y - this.square.y) <= limit;
  }

  /** True when the blip's centre is inside the square (drives the border glow). */
  blipCentreInside(): boolean {
    const half = this.cfg.square.size / 2;
    return Math.abs(this.blip.x - this.square.x) <= half && Math.abs(this.blip.y - this.square.y) <= half;
  }

  private endGrip(): void {
    this.emit({ k: 'grip_end', heldMs: round1(this.holdTicks * this.dtMs) });
    this.holdTicks = 0;
  }

  private checkCapture(): void {
    if (this.phase !== 'playing') return;
    if (this.blipFullyInside()) {
      if (this.holdTicks === 0) this.emit({ k: 'grip_start' });
      this.holdTicks += 1;
      if (this.holdTicks * this.dtMs >= this.cfg.capture.holdToWinMs - EPS) {
        this.phase = 'won';
        this.timeToWinMs = round1(this.totalPlayTicks * this.dtMs);
        this.roundTimeMs = round1(this.roundTicks * this.dtMs);
        this.held = { X: null, Y: null };
        this.emit({
          k: 'win',
          timeToWinMs: this.timeToWinMs,
          roundTimeMs: this.roundTimeMs,
          failedRounds: this.failedRounds,
        });
      }
    } else if (this.holdTicks > 0) {
      this.endGrip();
    }
  }

  // ---- views ---------------------------------------------------------------
  private baseView(): Omit<PlayerView, 'floor' | 'inputs'> {
    const timeLeft = Math.max(0, this.cfg.round.limitMs - this.roundTicks * this.dtMs);
    return {
      status: this.phase,
      arena: { width: this.cfg.arena.width, height: this.cfg.arena.height },
      square: { x: round2(this.square.x), y: round2(this.square.y), size: this.cfg.square.size },
      dot: { x: round2(this.blip.x), y: round2(this.blip.y), r: this.cfg.blip.radius, bounces: this.bounceCount },
      border_glow: this.phase === 'playing' && this.blipCentreInside(),
      ring: this.phase === 'won' ? 1 : round3(Math.min(1, (this.holdTicks * this.dtMs) / this.cfg.capture.holdToWinMs)),
      time_left_s: round1(timeLeft / 1000),
      round: this.round,
      rounds_total: this.cfg.round.maxRounds,
      countdown_s: this.phase === 'countdown' ? round1((this.countdownTicks * this.dtMs) / 1000) : 0,
    };
  }

  /** Exactly what a participant in `seat` can perceive. Never includes axis/mapping/velocity. */
  viewFor(seat: Seat): PlayerView {
    const floor = this.holder === null ? 'free' : this.holder === seat ? 'you' : 'partner';
    return { ...this.baseView(), floor, inputs: ['A', 'B'] };
  }

  /** The code-spectator's view: only what the arena itself shows. */
  publicView(): Omit<PlayerView, 'floor' | 'inputs'> {
    return this.baseView();
  }

  spectatorView(): SpectatorView {
    return { ...this.baseView(), floor: this.holder ?? 'free', failedRounds: this.failedRounds };
  }
}

export function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
const round1 = (v: number) => Math.round(v * 10) / 10;
const round2 = (v: number) => Math.round(v * 100) / 100;
const round3 = (v: number) => Math.round(v * 1000) / 1000;
