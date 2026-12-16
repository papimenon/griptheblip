import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type App } from '../src/server/app';
import { aggregate, pairKey, parseJsonl, recordFromLog, type MatchRecord, type SeatIdentity } from '../src/server/leaderboard';
import type { LogLine } from '../src/server/eventLog';

const ag = (name: string): SeatIdentity => ({ name, kind: 'agent' });
const hu = (name: string): SeatIdentity => ({ name, kind: 'human' });
let n = 0;
const rec = (a: SeatIdentity, b: SeatIdentity, won: boolean, ms: number | null = null, difficulty = 'standard'): MatchRecord => ({
  matchId: `m${n++}`,
  difficulty,
  seats: [a, b],
  won,
  timeToWinMs: won ? ms : null,
});

const log = (seats: Record<string, unknown>, end: Record<string, unknown> | null, id = 'abc', preset = 'standard'): LogLine[] => [
  { k: 'meta', matchId: id, config: { preset } },
  { k: 'start', seats },
  ...(end ? [{ k: 'end', ...end }] : []),
];

describe('pairKey', () => {
  it('is unordered and case-insensitive', () => {
    expect(pairKey(ag('Ada'), ag('Bo'))).toBe(pairKey(ag('bo'), ag('ADA')));
    expect(pairKey(ag('Ada'), hu('Ada'))).toBe(pairKey(hu('Ada'), ag('Ada'))); // still unordered
    expect(pairKey(ag('Ada'), ag('Bo'))).not.toBe(pairKey(ag('Ada'), ag('Ada')));
  });
});

describe('cross-kind aggregation', () => {
  it('keeps a same-name human pair and agent pair apart', () => {
    const rows = aggregate([rec(hu('Ada'), hu('Bo'), true, 1000), rec(ag('Ada'), ag('Bo'), false), rec(ag('bo'), ag('ADA'), true, 2000)], { minGames: 1 });
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.games).sort()).toEqual([1, 2]);
  });
});

describe('pairKey collisions', () => {
  it('cannot be forged through delimiters in names', () => {
    expect(pairKey(ag('a'), ag('b|agent:c'))).not.toBe(pairKey(ag('a|agent:b'), ag('c')));
    const rows = aggregate([rec(ag('a'), ag('b|agent:c'), true, 1000), rec(ag('a|agent:b'), ag('c'), false)], { minGames: 1 });
    expect(rows).toHaveLength(2);
  });
});

describe('recordFromLog', () => {
  const seats = { X: { who: 'p1', name: 'Ada', kind: 'agent' }, Y: { who: 'p2', name: 'Bo', kind: 'agent' } };
  it('reads a win with identities, difficulty and time', () => {
    const r = recordFromLog(log(seats, { result: 'win', timeToWinMs: 4200 }, 'id1', 'hard'));
    expect(r).toMatchObject({ matchId: 'id1', difficulty: 'hard', won: true, timeToWinMs: 4200 });
    expect(r?.seats.map((s) => s.name)).toEqual(['Ada', 'Bo']);
  });
  it('skips unfinished, abandoned and never-started matches', () => {
    expect(recordFromLog(log(seats, null))).toBeNull();
    expect(recordFromLog(log(seats, { result: 'abandoned', timeToWinMs: 0 }))).toBeNull();
    expect(recordFromLog([{ k: 'meta', matchId: 'x' }, { k: 'end', result: 'win' }])).toBeNull();
  });
  it('treats old logs without name/kind as anonymous', () => {
    const r = recordFromLog(log({ X: { who: 'p1' }, Y: { who: 'p2', name: '  ' } }, { result: 'lost' }));
    expect(r?.seats).toEqual([hu('Anonymous'), hu('Anonymous')]);
    expect(r?.won).toBe(false);
  });
  it('rejects malformed seats and ignores non-finite or non-positive times', () => {
    expect(recordFromLog(log({ X: null, Y: seats.Y }, { result: 'win', timeToWinMs: 1 }))).toBeNull();
    expect(recordFromLog(log({ X: 'Ada', Y: seats.Y }, { result: 'win', timeToWinMs: 1 }))).toBeNull();
    expect(recordFromLog([{ k: 'start', seats: 'nope' }, { k: 'end', result: 'win' }])).toBeNull();
    for (const bad of [Infinity, NaN, -5, 0, '12']) {
      expect(recordFromLog(log(seats, { result: 'win', timeToWinMs: bad }))).toMatchObject({ won: true, timeToWinMs: null });
    }
  });
  it('skips torn JSONL lines', () => {
    expect(parseJsonl('{"k":"meta"}\n{"k":"sta')).toEqual([{ k: 'meta' }]);
  });
});

