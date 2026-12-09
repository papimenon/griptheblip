import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { PresetName } from '../shared/config';
import type { Match } from './match';
import type { MatchManager } from './matchManager';

/** What the house needs to put one bot in a seat. The default runs the exploring bot (scripts/bot-agent.ts). */
export type BotRunner = (o: { baseUrl: string; apiKey: string; name: string; code: string; maxSeconds: number }) => Promise<unknown>;

export interface HouseOptions {
  /** bots allowed to play at the same time; 0 turns the AI partner and the quick-match fallback off */
  maxBots: number;
  /** where the bot reaches this server's agent API (loopback), resolved once the server listens */
  baseUrl: () => string;
  /** how long a quick-match player waits for a stranger before the house seats a bot (ms, default 30 s) */
  quickFallbackMs?: number;
  /** a bot still alone in an unstarted match after this long gives its seat up (ms, default 90 s) */
  lobbyTimeoutMs?: number;
  /** called after every bot run ends with that run's own principal, so the server can drop exactly the registrations that run made */
  onBotDone?: (principal: string) => void;
  /** how often a quick-match lobby that is still waiting retries for a free bot (ms, default 2 s) */
  quickRetryMs?: number;
  /** display name the bots play under (default "House bot") */
  botName?: string;
  /** injectable for tests; default: the exploring bot over the agent HTTP API */
  run?: BotRunner;
  log?: (msg: string) => void;
}

const RUN_PRINCIPAL_PREFIX = 'house-run-';

/** A bot plays a whole match at most: 3 rounds of 3:00 plus countdowns, with margin. */
const BOT_MAX_SECONDS = 660;

/**
 * The "house": AI partners for visitors who arrive alone, and the quick-match queue that pairs strangers.
 *
 * House bots are ordinary agents. They play through the public agent HTTP API (the same seven verbs, rate limits and
 * views as any agent), authenticated with a key that exists only inside this process.
 */
export class HouseService {
  private active = 0;
  /** sha256(run token) -> that run's principal; an entry exists only while its run is playing */
  private readonly runTokens = new Map<string, string>();
  /** principals of the runs that are playing right now */
  private readonly livePrincipals = new Set<string>();
  /** at most one open quick-match lobby per difficulty */
  private readonly quick = new Map<PresetName, string>();
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly fallbackMs: number;
  private readonly lobbyTimeoutMs: number;
  private readonly name: string;
  private closed = false;

  constructor(
    private readonly manager: MatchManager,
    private readonly opts: HouseOptions,
  ) {
    this.fallbackMs = opts.quickFallbackMs ?? 30_000;
    this.lobbyTimeoutMs = opts.lobbyTimeoutMs ?? 90_000;
    this.name = opts.botName ?? 'House bot';
  }

  get enabled(): boolean {
    return this.opts.maxBots > 0;
  }

  /** whether a bot could take a seat right now */
  get available(): boolean {
    return !this.closed && this.active < this.opts.maxBots;
  }

  get activeBots(): number {
    return this.active;
  }

  get quickFallbackSeconds(): number | null {
    return this.enabled ? Math.round(this.fallbackMs / 1000) : null;
  }

