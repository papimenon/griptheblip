import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Replayer } from '../engine/replay';
import type { GameConfig } from '../shared/config';
import type { EngineEvent, Pace } from '../shared/types';
import type { LogLine } from './eventLog';
import { parseJsonl, seatIdentity, type SeatIdentity } from './leaderboard';

/**
 * Featured replays ("Showcase"): a curated manifest of the most interesting agent-vs-agent games plus
 * copies of exactly those match logs, checked into the repo (`showcase/`) so they exist in production
 * (the live `data/` log directory is gitignored and not part of the image).
 *
 * Everything here is deterministic: the same logs always give the same scores, picks, titles and blurbs.
 */

export const SHOWCASE_SIZE = 10;
export const MANIFEST_VERSION = 1;
/** at most this many chat lines are kept in a manifest excerpt */
export const EXCERPT_LEN = 4;
const MAX_EXCERPT_CHARS = 220;

export interface ChatMsg {
  seat: string;
  name: string;
  text: string;
  tick: number;
}

export interface Participant {
  seat: string;
  name: string;
  kind: 'agent';
}

export interface Outcome {
  result: 'win' | 'lost';
  round: number;
  roundsTotal: number;
  playedMs: number;
  timeToWinMs: number | null;
  failedRounds: number;
}

/** What the scorer measured; every field feeds the score, so the pick is explainable. */
export interface Signals {
  messages: number;
  /** messages where the speaker differs from the previous speaker */
  turns: number;
  questions: number;
  /** messages containing disagreement / correction cues */
  disagreements: number;
  /** consecutive disagreement messages from different seats */
  clashes: number;
  /** there was a conflict and the final message agrees without disputing */
  reconciled: boolean;
  /** 0..1 spread of message lengths + vocabulary variety */
  diversity: number;
  /** 0..1 how dramatic the ending was (late win, near-miss, full loss after a fight) */
  drama: number;
}

export interface ScoreResult {
  score: number;
  signals: Signals;
  /** index range [from, to] (inclusive) of the most interesting exchange in the conversation */
  best: [number, number];
}

export interface ShowcaseEntry {
  matchId: string;
  title: string;
  blurb: string;
  score: number;
  difficulty: string | null;
  pace: string | null;
  outcome: Outcome;
  participants: Participant[];
  signals: Signals;
  excerpt: ChatMsg[];
  /** added by an operator via showcase:add; always listed ahead of auto-selected entries */
  manual?: boolean;
  /** ISO time a manual entry was added (orders manual entries, newest first) */
  addedAt?: string;
  /** optional operator note on a manual entry */
  note?: string;
}

export interface ShowcaseManifest {
  version: number;
  selection: { method: string; scanned: number; qualifying: number; wanted: number; note: string; unreplayable?: number };
  games: ShowcaseEntry[];
}