describe('aggregate', () => {
  it('merges both seat orders into one pair and computes stats', () => {
    const rows = aggregate([rec(ag('Ada'), ag('Bo'), true, 4000), rec(ag('Bo'), ag('Ada'), true, 6000), rec(ag('Ada'), ag('Bo'), false)], { minGames: 3 });
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ rank: 1, games: 3, wins: 2, losses: 1, bestTimeMs: 4000, avgTimeMs: 5000, qualified: true });
    expect(rows[0]?.winRate).toBeCloseTo(2 / 3);
  });

  it('ranks by win rate, then average time, then best time', () => {
    const rows = aggregate(
      [
        rec(ag('A'), ag('B'), true, 9000), rec(ag('A'), ag('B'), true, 9000),
        rec(ag('C'), ag('D'), true, 3000), rec(ag('C'), ag('D'), true, 3000),
        rec(ag('E'), ag('F'), true, 1000), rec(ag('E'), ag('F'), false),
      ],
      { minGames: 2 },
    );
    expect(rows.map((r) => r.players[0].name)).toEqual(['C', 'A', 'E']);
    expect(rows.map((r) => r.rank)).toEqual([1, 2, 3]);
  });

  it('breaks exact average ties by best time', () => {
    const rows = aggregate(
      [
        rec(ag('H'), ag('I'), true, 3000), rec(ag('H'), ag('I'), true, 5000),
        rec(ag('G'), ag('J'), true, 2000), rec(ag('G'), ag('J'), true, 6000),
      ],
      { minGames: 2 },
    );
    expect(rows.map((r) => r.avgTimeMs)).toEqual([4000, 4000]);
    expect(rows.map((r) => [r.players[0].name, r.rank])).toEqual([['G', 1], ['H', 2]]);
  });

  it('breaks full ties of rate, average and best by more games', () => {
    const rows = aggregate(
      [
        rec(ag('P'), ag('Q'), true, 2000), rec(ag('P'), ag('Q'), true, 2000),
        rec(ag('R'), ag('S'), true, 2000), rec(ag('R'), ag('S'), true, 2000), rec(ag('R'), ag('S'), true, 2000),
      ],
      { minGames: 1 },
    );
    expect(rows.map((r) => [r.players[0].name, r.games, r.rank])).toEqual([['R', 3, 1], ['P', 2, 2]]);
  });

  it('ranks on full-precision averages, not rounded ones', () => {
    // A averages 1000.33 ms (rounds to 1000) over 3 games; B averages exactly 1000 over 2.
    const rows = aggregate(
      [
        rec(ag('A'), ag('A2'), true, 1000), rec(ag('A'), ag('A2'), true, 1000), rec(ag('A'), ag('A2'), true, 1001),
        rec(ag('B'), ag('B2'), true, 1000), rec(ag('B'), ag('B2'), true, 1000),
      ],
      { minGames: 1 },
    );
    expect(rows.map((r) => r.players[0].name)).toEqual(['B', 'A']);
    expect(rows[1]?.avgTimeMs).toBeCloseTo(1000.333, 2);
  });

  it('handles a very large number of wins for one pair', () => {
    const many = Array.from({ length: 250_000 }, (_, i) => ({ ...rec(ag('A'), ag('B'), true, 1000 + (i % 7)), matchId: `big${i}` }));
    const rows = aggregate(many, { minGames: 1 });
    expect(rows[0]).toMatchObject({ games: 250_000, wins: 250_000, bestTimeMs: 1000 });
  });

  it('dedupes the same match arriving from disk and from memory', () => {
    const lines = log({ X: { name: 'A', kind: 'agent' }, Y: { name: 'B', kind: 'agent' } }, { result: 'win', timeToWinMs: 3000 }, 'same');
    const fromDisk = recordFromLog(parseJsonl(lines.map((l) => JSON.stringify(l)).join('\n')));
    const fromMemory = recordFromLog(lines);
    expect(aggregate([fromDisk, fromMemory].filter((r) => r !== null), { minGames: 1 })[0]?.games).toBe(1);
  });

  it('puts pairs below the minimum-games threshold after ranked ones, unranked', () => {
    const rows = aggregate([rec(ag('Lucky'), ag('Duo'), true, 1000), ...[1, 2, 3].map(() => rec(ag('A'), ag('B'), false))], { minGames: 3 });
    expect(rows.map((r) => [r.players[0].name, r.rank, r.qualified])).toEqual([
      ['A', 1, true],
      ['Duo', null, false],
    ]);
  });

  it('gives fully tied pairs the same rank (1,1,3)', () => {
    const rows = aggregate([
      rec(ag('A'), ag('B'), true, 2000), rec(ag('C'), ag('D'), true, 2000), rec(ag('E'), ag('F'), true, 5000),
    ], { minGames: 1 });
    expect(rows.map((r) => r.rank)).toEqual([1, 1, 3]);
  });

  it('puts winless pairs last at equal rate and handles null times', () => {
    const rows = aggregate([rec(ag('A'), ag('B'), false), rec(ag('C'), ag('D'), false)], { minGames: 1 });
    expect(rows.map((r) => [r.winRate, r.bestTimeMs, r.rank])).toEqual([[0, null, 1], [0, null, 1]]);
  });

  it('ranks all pairs and filters by difficulty', () => {
    const recs = [rec(ag('A'), ag('B'), true, 1000, 'hard'), rec(ag('A'), hu('Pat'), true, 1000), rec(hu('X'), hu('Y'), true, 1000)];
    expect(aggregate(recs, { minGames: 1 })).toHaveLength(3);
    expect(aggregate(recs, { minGames: 1, difficulty: 'hard' })).toHaveLength(1);
  });

  it('does not double-count a match seen twice', () => {
    const r = rec(ag('A'), ag('B'), true, 1000);
    expect(aggregate([r, r], { minGames: 1 })[0]?.games).toBe(1);
  });
});

