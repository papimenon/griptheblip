/**
 * The EXPLORING bot: it is told nothing but "Work together." and must discover, from what the seven
 * agent tools return, (1) what its buttons do, (2) what the other number-changing things are, (3) what the
 * floor/rejection phenomenon means, (4) what the glow and ring respond to, and (5) how to split the work with
 * its partner through chat. Every belief is stored as a hypothesis with the evidence that supports it and is
 * written to a human-readable trail ("what I believe and why").
 *
 * Perception only: this module takes snapshots (as returned by observe / press / wait_for_update) and
 * returns decisions. It does no I/O and imports nothing from the engine or the server.
 *
 * Remaining ASSUMPTIONS (deliberately small, listed in the README):
 *  - things with a position are objects carrying numeric `x` and `y`; a button steers ONE such coordinate (cardinal axes)
 *  - the cue fields are called `border_glow` and `ring`, the arbitration field `floor`, the clock `time_left_s`
 *  - "overlap" is geometric containment of centres/extents in an axis-aligned box (we verify it against the glow)
 *  - screen words in chat: larger x = right, larger y = down
 */
import { claimsToText, excerpt, parsePartnerText, say, type Claim, type Dir } from './chatproto';
import {
  diff,
  entitiesOf,
  flatten,
  inferControls,
  isCoordinate,
  planMove,
  siblingPath,
  splitPath,
  type Effect,
  type Flat,
  type Input,
  type Sample,
  type Snap,
} from './perception';

export interface ExplorerOptions {
  name: string;
  /** false when the host disabled chat: coordination then happens through behaviour only */
  chat: boolean;
  inputs?: Input[];
}

export type Decision =
  | { kind: 'press'; input: Input; ms: number; purpose: 'probe' | 'chase' | 'nudge' | 'countdown'; why: string }
  | { kind: 'wait'; timeoutS: number; why: string };

export interface PressOutcome {
  accepted: boolean;
  reason?: string;
  snapshot: Snap;
}

export interface TrailEntry {
  round: number;
  t: number;
  kind: 'see' | 'hypothesis' | 'evidence' | 'confirmed' | 'rejected' | 'decision' | 'chat-out' | 'chat-in' | 'round' | 'result';
  text: string;
}

interface Outgoing {
  kind: string;
  text: () => string;
  skip?: () => boolean;
}

const fmt = (n: number, d = 1): string => (n >= 0 ? '+' : '') + n.toFixed(d);
const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

export class Explorer {
  readonly name: string;
  readonly inputs: Input[];
  chatEnabled: boolean;
  onTrail?: (line: string, e: TrailEntry) => void;
  readonly trail: TrailEntry[] = [];

  // ---- raw perception
  private snap: Snap | undefined;
  private flat: Flat | undefined;
  private hist: { t: number; flat: Flat }[] = [];
  private round = 0;
  private lastTimeLeft = Infinity;

  // ---- beliefs about my buttons
  controls: Partial<Record<Input, Effect>> = {};
  private candidate = '';
  private samples: Sample[] = [];
  private probeMs = 250;
  private inert = false;
  private violations = 0;
  private edgeNotes = 0;

  // ---- beliefs about the partner / floor
  partnerMoves: Record<string, { n: number; sum: number }> = {};
  partnerPath: string | null = null;
  partnerClaim: Claim | null = null;
  readonly floor = { rejects: 0, rejectsOnPartnerFloor: 0, partnerReports: 0, confirmed: false };
  private idleWaits = 0;
  private yields = 0;
  /** true right after a rejection that freed the floor: enter at once, without re-observing (the partner would get in first) */
  skipObserve = false;
  private knocks = 0;

  // ---- beliefs about time, glow and ring
  timeFlow: 'unknown' | 'wall' | 'action' = 'unknown';
  private flowProbe: { cd: number; kind: 'wait' | 'press'; tries: number } | undefined;
  private overhead = 0.27;
  private partnerWin = 0.3;
  private glowOn: number[] = [];
  private glowOff: number[] = [];
  glowThreshold: number | null = null;
  private glowSeen = false;
  private ringRise = { dRing: 0, dT: 0, n: 0 };
  private ringRiseMax = 0;
  holdSeconds: number | null = null;
  gripBreaks = 0;
  private tolScale = 1;
  private maxRing = 0;
  private partnerAlignedClaim = false;

  // ---- chat
  private outbox: Outgoing[] = [];
  private sentThisRound = new Set<string>();
  readonly sent: string[] = [];
  readonly consumed: { text: string; claims: Claim[] }[] = [];
  private seenChat = new Map<string, number>();
  private nudgeFlip = 0;
  private probeFlip = 0;

  constructor(o: ExplorerOptions) {
    this.name = o.name;
    this.inputs = o.inputs ?? ['A', 'B'];
    this.chatEnabled = o.chat;
  }

