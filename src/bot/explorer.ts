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
import { learnRelation, predicts, distance, type CueSample, type Relation } from './objective';
import {
  diff,
  entitiesOf,
  flatten,
  inferControls,
  isCoordinate,
  planMove,
  siblingPath,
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
  | { kind: 'press'; input: Input; ms: number; purpose: 'probe' | 'chase' | 'nudge' | 'countdown' | 'explore'; why: string }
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
  private cueLog: CueSample[] = [];
  /** the adopted hypothesis about what the glow tracks; null until cue evidence supports one */
  relation: Relation | null = null;
  private relationHits = 0;
  private relationMisses = 0;
  private relationConfirmed = false;
  private glowSeenOn = 0;
  private exploreActions = 0;
  private sweepDir: 1 | -1 = 1;
  private ringRise = { dRing: 0, dT: 0, n: 0 };
  private ringRiseMax = 0;
  private ringFalls = { glowOff: 0, glowOn: 0 };
  private lastInferNote = '';
  holdSeconds: number | null = null;
  claimedHold: number | null = null;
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
    const had = Object.entries(this.controls).map(([i, e]) => `${i}:${e.path}${e.sign > 0 ? '+' : e.sign < 0 ? '-' : '0'}`).join(' ');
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
    this.lastInferNote = '';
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
  private describeConfig(flat: Flat): string {
    const mover = this.primary()?.entity;
    const names = entitiesOf(flat).map((e) => e.name);
    if (!mover || names.length < 2) return names.length ? names.join(', ') : 'no positioned things';
    return names.filter((n) => n !== mover).map((n) => `${n} is ${distance(flat, mover, n, 'chebyshev')?.toFixed(1)} away from ${mover}`).join(', ');
  }

  private cueEvidence(prev: Flat | undefined, flat: Flat): void {
    const glow = flat['border_glow'];
    const ring = flat['ring'];
    if (glow !== undefined) {
      this.cueLog.push({ flat, glow, ring });
      if (this.cueLog.length > 600) this.cueLog.shift();
      if (glow === 1) {
        this.glowSeenOn += 1;
        if (this.glowSeenOn === 1) this.note('evidence', `the glow just turned ON for the first time. Configuration then: ${this.describeConfig(flat)}. I will record where things are whenever it is on and off.`);
      }
      this.learnObjective(flat, glow);
    }
    if (ring === undefined) return;
    this.maxRing = Math.max(this.maxRing, ring);
    if (!prev) return;
    const pr = prev['ring'];
    const dt = (prev['time_left_s'] ?? 0) - (flat['time_left_s'] ?? 0);
    if (pr === undefined) return;
    // Only intervals that start with a ring already filling: if it began part-way through the interval, Δring covers
    // less than Δt and the rate would be underestimated.
    if (ring > pr + 0.0005 && pr > 0.001 && dt > 0 && ring < 1) {
      this.ringRise.dRing += ring - pr;
      this.ringRise.dT += dt;
      this.ringRise.n += 1;
      const rel = this.relation;
      if (rel) this.ringRiseMax = Math.max(this.ringRiseMax, distance(prev, rel.mover, rel.other, rel.feature) ?? 0, distance(flat, rel.mover, rel.other, rel.feature) ?? 0);
      this.updateHold();
    } else if (ring < pr - 0.05 && pr > 0.03) {
      // A falling ring is only called "the glow condition ended" once falls have been seen to coincide with the glow going off.
      if (glow === 0) this.ringFalls.glowOff += 1;
      else this.ringFalls.glowOn += 1;
      const fl = this.ringFalls;
      // Attribution needs CURRENT support: this fall coincides with the glow being off, and falls with the glow off
      // outnumber the ones that happened with it still on. A fall with the glow on contradicts the hypothesis.
      const attributed = glow === 0 && fl.glowOff >= 2 && fl.glowOff > fl.glowOn;
      const contradicted = glow !== 0 && fl.glowOff >= 2;
      this.note(
        contradicted ? 'rejected' : 'evidence',
        `the ring fell from ${(pr * 100).toFixed(0)}% to ${(ring * 100).toFixed(0)}% and the glow is now ${glow === 1 ? 'on' : 'off'}. Falls with the glow off: ${fl.glowOff}, with it still on: ${fl.glowOn}. ` +
          (attributed
            ? 'The ring empties when the glow goes off (this fall too); I treat a fall as "the glow condition broke" and aim tighter.'
            : contradicted
              ? 'This fall happened while the glow was still ON, which contradicts "the ring empties when the glow goes off". I lower my confidence in that link, do not blame the glow condition for this one, and will only trust it again when falls with the glow off outnumber these.'
              : 'I have not yet seen enough to say the ring is tied to the glow; no conclusion.'),
      );
      if (attributed) {
        this.gripBreaks += 1;
        this.tolScale = Math.max(0.6, this.tolScale * 0.88);
        this.queue('grip', () => say.gripBroke(pr * 100));
      }
    }
  }

  /** Adopt a hypothesis about what the glow tracks only when the logged samples separate (to within a small slack); re-test it on new samples. */
  private learnObjective(flat: Flat, glow: number): void {
    const rel = this.relation;
    if (rel) {
      const ok = predicts(rel, flat, glow);
      // every sample also tightens the measured bracket around the switching distance
      const d = distance(flat, rel.mover, rel.other, rel.feature);
      if (d !== null && ok !== false) {
        if (rel.polarity === 'near') {
          if (glow === 1) rel.onBound = Math.max(rel.onBound, d);
          else rel.offBound = Math.min(rel.offBound, d);
        } else if (glow === 1) rel.onBound = Math.min(rel.onBound, d);
        else rel.offBound = Math.max(rel.offBound, d);
      }
      if (ok === true) this.relationHits += 1;
      if (ok === false) this.relationMisses += 1;
      if (this.relationMisses >= 2) {
        this.note('rejected', `the glow contradicted my hypothesis ("${this.relText(rel)}") in ${this.relationMisses} new samples; I drop it and go back to exploring.`);
        this.relation = null;
        this.relationHits = 0;
        this.relationMisses = 0;
        this.relationConfirmed = false;
        this.ringRiseMax = 0;
      } else if (!this.relationConfirmed && this.relationHits >= 12 && this.relationMisses === 0) {
        this.relationConfirmed = true;
        this.note('confirmed', `the hypothesis "${this.relText(rel)}" correctly predicted the glow in ${this.relationHits} new samples.`);
      }
      return;
    }
    const mover = this.primary()?.entity;
    if (!mover || this.cueLog.length % 4 !== 0) return;
    const found = learnRelation(this.cueLog, mover);
    if (!found) return;
    this.relation = found;
    this.relationHits = 0;
    this.relationMisses = 0;
    this.note(
      'hypothesis',
      `from ${found.nOn} samples with the glow on and ${found.nOff} with it off, one relationship predicts it exactly on those samples (to within 0.25 units): "${this.relText(found)}". ` +
        (found.polarity === 'near' ? 'I will try to bring them together and hold it' : 'I will try to stay apart') +
        ' and check whether the ring then fills; if later samples disagree I drop it.',
    );
    this.queue('glow', () => say.glow(found.mover, found.other, found.polarity, found.onBound));
  }

  private relText(r: Relation): string {
    const feat = r.feature === 'chebyshev' ? 'on both axes' : 'in distance';
    return r.polarity === 'near'
      ? `glow is on when ${r.mover} is within ${r.onBound.toFixed(1)} of ${r.other} ${feat} (off from ${r.offBound.toFixed(1)})`
      : `glow is on when ${r.mover} is at least ${r.onBound.toFixed(1)} from ${r.other} ${feat} (off up to ${r.offBound.toFixed(1)})`;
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
        `the ring rose ${(r.dRing * 100).toFixed(0)}% over ${r.dT.toFixed(1)}s of game time in ${r.n} steps => about ${(perS * 100).toFixed(0)}% per second, so a full ring needs roughly ${hold.toFixed(1)}s with the glow kept on.`,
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

  /** Partner text can only raise a hypothesis or prompt a test. It never confirms a rule and never replaces my own evidence. */
  private applyClaim(c: Claim): void {
    const mine = this.primary();
    switch (c.kind) {
      case 'axis': {
        this.partnerClaim = c;
        const theirs = `${c.entity}.${c.axis}`;
        if (mine && theirs === mine.path) this.note('hypothesis', `partner CLAIMS it also steers ${theirs}, which I steer; I trust my own measurements and treat that as unverified.`);
        else if (this.partnerPath === theirs) this.note('evidence', `partner's claim (${theirs}) agrees with what I measured myself.`);
        else this.note('hypothesis', `partner CLAIMS to steer ${theirs}; unverified until I see ${theirs} move while only they act.`);
        break;
      }
      case 'floor':
        this.floor.partnerReports += 1;
        this.note('hypothesis', `partner CLAIMS only one of us can act at a time. That makes the idea worth testing; I still need my own rejections that coincide with floor=partner (have ${this.floor.rejectsOnPartnerFloor}).`);
        break;
      case 'aligned':
        this.partnerAlignedClaim = true;
        break;
      case 'remap':
        this.note('hypothesis', 'partner says its buttons were remapped; mine may be too (I verify every press against my model anyway).');
        break;
      case 'glow':
        this.note('hypothesis', 'partner claims to have tied the glow to a configuration; I only adopt one my own samples support.');
        break;
      case 'ring':
        this.claimedHold = 100 / c.pctPerS;
        this.note('hypothesis', `partner CLAIMS the ring fills ~${c.pctPerS}%/s; ${this.holdSeconds === null ? 'unverified until my own ring measurements agree' : `my own estimate is ${(100 / this.holdSeconds).toFixed(0)}%/s`}.`);
        break;
      case 'grip_broke':
        this.note('hypothesis', 'partner reports a ring drop; I only act on ring drops I see myself.');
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

  /** the input effect with the largest measured rate (an inert input never is) */
  primary(): Effect | undefined {
    return Object.values(this.controls).filter((e) => e.sign !== 0).sort((a, b) => b.rate - a.rate)[0];
  }

  /** the inputs that move the primary path */
  private steering(): Partial<Record<Input, Effect>> {
    const p = this.primary();
    const out: Partial<Record<Input, Effect>> = {};
    for (const [i, e] of Object.entries(this.controls)) if (p && e.path === p.path) out[i as Input] = e;
    return out;
  }

  // ---- probe -----------------------------------------------------------------------------
  private probe(): Decision {
    const acc = this.samples.filter((s) => s.accepted && s.ms === this.probeMs);
    const cnt = (i: Input) => acc.filter((s) => s.input === i).length;
    // alternate A,B,A,B so the contrast cancels the world's own drift
    const input = cnt('A') === cnt('B') ? (this.inputs[this.probeFlip++ % this.inputs.length] as Input) : cnt('A') < cnt('B') ? 'A' : 'B';
    const nulls = this.samples.filter((x) => !x.accepted && x.reason === 'floor_held').length;
    if (nulls < 2 && this.snap?.floor === 'partner') {
      return { kind: 'press', input, ms: this.probeMs, purpose: 'probe', why: `the floor shows "partner": a press now should be ignored, which shows me what the world does by itself (have ${nulls} of 2 such intervals)` };
    }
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
  /** How far apart things may be on one axis and still be fine: measured (largest separation seen while the ring filled; before any ring evidence, a fraction of the glow's measured boundary). */
  private safeRadius(): number {
    const r = this.relation;
    if (!r) return 3;
    if (r.polarity === 'far') return Math.max(1.5, 0.3 * r.onBound);
    // a straight-line bound covers diagonals, so per axis it is smaller by about sqrt(2)
    return Math.max(this.ringRiseMax, 0.85 * r.onBound * (r.feature === 'euclid' ? 0.7 : 1), 1);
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

  /** No objective yet: sweep my coordinate across its range while recording how the cues co-vary with where things are. */
  private explore(): Decision {
    const e0 = this.primary() as Effect;
    const f = this.flat as Flat;
    this.exploreActions += 1;
    if (this.exploreActions % 40 === 1) {
      this.note(
        'evidence',
        `no objective found yet (${this.cueLog.length} cue samples, glow on in ${this.glowSeenOn}, ring max ${(this.maxRing * 100).toFixed(0)}%). I only know how to move ${e0.path}; I keep sweeping it and recording the cues. I am not claiming any goal.`,
      );
      this.queue('explore', () => 'I know what my buttons do but not yet what to aim for; sweeping my axis and watching glow and ring. Tell me if you see either change.');
    }
    if (f['border_glow'] === 1 && this.relation === null) return this.nudge('something lit up: I stay here and let time pass to see what the glow and ring do', 0);
    const steer = this.steering();
    let input = (['A', 'B'] as Input[]).find((i) => steer[i]?.sign === this.sweepDir);
    if (!input) input = (['A', 'B'] as Input[]).find((i) => steer[i]?.sign === 0);
    if (!input) input = (['A', 'B'] as Input[]).find((i) => steer[i] && steer[i]?.sign !== 0);
    if (this.floorYield()) return { kind: 'wait', timeoutS: 0.1, why: 'partner has the floor' };
    this.yields = 0;
    return { kind: 'press', input: input ?? 'A', ms: 300, purpose: 'explore', why: `exploring: sweeping ${e0.path} ${this.sweepDir > 0 ? 'upward' : 'downward'} to see how the cues change` };
  }

  private steer(): Decision {
    const e0 = this.primary() as Effect;
    const f = this.flat as Flat;
    const rel = this.relation;
    if (!rel || rel.mover !== e0.entity) return this.explore();
    const axis = e0.axis;
    const other = axis === 'x' ? 'y' : 'x';
    const myPos = f[e0.path] as number;
    const tPath = `${rel.other}.${axis}`;
    const tPos = f[tPath];
    if (tPos === undefined) return this.explore();
    let aim = tPos;
    if (rel.polarity === 'far') {
      const room = f[`arena.${axis === 'x' ? 'width' : 'height'}`] ?? 100;
      const d = Math.max(rel.onBound * 1.2, rel.offBound + 1.5);
      aim = room - tPos >= tPos ? Math.min(room - 0.5, tPos + d) : Math.max(0.5, tPos - d);
    }
    const err = aim - myPos;
    const v = this.velocity(tPath);
    const steer = this.steering();
    const plan = planMove(err, rel.polarity === 'far' ? 0 : v, this.overhead + 0.5 * this.partnerWin, steer);
    const tol = this.tolerance();
    const glow = f['border_glow'] === 1;
    const errOther = Math.abs((f[`${rel.other}.${other}`] as number) - (f[`${e0.entity}.${other}`] as number));
    const trigger = Math.max(0.5 * tol, 0.9);

    const urgent = Math.abs(plan.move) > 0.6 * Math.max(0.5, this.safeRadius());
    if (Math.abs(plan.move) > trigger && !plan.input) {
      const retest = (['A', 'B'] as Input[]).find((i) => steer[i]?.sign === 0);
      if (retest) return { kind: 'press', input: retest, ms: 200, purpose: 'chase', why: `I need to move ${fmt(plan.move)} but only an input that looked inert covers that direction; re-testing ${retest}` };
    }
    if (Math.abs(plan.move) > trigger && plan.input) {
      if (!urgent && this.floorYield()) return { kind: 'wait', timeoutS: 0.1, why: 'partner has the floor; I wait my turn' };
      this.yields = 0;
      this.idleWaits = 0;
      return {
        kind: 'press',
        input: plan.input,
        ms: plan.ms,
        purpose: 'chase',
        why: `${rel.other}.${axis} is ${fmt(tPos - myPos)} from my ${e0.path} and moving ${fmt(v)}/s, so I aim ${fmt(plan.move)} ahead (${plan.input} for ${plan.ms}ms)`,
      };
    }
    // lined up on my axis. Letting game time pass moves the target away from whoever is slowest, so only pass time when
    // the OTHER coordinate is comfortably inside the measured safe region (or, for "far", the glow is on).
    const otherOk = rel.polarity === 'far' ? glow : errOther <= Math.max(tol * 1.6, 0.55 * this.safeRadius());
    if (!glow && errOther <= 0.6 * tol && this.partnerAlignedClaim && Math.abs(err) <= 0.5 * tol) {
      this.tolScale = Math.max(0.5, this.tolScale * 0.8);
      this.partnerAlignedClaim = false;
      this.note('evidence', `my partner says it is lined up and so am I, yet the glow is off, so my tolerance was too loose; tightening to x${this.tolScale.toFixed(2)}.`);
    }
    if (otherOk) {
      this.idleWaits = 0;
      return this.nudge(glow ? 'lined up and the glow is on: keep it on while game time passes' : 'lined up on both coordinates', plan.move);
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
    const st = this.steering();
    const toward = e0 && want ? (['A', 'B'] as Input[]).find((i) => st[i]?.sign === want) : undefined;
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
      const nullDt = prevTl !== undefined && after['time_left_s'] !== undefined ? prevTl - (after['time_left_s'] as number) : 0;
      this.samples.push({ input: d.input, ms: d.ms, accepted: false, reason: out.reason, delta: diff(before ?? {}, after), gameDt: nullDt });
      this.tryUpgradeAssumed();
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
      if (this.assumedControls() && this.samples.length < 400) this.samples.push(sample); // keep evidence flowing for the upgrade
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
      if (this.floor.rejectsOnPartnerFloor >= 2) this.confirmFloor();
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
    const nulls = this.samples.filter((x) => !x.accepted && x.reason === 'floor_held');
    const acceptedN = this.samples.filter((x) => x.accepted).length;
    const inf = inferControls(this.samples, {
      inputs: this.inputs,
      partnerPaths: this.partnerPath ? new Set([this.partnerPath]) : undefined,
      nulls,
      // last resort, labelled in the trail: after many presses and still no interval without a press of mine
      allowAssumedOpposition: acceptedN >= 8,
    });
    const noteKey = inf.notes.join('|');
    if (noteKey !== this.lastInferNote) {
      this.lastInferNote = noteKey;
      for (const n of inf.notes) this.note('evidence', n);
    }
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
      this.note('hypothesis', `so far: ${Object.entries(inf.controls).map(([i, e]) => `${i} ${this.verb(e)}`).join(', ')}; one more consistent inference will confirm.`);
      return;
    }
    this.controls = inf.controls;
    this.violations = 0;
    for (const [i, e] of Object.entries(inf.controls)) this.note(e.assumed ? 'hypothesis' : 'confirmed', `${e.basis} => ${i} ${this.verb(e)}${e.sign ? ` by ~${(e.rate * 1000).toFixed(0)} units/s of press` : ''}.`);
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
    this.note(
      'hypothesis',
      `I know how to move ${e0.path}, but nothing tells me what to aim for. My only hints are the cues (border_glow, ring). Plan: sweep ${e0.path}, log how the cues co-vary with where the positioned things are, and adopt a goal only if the samples support one.`,
    );
    const dA = this.dirOf('A');
    const dB = this.dirOf('B');
    if (this.assumedControls() && dA && dB) this.queue('axis', () => say.axisHedged(e0.entity, dA, dB));
    else if (dA && dB) this.queue('axis', () => say.axis(e0.entity, dA, dB));
    else this.queue('axis', () => say.axisPartial(e0.entity, this.verb(this.controls.A as Effect), this.verb(this.controls.B as Effect)));
    this.maybeConflict();
  }

  private assumedControls(): boolean {
    return Object.values(this.controls).some((e) => e.assumed);
  }

  /**
   * Controls adopted under the labelled opposition fallback stay provisional: every observe-only interval that arrives
   * later (a rejected press) is another chance to MEASURE the effects, and a measured result replaces the assumption.
   */
  private tryUpgradeAssumed(): void {
    if (!this.assumedControls()) return;
    const nulls = this.samples.filter((x) => !x.accepted && x.reason === 'floor_held');
    const inf = inferControls(this.samples, { inputs: this.inputs, partnerPaths: this.partnerPath ? new Set([this.partnerPath]) : undefined, nulls, allowAssumedOpposition: false });
    if (inf.status !== 'confirmed' || Object.values(inf.controls).some((e) => e.assumed)) return;
    const before = this.describe();
    this.controls = inf.controls;
    for (const [i, e] of Object.entries(inf.controls)) this.note('confirmed', `UPGRADE: ${e.basis} => ${i} ${this.verb(e)}. This replaces the earlier assumption (${before}).`);
    const e0 = this.primary();
    const dA = this.dirOf('A');
    const dB = this.dirOf('B');
    if (e0 && dA && dB) this.queue('axis-upgrade', () => `Update: I could measure it now. ${say.axis(e0.entity, dA, dB)}`);
  }

  private verb(e: Effect): string {
    return e.sign === 0 ? `shows no effect on ${e.path}` : `${e.sign > 0 ? 'raises' : 'lowers'} ${e.path}`;
  }

  private dirOf(i: Input): Dir | undefined {
    const e = this.controls[i];
    if (!e || e.sign === 0) return undefined;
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
    if (eff.sign === 0) {
      // an input that looked inert: believe a measured movement of the path I steer (it does not drift by itself)
      if (Math.abs(actual) >= 1.5) {
        eff.sign = actual > 0 ? 1 : -1;
        eff.rate = Math.abs(actual) / d.ms;
        this.note('confirmed', `${d.input}, which had looked inert, moved ${eff.path} by ${fmt(actual)} in ${d.ms}ms: it ${this.verb(eff)} (it was probably blocked at an edge before).`);
      } else if (d.purpose === 'explore') this.sweepDir = this.sweepDir === 1 ? -1 : 1;
      return;
    }
    const pred = eff.sign * eff.rate * d.ms;
    if (d.purpose === 'explore' && Math.abs(actual) < 0.3 * Math.abs(pred)) this.sweepDir = this.sweepDir === 1 ? -1 : 1; // hit the end of the range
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
    for (const [i, e] of Object.entries(this.controls)) parts.push(`${i} ${this.verb(e)}${e.assumed ? ' (ASSUMED, not verified)' : ''}`);
    if (this.partnerPath) parts.push(`partner steers ${this.partnerPath}`);
    if (this.floor.confirmed) parts.push('one actor at a time');
    if (this.relation) parts.push(this.relText(this.relation)); else parts.push('no objective found');
    if (this.holdSeconds !== null) parts.push(`hold ~${this.holdSeconds.toFixed(1)}s`);
    return parts.join('; ') || 'nothing conclusive';
  }
}
