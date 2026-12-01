import type { GameConfig } from '../shared/config';
import { INPUT_EVENT_KINDS, type EngineEvent, type Pace } from '../shared/types';
import { Engine } from './engine';

export interface ReplayMeta {
  seed: number;
  pace: Pace;
  config: GameConfig;
}

type InputEvent = Extract<EngineEvent, { k: (typeof INPUT_EVENT_KINDS)[number] }>;

export function isInputEvent(e: EngineEvent): e is InputEvent {
  return (INPUT_EVENT_KINDS as readonly string[]).includes(e.k);
}

/**
 * Deterministic replay: rebuilds the engine from seed + config and re-applies the logged
 * input events at their recorded ticks. Works identically on server and in the browser.
 */
export class Replayer {
  readonly engine: Engine;
  readonly events: EngineEvent[] = [];
  private readonly inputs: InputEvent[];
  private idx = 0;

  /** Last tick that was recorded; the replay never advances beyond it. */
  readonly endTick: number;

  /** `endTick` defaults to the last tick seen in the log, so an abandoned match stops where it did. */
  constructor(meta: ReplayMeta, logged: EngineEvent[], endTick?: number) {
    this.engine = new Engine(meta.config, meta.seed, meta.pace, (e) => this.events.push(e));
    this.inputs = logged.filter(isInputEvent);
    this.endTick = endTick ?? logged.reduce((m, e) => Math.max(m, e.tick), 0);
  }

  get finished(): boolean {
    if (this.engine.phase === 'won' || this.engine.phase === 'lost') return true;
    if (this.engine.pace === 'turn') return this.idx >= this.inputs.length;
    if (this.engine.tickCount < this.endTick) return false;
    const next = this.inputs[this.idx];
    return !next || next.tick > this.endTick;
  }

  /** Advance one tick (real-time) or one action (turn-paced). */
  step(): void {
    if (this.finished) return;
    const eng = this.engine;
    if (eng.pace === 'turn') {
      const ev = this.inputs[this.idx++];
      if (ev && ev.k === 'action') eng.simulateAction(ev.seat, ev.input, ev.durationMs);
      return;
    }
    this.applyDue();
    if (eng.tickCount < this.endTick) eng.tick();
  }

  private applyDue(): void {
    const eng = this.engine;
    for (;;) {
      const ev = this.inputs[this.idx];
      if (!ev || ev.tick > eng.tickCount) break;
      this.idx++;
      if (ev.k === 'down') eng.down(ev.seat, ev.input);
      else if (ev.k === 'up') eng.up(ev.seat, ev.input);
      else if (ev.k === 'press') eng.pressFor(ev.seat, ev.input, ev.durationMs);
    }
  }

  runToEnd(maxSteps = 5_000_000): Engine {
    let n = 0;
    while (!this.finished && n++ < maxSteps) this.step();
    return this.engine;
  }
}