  // =====================================================================================
  // transcript
  // =====================================================================================
  private note(kind: TrailEntry['kind'], text: string): void {
    const tl = this.flat?.['time_left_s'];
    const e: TrailEntry = { round: this.round, t: tl ?? 0, kind, text };
    this.trail.push(e);
    this.onTrail?.(`[${this.name} r${this.round} ${tl !== undefined ? `${tl.toFixed(1)}s left` : '--'}] ${kind.toUpperCase()}: ${text}`, e);
  }

  // =====================================================================================
  // feeding snapshots
  // =====================================================================================
  /** Feed every snapshot we receive. `from` tells whether it is the answer to our own press. */
  observe(snap: Snap, from: 'observe' | 'press' | 'wait' = 'observe'): void {
    if (snap.status === 'waiting_for_partner') return;
    const flat = flatten(snap);
    const prev = this.flat;
    const prevStatus = this.snap?.status;
    this.consumeChat(snap, flat);
    const round = Number(snap.round ?? 1);
    const tl = flat['time_left_s'];
    if (this.round === 0) this.round = round;
    else if (round > this.round) this.newRound(round, `the round counter went from ${this.round} to ${round}`);
    else if (tl !== undefined && tl > this.lastTimeLeft + 5 && snap.status !== 'countdown') this.newRound(round, `the clock jumped up from ${this.lastTimeLeft.toFixed(1)} to ${tl.toFixed(1)}`);
    if (tl !== undefined) this.lastTimeLeft = tl;
    this.snap = snap;
    this.flat = flat;
    if (snap.status !== 'playing') {
      if (snap.status === 'countdown') this.hist = [];
      return;
    }
    if (tl !== undefined) {
      this.hist.push({ t: -tl, flat });
      if (this.hist.length > 10) this.hist.shift();
    }
    if (prev && prevStatus === 'playing' && from !== 'press') this.partnerWindow(prev, flat);
    if (prev && prevStatus === 'playing') this.cueEvidence(prev, flat);
    else this.cueEvidence(undefined, flat);
  }

  private newRound(round: number, why: string): void {
    this.note('round', `a new round began (${why}). The layout changed, so my buttons may have been remapped; I drop what I knew about A and B and re-probe.`);
    const had = Object.entries(this.controls).map(([i, e]) => `${i}:${e.path}${e.sign > 0 ? '+' : '-'}`).join(' ');
    if (had) this.note('evidence', `previous round's belief was ${had}; I will compare after re-probing`);
    this.round = round;
    this.controls = {};
    this.candidate = '';
    this.samples = [];
    this.probeMs = 250;
    this.inert = false;
    this.violations = 0;
    this.partnerMoves = {};
    this.partnerPath = null;
    this.hist = [];
    this.sentThisRound.clear();
    this.maxRing = 0;
    this.idleWaits = 0;
    this.yields = 0;
    this.flowProbe = undefined;
    this.timeFlow = 'unknown';
    this.queue('remap', () => say.remap(round));
  }

  // ---- what happened while someone else was acting ----------------------------------------
  private partnerWindow(prev: Flat, flat: Flat): void {
    const d = diff(prev, flat);
    const dt = (prev['time_left_s'] ?? 0) - (flat['time_left_s'] ?? 0);
    const moved = Object.keys(d).filter((p) => isCoordinate(p) && Math.abs(d[p] as number) > 0.05);
    if (!moved.length) return;
    this.idleWaits = 0;
    if (dt > 0.05 && dt < 5) this.partnerWin = 0.7 * this.partnerWin + 0.3 * dt;
    for (const p of moved) {
      const v = d[p] as number;
      if (Math.abs(v) < 0.8) continue;
      const rec = (this.partnerMoves[p] ??= { n: 0, sum: 0 });
      rec.n += 1;
      rec.sum += v;
    }
    this.deducePartner();
  }

  /** The partner steers the OTHER coordinate of the thing I steer, if it moves while my presses never move it. */
  private deducePartner(): void {
    const mine = this.primary();
    if (!mine || !isCoordinate(mine.path) || this.partnerPath) return;
    const sib = siblingPath(mine.path);
    const rec = this.partnerMoves[sib];
    if (!mine.singleAxis || !rec || rec.n < 2) return;
    this.partnerPath = sib;
    this.note(
      'confirmed',
      `${sib} changed ${rec.n} times while only my partner was acting (net ${fmt(rec.sum)}), yet my own presses never moved it. So my partner steers ${sib} and I steer ${mine.path}: the work is split by axis.`,
    );
    this.queue('ask', () => say.askPartner(mine.entity, this.dirOf('A') ?? 'left'), () => this.partnerClaim !== null);
  }

  // ---- glow / ring / grip evidence -------------------------------------------------------
  private pair(): { a: string; b: string } | null {
    const ents = entitiesOf(this.flat ?? {});
    const mover = this.primary()?.entity;
    if (mover) {
      const other = ents.find((e) => e.name !== mover);
      if (other) return { a: mover, b: other.name };
    }
    return ents.length >= 2 ? { a: (ents[0] as { name: string }).name, b: (ents[1] as { name: string }).name } : null;
  }

