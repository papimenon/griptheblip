import { randomInt, randomUUID } from 'node:crypto';
import { buildConfig, type ConfigOverrides, type GameConfig, type PresetName } from '../shared/config';
import type { PaceChoice } from '../shared/types';
import { Match, systemClock, type Clock } from './match';

/** No I, L, O, 0, 1: codes get read aloud and typed by hand. */
export const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';

export type CodeError = 'not_found' | 'expired';

export interface CreateMatchOptions {
  preset?: PresetName;
  /** host toggle: overrides the preset's chat default */
  chat?: boolean;
  pace?: PaceChoice;
  overrides?: ConfigOverrides;
  seed?: number;
}

export interface ManagerOptions {
  clock?: Clock;
  logDir?: string | null;
  autoTick?: boolean;
  /** end matches with no activity for this long (ms) */
  idleTimeoutMs?: number;
}

/** In-memory match storage with join-code lifecycle (single match per code, 15 min expiry). */
export class MatchManager {
  private readonly matches = new Map<string, Match>();
  private readonly codes = new Map<string, string>();
  private readonly clock: Clock;
  private readonly opts: ManagerOptions;

  constructor(opts: ManagerOptions = {}) {
    this.opts = opts;
    this.clock = opts.clock ?? systemClock;
  }

  create(o: CreateMatchOptions = {}): Match {
    const overrides: ConfigOverrides = { ...(o.overrides ?? {}) };
    const cfg: GameConfig = buildConfig(o.preset ?? 'standard', overrides);
    if (o.chat !== undefined) cfg.chat.enabled = o.chat;
    const match = new Match({
      joinCode: this.newCode(cfg.joinCode.length),
      cfg,
      paceChoice: o.pace ?? 'auto',
      seed: o.seed ?? ((Math.random() * 0xffffffff) >>> 0),
      clock: this.clock,
      logDir: this.opts.logDir ?? null,
      autoTick: this.opts.autoTick ?? true,
      id: randomUUID().slice(0, 8),
    });
    this.matches.set(match.id, match);
    this.codes.set(match.joinCode, match.id);
    return match;
  }

  private newCode(length: number): string {
    for (let i = 0; i < 1000; i++) {
      let c = '';
      for (let j = 0; j < length; j++) c += CODE_ALPHABET[randomInt(CODE_ALPHABET.length)];
      if (!this.codes.has(c)) return c;
    }
    throw new Error('could not allocate a join code');
  }

  expiresAt(m: Match): number {
    return m.createdAt + m.cfg.joinCode.ttlMs;
  }

  /** Resolve a join code to its (single) match. Expired codes stop working but live matches go on. */
  resolveCode(code: string): { ok: true; match: Match } | { ok: false; error: CodeError } {
    const id = this.codes.get(String(code ?? '').trim().toUpperCase());
    const match = id ? this.matches.get(id) : undefined;
    if (!match) return { ok: false, error: 'not_found' };
    if (this.clock.now() >= this.expiresAt(match)) {
      this.codes.delete(match.joinCode);
      if (match.status === 'lobby') {
        this.matches.delete(match.id);
        match.dispose();
      }
      return { ok: false, error: 'expired' };
    }
    return { ok: true, match };
  }

  get(id: string): Match | undefined {
    return this.matches.get(id);
  }

  count(): number {
    return this.matches.size;
  }

  /** Drop expired codes / unstarted lobbies; end idle running matches. Returns number touched. */
  sweep(): number {
    const now = this.clock.now();
    let n = 0;
    for (const m of this.matches.values()) {
      if (now >= this.expiresAt(m)) this.codes.delete(m.joinCode);
      if (m.status === 'lobby' && now >= this.expiresAt(m)) {
        this.matches.delete(m.id);
        m.dispose();
        n++;
      } else if (m.status === 'running' && now - m.lastActivity >= (this.opts.idleTimeoutMs ?? 10 * 60_000)) {
        m.abandon();
        n++;
      }
    }
    return n;
  }

  shutdown(): void {
    for (const m of this.matches.values()) m.dispose();
  }
}
