import { readdir, readFile, stat } from 'node:fs/promises';
import { join } from 'node:path';
import type { ParticipantKind } from '../shared/types';
import type { LogLine } from './eventLog';

/** Pairs need at least this many finished games to be ranked (fewer = "provisional"). */
export const DEFAULT_MIN_GAMES = 3;

export interface SeatIdentity {
  name: string;
  /** part of the leaderboard's internal pair key (never filtered or shown); also used for showcase curation */
  kind: ParticipantKind;
}

/** One finished (won or lost) match, reduced to what the leaderboard needs. */
export interface MatchRecord {
  matchId: string;
  difficulty: string | null;
  seats: [SeatIdentity, SeatIdentity];
  won: boolean;
  /** time to catch (grip) in ms; only for wins */
  timeToWinMs: number | null;
}

export interface PairStats {
  /** 1-based; ties share a rank (1,1,3). null while below the minimum-games threshold. */
  rank: number | null;
  /** Stable unordered-pair key (opaque; JSON-encoded sorted identities). */
  key: string;
  players: [SeatIdentity, SeatIdentity];
  games: number;
  wins: number;
  losses: number;
  winRate: number;
  bestTimeMs: number | null;
  /** mean time-to-catch, full precision (round for display only) */
  avgTimeMs: number | null;
  qualified: boolean;
}

export interface LeaderboardOptions {
  minGames?: number;
  difficulty?: string;
}

export const ANONYMOUS = 'Anonymous';

/** Normalise a seat from a log's `start` line. Old logs may lack name/kind: they become anonymous humans. */
export function seatIdentity(raw: unknown): SeatIdentity {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as { name?: unknown; kind?: unknown };
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 40) : '';
  return { name: name || ANONYMOUS, kind: r.kind === 'agent' ? 'agent' : 'human' };
}

/**
 * JSON-encoded so no name can forge another identity's key (no delimiter to collide on). Kind is part of the
 * key so a human and an agent sharing a name are not merged; it is never exposed as a filter or label.
 */
const idKey = (s: SeatIdentity): string => JSON.stringify([s.name.toLowerCase(), s.kind]);

/** Unordered: the same two identities give the same key whichever seat they sat in. */
export function pairKey(a: SeatIdentity, b: SeatIdentity): string {
  return JSON.stringify([idKey(a), idKey(b)].sort());
}

/** Reduce one match's log lines to a record, or null if it never finished as a win/loss (lobby, abandoned, malformed). */
export function recordFromLog(lines: readonly LogLine[]): MatchRecord | null {
  const meta = lines.find((l) => l.k === 'meta') as { matchId?: unknown; config?: { preset?: unknown } } | undefined;
  const start = lines.find((l) => l.k === 'start') as { seats?: Record<string, unknown> | null } | undefined;
  const end = lines.find((l) => l.k === 'end') as { result?: unknown; timeToWinMs?: unknown} | undefined;
  if (!start?.seats || typeof start.seats !== 'object' || !end) return null;
  if (end.result !== 'win' && end.result !== 'lost') return null;
  const isObj = (v: unknown): boolean => typeof v === 'object' && v !== null && !Array.isArray(v);
  if (!isObj(start.seats.X) || !isObj(start.seats.Y)) return null;
  const won = end.result === 'win';
  const t = typeof end.timeToWinMs === 'number' && Number.isFinite(end.timeToWinMs) && end.timeToWinMs > 0 ? end.timeToWinMs : null;
  return {
    matchId: typeof meta?.matchId === 'string' ? meta.matchId : '',
    difficulty: typeof meta?.config?.preset === 'string' ? meta.config.preset : null,
    seats: [seatIdentity(start.seats.X), seatIdentity(start.seats.Y)],
    won,
    timeToWinMs: won ? t : null,
  };
}

/**
 * Aggregate records into ranked per-pair stats.
 *
 * Ranking: pairs with at least `minGames` games are ranked first, ordered by win rate (desc), then
 * average time-to-catch (asc), then best time (asc), then more games, then name. Pairs below the
 * threshold follow, unranked (`rank: null`), by the same order. Pairs whose stats are fully tied
 * share a rank. Pairs with no wins sort after those with wins at equal win rate (null time = last).
 */