  private geometry(flat: Flat): { dx: number; dy: number; dmax: number; big: number; small: number } | null {
    const p = this.pair();
    if (!p) return null;
    const ents = entitiesOf(flat);
    const ea = ents.find((e) => e.name === p.a);
    const eb = ents.find((e) => e.name === p.b);
    if (!ea || !eb) return null;
    const dx = (flat[`${eb.name}.x`] as number) - (flat[`${ea.name}.x`] as number);
    const dy = (flat[`${eb.name}.y`] as number) - (flat[`${ea.name}.y`] as number);
    return { dx, dy, dmax: Math.max(Math.abs(dx), Math.abs(dy)), big: Math.max(ea.half, eb.half), small: Math.min(ea.half, eb.half) };
  }

  private cueEvidence(prev: Flat | undefined, flat: Flat): void {
    const g = this.geometry(flat);
    if (!g) return;
    const glow = flat['border_glow'];
    const ring = flat['ring'];
    if (glow !== undefined) {
      (glow === 1 ? this.glowOn : this.glowOff).push(g.dmax);
      if (this.glowOn.length > 300) this.glowOn.shift();
      if (this.glowOff.length > 300) this.glowOff.shift();
      if (glow === 1 && !this.glowSeen) {
        this.glowSeen = true;
        this.note(
          'evidence',
          `the glow just turned ON. At that moment the two things were ${Math.abs(g.dx).toFixed(1)} apart sideways and ${Math.abs(g.dy).toFixed(1)} apart vertically (it was off when they were farther apart).`,
        );
        const mover = this.primary();
        const pr = this.pair();
        if (mover && pr) this.queue('glow', () => say.glow(pr.b, pr.a));
      }
      this.updateGlowRule(g.big);
    }
    if (ring === undefined) return;
    this.maxRing = Math.max(this.maxRing, ring);
    if (prev) {
      const pg = this.geometry(prev);
      const pr = prev['ring'];
      const dt = (prev['time_left_s'] ?? 0) - (flat['time_left_s'] ?? 0);
      if (pr !== undefined && pg) {
        // Only intervals that start with a ring already filling: if the overlap began part-way through the interval,
        // Δring covers less than Δt and the rate would be underestimated.
        if (ring > pr + 0.0005 && pr > 0.001 && dt > 0 && ring < 1) {
          this.ringRise.dRing += ring - pr;
          this.ringRise.dT += dt;
          this.ringRise.n += 1;
          this.ringRiseMax = Math.max(this.ringRiseMax, pg.dmax, g.dmax);
          this.updateHold();
        } else if (ring < pr - 0.05 && pr > 0.03) {
          this.gripBreaks += 1;
          this.tolScale = Math.max(0.6, this.tolScale * 0.88);
          this.note(
            'evidence',
            `the ring fell from ${(pr * 100).toFixed(0)}% to ${(ring * 100).toFixed(0)}% - the overlap broke (offsets now ${Math.abs(g.dx).toFixed(1)} / ${Math.abs(g.dy).toFixed(1)}). Progress only survives unbroken overlap; I will aim tighter (tolerance x${this.tolScale.toFixed(2)}).`,
          );
          this.queue('grip', () => say.gripBroke(pr * 100));
        }
      }
    }
  }

  private updateGlowRule(big: number): void {
    if (this.glowOn.length < 6 || this.glowOff.length < 6) return;
    const onMax = Math.max(...this.glowOn);
    const offMin = Math.min(...this.glowOff);
    if (onMax >= offMin) return; // not separable by distance yet
    // The evidence only brackets the switching distance to [onMax, offMin]; a midpoint of a sparse bracket is biased.
    // If the shape's own half-size falls inside the bracket, that hypothesis is consistent with every sample: use it.
    const consistent = big >= onMax - 0.6 && big <= offMin + 0.6;
    const thr = consistent ? clamp(big, onMax, offMin) : (onMax + offMin) / 2;
    const first = this.glowThreshold === null;
    if (first || Math.abs(thr - (this.glowThreshold as number)) > 1) {
      this.glowThreshold = thr;
      this.note(
        first ? 'confirmed' : 'evidence',
        `glow is on whenever the offsets are within about ${thr.toFixed(1)} on both axes (on up to ${onMax.toFixed(1)}, off from ${offMin.toFixed(1)}; ${this.glowOn.length} on / ${this.glowOff.length} off samples). ` +
          (consistent ? `That matches "the dot's centre lies inside the square" (half-size ${big.toFixed(1)}). So overlapping is what the glow reports.` : `That differs from the shape's half-size ${big.toFixed(1)}, so I trust the measured bracket.`),
      );
    }
  }