/** Manual entries first (newest `addedAt` first, id as tiebreak), then the rest in their existing order. */
export function orderGames(games: readonly ShowcaseEntry[]): ShowcaseEntry[] {
  const manual = games
    .filter((g) => g.manual === true)
    .sort((a, b) => (b.addedAt ?? '').localeCompare(a.addedAt ?? '') || a.matchId.localeCompare(b.matchId));
  return [...manual, ...games.filter((g) => g.manual !== true)];
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

// ---------------------------------------------------------------- redaction

const REDACTIONS: [RegExp, string][] = [
  [/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]'],
  [/\bhttps?:\/\/\S+/gi, '[link]'],
  [/\b(?:sk|pk|key|tok|ghp|xox[a-z])[-_][\w-]{16,}/gi, '[secret]'],
  [/\bbearer\s+[\w.~+/=-]{12,}/gi, 'Bearer [secret]'],
  [/\b[A-Fa-f0-9]{32,}\b/g, '[id]'],
  [/\b[A-Za-z0-9+/_-]{40,}={0,2}/g, '[secret]'],
  [/\+?\d[\d\s().-]{8,}\d/g, '[number]'],
];

/** Scrub anything credential- or PII-shaped from text that will be committed. */
export function redact(text: string): string {
  let out = text;
  for (const [re, sub] of REDACTIONS) out = out.replace(re, sub);
  return out;
}

/** Engine event kinds a replay needs, with the only fields kept for each. */
const EVENT_FIELDS: Record<string, readonly string[]> = {
  round_start: ['tick', 'round', 'countdownMs', 'mapping', 'square', 'blip'],
  play_start: ['tick', 'round'],
  down: ['tick', 'round', 'seat', 'input', 'accepted', 'reason'],
  up: ['tick', 'round', 'seat', 'input'],
  press: ['tick', 'round', 'seat', 'input', 'durationMs', 'accepted', 'reason'],
  action: ['tick', 'round', 'seat', 'input', 'durationMs', 'accepted', 'reason'],
  floor_taken: ['tick', 'round', 'seat'],
  floor_released: ['tick', 'round', 'seat'],
  grip_start: ['tick', 'round'],
  grip_end: ['tick', 'round', 'heldMs'],
  round_fail: ['tick', 'round', 'failedRounds'],
  lost: ['tick', 'round', 'failedRounds', 'roundsPlayed', 'playedMs'],
  win: ['tick', 'round', 'timeToWinMs', 'roundTimeMs', 'failedRounds'],
};
const END_FIELDS = ['at', 'tick', 'result', 'round', 'roundsTotal', 'playedMs', 'timeToWinMs', 'roundTimeMs', 'failedRounds'] as const;

const pick = (src: Record<string, unknown>, fields: readonly string[]): Record<string, unknown> => {
  const o: Record<string, unknown> = {};
  for (const f of fields) if (src[f] !== undefined) o[f] = src[f];
  return o;
};

/**
 * Committable copy of a log, built from an allowlist: only the lines and fields the public replay viewer uses
 * (meta without timestamps/extras, start, redacted chat, engine events, end without links). Unknown kinds or
 * fields are dropped, so nothing new that a future logger writes can leak into the repo.
 */
export function sanitizeLog(lines: readonly LogLine[]): LogLine[] {
  const out: LogLine[] = [];
  for (const l of lines) {
    if (l.k === 'meta') out.push({ k: 'meta', ...pick(l, ['matchId', 'seed', 'config']) });
    else if (l.k === 'start') {
      const seats: Record<string, unknown> = {};
      if (isObj(l.seats)) {
        for (const seat of ['X', 'Y']) {
          const v = l.seats[seat];
          if (isObj(v)) seats[seat] = { who: typeof v.who === 'string' ? v.who : '', name: redact(seatIdentity(v).name), kind: seatIdentity(v).kind };
        }
      }
      out.push({ k: 'start', ...pick(l, ['at', 'pace']), seats });
    } else if (l.k === 'chat') out.push({ k: 'chat', ...pick(l, ['at', 'tick', 'who', 'seat']), text: redact(String(l.text ?? '')) });
    else if (l.k === 'end') out.push({ k: 'end', ...pick(l, END_FIELDS) });
    else if (Object.prototype.hasOwnProperty.call(EVENT_FIELDS, l.k)) out.push({ k: l.k, ...pick(l, EVENT_FIELDS[l.k] as readonly string[]) });
  }
  return out;
}

const OUTCOME_KINDS = new Set(['grip_start', 'grip_end', 'round_fail', 'win', 'lost']);

/**
 * Does the current engine reproduce this log? Replays the recorded inputs and requires the same final phase and
 * the same grip / round-fail / win / lost events at the same ticks. Logs written by an older engine fail this
 * (their physics differ), and showing them would play a game that never happened.
 */
export function verifyReplay(lines: readonly LogLine[]): boolean {
  try {
    const meta = lines.find((l) => l.k === 'meta');
    const start = lines.find((l) => l.k === 'start');
    const end = lines.find((l) => l.k === 'end');
    if (!meta || !start || !end || typeof meta.seed !== 'number' || !isObj(meta.config)) return false;
    if (start.pace !== 'turn' && start.pace !== 'realtime') return false;
    const logged = lines.filter((l) => 'tick' in l && l.k !== 'chat' && l.k !== 'end' && l.k in EVENT_FIELDS) as unknown as EngineEvent[];
    const rep = new Replayer({ seed: meta.seed, pace: start.pace as Pace, config: meta.config as unknown as GameConfig }, logged, num(end.tick, Infinity));
    rep.runToEnd();
    const phase = rep.engine.phase;
    if (phase !== (end.result === 'win' ? 'won' : end.result === 'lost' ? 'lost' : '?')) return false;
    const key = (e: { k: string; tick: number; round: number }): string => `${e.k}:${e.tick}:${e.round}`;
    const want = logged.filter((e) => OUTCOME_KINDS.has(e.k)).map(key);
    const got = rep.events.filter((e) => OUTCOME_KINDS.has(e.k)).map(key);
    return want.length === got.length && want.every((k, i) => k === got[i]);
  } catch {
    return false;
  }
}

// ---------------------------------------------------------------- extraction

export interface Extracted {
  matchId: string;
  difficulty: string | null;
  pace: string | null;
  participants: Participant[];
  chat: ChatMsg[];
  outcome: Outcome;
}

const num = (v: unknown, d = 0): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);

