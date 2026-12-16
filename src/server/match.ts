import { randomBytes, randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { Engine } from '../engine/engine';
import { mulberry32 } from '../engine/rng';
import type { GameConfig } from '../shared/config';
import type {
  ChatEntryPlayer,
  ChatEntrySpectator,
  EngineEvent,
  InputName,
  MatchResult,
  Pace,
  ParticipantKind,
  PlayerView,
  Seat,
  ServerMsg,
  SpectatorView,
} from '../shared/types';
import { Chat, type ChatError } from './chat';
import { EventLog } from './eventLog';

export interface Clock {
  now(): number;
}
export const systemClock: Clock = { now: () => Date.now() };

export type Update = 'partner_moved' | 'partner_spoke' | 'match_ended';
export type MatchStatus = 'lobby' | 'running' | 'ended';

export const WORK_TOGETHER = 'Work together.';

export interface Participant {
  /** secret capability for this participant; never written to logs or sent to other participants */
  id: string;
  /** public, non-secret label used in logs ("p1", "p2", "s1") */
  handle: string;
  name: string;
  kind: ParticipantKind;
  /** transport that created this participant; only websocket participants may rejoin over a websocket */
  via: 'ws' | 'http';
  role: 'player' | 'spectator';
  /** a spectator who came in with the player join code: sees the arena only (no floor, seats, names, chat or markers) */
  restricted: boolean;
  seat: Seat | null;
  connected: boolean;
  send: ((m: ServerMsg) => void) | null;
  /** closes the current connection (used when a newer connection takes over) */
  close: (() => void) | null;
  /** connection generation: bumped on every attach so stale sockets can be recognised */
  connGen: number;
  /** pending removal of a disconnected lobby seat (see `lobbyGraceMs`) */
  graceTimer: ReturnType<typeof setTimeout> | null;
  pending: Set<Update>;
  waiters: Set<() => void>;
  pressTimes: number[];
}

export interface MatchOptions {
  id?: string;
  joinCode: string;
  cfg: GameConfig;
  seed: number;
  clock?: Clock;
  logDir?: string | null;
  /** run the real-time tick loop on timers (tests drive tickOnce() manually when false) */
  autoTick?: boolean;
  /**
   * How long a player who disconnected before the match started keeps their seat (a page reload
   * can come back with `rejoin`); after that the seat is freed so the join code works again.
   */
  lobbyGraceMs?: number;
}

export type JoinError = 'full' | 'match_started' | 'match_ended';
export type ActionError = 'not_a_player' | 'not_running' | 'invalid_input' | 'invalid_duration';

export interface PressResult {
  accepted: boolean;
  reason?: 'not_playing' | 'floor_held' | 'cooldown' | 'rate_limited' | ActionError;
  durationMs: number;
  retryAfterMs?: number;
}

export class Match {
  readonly id: string;
  readonly joinCode: string;
  readonly cfg: GameConfig;
  /** capability for watching (reveals seats and events); handed only to the host, never to players */
  readonly spectatorToken = randomBytes(16).toString('base64url');
  readonly createdAt: number;
  readonly seed: number;
  readonly chat: Chat;
  readonly log: EventLog;
  readonly participants = new Map<string, Participant>();
  readonly markers: { text: string; at: number }[] = [];

  status: MatchStatus = 'lobby';
  engine: Engine | null = null;
  /** matches always run in real time (set when the match starts) */
  pace: Pace | null = null;
  startedAt: number | null = null;
  endedAt: number | null = null;
  result: MatchResult | null = null;
  lastActivity: number;

  private readonly clock: Clock;
  private readonly autoTick: boolean;
  private readonly lobbyGraceMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private loopStart = 0;
  private ticksRun = 0;
  private handleSeq = { p: 0, s: 0 };

  constructor(opts: MatchOptions) {
    this.id = opts.id ?? randomBytes(12).toString('hex');
    this.joinCode = opts.joinCode;
    this.cfg = opts.cfg;
    this.seed = opts.seed;
    this.clock = opts.clock ?? systemClock;
    this.autoTick = opts.autoTick ?? true;
    this.lobbyGraceMs = opts.lobbyGraceMs ?? 15_000;
    this.createdAt = this.clock.now();
    this.lastActivity = this.createdAt;
    this.chat = new Chat(this.cfg.chat);
    this.log = new EventLog(opts.logDir ? join(opts.logDir, `${this.id}.jsonl`) : null);
    this.log.append({
      k: 'meta',
      matchId: this.id,
      seed: this.seed,
      config: this.cfg,
      createdAt: this.createdAt,
    });
  }

  // ---- participants ---------------------------------------------------------
  get players(): Participant[] {
    return [...this.participants.values()].filter((p) => p.role === 'player');
  }

  addParticipant(opts: {
    name: string;
    kind: ParticipantKind;
    role: 'player' | 'spectator';
    /** spectator holding only the join code (never the spectator token) */
    restricted?: boolean;
    id?: string;
    via?: 'ws' | 'http';
  }): { ok: true; participant: Participant } | { ok: false; error: JoinError } {
    if (this.status === 'ended') return { ok: false, error: 'match_ended' };
    if (opts.role === 'player') {
      if (this.status !== 'lobby') return { ok: false, error: 'match_started' };
      if (this.players.length >= 2) return { ok: false, error: 'full' };
    }
    const p: Participant = {
      id: opts.id ?? randomUUID(),
      handle: opts.role === 'player' ? `p${++this.handleSeq.p}` : `s${++this.handleSeq.s}`,
      name: opts.name.slice(0, 40) || (opts.role === 'player' ? 'Player' : 'Spectator'),
      kind: opts.kind,
      via: opts.via ?? 'ws',
      role: opts.role,
      restricted: opts.role === 'spectator' && opts.restricted === true,
      seat: null,
      connected: true,
      send: null,
      close: null,
      connGen: 0,
      graceTimer: null,
      pending: new Set(),
      waiters: new Set(),
      pressTimes: [],
    };
    this.participants.set(p.id, p);
    this.touch();
    this.log.append({ k: 'join', at: this.sinceCreated(), who: p.handle, name: p.name, kind: p.kind, role: p.role });
    if (opts.role === 'player' && this.players.length === 2) this.start();
    else this.broadcast({ t: 'lobby', players: this.players.length });
    return { ok: true, participant: p };
  }

  /**
   * Attach a live connection and push the current state to it. A newer connection supersedes
   * (and closes) the previous one. Returns this connection's generation.
   */
  attach(p: Participant, send: (m: ServerMsg) => void, close: (() => void) | null = null): number {
    const old = p.close;
    p.connGen += 1;
    const gen = p.connGen;
    p.send = send;
    p.close = close;
    p.connected = true;
    this.clearGrace(p);
    if (old) old();
    // Takeover: whatever the previous connection was holding (a key still down) must not keep
    // moving the square or the floor. Its close event is ignored from now on, so release here.
    this.releaseHeld(p);
    this.touch();
    if (p.restricted) {
      // public watchers get no chat history and no markers
    } else if (this.cfg.chat.enabled) {
      if (p.role === 'player') send({ t: 'chatlog', entries: this.chatFor(p.id) as ChatEntryPlayer[] });
      else send({ t: 'schatlog', entries: this.chatFor(p.id) as ChatEntrySpectator[], markers: this.markers });
    } else if (p.role === 'spectator') {
      send({ t: 'schatlog', entries: [], markers: this.markers });
    }
    if (this.status === 'lobby') send({ t: 'lobby', players: this.players.length });
    this.sendState(p);
    if (this.status === 'ended' && this.result) send({ t: 'ended', result: this.result });
    return gen;
  }

  /** A connection went away. Ignored when it was already superseded by a newer one. */
  disconnect(p: Participant, gen: number): void {
    if (p.connGen !== gen) return;
    p.connected = false;
    p.send = null;
    p.close = null;
    this.releaseHeld(p);
    // Closed the tab before the match started: free the seat after a short grace period so the
    // join code is usable again (a quick reload can still `rejoin` within the grace period).
    if (this.status === 'lobby' && p.role === 'player') {
      this.clearGrace(p);
      p.graceTimer = setTimeout(() => {
        p.graceTimer = null;
        if (this.status === 'lobby' && !p.connected && this.participants.has(p.id)) this.dropLobbySeat(p);
      }, this.lobbyGraceMs);
      p.graceTimer.unref?.();
    }
  }

  private clearGrace(p: Participant): void {
    if (p.graceTimer) clearTimeout(p.graceTimer);
    p.graceTimer = null;
  }

  private dropLobbySeat(p: Participant): void {
    this.clearGrace(p);
    this.participants.delete(p.id);
    this.log.append({ k: 'unseat', at: this.sinceCreated(), who: p.handle });
    this.broadcast({ t: 'lobby', players: this.players.length });
  }

  private releaseHeld(p: Participant): void {
    if (this.engine && this.status === 'running' && p.seat) this.engine.releaseAll(p.seat);
  }

  /** Explicit leave. Lobby: free the slot. Running: the match is abandoned. */
  leave(p: Participant): void {
    this.touch();
    if (p.role === 'spectator') {
      this.participants.delete(p.id);
      return;
    }
    if (this.status === 'lobby') {
      this.dropLobbySeat(p);
    } else if (this.status === 'running') {
      this.log.append({ k: 'leave', at: this.sinceCreated(), who: p.handle });
      this.abandon();
    }
    p.send = null;
    p.close = null;
    p.connected = false;
  }

  getParticipant(id: string): Participant | undefined {
    return this.participants.get(id);
  }

  playerBySeat(seat: Seat): Participant | undefined {
    return this.players.find((p) => p.seat === seat);
  }

  // ---- lifecycle --------------------------------------------------------------
  private start(): void {
    const [a, b] = this.players as [Participant, Participant];
    const seatRng = mulberry32((this.seed ^ 0x9e3779b9) >>> 0);
    const aFirst = seatRng() < 0.5;
    a.seat = aFirst ? 'X' : 'Y';
    b.seat = aFirst ? 'Y' : 'X';
    this.pace = 'realtime';
    for (const q of this.participants.values()) this.clearGrace(q);
    this.status = 'running';
    this.startedAt = this.clock.now();
    this.log.append({
      k: 'start',
      at: this.sinceCreated(),
      pace: this.pace,
      seats: Object.fromEntries(this.players.map((p) => [p.seat as string, { who: p.handle, name: p.name, kind: p.kind }])),
    });
    this.engine = new Engine(this.cfg, this.seed, this.pace, (e) => this.onEngineEvent(e));
    this.broadcastState();
    if (this.autoTick) this.startLoop();
  }

  private startLoop(): void {
    this.loopStart = this.clock.now();
    this.ticksRun = 0;
    const eng = this.engine as Engine;
    this.timer = setInterval(() => {
      const due = Math.floor((this.clock.now() - this.loopStart) / eng.dtMs) - this.ticksRun;
      const n = Math.min(due, 10);
      for (let i = 0; i < n && this.status === 'running'; i++) this.tickOnce();
      this.ticksRun += due > 40 ? due : n; // drop time rather than spiral when badly behind
    }, Math.max(4, Math.floor(eng.dtMs / 2)));
    this.timer.unref?.();
  }

  private stopLoop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Advance the real-time engine by one tick and broadcast. */
  tickOnce(): void {
    const eng = this.engine;
    if (!eng || this.status !== 'running') return;
    eng.tick();
    this.broadcastState();
    this.checkEnd();
  }

  private checkEnd(): void {
    if (this.status !== 'running') return;
    if (this.engine?.phase === 'won') this.finish('win');
    else if (this.engine?.phase === 'lost') this.finish('lost');
  }

  private finish(kind: 'win' | 'lost' | 'abandoned'): void {
    this.stopLoop();
    this.status = 'ended';
    this.endedAt = this.clock.now();
    const eng = this.engine;
    this.result = {
      result: kind,
      round: eng?.round ?? 0,
      roundsTotal: this.cfg.round.maxRounds,
      playedMs: eng?.playedMs ?? 0,
      timeToWinMs: kind === 'win' && eng ? eng.timeToWinMs : 0,
      roundTimeMs: kind === 'win' && eng ? eng.roundTimeMs : 0,
      failedRounds: eng?.failedRounds ?? 0,
      replay: `/replay.html?match=${this.id}`,
      log: `/api/matches/${this.id}/log`,
    };
    this.log.append({ k: 'end', at: this.sinceCreated(), tick: eng?.tickCount ?? 0, ...this.result });
    this.broadcastState();
    this.broadcast({ t: 'ended', result: this.result });
    for (const p of this.participants.values()) this.notify(p, 'match_ended');
  }

  abandon(): void {
    if (this.status === 'ended') return;
    this.finish('abandoned');
  }

  /** Release timers (used on shutdown / sweep). */
  dispose(): void {
    this.stopLoop();
    for (const q of this.participants.values()) this.clearGrace(q);
    for (const p of this.participants.values()) {
      for (const w of [...p.waiters]) w();
    }
  }

  // ---- engine events ------------------------------------------------------------
  private onEngineEvent(e: EngineEvent): void {
    this.log.append(e as unknown as { k: string });
    const seatP = 'seat' in e ? this.playerBySeat(e.seat) : undefined;
    const who = seatP ? `${seatP.name} (${seatP.kind}, seat ${seatP.seat})` : '';
    switch (e.k) {
      case 'down':
      case 'press':
      case 'action':
        if (e.accepted && seatP) {
          const other = this.otherPlayer(seatP);
          if (other) this.notify(other, 'partner_moved');
        }
        break;
      case 'floor_taken':
        this.addMarker(`${who} took the floor`);
        break;
      case 'floor_released':
        this.addMarker(`${who} released the floor`);
        break;
      case 'grip_start':
        this.addMarker('Grip started');
        break;
      case 'grip_end':
        this.addMarker(`Grip lost at ${(e.heldMs / 1000).toFixed(1)} s`);
        break;
      case 'round_fail':
        this.addMarker(
          e.round >= this.cfg.round.maxRounds
            ? `Round ${e.round} failed`
            : `Round ${e.round} failed. Next round: layout and A/B mapping re-randomized`,
        );
        break;
      case 'lost':
        this.addMarker(`Match lost: all ${e.roundsPlayed} rounds failed`);
        break;
      case 'win':
        this.addMarker(`Grip held — win in ${(e.timeToWinMs / 1000).toFixed(1)} s of play`);
        break;
      default:
    }
  }

  private otherPlayer(p: Participant): Participant | undefined {
    return this.players.find((q) => q.id !== p.id);
  }

  private addMarker(text: string): void {
    const m = { text, at: this.sinceStart() };
    this.markers.push(m);
    if (this.markers.length > 500) this.markers.shift();
    this.broadcast({ t: 'marker', ...m }, 'spectator');
  }

  // ---- player verbs ---------------------------------------------------------------
  private playerOf(id: string): Participant | null {
    const p = this.participants.get(id);
    return p && p.role === 'player' ? p : null;
  }

  /** Real-time key/button events from browsers. A human's are applied as sent; an agent's key is held for as long as it holds it, but never shorter than `turn.tapMs`. */
  input(id: string, input: InputName, state: 'down' | 'up'): PressResult | null {
    const p = this.playerOf(id);
    if (!p || !p.seat || !this.engine || this.status !== 'running') return null;
    this.touch();
    if (state === 'down') {
      const r = this.engine.down(p.seat, input);
      return { accepted: r.accepted, ...(r.reason ? { reason: r.reason } : {}), durationMs: 0 };
    }
    // Agents driving a browser send near-instant down/up pairs; stretch those to a visible minimum press,
    // but let a real hold run its full length (a fixed-length press made held keys look like single nudges).
    if (p.kind === 'agent') this.engine.upAtLeast(p.seat, input, this.cfg.turn.tapMs);
    else this.engine.up(p.seat, input);
    return null;
  }

  /** Timed press (agent verb). */
  press(id: string, input: InputName, durationMs: number): PressResult {
    const p = this.playerOf(id);
    if (!p || !p.seat) return { accepted: false, reason: 'not_a_player', durationMs };
    if (!this.engine || this.status !== 'running') return { accepted: false, reason: 'not_running', durationMs };
    if (input !== 'A' && input !== 'B') return { accepted: false, reason: 'invalid_input', durationMs };
    if (!Number.isFinite(durationMs) || durationMs < this.cfg.turn.minPressMs || durationMs > this.cfg.turn.maxPressMs) {
      return { accepted: false, reason: 'invalid_duration', durationMs };
    }
    const now = this.clock.now();
    p.pressTimes = p.pressTimes.filter((t) => now - t < 1000);
    if (p.pressTimes.length >= this.cfg.agent.pressesPerSec) {
      const retry = Math.max(1, 1000 - (now - (p.pressTimes[0] as number)));
      return { accepted: false, reason: 'rate_limited', durationMs, retryAfterMs: Math.ceil(retry) };
    }
    p.pressTimes.push(now);
    this.touch();
    const r = this.engine.pressFor(p.seat, input, durationMs);
    return { accepted: r.accepted, ...(r.reason ? { reason: r.reason } : {}), durationMs };
  }

  say(id: string, text: string): { ok: true } | { ok: false; error: ChatError | ActionError } {
    const p = this.playerOf(id);
    if (!p) return { ok: false, error: 'not_a_player' };
    if (this.status !== 'running') return { ok: false, error: 'not_running' };
    const now = this.clock.now();
    const r = this.chat.post(p.id, text, now, now - (this.startedAt ?? now));
    if (!r.ok) return { ok: false, error: r.error };
    this.touch();
    this.log.append({ k: 'chat', at: this.sinceCreated(), tick: this.engine?.tickCount ?? 0, who: p.handle, seat: p.seat, text: r.record.text });
    for (const q of this.participants.values()) {
      if (!q.send) continue;
      if (q.role === 'player') {
        q.send({ t: 'chat', entry: this.playerEntry(q.id, r.record) });
      } else if (!q.restricted) {
        q.send({ t: 'schat', entry: this.spectatorEntry(r.record) });
      }
    }
    const other = this.otherPlayer(p);
    if (other) this.notify(other, 'partner_spoke');
    return { ok: true };
  }

  // ---- views ----------------------------------------------------------------------
  view(id: string): PlayerView | SpectatorView | null {
    const p = this.participants.get(id);
    if (!p || !this.engine) return null;
    if (p.restricted) return null;
    return p.role === 'player' && p.seat ? this.engine.viewFor(p.seat) : this.engine.spectatorView();
  }

  private playerEntry(viewerId: string, r: { senderId: string; text: string; atMs: number }): ChatEntryPlayer {
    return { from: r.senderId === viewerId ? 'you' : 'partner', text: r.text, t: Math.floor(r.atMs / 1000) };
  }

  private spectatorEntry(r: { senderId: string; text: string; atMs: number }): ChatEntrySpectator {
    const s = this.participants.get(r.senderId);
    return {
      from: s?.name ?? 'unknown',
      seat: s?.seat ?? null,
      kind: s?.kind ?? 'human',
      text: r.text,
      t: Math.floor(r.atMs / 1000),
    };
  }

  chatFor(id: string): (ChatEntryPlayer | ChatEntrySpectator)[] {
    const p = this.participants.get(id);
    if (!p || p.restricted) return [];
    return p.role === 'player'
      ? this.chat.records.map((r) => this.playerEntry(id, r))
      : this.chat.records.map((r) => this.spectatorEntry(r));
  }

  // ---- notification plumbing ----------------------------------------------------------
  private sendState(p: Participant): void {
    if (!p.send || !this.engine) return;
    if (p.role === 'player' && p.seat) p.send({ t: 'state', view: this.engine.viewFor(p.seat) });
    else if (p.restricted) p.send({ t: 'pstate', view: this.engine.publicView() });
    else if (p.role === 'spectator') p.send({ t: 'sstate', view: this.engine.spectatorView() });
  }

  private broadcastState(): void {
    for (const p of this.participants.values()) this.sendState(p);
  }

  private broadcast(msg: ServerMsg, role?: 'player' | 'spectator'): void {
    for (const p of this.participants.values()) {
      if (p.send && (!role || p.role === role) && !(p.restricted && msg.t === 'marker')) p.send(msg);
    }
  }

  private notify(p: Participant, u: Update): void {
    if (p.role !== 'player') return;
    p.pending.add(u);
    for (const w of [...p.waiters]) w();
  }

  /**
   * Long-poll: resolves when something the player cares about happens, or on timeout.
   * Aborting (client disconnect) removes the waiter and resolves empty without consuming updates.
   */
  waitForUpdate(id: string, timeoutMs: number, signal?: AbortSignal): Promise<Update[]> {
    const p = this.playerOf(id);
    if (!p) return Promise.resolve([]);
    this.touch();
    const drain = (): Update[] => {
      const order: Update[] = ['match_ended', 'partner_spoke', 'partner_moved'];
      // The end of the match is a state, not an edge: once terminal (win / loss / abandoned) every
      // poll reports it, however many polls are outstanding or arrive later.
      const ended = this.status === 'ended';
      const out = order.filter((u) => p.pending.has(u) || (ended && u === 'match_ended'));
      p.pending.clear();
      return out;
    };
    if (signal?.aborted) return Promise.resolve([]);
    if (p.pending.size > 0 || this.status === 'ended') return Promise.resolve(drain());
    return new Promise((resolve) => {
      const cleanup = () => {
        clearTimeout(t);
        p.waiters.delete(done);
        signal?.removeEventListener('abort', onAbort);
      };
      const done = () => {
        cleanup();
        resolve(drain());
      };
      const onAbort = () => {
        cleanup();
        resolve([]);
      };
      const t = setTimeout(done, timeoutMs);
      p.waiters.add(done);
      signal?.addEventListener('abort', onAbort, { once: true });
    });
  }

  // ---- misc ------------------------------------------------------------------------------
  touch(): void {
    this.lastActivity = this.clock.now();
  }

  private sinceCreated(): number {
    return this.clock.now() - this.createdAt;
  }

  private sinceStart(): number {
    return Math.floor((this.clock.now() - (this.startedAt ?? this.clock.now())) / 1000);
  }
}