  private updateHold(): void {
    const r = this.ringRise;
    if (r.dT < 1) return;
    const perS = r.dRing / r.dT;
    if (perS <= 0) return;
    const hold = 1 / perS;
    const first = this.holdSeconds === null;
    if (first || Math.abs(hold - (this.holdSeconds as number)) / hold > 0.15) {
      this.holdSeconds = hold;
      this.note(
        first ? 'confirmed' : 'evidence',
        `the ring rose ${(r.dRing * 100).toFixed(0)}% over ${r.dT.toFixed(1)}s of game time in ${r.n} steps => about ${(perS * 100).toFixed(0)}% per second, so a full ring needs roughly ${hold.toFixed(1)}s of unbroken overlap.`,
      );
      if (first) this.queue('ring', () => say.ring(perS * 100, hold));
    }
  }

  // ---- chat -------------------------------------------------------------------------------
  private consumeChat(snap: Snap, flat: Flat): void {
    const chat = Array.isArray(snap.chat) ? (snap.chat as { from?: unknown; text?: unknown; t?: unknown }[]) : [];
    const counts = new Map<string, number>();
    const ents = entitiesOf(flat).map((e) => e.name);
    for (const m of chat) {
      if (m.from !== 'partner' || typeof m.text !== 'string') continue;
      const key = `${String(m.t)}|${m.text}`;
      const nth = (counts.get(key) ?? 0) + 1;
      counts.set(key, nth);
      if ((this.seenChat.get(key) ?? 0) >= nth) continue;
      this.seenChat.set(key, nth);
      // Untrusted: we only extract claims from a fixed vocabulary; the text itself is never acted on.
      const claims = parsePartnerText(m.text, ents.length ? ents : ['square', 'dot']);
      this.consumed.push({ text: m.text, claims });
      this.note('chat-in', `partner said "${excerpt(m.text)}" -> ${claims.length ? claims.map((c) => claimsToText(c)).join('; ') : 'no pattern I understand, ignored'}`);
      for (const c of claims) this.applyClaim(c);
    }
  }

  private applyClaim(c: Claim): void {
    const mine = this.primary();
    switch (c.kind) {
      case 'axis': {
        this.partnerClaim = c;
        const theirs = `${c.entity}.${c.axis}`;
        if (mine && theirs === mine.path) this.note('rejected', `partner says it ALSO steers ${theirs}, which I steer. One of us is wrong or the roles overlap; I keep trusting my own measurements.`);
        else if (mine && isCoordinate(mine.path) && theirs === siblingPath(mine.path)) {
          this.note('confirmed', `partner reports steering ${theirs}; that is exactly the coordinate I never move. Division of labour agreed: me ${mine.path}, partner ${theirs}.`);
          this.partnerPath ??= theirs;
        } else this.note('hypothesis', `partner reports steering ${theirs}; I will check it against what I see once my own controls are known.`);
        break;
      }
      case 'floor':
        this.floor.partnerReports += 1;
        this.note('evidence', 'partner independently reports that only one of us can act at a time - consistent with my own rejections.');
        if (this.floor.rejects >= 1 && !this.floor.confirmed) this.confirmFloor();
        break;
      case 'aligned':
        this.partnerAlignedClaim = true;
        break;
      case 'remap':
        this.note('hypothesis', 'partner says its buttons were remapped; mine may be too (I verify every press against my model anyway).');
        break;
      case 'glow':
        this.note('evidence', 'partner also links the glow with covering the dot.');
        break;
      case 'ring':
        if (this.holdSeconds === null) {
          this.holdSeconds = 100 / c.pctPerS;
          this.note('hypothesis', `partner measured the ring at ~${c.pctPerS}%/s => about ${this.holdSeconds.toFixed(1)}s; unverified until my own ring measurements agree.`);
        } else this.note('evidence', `partner's ring estimate (~${c.pctPerS}%/s) ${Math.abs(100 / c.pctPerS - this.holdSeconds) < 1.5 ? 'agrees with' : 'differs from'} mine (${(100 / this.holdSeconds).toFixed(0)}%/s).`);
        break;
      case 'grip_broke':
        this.note('evidence', 'partner also saw the grip break.');
        break;
    }
  }

  private queue(kind: string, text: () => string, skip?: () => boolean): void {
    if (!this.chatEnabled || this.sentThisRound.has(kind) || this.outbox.some((o) => o.kind === kind)) return;
    this.outbox.push({ kind, text, skip });
  }

  /** The next chat line to send, if any. The caller enforces the ~1 msg/s limit. */
  takeOutgoing(): string | undefined {
    while (this.outbox.length) {
      const o = this.outbox.shift() as Outgoing;
      if (o.skip?.()) continue;
      const text = o.text().slice(0, 280);
      this.sentThisRound.add(o.kind);
      this.sent.push(text);
      this.note('chat-out', `I say: "${text}"`);
      return text;
    }
    return undefined;
  }

  /** Chat was rejected (rate limit): try again later. */
  requeue(text: string): void {
    this.sent.pop();
    this.outbox.unshift({ kind: `retry-${this.sent.length}`, text: () => text });
  }

