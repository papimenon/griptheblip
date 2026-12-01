/**
 * A tiny synthetic world that speaks the same snapshot shape as the agent tools, for unit-testing the
 * exploring bot's inference with set-ups the real game never produces (controlled entity is the dot,
 * inputs remapped mid-game, rejected presses, a partner that moves the other axis).
 */
import type { Explorer, Decision } from '../../src/bot/explorer';
import type { Snap } from '../../src/bot/perception';

export interface MockOptions {
  /** which entity my buttons move */
  mover?: 'square' | 'dot';
  myAxis?: 'x' | 'y';
  mapping?: { A: 1 | -1; B: 1 | -1 };
  /** a partner steers the other axis of the same entity after each of my actions */
  partner?: boolean;
  /** reject these presses (0-based count of presses) with floor_held; floor=partner is shown just before unless hideFloor */
  rejectPresses?: number[];
  /** reject every n-th press (presses 1, 1+n, 1+2n, ...) */
  rejectEvery?: number;
  hideFloor?: boolean;
  /** game seconds of unbroken glow-condition the hidden ring needs (default 5) */
  ringFillS?: number;
  /** nothing responds to my buttons */
  inert?: boolean;
  /** the wandering entity's drift per action, in units */
  drift?: { x: number; y: number };
  startMover?: { x: number; y: number };
  startTarget?: { x: number; y: number };
  /** cues hidden from the snapshot (glow always false, ring always 0) while the hidden game state still progresses */
  cues?: 'normal' | 'off';
  /** what the glow is tied to (default: the dot, near) and, for 'near', which thing the partner steers toward */
  rule?: { entity: 'dot' | 'flag'; polarity: 'near' | 'far' };
  /** add a static third positioned thing */
  flag?: { x: number; y: number };
  /** chat entries the partner "has said" */
  chat?: { from: 'you' | 'partner'; text: string; t: number }[];
}

const SIZE = 20;
const R = 1.5;
const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v));