  /** Put a house bot in the match's free seat. Returns false when every bot is busy. */
  seatBot(match: Match): boolean {
    if (!this.available) return false;
    this.active += 1;
    // Every run gets its own random credential and principal, valid only while the run plays. Nothing is derived from a
    // shared secret, so one run's credential says nothing about another's.
    const token = randomBytes(24).toString('hex');
    const principal = `${RUN_PRINCIPAL_PREFIX}${randomUUID()}`;
    this.runTokens.set(sha(token), principal);
    this.livePrincipals.add(principal);
    const run = this.opts.run ?? defaultRunner;
    void Promise.resolve()
      .then(() => run({ baseUrl: this.opts.baseUrl(), apiKey: token, name: this.name, code: match.joinCode, maxSeconds: BOT_MAX_SECONDS }))
      .catch((e: unknown) => {
        if (!this.closed) this.opts.log?.(`[house] bot in match ${match.id} stopped: ${e instanceof Error ? e.message : String(e)}`);
      })
      .finally(() => {
        this.active -= 1;
        this.runTokens.delete(sha(token)); // revoked the moment the run ends
        this.livePrincipals.delete(principal);
        try {
          this.opts.onBotDone?.(principal);
        } catch {
          /* cleanup is best effort */
        }
      });
    // Nobody came (a visitor who asked for a partner and left): give the seat up so the bot is free for someone else.
    // The bot's next call then fails with not_in_match, which ends its run and releases the slot.
    this.later(this.lobbyTimeoutMs, () => {
      if (match.status !== 'lobby') return;
      for (const p of match.players) if (p.kind === 'agent' && p.via === 'http' && p.name === this.name) match.leave(p);
    });
    return true;
  }

  /** Whether a principal may still act: every non-house principal always, a house run only while it plays. */
  principalLive(principal: string): boolean {
    return !principal.startsWith(RUN_PRINCIPAL_PREFIX) || this.livePrincipals.has(principal);
  }

  /** The principal a house-bot credential belongs to, or null if it was never issued or its run is over. */
  principalForKey(key: string): string | null {
    return this.runTokens.get(sha(key)) ?? null;
  }

  private later(ms: number, fn: () => void): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn();
    }, ms);
    t.unref?.();
    this.timers.add(t);
  }

  /**
   * Quick match: hand out the open lobby for this difficulty if there is one, otherwise create a new one with `create`.
   * A new lobby that still has a free seat after the fallback delay gets a house bot (when one is free).
   */
  quickMatch(preset: PresetName, create: () => Match): { match: Match; created: boolean } {
    const openId = this.quick.get(preset);
    const open = openId ? this.manager.get(openId) : undefined;
    if (open && open.status === 'lobby' && open.players.length < 2 && this.manager.resolveCode(open.joinCode).ok) {
      this.quick.delete(preset); // the second stranger takes it; the next one starts a new lobby
      return { match: open, created: false };
    }
    if (openId) this.quick.delete(preset);
    const match = create();
    this.quick.set(preset, match.id);
    if (this.enabled) {
      this.later(this.fallbackMs, () => this.fallback(preset, match));
    }
    return { match, created: true };
  }

  /**
   * The quick-match fallback. The lobby stays open (and handed out to the next stranger) until a bot really takes the
   * seat; when every bot is busy it retries, so a waiting player is not stranded.
   */
  private fallback(preset: PresetName, match: Match): void {
    const inQueue = this.quick.get(preset) === match.id;
    // Still the very same live match: registered with the manager, and its code resolves to it (not to a later reuse).
    const live = this.manager.get(match.id) === match && match.status === 'lobby';
    const r = live ? this.manager.resolveCode(match.joinCode) : null;
    if (!live || !r || !r.ok || r.match !== match || match.players.length > 1) {
      if (inQueue) this.quick.delete(preset);
      return; // a stranger joined, or the match started, ended, expired or was evicted
    }
    if (match.players.length === 0) {
      // Nobody is in it (yet): the creator's WebSocket may not have joined, or the lobby was handed to a caller whose join
      // is still on its way. Keep waiting until it ends, expires or is evicted (all checked above), so whoever sits down
      // alone still gets a bot.
    } else if (this.seatBot(match)) {
      if (inQueue) this.quick.delete(preset);
      return;
    }
    this.later(this.opts.quickRetryMs ?? 2000, () => this.fallback(preset, match));
  }

  close(): void {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.quick.clear();
    this.runTokens.clear();
    this.livePrincipals.clear();
  }
}

const sha = (t: string): string => createHash('sha256').update(t).digest('hex');

const defaultRunner: BotRunner = async (o) => {
  const { runBot } = await import('../../scripts/bot-agent');
  return runBot({ ...o, strategy: 'explore' });
};