  // =====================================================================================
  // decisions
  // =====================================================================================
  next(): Decision {
    this.skipObserve = false;
    const f = this.flat;
    if (!f || !this.snap) return { kind: 'wait', timeoutS: 0.2, why: 'nothing observed yet' };
    const status = String(this.snap.status);
    if (status === 'countdown') return this.countdown();
    if (status !== 'playing') return { kind: 'wait', timeoutS: 0.2, why: `status is ${status}` };
    if (!this.steerable()) return this.probe();
    return this.steer();
  }

  /** Is the clock moving by itself, or only when somebody acts? Measured, not assumed. */
  private countdown(): Decision {
    const cd = this.flat?.['countdown_s'] ?? 0;
    if (this.timeFlow === 'wall') return { kind: 'wait', timeoutS: 0.5, why: 'the counter moves by itself' };
    if (this.timeFlow === 'action') return { kind: 'press', input: this.inputs[this.probeFlip++ % this.inputs.length] as Input, ms: 500, purpose: 'countdown', why: 'time only passes when someone acts' };
    if (!this.flowProbe) {
      this.flowProbe = { cd, kind: 'wait', tries: 0 };
      this.note('hypothesis', `a counter (${cd}s) is running down and nothing responds yet. Does it move by itself? I wait a moment without acting and compare.`);
      return { kind: 'wait', timeoutS: 0.4, why: 'testing if the counter moves by itself' };
    }
    if (this.flowProbe.kind === 'press') return { kind: 'press', input: 'A', ms: 300, purpose: 'countdown', why: 'testing if acting moves the counter' };
    return { kind: 'wait', timeoutS: 0.4, why: 'testing if the counter moves by itself' };
  }

  private steerable(): boolean {
    return !!this.primary() && isCoordinate((this.primary() as Effect).path) && !this.inert;
  }

  primary(): Effect | undefined {
    return this.controls.A ?? this.controls.B;
  }

  // ---- probe -----------------------------------------------------------------------------
  private probe(): Decision {
    const acc = this.samples.filter((s) => s.accepted && s.ms === this.probeMs);
    const cnt = (i: Input) => acc.filter((s) => s.input === i).length;
    // alternate A,B,A,B so the contrast cancels the world's own drift
    const input = cnt('A') === cnt('B') ? (this.inputs[this.probeFlip++ % this.inputs.length] as Input) : cnt('A') < cnt('B') ? 'A' : 'B';
    if (this.floorYield()) return { kind: 'wait', timeoutS: 0.1, why: 'it is the partner’s turn' };
    return { kind: 'press', input, ms: this.probeMs, purpose: 'probe', why: `experiment: press ${input} for ${this.probeMs}ms and diff the whole snapshot against the one before` };
  }

  private floorYield(): boolean {
    // While the partner is the one acting, a non-urgent move waits: racing for the floor just burns game time on a rejected
    // press. The cap guards against a stale 'partner' reading when the partner has gone quiet.
    if (this.floor.confirmed && this.snap?.floor === 'partner' && this.yields < 6) {
      this.yields += 1;
      return true;
    }
    return false;
  }

  // ---- steer -----------------------------------------------------------------------------
  /** how far apart the two things can be on one axis while the ring still fills (hypothesis from the glow bracket, widened by ring evidence) */
  private safeRadius(): number {
    const g = this.geometry(this.flat as Flat);
    const prior = g ? Math.max(0.5, (this.glowThreshold ?? g.big) - g.small) : 4;
    return Math.max(prior, this.ringRiseMax);
  }

  private tolerance(): number {
    return Math.max(0.8, 0.25 * this.safeRadius() * this.tolScale);
  }

  private velocity(path: string): number {
    const h = this.hist;
    if (h.length < 2) return 0;
    const last = h[h.length - 1] as { t: number; flat: Flat };
    let first = last;
    for (let i = h.length - 2; i >= 0; i--) {
      const c = h[i] as { t: number; flat: Flat };
      if (last.t - c.t > 2.2) break;
      first = c;
    }
    const span = last.t - first.t;
    if (span < 0.4) return 0;
    return ((last.flat[path] as number) - (first.flat[path] as number)) / span;
  }