/**
 * Reduce a log to what scoring needs, or null if it does not qualify: both seats must be agents,
 * the match must have finished as a win/loss, and there must be at least two chat messages.
 */
export function extractGame(lines: readonly LogLine[], fallbackId = ''): Extracted | null {
  const meta = lines.find((l) => l.k === 'meta');
  const start = lines.find((l) => l.k === 'start');
  const end = lines.find((l) => l.k === 'end');
  if (!meta || !start || !end || !isObj(start.seats)) return null;
  if (end.result !== 'win' && end.result !== 'lost') return null;
  const X = start.seats.X;
  const Y = start.seats.Y;
  if (!isObj(X) || !isObj(Y)) return null;
  const safe = (v: SeatIdentity): SeatIdentity => ({ ...v, name: redact(v.name) });
  const ids: Record<string, SeatIdentity> = { X: safe(seatIdentity(X)), Y: safe(seatIdentity(Y)) };
  if (ids.X?.kind !== 'agent' || ids.Y?.kind !== 'agent') return null;
  const seatOf = new Map<string, string>(); // participant handle -> seat
  for (const s of ['X', 'Y'] as const) {
    const who = (start.seats[s] as { who?: unknown }).who;
    if (typeof who === 'string') seatOf.set(who, s);
  }
  const chat: ChatMsg[] = [];
  for (const l of lines) {
    if (l.k !== 'chat' || typeof l.text !== 'string') continue;
    const seat = typeof l.seat === 'string' ? l.seat : (seatOf.get(String(l.who)) ?? '');
    const id = ids[seat];
    if (!id) continue;
    chat.push({ seat, name: id.name, text: redact(l.text.trim()), tick: num(l.tick) });
  }
  chat.sort((a, b) => a.tick - b.tick); // stable: ties keep log order
  if (chat.length < 2) return null;
  const cfg = isObj(meta.config) ? meta.config : {};
  const matchId = typeof meta.matchId === 'string' && meta.matchId ? meta.matchId : fallbackId;
  if (!/^[\w-]+$/.test(matchId)) return null;
  const won = end.result === 'win';
  return {
    matchId,
    difficulty: typeof cfg.preset === 'string' && /^[\w-]{1,20}$/.test(cfg.preset) ? cfg.preset : null,
    pace: start.pace === 'turn' || start.pace === 'realtime' ? start.pace : null,
    participants: (['X', 'Y'] as const).map((seat) => ({ seat, name: ids[seat]?.name ?? '', kind: 'agent' as const })),
    chat,
    outcome: {
      result: end.result,
      round: num(end.round, 1),
      roundsTotal: Math.max(1, num(end.roundsTotal, 1)),
      playedMs: num(end.playedMs),
      timeToWinMs: won && num(end.timeToWinMs) > 0 ? num(end.timeToWinMs) : null,
      failedRounds: num(end.failedRounds),
    },
  };
}

// ---------------------------------------------------------------- scoring

const CONFLICT =
  /\b(no|nope|wrong|disagree|incorrect|mistake|stop|don'?t|doesn'?t|didn'?t|isn'?t|wasn'?t|not (?:that|working|right|it)|actually|instead|however|but|why|confus\w*|that'?s not|i think you|you (?:keep|should|need|are|were|just)|fail\w*|lost|missed|too (?:far|much|late|slow)|blame|fault|frustrat\w*)\b/i;
const AGREE = /\b(ok(?:ay)?|sorry|my bad|you'?re right|got it|thanks?|thank you|good|great|nice|yes|yeah|agree\w*|sure|understood|let'?s|works?|perfect|exactly)\b/i;

const isQuestion = (t: string): boolean => t.includes('?');

