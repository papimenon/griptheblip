import { randomBytes, randomInt } from 'node:crypto';
import { buildConfig, type ConfigOverrides, type GameConfig, type PresetName } from '../shared/config';
import { ApiError } from './errors';
import { Match, systemClock, type Clock } from './match';

/** No I, L, O, 0, 1: codes get read aloud and typed by hand. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export type CodeError = 'not_found' | 'expired' | 'consumed';

export interface CreateMatchOptions {
  preset?: PresetName;
  /** host toggle: overrides the preset's chat default */
  chat?: boolean;
  overrides?: ConfigOverrides;
  seed?: number;
}

export interface ManagerOptions {
  clock?: Clock;
  logDir?: string | null;
  autoTick?: boolean;
  /** end matches with no activity for this long (ms) */
  idleTimeoutMs?: number;
  /** cap on lobby + running matches (creation quota) */
  maxActiveMatches?: number;
  /** ended matches kept in memory for log/replay access */
  maxEndedMatches?: number;
  endedRetentionMs?: number;
  /** override join-code generation (tests) */
  codeGenerator?: (length: number) => string;
  /** seat grace period for players who disconnect before the match starts (ms) */
  lobbyGraceMs?: number;
}

/** In-memory match storage with join-code lifecycle (single match per code, 15 min expiry). */
export class MatchManager {
  private readonly matches = new Map<string, Match>();
  private readonly codes = new Map<string, string>();
  private readonly spectators = new Map<string, string>();
  private readonly clock: Clock;
  private readonly opts: ManagerOptions;

  constructor(opts: ManagerOptions = {}) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
  }

  create(o: CreateMatchOptions = {}): Match {
    this.evictEnded();
    const active = [...this.matches.values()].filter((m) => m.status !== 'ended').length;
    if (active >= (this.opts.maxActiveMatches ?? 200)) {
      throw new ApiError(429, 'too_many_matches', 'The server is at its match limit. Try again later.');
    }
    const overrides: ConfigOverrides = { ...(o.overrides ?? {}) };
    const cfg: GameConfig = buildConfig(o.preset ?? 'standard', overrides);
    if (o.chat !== undefined) cfg.chat.enabled = o.chat;
    const match = new Match({
      joinCode: this.newCode(cfg.joinCode.length),
      cfg,
      seed: o.seed ?? ((Math.random() * 0xffffffff) >>> 0),
      clock: this.clock,
      logDir: this.opts.logDir ?? null,
      autoTick: this.opts.autoTick ?? true,
      lobbyGraceMs: this.opts.lobbyGraceMs,
      id: randomBytes(12).toString('hex'),
    });
    this.matches.set(match.id, match);
    this.codes.set(match.joinCode, match.id);
    this.spectators.set(match.spectatorToken, match.id);
    return match;
  }

  private newCode(length: number): string {
    for (let i = 0; i < 1000; i++) {
      let c = '';
      if (this.opts.codeGenerator) c = this.opts.codeGenerator(length);
      else for (let j = 0; j < length; j++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      // a code is never reissued while any unfinished match still carries it, so a code names one match
      if (!this.codes.has(c) && !this.codeInUse(c)) return c;
    }
    throw new Error('could not allocate a join code');
  }

  private codeInUse(code: string): boolean {
    for (const m of this.matches.values()) if (m.joinCode === code && m.status !== 'ended') return true;
    return false;
  }

  expiresAt(m: Match): number {
    return m.createdAt + m.cfg.joinCode.ttlMs;
  }

  /**
   * Resolve a player join code to its (single) match. The code is an invitation for the two
   * player seats only: it expires after the TTL and is consumed once both seats are claimed.
   */
  resolveCode(code: string): { ok: true; match: Match } | { ok: false; error: CodeError } {
    const key = String(code ?? '').trim().toUpperCase();
    const id = this.codes.get(key);
    const match = id ? this.matches.get(id) : undefined;
    if (!match) return { ok: false, error: 'not_found' };
    if (this.clock.now() >= this.expiresAt(match)) {
      this.releaseCode(match);
      if (match.status === 'lobby') this.remove(match);
      return { ok: false, error: 'expired' };
    }
    if (match.status !== 'lobby' || match.players.length >= 2) {
      this.releaseCode(match);
      return { ok: false, error: 'consumed' };
    }
    return { ok: true, match };
  }

  /**
   * Drop a match's join code, but only if the code still belongs to it: once a code is consumed or
   * expired it can be re-issued to a newer match, which cleanup of the old one must not unregister.
   */
  private releaseCode(m: Match): void {
    if (this.codes.get(m.joinCode) === m.id) this.codes.delete(m.joinCode);
  }

  /** Spectators use their own capability, never the player code. */
  resolveSpectator(token: string): Match | null {
    const id = this.spectators.get(String(token ?? ''));
    const match = id ? this.matches.get(id) : undefined;
    return match && match.status !== 'ended' ? match : null;
  }

  /**
   * Find the match a player join code names, for watching. Codes are unique among unfinished
   * matches (see newCode), so this agrees with `resolveCode`. A lobby match honours the same
   * expiry as joining; once running it can be watched until it ends.
   */
  resolveMatchByCode(code: string): Match | null {
    const c = String(code ?? '').trim().toUpperCase();
    for (const m of this.matches.values()) {
      if (m.joinCode !== c || m.status === 'ended') continue;
      if (m.status === 'lobby' && this.clock.now() >= this.expiresAt(m)) continue;
      return m;
    }
    return null;
  }

  private remove(m: Match): void {
    this.matches.delete(m.id);
    this.releaseCode(m);
    if (this.spectators.get(m.spectatorToken) === m.id) this.spectators.delete(m.spectatorToken);
    m.dispose();
  }

  /** Retention: drop ended matches past their retention time, then the oldest beyond the cap. */
  evictEnded(): number {
    const now = this.clock.now();
    const ttl = this.opts.endedRetentionMs ?? 60 * 60_000;
    const cap = this.opts.maxEndedMatches ?? 100;
    const ended = [...this.matches.values()].filter((m) => m.status === 'ended').sort((a, b) => (a.endedAt ?? 0) - (b.endedAt ?? 0));
    let n = 0;
    for (const m of ended) {
      const remaining = ended.length - n;
      if (now - (m.endedAt ?? now) >= ttl || remaining > cap) {
        this.remove(m);
        n++;
      }
    }
    return n;
  }

  get(id: string): Match | undefined {
    return this.matches.get(id);
  }

  /** Matches that have ended and are still held in memory. */
  endedMatches(): Match[] {
    return [...this.matches.values()].filter((m) => m.status === 'ended');
  }

  count(): number {
    return this.matches.size;
  }

  /** Drop expired codes / unstarted lobbies; end idle running matches; apply retention. */
  sweep(): number {
    const now = this.clock.now();
    let n = 0;
    for (const m of [...this.matches.values()]) {
      if (now >= this.expiresAt(m)) this.releaseCode(m);
      if (m.status === 'lobby' && now >= this.expiresAt(m)) {
        this.remove(m);
        n++;
      } else if (m.status === 'running' && now - m.lastActivity >= (this.opts.idleTimeoutMs ?? 10 * 60_000)) {
        m.abandon();
        n++;
      }
    }
    return n + this.evictEnded();
  }

  shutdown(): void {
    for (const m of this.matches.values()) m.dispose();
  }
}