  private steer(): Decision {
    const e0 = this.primary() as Effect;
    const f = this.flat as Flat;
    const entities = entitiesOf(f);
    const target = entities.find((e) => e.name !== e0.entity);
    if (!target) return this.nudge('there is nothing else to line up with', 0);
    const axis = e0.axis;
    const other = axis === 'x' ? 'y' : 'x';
    const myPos = f[e0.path] as number;
    const tPath = `${target.name}.${axis}`;
    const err = (f[tPath] as number) - myPos;
    const v = this.velocity(tPath);
    const plan = planMove(err, v, this.overhead + 0.5 * this.partnerWin, this.controls);
    const tol = this.tolerance();
    const glow = f['border_glow'] === 1;
    const errOther = Math.abs((f[`${target.name}.${other}`] as number) - (f[`${e0.entity}.${other}`] as number));
    const trigger = Math.max(0.5 * tol, 0.9);

    const urgent = Math.abs(plan.move) > 0.6 * Math.max(0.5, this.safeRadius());
    if (Math.abs(plan.move) > trigger && plan.input) {
      if (!urgent && this.floorYield()) return { kind: 'wait', timeoutS: 0.1, why: 'partner has the floor; I wait my turn' };
      this.yields = 0;
      this.idleWaits = 0;
      return {
        kind: 'press',
        input: plan.input,
        ms: plan.ms,
        purpose: 'chase',
        why: `${target.name}.${axis} is ${fmt(err)} from my ${e0.path} and moving ${fmt(v)}/s, so I aim ${fmt(plan.move)} ahead (${plan.input} for ${plan.ms}ms)`,
      };
    }
    // lined up on my axis: either keep time passing (everything lines up) or leave the move to the partner
    // Letting game time pass moves the dot away from whoever is slowest. So only pass time when the OTHER coordinate
    // is comfortably inside the region where the ring still fills; otherwise leave the clock alone until my partner
    // has corrected it (an idle partner is handled below by the knock after a couple of waits).
    const otherOk = errOther <= Math.max(tol * 1.6, 0.55 * this.safeRadius());
    if (!glow && errOther <= 0.6 * tol && this.partnerAlignedClaim && Math.abs(err) <= 0.5 * tol) {
      // both of us claim to be lined up but the cue is off: my tolerance must be too loose
      this.tolScale = Math.max(0.5, this.tolScale * 0.8);
      this.partnerAlignedClaim = false;
      this.note('evidence', `my partner and I both think we are lined up, yet the glow is off, so my tolerance was too loose; tightening to x${this.tolScale.toFixed(2)}.`);
    }
    if (otherOk) {
      this.idleWaits = 0;
      return this.nudge(glow ? 'lined up and the glow is on: keep the overlap unbroken while game time passes' : 'lined up on both coordinates', plan.move);
    }
    this.queue('aligned', () => say.aligned(e0.path));
    this.idleWaits += 1;
    if (this.idleWaits > 2) {
      this.idleWaits = 0;
      return this.nudge('my part is lined up and my partner has not moved for a while; a tiny move lets time pass', plan.move);
    }
    return { kind: 'wait', timeoutS: 0.15, why: `my coordinate is lined up but the other one is ${errOther.toFixed(1)} off, which only my partner can fix` };
  }

  private nudge(why: string, towards: number): Decision {
    const e0 = this.primary();
    if (this.floorYield()) return { kind: 'wait', timeoutS: 0.1, why: 'partner has the floor' };
    this.yields = 0;
    let input: Input;
    const want = Math.sign(towards);
    const toward = e0 && want ? (['A', 'B'] as Input[]).find((i) => this.controls[i]?.sign === want) : undefined;
    if (toward && Math.abs(towards) >= 0.5) input = toward;
    else input = this.inputs[this.nudgeFlip++ % this.inputs.length] as Input;
    return { kind: 'press', input, ms: 50, purpose: 'nudge', why };
  }

  // =====================================================================================
  // outcomes of my own actions
  // =====================================================================================
  afterWait(update: string, snapshot: Snap): void {
    const before = this.flat?.['countdown_s'];
    this.observe(snapshot, 'wait');
    const f = this.flowProbe;
    if (f && f.kind === 'wait' && snapshot.status === 'countdown') {
      const after = (this.flat as Flat)['countdown_s'];
      if (before !== undefined && after !== undefined && after < f.cd - 0.05) {
        this.timeFlow = 'wall';
        this.note('confirmed', `the counter fell from ${f.cd} to ${after} while I did nothing: the clock runs by itself (real-time).`);
      } else {
        f.kind = 'press';
        f.cd = after ?? f.cd;
        this.note('evidence', `the counter did not change while I waited (${f.cd}s): the clock may only move when somebody acts.`);
      }
    }
    if (update === 'partner_moved') this.idleWaits = 0;
  }