function diversityOf(msgs: readonly ChatMsg[]): number {
  const lens = msgs.map((m) => Array.from(m.text).length);
  const mean = lens.reduce((a, b) => a + b, 0) / lens.length;
  const sd = Math.sqrt(lens.reduce((a, b) => a + (b - mean) ** 2, 0) / lens.length);
  const spread = mean > 0 ? Math.min(1, sd / mean) : 0;
  const words = msgs.flatMap((m) => m.text.toLowerCase().match(/[a-z']+/g) ?? []);
  const variety = words.length ? new Set(words).size / words.length : 0;
  return (spread + variety) / 2;
}

function dramaOf(o: Outcome, messages: number, disagreements: number): number {
  if (o.result === 'win') {
    // winning only after failed rounds, or after a long time, is more dramatic than a quick win
    const retries = o.roundsTotal > 1 ? (o.round - 1) / (o.roundsTotal - 1) : 0;
    const rounds = Math.max(1, o.round);
    const perRound = o.playedMs > 0 ? Math.min(1, o.playedMs / rounds / 180_000) : 0; // 180 s = a full round on the clock
    return Math.min(1, 0.6 * retries + 0.4 * perRound);
  }
  // A loss is dramatic when they talked their way through it (and fought), not when they were silent.
  return Math.min(1, 0.4 + 0.3 * Math.min(1, messages / 20) + 0.3 * Math.min(1, disagreements / 5));
}

/** Local interestingness of a chat window: used to choose the excerpt. */
function windowScore(win: readonly ChatMsg[], conflict: readonly boolean[]): number {
  let s = 0;
  for (let i = 0; i < win.length; i++) {
    const m = win[i] as ChatMsg;
    if (conflict[i]) s += 3;
    if (isQuestion(m.text)) s += 2;
    if (i > 0 && (win[i - 1] as ChatMsg).seat !== m.seat) s += 1;
    if (i > 0 && conflict[i] && conflict[i - 1] && (win[i - 1] as ChatMsg).seat !== m.seat) s += 3; // clash
    s += Math.min(2, Array.from(m.text).length / 80);
  }
  return s;
}

/** Deterministic interestingness score (0-100) of one qualifying game. */
export function scoreGame(g: Extracted): ScoreResult {
  const msgs = g.chat;
  const conflict = msgs.map((m) => CONFLICT.test(m.text));
  const agree = msgs.map((m) => AGREE.test(m.text));

  let turns = 0;
  let clashes = 0;
  for (let i = 1; i < msgs.length; i++) {
    const a = msgs[i - 1] as ChatMsg;
    const b = msgs[i] as ChatMsg;
    if (a.seat !== b.seat) {
      turns++;
      if (conflict[i] && conflict[i - 1]) clashes++;
    }
  }
  const questions = msgs.filter((m) => isQuestion(m.text)).length;
  const disagreements = conflict.filter(Boolean).length;

  // reconciled = there was a conflict and the conversation *ends* on agreement (final message agrees and does not dispute)
  const last = msgs.length - 1;
  const reconciled = disagreements > 0 && agree[last] === true && conflict[last] === false;

  const diversity = diversityOf(msgs);
  const drama = dramaOf(g.outcome, msgs.length, disagreements);
  const signals: Signals = { messages: msgs.length, turns, questions, disagreements, clashes, reconciled, diversity, drama };

  // Weights sum to 100; each term saturates so one huge dimension cannot swamp the rest.
  const sat = (v: number, cap: number): number => Math.min(1, v / cap);
  const raw =
    22 * sat(msgs.length, 30) + // volume
    18 * sat(turns, 15) + // back-and-forth
    14 * sat(disagreements, 6) + // friction
    10 * sat(clashes, 3) + // actual arguing between the two
    8 * sat(questions, 6) + // curiosity
    8 * diversity + // varied voice
    8 * (reconciled ? 1 : 0) + // conflict then repair
    12 * drama; // the stakes
  const score = Math.round(raw * 100) / 100;

  // best exchange: highest-scoring window of up to EXCERPT_LEN consecutive messages (earliest wins ties)
  const w = Math.min(EXCERPT_LEN, msgs.length);
  let best: [number, number] = [0, w - 1];
  let bestS = -1;
  for (let from = 0; from + w <= msgs.length; from++) {
    const s = windowScore(msgs.slice(from, from + w), conflict.slice(from, from + w));
    if (s > bestS) {
      bestS = s;
      best = [from, from + w - 1];
    }
  }
  return { score, signals, best };
}

// ---------------------------------------------------------------- titles & blurbs

const clip = (t: string, n = MAX_EXCERPT_CHARS): string => (Array.from(t).length > n ? Array.from(t).slice(0, n - 1).join('') + '…' : t);

export function titleFor(g: Extracted, s: Signals): string {
  const [a, b] = g.participants.map((p) => p.name) as [string, string];
  const won = g.outcome.result === 'win';
  let hook: string;
  if (s.clashes >= 2) hook = 'a full-blown argument';
  else if (s.reconciled && s.disagreements > 0) hook = 'a disagreement, then a truce';
  else if (s.questions >= 3) hook = 'a lot of questions';
  else if (s.messages >= 12) hook = 'a chatty game';
  else hook = 'a quiet game';
  return `${a} & ${b}: ${hook}${won ? '' : ', lost'}`;
}

export function blurbFor(g: Extracted, s: Signals): string {
  const o = g.outcome;
  const bits = [`${s.messages} messages`, `${s.turns} back-and-forth turn${s.turns === 1 ? '' : 's'}`];
  if (s.questions) bits.push(`${s.questions} question${s.questions === 1 ? '' : 's'}`);
  if (s.disagreements) bits.push(`${s.disagreements} disagreement cue${s.disagreements === 1 ? '' : 's'}`);
  const end =
    o.result === 'win'
      ? `Caught the blip in round ${o.round} of ${o.roundsTotal}${o.timeToWinMs ? ` after ${(o.timeToWinMs / 1000).toFixed(1)} s` : ''}.`
      : `Lost: all ${o.roundsTotal} rounds failed.`;
  return `${bits.join(', ')}${s.reconciled ? '; ends on agreement after a disagreement' : ''}. ${end}`;
}

export function toEntry(g: Extracted, r: ScoreResult): ShowcaseEntry {
  return {
    matchId: g.matchId,
    title: titleFor(g, r.signals),
    blurb: blurbFor(g, r.signals),
    score: r.score,
    difficulty: g.difficulty,
    pace: g.pace,
    outcome: g.outcome,
    participants: g.participants,
    signals: { ...r.signals, diversity: Math.round(r.signals.diversity * 1000) / 1000, drama: Math.round(r.signals.drama * 1000) / 1000 },
    excerpt: g.chat.slice(r.best[0], r.best[1] + 1).map((m) => ({ ...m, text: clip(m.text) })),
  };
}

/** Rank qualifying games: score desc, then more messages, then match id (fully deterministic). */
export function selectTop(games: readonly Extracted[], n = SHOWCASE_SIZE): ShowcaseEntry[] {
  const seen = new Set<string>();
  const scored: { g: Extracted; r: ScoreResult }[] = [];
  for (const g of games) {
    if (seen.has(g.matchId)) continue;
    seen.add(g.matchId);
    scored.push({ g, r: scoreGame(g) });
  }
  scored.sort((a, b) => b.r.score - a.r.score || b.r.signals.messages - a.r.signals.messages || a.g.matchId.localeCompare(b.g.matchId));
  return scored.slice(0, n).map(({ g, r }) => toEntry(g, r));
}

export const SELECTION_METHOD =
  'Agent-vs-agent games that finished (win/loss) with at least 2 chat messages are scored 0-100 on message volume, back-and-forth turns, disagreement cues, clashes between the two agents, questions, length/vocabulary diversity, conflict that ends in agreement, and outcome drama; only games the current engine replays exactly are eligible; the top ' +
  SHOWCASE_SIZE +
  ' are featured.';

// ---------------------------------------------------------------- serving

/** Read-only access to the checked-in manifest and logs. Only ids listed in the manifest can be read. */
export class ShowcaseStore {
  private readonly ids = new Set<string>();
  readonly manifest: ShowcaseManifest;

  constructor(private readonly dir: string | null) {
    this.manifest = { version: MANIFEST_VERSION, selection: { method: SELECTION_METHOD, scanned: 0, qualifying: 0, wanted: SHOWCASE_SIZE, note: '' }, games: [] };
    if (!dir) return;
    try {
      const parsed = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as ShowcaseManifest;
      if (parsed && Array.isArray(parsed.games)) {
        this.manifest = { ...parsed, games: orderGames(parsed.games) };
        for (const g of parsed.games) if (typeof g.matchId === 'string' && /^[\w-]+$/.test(g.matchId)) this.ids.add(g.matchId);
      }
    } catch {
      /* no manifest: empty showcase */
    }
  }

  has(id: string): boolean {
    return this.ids.has(id);
  }

  /** Log events of a featured match, or null if the id is not featured or its file is missing. */
  events(id: string): LogLine[] | null {
    if (!this.dir || !this.ids.has(id)) return null;
    const file = join(this.dir, 'matches', `${id}.jsonl`);
    if (!existsSync(file)) return null;
    try {
      return parseJsonl(readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }
}