export function aggregate(records: readonly MatchRecord[], opts: LeaderboardOptions = {}): PairStats[] {
  const minGames = Math.max(1, Math.floor(opts.minGames ?? DEFAULT_MIN_GAMES));
  const seen = new Set<string>();
  const acc = new Map<string, { players: [SeatIdentity, SeatIdentity]; games: number; wins: number; timed: number; sum: number; best: number }>();

  for (const r of records) {
    if (r.matchId) {
      if (seen.has(r.matchId)) continue; // the same match from disk and memory
      seen.add(r.matchId);
    }
    if (opts.difficulty && r.difficulty !== opts.difficulty) continue;
    const key = pairKey(r.seats[0], r.seats[1]);
    let e = acc.get(key);
    if (!e) {
      const sorted = [...r.seats].sort((a, b) => idKey(a).localeCompare(idKey(b))) as [SeatIdentity, SeatIdentity];
      e = { players: sorted, games: 0, wins: 0, timed: 0, sum: 0, best: Infinity };
      acc.set(key, e);
    }
    e.games++;
    if (r.won) {
      e.wins++;
      if (r.timeToWinMs !== null) {
        e.timed++;
        e.sum += r.timeToWinMs;
        e.best = Math.min(e.best, r.timeToWinMs);
      }
    }
  }

  const rows: PairStats[] = [...acc.entries()].map(([key, e]) => ({
    rank: null,
    key,
    players: e.players,
    games: e.games,
    wins: e.wins,
    losses: e.games - e.wins,
    winRate: e.wins / e.games,
    bestTimeMs: e.timed ? e.best : null,
    avgTimeMs: e.timed ? e.sum / e.timed : null,
    qualified: e.games >= minGames,
  }));

  const t = (v: number | null) => v ?? Infinity;
  const cmp = (a: PairStats, b: PairStats): number =>
    Number(b.qualified) - Number(a.qualified) ||
    b.winRate - a.winRate ||
    t(a.avgTimeMs) - t(b.avgTimeMs) ||
    t(a.bestTimeMs) - t(b.bestTimeMs) ||
    b.games - a.games ||
    a.key.localeCompare(b.key);
  rows.sort(cmp);

  // Ties (identical on every ranking field except the name) share a rank.
  const tied = (a: PairStats, b: PairStats) =>
    a.qualified === b.qualified && a.winRate === b.winRate && t(a.avgTimeMs) === t(b.avgTimeMs) && t(a.bestTimeMs) === t(b.bestTimeMs) && a.games === b.games;
  rows.forEach((row, i) => {
    if (!row.qualified) return;
    const prev = rows[i - 1];
    row.rank = prev && prev.rank !== null && tied(prev, row) ? prev.rank : i + 1;
  });
  return rows;
}

/** Parse a JSONL match log; unreadable lines are skipped (a crashed match may leave a torn last line). */
export function parseJsonl(text: string): LogLine[] {
  const out: LogLine[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const v = JSON.parse(line) as unknown;
      if (typeof v === 'object' && v !== null && typeof (v as LogLine).k === 'string') out.push(v as LogLine);
    } catch {
      /* skip torn line */
    }
  }
  return out;
}

/** Reads finished-match records from a log directory, re-parsing only files that changed. */
export class LogDirReader {
  private readonly cache = new Map<string, { sig: string; rec: MatchRecord | null }>();

  constructor(private readonly dir: string | null) {}

  private inflight: Promise<MatchRecord[]> | null = null;

  /** Concurrent callers share one directory scan. */
  read(): Promise<MatchRecord[]> {
    if (!this.inflight) this.inflight = this.scan().finally(() => (this.inflight = null));
    return this.inflight;
  }

  private async scan(): Promise<MatchRecord[]> {
    if (!this.dir) return [];
    let names: string[];
    try {
      names = (await readdir(this.dir)).filter((n) => n.endsWith('.jsonl'));
    } catch {
      return [];
    }
    const live = new Set(names);
    for (const k of this.cache.keys()) if (!live.has(k)) this.cache.delete(k);
    const out: MatchRecord[] = [];
    for (const name of names) {
      const path = join(this.dir, name);
      try {
        const s = await stat(path);
        const sig = `${s.size}:${s.mtimeMs}`;
        let c = this.cache.get(name);
        if (!c || c.sig !== sig) {
          const rec = recordFromLog(parseJsonl(await readFile(path, 'utf8')));
          if (rec && !rec.matchId) rec.matchId = name.replace(/\.jsonl$/, '');
          c = { sig, rec };
          this.cache.set(name, c);
        }
        if (c.rec) out.push(c.rec);
      } catch {
        /* unreadable file: skip */
      }
    }
    return out;
  }
}