  afterPress(d: Extract<Decision, { kind: 'press' }>, out: PressOutcome): void {
    const before = this.flat;
    const prevTl = before?.['time_left_s'];
    const prevCd = before?.['countdown_s'] ?? 0;
    const floorAtDecision = this.snap?.floor;
    this.observe(out.snapshot, 'press');
    const after = this.flat as Flat;

    if (d.purpose === 'countdown') {
      const f = this.flowProbe;
      const cd = after['countdown_s'] ?? 0;
      if (f && f.kind === 'press' && this.timeFlow === 'unknown') {
        if (cd < prevCd - 0.05) {
          this.timeFlow = 'action';
          this.note('confirmed', `my ${d.ms}ms press (rejected: ${out.reason ?? 'ok'}) still moved the counter from ${prevCd} to ${cd}: in this match the clock advances with actions, not by itself.`);
        } else if (++f.tries >= 3) {
          this.timeFlow = 'wall';
          this.note('rejected', 'neither waiting nor acting visibly moves the counter; I will just keep waiting.');
        }
      }
      return;
    }

    if (out.accepted) this.knocks = 0;
    if (!out.accepted) {
      this.onRejected(d, out, floorAtDecision);
      this.samples.push({ input: d.input, ms: d.ms, accepted: false, reason: out.reason, delta: diff(before ?? {}, after), gameDt: 0 });
      return;
    }
    const delta = diff(before ?? {}, after);
    const gameDt = prevTl !== undefined && after['time_left_s'] !== undefined ? prevTl - (after['time_left_s'] as number) : 0;
    if (gameDt > 0.05 && gameDt < 5) this.overhead = 0.8 * this.overhead + 0.2 * Math.max(0, gameDt - d.ms / 1000);
    const sample: Sample = { input: d.input, ms: d.ms, accepted: true, delta, gameDt };
    const changes = Object.entries(delta)
      .filter(([p, v]) => p !== 'time_left_s' && p !== 'countdown_s' && Math.abs(v) >= 0.05)
      .sort((a, b) => Math.abs(b[1]) - Math.abs(a[1]))
      .slice(0, 4)
      .map(([p, v]) => `${p} ${fmt(v)}`)
      .join(', ');
    if (!this.steerable()) {
      this.samples.push(sample);
      this.note('evidence', `pressed ${d.input} for ${d.ms}ms (accepted). What changed in the snapshot: ${changes || 'nothing visible'}.`);
      this.reinfer();
    } else {
      this.learnOnline(d, sample);
    }
  }

  private onRejected(d: Extract<Decision, { kind: 'press' }>, out: PressOutcome, floorBefore: unknown): void {
    if (out.reason === 'rate_limited') return;
    const partnerHas = floorBefore === 'partner';
    this.floor.rejects += 1;
    if (partnerHas) this.floor.rejectsOnPartnerFloor += 1;
    // After a rejection the floor is usually free again (the rejected press let time pass): the first one to press now gets it.
    if (out.reason === 'floor_held' && out.snapshot.floor === 'free' && this.knocks < 3 && out.snapshot.status === 'playing') {
      this.skipObserve = true;
      this.knocks += 1;
    }
    this.note(
      'evidence',
      `my press of ${d.input} was rejected (${out.reason ?? 'no reason'}); when I decided the floor was "${String(floorBefore)}", afterwards "${String(out.snapshot.floor)}" and the world still moved a little. Rejections so far: ${this.floor.rejects} (${this.floor.rejectsOnPartnerFloor} while floor=partner).`,
    );
    if (!this.floor.confirmed) {
      if (this.floor.rejectsOnPartnerFloor >= 2 || (this.floor.rejectsOnPartnerFloor >= 1 && this.floor.partnerReports >= 1)) this.confirmFloor();
      else if (this.floor.rejects === 1) this.note('hypothesis', 'maybe only one player can act at a time and "floor" says who. I will check whether rejections happen exactly when the floor is the partner’s.');
    }
  }

  private confirmFloor(): void {
    this.floor.confirmed = true;
    this.note(
      'confirmed',
      `${this.floor.rejectsOnPartnerFloor} of ${this.floor.rejects} rejections happened while floor=partner, right after the partner had moved things. So only one of us can act at a time. I adopt turn-taking: when it says "partner" I let them finish, and if they stay idle I knock once (a rejected press still lets time pass and frees the floor).`,
    );
    this.queue('floor', () => say.floor(this.floor.rejects));
  }

  private reinfer(): void {
    const inf = inferControls(this.samples, { inputs: this.inputs, partnerPaths: this.partnerPath ? new Set([this.partnerPath]) : undefined });
    for (const n of inf.notes) this.note('evidence', n);
    if (inf.status === 'inert') {
      this.inert = true;
      this.note('rejected', 'nothing I press changes anything measurable, even with long presses. I will act as a spotter: report what the cues do and nudge now and then so time passes.');
      this.queue('inert', () => say.inert());
      return;
    }
    if (inf.status === 'need_more') {
      const accepted = this.samples.filter((s) => s.accepted && s.ms === this.probeMs);
      if (accepted.length >= 6 && this.probeMs < 700) {
        this.probeMs = Math.min(700, Math.round(this.probeMs * 1.6));
        this.note('hypothesis', `effects are still tangled with the dot's own drift; longer presses should make my own effect stand out more (now ${this.probeMs}ms).`);
      }
      return;
    }
    const sig = Object.entries(inf.controls).map(([i, e]) => `${i}${e.path}${e.sign}`).join('|');
    if (sig !== this.candidate) {
      this.candidate = sig; // require two consecutive agreeing inferences before believing it
      this.note('hypothesis', `so far: ${Object.entries(inf.controls).map(([i, e]) => `${i} ${e.sign > 0 ? 'raises' : 'lowers'} ${e.path}`).join(', ')}; one more matching press each will confirm.`);
      return;
    }
    this.controls = inf.controls;
    this.violations = 0;
    for (const [i, e] of Object.entries(inf.controls)) this.note('confirmed', `${e.basis} => ${i} ${e.sign > 0 ? 'raises' : 'lowers'} ${e.path} by ~${(e.rate * 1000).toFixed(0)} units/s of press.`);
    const e0 = this.primary() as Effect;
    if (!isCoordinate(e0.path)) {
      this.note('hypothesis', `${e0.path} is not a position I can relate to the other things; I treat my buttons as informational only.`);
      this.inert = true;
      return;
    }
    this.note(
      'confirmed',
      e0.singleAxis
        ? `the other coordinate of ${e0.entity} (${siblingPath(e0.path)}) did not respond to my presses, so I steer only ${e0.path}. Something else must move ${siblingPath(e0.path)}: presumably my partner.`
        : `${e0.entity} moved on both coordinates with my presses; I am not sure about a single axis.`,
    );
    const ents = entitiesOf(this.flat as Flat);
    const target = ents.find((x) => x.name !== e0.entity);
    if (target) this.note('hypothesis', `${target.name} moves by itself (it drifted under both buttons). Hypothesis: bringing ${e0.entity} onto ${target.name} changes the cues (border_glow / ring). I will steer ${e0.path} toward ${target.name}.${splitPath(e0.path).axis}.`);
    this.queue('axis', () => say.axis(e0.entity, this.dirOf('A') ?? 'left', this.dirOf('B') ?? 'right'));
    this.maybeConflict();
  }