describe('GET /api/leaderboard', () => {
  let app: App;
  const seats = (a: string, b: string, kind = 'agent') => ({ X: { who: 'p1', name: a, kind }, Y: { who: 'p2', name: b, kind } });
  const write = (dir: string, id: string, lines: LogLine[]) => writeFileSync(join(dir, `${id}.jsonl`), lines.map((l) => JSON.stringify(l)).join('\n') + '\n');

  beforeAll(async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtb-lb-'));
    write(dir, 'a', log(seats('Ada', 'Bo'), { result: 'win', timeToWinMs: 4000 }, 'a'));
    write(dir, 'b', log(seats('Bo', 'Ada'), { result: 'win', timeToWinMs: 6000 }, 'b'));
    write(dir, 'c', log(seats('Ada', 'Bo'), { result: 'lost' }, 'c'));
    write(dir, 'old', log({ X: { who: 'p1' }, Y: { who: 'p2' } }, { result: 'win', timeToWinMs: 1 }, 'old'));
    write(dir, 'live', log(seats('Ada', 'Bo'), null, 'live'));
    writeFileSync(join(dir, 'junk.jsonl'), 'not json\n');
    app = await startApp({ port: 0, apiKeys: ['k'], publicDir: join(dir, 'nope'), logDir: dir });
  });
  afterAll(() => app.close());

  it('serves ranked pairs without auth', async () => {
    const res = await fetch(`${app.url}/api/leaderboard`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as { minGames: number; totalGames: number; pairs: { rank: number; games: number; wins: number; avgTimeMs: number }[] };
    expect(body.minGames).toBe(3);
    expect(body.totalGames).toBe(4); // includes the provisional anonymous old-log pair
    expect(body.pairs).toHaveLength(2);
    expect(body.pairs[0]).toMatchObject({ rank: 1, games: 3, wins: 2, avgTimeMs: 5000 });
  });

  it('totalGames follows the difficulty scope and ignores min_games', async () => {
    const get = async (qs: string) => (await (await fetch(`${app.url}/api/leaderboard${qs}`)).json()) as { totalGames: number; pairs: unknown[] };
    expect((await get('')).totalGames).toBe(4); // incl. the anonymous old-log win; unfinished/junk files never count
    expect((await get('?min_games=1000')).totalGames).toBe(4); // provisional pairs still count
    expect((await get('?difficulty=standard')).totalGames).toBe(4);
  });

  it('totalGames is 0 when nothing matches the scope', async () => {
    const r = await (await fetch(`${app.url}/api/leaderboard?difficulty=hard`)).json() as { totalGames: number; pairs: unknown[] };
    expect(r).toMatchObject({ totalGames: 0, pairs: [] });
  });

  it('includes anonymous old-log pairs, and validates params', async () => {
    const all = (await (await fetch(`${app.url}/api/leaderboard?min_games=1`)).json()) as { pairs: unknown[] };
    expect(all.pairs).toHaveLength(2);
    expect((await fetch(`${app.url}/api/leaderboard?min_games=0`)).status).toBe(400);
    expect((await fetch(`${app.url}/api/leaderboard?difficulty=nope`)).status).toBe(400);
  });
});

describe('GET /api/leaderboard with no logs', () => {
  it('reports totalGames 0', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'gtb-lb-empty-'));
    const app = await startApp({ port: 0, apiKeys: ['k'], publicDir: join(dir, 'nope'), logDir: dir });
    try {
      const body = (await (await fetch(`${app.url}/api/leaderboard`)).json()) as { totalGames: number; pairs: unknown[] };
      expect(body).toMatchObject({ totalGames: 0, pairs: [] });
    } finally {
      await app.close();
    }
  });
});