export class MockWorld {
  round = 1;
  timeLeft = 180;
  countdown = 0;
  floorNext: 'free' | 'partner' | 'you' = 'free';
  mapping: { A: 1 | -1; B: 1 | -1 };
  mover: { x: number; y: number };
  target: { x: number; y: number };
  ring = 0;
  won = false;
  pressNo = 0;
  readonly presses: { input: string; ms: number; accepted: boolean }[] = [];
  chat: NonNullable<MockOptions['chat']>;
  constructor(readonly o: MockOptions = {}) {
    this.mapping = o.mapping ?? { A: 1, B: -1 };
    this.mover = { ...(o.startMover ?? { x: 20, y: 80 }) };
    this.target = { ...(o.startTarget ?? { x: 70, y: 30 }) };
    this.chat = [...(o.chat ?? [])];
  }
  private get axis() {
    return this.o.myAxis ?? 'x';
  }
  private get other() {
    return this.axis === 'x' ? 'y' : 'x';
  }
  private entities() {
    const m = this.o.mover ?? 'square';
    const sq = m === 'square' ? this.mover : this.target;
    const dot = m === 'square' ? this.target : this.mover;
    return { sq, dot };
  }
  private ruleEntity() {
    const { dot } = this.entities();
    return (this.o.rule?.entity ?? 'dot') === 'flag' && this.o.flag ? this.o.flag : dot;
  }
  /** glow = the hidden rule holds; full = the stricter condition under which the hidden ring fills */
  private inside(): { centre: boolean; full: boolean } {
    const { sq } = this.entities();
    const r = this.ruleEntity();
    const dmax = Math.max(Math.abs(sq.x - r.x), Math.abs(sq.y - r.y));
    if ((this.o.rule?.polarity ?? 'near') === 'far') return { centre: dmax >= 25, full: dmax >= 25 };
    return { centre: dmax <= SIZE / 2, full: dmax <= SIZE / 2 - R };
  }
  snapshot(): Snap {
    const { sq, dot } = this.entities();
    const ins = this.inside();
    const off = this.o.cues === 'off';
    return {
      status: this.won ? 'won' : this.countdown > 0 ? 'countdown' : 'playing',
      round: this.round,
      rounds_total: 3,
      arena: { width: 100, height: 100 },
      square: { x: +sq.x.toFixed(2), y: +sq.y.toFixed(2), size: SIZE },
      dot: { x: +dot.x.toFixed(2), y: +dot.y.toFixed(2), r: R },
      ...(this.o.flag ? { flag: { ...this.o.flag } } : {}),
      border_glow: off ? false : this.countdown === 0 && ins.centre,
      ring: off ? 0 : +this.ring.toFixed(3),
      floor: this.floorNext,
      inputs: ['A', 'B'],
      time_left_s: +this.timeLeft.toFixed(1),
      countdown_s: this.countdown,
      chat: this.chat,
    };
  }
  /** advance the world by `sec` of game time (the target wanders, the ring fills while fully inside) */
  private advance(sec: number) {
    const d = this.o.drift ?? { x: 1.4, y: -0.9 };
    this.target.x = clamp(this.target.x + d.x * sec * 3, 10, 90);
    this.target.y = clamp(this.target.y + d.y * sec * 3, 10, 90);
    this.timeLeft = Math.max(0, this.timeLeft - sec);
    if (this.inside().full) this.ring = Math.min(1, this.ring + sec / (this.o.ringFillS ?? 5));
    else this.ring = 0;
    if (this.ring >= 1) this.won = true;
  }
  private pendingPartner = false;
  /** what observe() returns: any partner action that happened since my last press has been applied */
  observe(): Snap {
    if (this.pendingPartner) {
      this.pendingPartner = false;
      this.partnerActs();
    }
    if (this.o.rejectPresses?.includes(this.pressNo) && !this.o.hideFloor) this.floorNext = 'partner';
    return this.snapshot();
  }
  /** a partner that moves the other axis of the same entity toward the target */
  private partnerActs() {
    if (!this.o.partner) return;
    this.advance(0.35);
    if ((this.o.rule?.polarity ?? 'near') === 'far') return;
    const goal = (this.o.rule?.entity ?? 'dot') === 'flag' && this.o.flag ? this.o.flag : this.target;
    const err = goal[this.other] - this.mover[this.other];
    if (Math.abs(err) > 1.5) this.mover[this.other] = clamp(this.mover[this.other] + clamp(err, -8, 8), 10, 90);
    this.floorNext = 'partner';
  }
  press(input: 'A' | 'B', ms: number): { accepted: boolean; reason?: string; snapshot: Snap } {
    if (this.countdown > 0) {
      this.countdown = Math.max(0, this.countdown - (ms / 1000 + 0.27));
      this.presses.push({ input, ms, accepted: false });
      return { accepted: false, reason: 'not_playing', snapshot: this.snapshot() };
    }
    // a press while the partner holds the floor is rejected (the floor frees once the rejected press has let time pass)
    const accepted = !this.o.rejectPresses?.includes(this.pressNo) && !(this.o.rejectEvery && this.pressNo % this.o.rejectEvery === 1) && !(this.o.partner && this.floorNext === 'partner');
    this.pressNo++;
    this.presses.push({ input, ms, accepted });
    if (!accepted) {
      this.advance(0.267);
      this.floorNext = 'free';
      return { accepted, reason: 'floor_held', snapshot: this.snapshot() };
    }
    if (!this.o.inert) this.mover[this.axis] = clamp(this.mover[this.axis] + this.mapping[input] * 0.03 * ms, 10, 90);
    this.advance(ms / 1000 + 0.267);
    this.floorNext = 'you';
    this.pendingPartner = true;
    return { accepted, snapshot: this.snapshot() };
  }
  /** the game re-randomises the mapping and starts a new round */
  newRound(mapping: { A: 1 | -1; B: 1 | -1 }) {
    this.round++;
    this.mapping = mapping;
    this.timeLeft = 180;
    this.ring = 0;
    this.mover = { x: 20, y: 80 };
    this.target = { x: 70, y: 30 };
    this.countdown = 0;
  }
}

/** Drive an Explorer against a MockWorld exactly the way scripts/bot-agent.ts drives it over HTTP. */
export function drive(ex: Explorer, w: MockWorld, steps: number, hook?: (step: number) => void): number {
  let n = 0;
  for (; n < steps && !w.won; n++) {
    hook?.(n);
    if (!ex.skipObserve) ex.observe(w.observe(), 'observe');
    const d: Decision = ex.next();
    if (d.kind === 'wait') {
      ex.afterWait('nothing', w.observe());
      continue;
    }
    const r = w.press(d.input, d.ms);
    ex.afterPress(d, r);
  }
  return n;
}