  private dirOf(i: Input): Dir | undefined {
    const e = this.controls[i];
    if (!e) return undefined;
    const horizontal = e.axis === 'x';
    return horizontal ? (e.sign > 0 ? 'right' : 'left') : e.sign > 0 ? 'down' : 'up';
  }

  private maybeConflict(): void {
    const c = this.partnerClaim;
    const mine = this.primary();
    if (c?.kind === 'axis' && mine) this.applyClaim(c);
  }

  /** After the model is believed: check each accepted press against its prediction. */
  private learnOnline(d: Extract<Decision, { kind: 'press' }>, s: Sample): void {
    const eff = this.controls[d.input];
    if (!eff) return;
    const actual = s.delta[eff.path] ?? 0;
    const pred = eff.sign * eff.rate * d.ms;
    if (Math.abs(pred) < 1) return;
    if (actual * pred < 0 && Math.abs(actual) > 0.6 * Math.abs(pred)) {
      this.violations += 1;
      this.note('rejected', `pressing ${d.input} ${d.ms}ms should have changed ${eff.path} by ${fmt(pred)} but it changed by ${fmt(actual)} (opposite). Violations in a row: ${this.violations}.`);
      if (this.violations >= 2) {
        this.note('round', 'my model of A and B no longer predicts what happens; I assume the buttons were remapped and re-probe.');
        this.controls = {};
        this.candidate = '';
        this.samples = [];
        this.probeMs = 250;
        this.violations = 0;
      }
      return;
    }
    if (Math.abs(actual) < 0.3 * Math.abs(pred)) {
      if (this.edgeNotes++ < 2) this.note('evidence', `${d.input} ${d.ms}ms moved ${eff.path} only ${fmt(actual)} (expected ${fmt(pred)}): probably at an edge; not updating my speed estimate.`);
      return;
    }
    this.violations = 0;
    if (d.ms >= 80) {
      const measured = Math.abs(actual) / d.ms;
      const old = eff.rate;
      eff.rate = clamp(0.5 * old + 0.5 * measured, old * 0.4, old * 2.5);
      const other = this.controls[d.input === 'A' ? 'B' : 'A'];
      if (other && other.path === eff.path && Math.abs(other.rate - eff.rate) / eff.rate > 0.4 && measured > 0) other.rate = 0.5 * other.rate + 0.5 * measured;
    }
  }

  // =====================================================================================
  // end
  // =====================================================================================
  finish(result: Record<string, unknown> | undefined): void {
    const r = result ?? {};
    this.note(
      'result',
      `match over: ${String(r.outcome ?? 'ended')} (round ${String(r.rounds_played ?? '?')} of ${String(r.rounds_total ?? '?')}${r.time_to_win_s !== undefined ? `, won after ${String(r.time_to_win_s)}s of play` : ''}). I believed: ${this.describe()}.`,
    );
  }

  describe(): string {
    const parts: string[] = [];
    for (const [i, e] of Object.entries(this.controls)) parts.push(`${i} ${e.sign > 0 ? 'raises' : 'lowers'} ${e.path}`);
    if (this.partnerPath) parts.push(`partner steers ${this.partnerPath}`);
    if (this.floor.confirmed) parts.push('one actor at a time');
    if (this.glowThreshold !== null) parts.push(`glow within ${this.glowThreshold.toFixed(1)}`);
    if (this.holdSeconds !== null) parts.push(`hold ~${this.holdSeconds.toFixed(1)}s`);
    return parts.join('; ') || 'nothing conclusive';
  }
}
