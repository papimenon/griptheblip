/**
 * SCRIPTED BASELINE (`--strategy scripted`). This is a server smoke test, NOT a discovery agent: the objective
 * is hard-coded. It assumes the square is what it controls, that the dot is the target, ignores `floor`,
 * `ring` and chat. It only learns which direction/axis A and B move the square. The discovery agent is
 * src/bot/explorer.ts (the default strategy).
 */
export interface Obs {
  square: { x: number; y: number; size: number };
  dot: { x: number; y: number; r?: number };
  floor: 'you' | 'partner' | 'free';
  time_left_s: number;
}

export type Input = 'A' | 'B';
type Effect = { axis: 'x' | 'y'; sign: 1 | -1 };

export type Action = { kind: 'press'; input: Input; ms: number; probe?: boolean } | { kind: 'wait' };

export class Solver {
  model: Record<Input, Effect | null> = { A: null, B: null };
  private attempts: Record<Input, number> = { A: 0, B: 0 };
  /** learned square speed, units per ms */
  speed = 0.03;
  private lastTimeLeft = Infinity;
  private nudge: Input = 'A';

  /** Call before choosing an action; resets knowledge when a new round begins. */
  private checkRound(obs: Obs): void {
    if (obs.time_left_s > this.lastTimeLeft + 1) {
      this.model = { A: null, B: null };
      this.attempts = { A: 0, B: 0 };
    }
    this.lastTimeLeft = obs.time_left_s;
  }

  private tolerance(obs: Obs): number {
    const r = obs.dot.r ?? 1.5;
    return Math.max(1.2, (obs.square.size / 2 - r) * 0.35);
  }

  next(obs: Obs): Action {
    this.checkRound(obs);
    // Infer an input we cannot measure (e.g. square against a wall) from its opposite.
    for (const [i, o] of [['A', 'B'], ['B', 'A']] as const) {
      const other = this.model[o];
      if (!this.model[i] && other && this.attempts[i] >= 2) this.model[i] = { axis: other.axis, sign: (other.sign * -1) as 1 | -1 };
    }
    if (!this.model.A) return { kind: 'press', input: 'A', ms: 100, probe: true };
    if (!this.model.B) return { kind: 'press', input: 'B', ms: 100, probe: true };

    const axis = this.model.A.axis;
    const tol = this.tolerance(obs);
    const ex = obs.dot.x - obs.square.x;
    const ey = obs.dot.y - obs.square.y;
    const err = axis === 'x' ? ex : ey;
    if (Math.abs(err) > tol) {
      const want = Math.sign(err);
      const input = (['A', 'B'] as const).find((i) => this.model[i]?.axis === axis && this.model[i]?.sign === want);
      if (input) {
        const ms = Math.round(Math.min(500, Math.max(50, (Math.abs(err) / this.speed) * 0.8)));
        return { kind: 'press', input, ms };
      }
      return { kind: 'press', input: 'A', ms: 100, probe: true };
    }
    // Aligned on my axis. If the other axis is aligned too, time must pass: nudge back and forth.
    if (Math.abs(ex) <= tol && Math.abs(ey) <= tol) {
      this.nudge = this.nudge === 'A' ? 'B' : 'A';
      return { kind: 'press', input: this.nudge, ms: 50 };
    }
    return { kind: 'wait' };
  }

  /** Learn from an accepted press: compare the square before and after. */
  learn(input: Input, ms: number, before: Obs, after: Obs): void {
    this.attempts[input] += 1;
    const dx = after.square.x - before.square.x;
    const dy = after.square.y - before.square.y;
    const big = Math.max(Math.abs(dx), Math.abs(dy));
    const small = Math.min(Math.abs(dx), Math.abs(dy));
    if (big < 0.3 || small > 0.25 * big) return; // nothing moved, or ambiguous (partner moved too)
    const axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y';
    const d = axis === 'x' ? dx : dy;
    const eff: Effect = { axis, sign: d > 0 ? 1 : -1 };
    this.model[input] = eff;
    const other = input === 'A' ? 'B' : 'A';
    const o = this.model[other];
    if (o && o.axis === eff.axis && o.sign === eff.sign) this.model[other] = null;
    // Smoothed and bounded: a single noisy measurement (late state, delayed press) must not be able
    // to make the controller overshoot and oscillate.
    if (ms >= 100 && big > 1) this.speed = Math.min(0.06, Math.max(0.015, 0.7 * this.speed + 0.3 * (Math.abs(d) / ms)));
  }
}
