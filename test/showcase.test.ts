import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startApp, type App } from '../src/server/app';
import type { LogLine } from '../src/server/eventLog';
import { Engine } from '../src/engine/engine';
import { buildConfig } from '../src/shared/config';
import { parseJsonl } from '../src/server/leaderboard';
import { ManualError, addManual, removeManual } from '../src/server/showcaseManual';
import { blurbFor, extractGame, redact, sanitizeLog, scoreGame, selectTop, verifyReplay, type Extracted, type ShowcaseManifest } from '../src/server/showcase';

const agent = (n: string, who: string) => ({ who, name: n, kind: 'agent' });
interface Opts {
  id?: string;
  texts?: [string, string][]; // [seat, text]
  result?: 'win' | 'lost';
  kinds?: ['agent' | 'human', 'agent' | 'human'];
  round?: number;
}
const log = (o: Opts = {}): LogLine[] => {
  const kinds = o.kinds ?? ['agent', 'agent'];
  return [
    { k: 'meta', matchId: o.id ?? 'm1', seed: 1, config: { preset: 'easy' } },
    { k: 'start', pace: 'turn', seats: { X: { ...agent('Ada', 'p1'), kind: kinds[0] }, Y: { ...agent('Bo', 'p2'), kind: kinds[1] } } },
    ...(o.texts ?? []).map(([seat, text], i) => ({ k: 'chat', tick: 10 + i, who: seat === 'X' ? 'p1' : 'p2', seat, text })),
    { k: 'end', result: o.result ?? 'win', round: o.round ?? 1, roundsTotal: 3, playedMs: 60000, timeToWinMs: 60000, failedRounds: 0 },
  ];
};
const game = (o: Opts): Extracted => extractGame(log(o)) as Extracted;

const argument: [string, string][] = [
  ['X', 'Press A now!'],
  ['Y', 'No, that is wrong. Why did you press A?'],
  ['X', "But I told you to wait. Don't press again."],
  ['Y', "That's not what happened, you keep changing the plan?"],
  ['X', "Sorry, you're right. Let's try again, okay?"],
  ['Y', 'Thanks, got it. Perfect, that works.'],
];
const greetings: [string, string][] = [['X', 'Hi, Ada here.'], ['Y', 'Hi, Bo here.']];

describe('extractGame (qualification)', () => {
  it('accepts a finished agent-vs-agent game with chat', () => {
    const g = extractGame(log({ texts: greetings }));
    expect(g).toMatchObject({ matchId: 'm1', difficulty: 'easy', pace: 'turn' });
    expect(g?.chat.map((c) => c.name)).toEqual(['Ada', 'Bo']);
  });
  it('rejects games with a human seat', () => {
    expect(extractGame(log({ texts: greetings, kinds: ['agent', 'human'] }))).toBeNull();
    expect(extractGame(log({ texts: greetings, kinds: ['human', 'human'] }))).toBeNull();
  });
  it('rejects games with fewer than two chat messages, unfinished games, and unsafe ids', () => {
    expect(extractGame(log({ texts: [['X', 'hello']] }))).toBeNull();
    expect(extractGame(log())).toBeNull();
    expect(extractGame(log({ texts: greetings }).filter((l) => l.k !== 'end'))).toBeNull();
    expect(extractGame(log({ texts: greetings, id: '../etc/passwd' }))).toBeNull();
  });
});

describe('scoreGame', () => {
  it('is deterministic', () => {
    expect(scoreGame(game({ texts: argument }))).toEqual(scoreGame(game({ texts: argument })));
  });
  it('scores a heated, resolved argument above bare greetings', () => {
    const hot = scoreGame(game({ texts: argument }));
    const cold = scoreGame(game({ texts: greetings }));
    expect(hot.score).toBeGreaterThan(cold.score);
    expect(hot.signals.disagreements).toBeGreaterThan(0);
    expect(hot.signals.clashes).toBeGreaterThan(0);
    expect(hot.signals.questions).toBeGreaterThan(0);
    expect(hot.signals.reconciled).toBe(true);
    expect(cold.signals).toMatchObject({ disagreements: 0, clashes: 0, questions: 0, reconciled: false });
  });
  it('stays within 0-100 and saturates', () => {
    const many: [string, string][] = Array.from({ length: 300 }, (_, i) => [i % 2 ? 'X' : 'Y', 'No, why? That is wrong, but actually stop! ' + i]);
    const s = scoreGame(game({ texts: many, result: 'lost' })).score;
    expect(s).toBeGreaterThan(0);
    expect(s).toBeLessThanOrEqual(100);
  });
  it('prefers a late win after failed rounds to a quick win', () => {
    const late = scoreGame(game({ texts: greetings, round: 3 })).signals.drama;
    const quick = scoreGame(game({ texts: greetings, round: 1 })).signals.drama;
    expect(late).toBeGreaterThan(quick);
  });
  it('excerpts the most heated window', () => {
    const texts: [string, string][] = [['X', 'hi'], ['Y', 'hello'], ['X', 'ok'], ['Y', 'fine'], ...argument.slice(0, 4)];
    const { best } = scoreGame(game({ texts }));
    expect(best[0]).toBeGreaterThanOrEqual(2);
  });
});

describe('selectTop', () => {
  it('ranks by score, caps at n, de-duplicates ids, and breaks ties by id', () => {
    const a = game({ id: 'b', texts: greetings });
    const b = game({ id: 'a', texts: greetings });
    const hot = game({ id: 'hot', texts: argument });
    const picks = selectTop([a, b, hot, game({ id: 'a', texts: greetings })], 3);
    expect(picks.map((p) => p.matchId)).toEqual(['hot', 'a', 'b']);
    expect(selectTop([a, b, hot], 1)).toHaveLength(1);
    expect(selectTop([], 10)).toEqual([]);
  });
  it('is independent of input order', () => {
    const gs = [game({ id: 'x', texts: greetings }), game({ id: 'y', texts: argument }), game({ id: 'z', texts: argument.slice(0, 3) })];
    expect(selectTop(gs)).toEqual(selectTop([...gs].reverse()));
  });
});

describe('redaction', () => {
  it('scrubs emails, links, keys and long tokens', () => {
    const t = redact('mail me at bob@example.com, see https://x.io/a?k=1 key sk-abcdefghijklmnopqrstuvwx Bearer abcdefghijklmnop1234');
    expect(t).not.toMatch(/example\.com|x\.io|sk-abc|abcdefghijklmnop1234/);
  });
  it('sanitizeLog drops joins and redacts chat and names', () => {
    const lines: LogLine[] = [
      { k: 'join', who: 'p1', name: 'Ada' },
      { k: 'start', seats: { X: { who: 'p1', name: 'ada@corp.com', kind: 'agent' } } },
      { k: 'chat', text: 'ping me ada@corp.com' },
    ];
    const out = JSON.stringify(sanitizeLog(lines));
    expect(out).not.toContain('corp.com');
    expect(out).not.toContain('"join"');
  });
});

describe('showcase endpoints', () => {
  let app: App;
  let dir: string;
  const get = (p: string) => fetch(app.url + p);
  beforeAll(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gtb-showcase-'));
    mkdirSync(join(dir, 'matches'));
    const featured = log({ id: 'feat1', texts: argument });
    const [entry] = selectTop([game({ id: 'feat1', texts: argument })]);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, selection: { method: 'x', scanned: 1, qualifying: 1, wanted: 10, note: 'n' }, games: [entry] }));
    writeFileSync(join(dir, 'matches', 'feat1.jsonl'), featured.map((l) => JSON.stringify(l)).join('\n') + '\n');
    // present on disk but NOT in the manifest
    writeFileSync(join(dir, 'matches', 'secret1.jsonl'), log({ id: 'secret1', texts: greetings }).map((l) => JSON.stringify(l)).join('\n') + '\n');
    writeFileSync(join(dir, 'outside.jsonl'), '{"k":"meta"}\n');
    app = await startApp({ port: 0, apiKeys: ['k'], publicDir: join(dir, 'none'), showcaseDir: dir });
  });
  afterAll(async () => app.close());

  it('lists the manifest publicly', async () => {
    const r = await get('/api/showcase');
    expect(r.status).toBe(200);
    const j = (await r.json()) as { games: { matchId: string; excerpt: unknown[] }[] };
    expect(j.games.map((g) => g.matchId)).toEqual(['feat1']);
    expect(j.games[0]?.excerpt.length).toBeGreaterThan(0);
  });
  it('serves the log of a featured match without auth', async () => {
    const r = await get('/api/showcase/feat1/log');
    expect(r.status).toBe(200);
    const j = (await r.json()) as { matchId: string; events: LogLine[] };
    expect(j.matchId).toBe('feat1');
    expect(j.events.some((e) => e.k === 'chat')).toBe(true);
  });
  it('rejects ids that are not in the manifest, even if the file exists', async () => {
    expect((await get('/api/showcase/secret1/log')).status).toBe(404);
    expect((await get('/api/showcase/nope/log')).status).toBe(404);
  });
  it('rejects traversal attempts', async () => {
    for (const p of ['/api/showcase/..%2foutside/log', '/api/showcase/../outside/log', '/api/showcase/feat1%2f..%2f..%2foutside/log', '/api/showcase/feat1.jsonl/log']) {
      expect((await get(p)).status, p).toBeGreaterThanOrEqual(400);
    }
  });
  it('is read-only', async () => {
    expect((await fetch(app.url + '/api/showcase', { method: 'POST' })).status).toBe(404);
    expect((await fetch(app.url + '/api/showcase/feat1/log', { method: 'DELETE' })).status).toBe(404);
  });
  it('serves an empty showcase when no directory is configured', async () => {
    const a = await startApp({ port: 0, apiKeys: ['k'], publicDir: join(dir, 'none') });
    try {
      const j = (await (await fetch(a.url + '/api/showcase')).json()) as { games: unknown[] };
      expect(j.games).toEqual([]);
      expect((await fetch(a.url + '/api/showcase/feat1/log')).status).toBe(404);
    } finally {
      await a.close();
    }
  });
});

/** A genuine turn-paced game recorded by the current engine (all rounds fail), as a log. */
function recordedLoss(texts: [string, string][] = greetings): LogLine[] {
  const config = buildConfig('easy');
  const events: LogLine[] = [];
  const eng = new Engine(config, 7, 'turn', (e) => events.push(e as unknown as LogLine));
  for (let i = 0; i < 5000 && eng.phase !== 'lost' && eng.phase !== 'won'; i++) eng.simulateAction(i % 2 ? 'X' : 'Y', i % 3 ? 'A' : 'B', 300 + (i % 7) * 100);
  const chat = texts.map(([seat, text], i) => ({ k: 'chat', tick: 100 + i, who: seat === 'X' ? 'p1' : 'p2', seat, text }));
  return [
    { k: 'meta', matchId: 'rec1', seed: 7, config },
    { k: 'start', pace: 'turn', seats: { X: agent('Ada', 'p1'), Y: agent('Bo', 'p2') } },
    ...events,
    ...chat,
    { k: 'end', tick: eng.tickCount, result: eng.phase === 'won' ? 'win' : 'lost', round: 3, roundsTotal: 3, playedMs: 1, timeToWinMs: 0, failedRounds: 3 },
  ];
}

describe('verifyReplay', () => {
  it('accepts a log the current engine reproduces', () => {
    expect(verifyReplay(recordedLoss())).toBe(true);
  });
  it('rejects a log whose physics differ (older engine / altered config or seed)', () => {
    const l = recordedLoss();
    expect(verifyReplay(l.map((x) => (x.k === 'meta' ? { ...x, seed: 8 } : x)))).toBe(false);
    const oldCfg = l.map((x) => (x.k === 'meta' ? { ...x, config: { ...(x.config as object), blip: { radius: 1.5, speed: 12, wander: 1 } } } : x));
    expect(verifyReplay(oldCfg)).toBe(false);
  });
  it('rejects a log whose recorded outcome does not match', () => {
    expect(verifyReplay(recordedLoss().map((x) => (x.k === 'end' ? { ...x, result: 'win' } : x)))).toBe(false);
    expect(verifyReplay([])).toBe(false);
  });
  it('every committed featured log replays to its recorded outcome', () => {
    const dir = join(__dirname, '..', 'showcase');
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as ShowcaseManifest;
    for (const g of m.games) {
      const lines = parseJsonl(readFileSync(join(dir, 'matches', `${g.matchId}.jsonl`), 'utf8'));
      expect(verifyReplay(lines), g.matchId).toBe(true);
      const end = lines.find((l) => l.k === 'end');
      expect(end?.result, g.matchId).toBe(g.outcome.result);
    }
  });
});

describe('sanitization of selector output', () => {
  const leaky = (): LogLine[] =>
    recordedLoss([['X', 'mail me at ada@corp.com'], ['Y', 'my key is sk-abcdefghijklmnopqrstuvwx']]).map((l) =>
      l.k === 'start' ? { ...l, seats: { X: { ...agent('ada@corp.com', 'p1') }, Y: { ...agent('Bo sk-abcdefghijklmnopqrstuvwx', 'p2') } } } : l,
    );
  it('keeps emails and keys out of titles, blurbs, participants and excerpts', () => {
    const g = extractGame(leaky()) as Extracted;
    const out = JSON.stringify(selectTop([g]));
    expect(out).not.toMatch(/corp\.com|sk-abcdefghijkl/);
    expect(out).toContain('[email]');
  });
  it('sanitizeLog output matches the manifest redaction and drops unknown kinds/fields', () => {
    const lines: LogLine[] = [...leaky(), { k: 'secret', token: 'x' }, { k: 'meta', matchId: 'm', seed: 1, config: {}, createdAt: 123, apiKey: 'k' }];
    const out = sanitizeLog(lines);
    const text = JSON.stringify(out);
    expect(text).not.toMatch(/corp\.com|sk-abcdefghijkl|apiKey|createdAt|"secret"/);
    expect(out.every((l) => ['meta', 'start', 'chat', 'end'].includes(l.k) || 'tick' in l)).toBe(true);
    expect(verifyReplay(sanitizeLog(recordedLoss()))).toBe(true); // allowlist keeps everything replay needs
  });
});

describe('blurb ending', () => {
  const blurb = (texts: [string, string][]): string => {
    const g = game({ texts });
    return blurbFor(g, scoreGame(g).signals);
  };
  it('only claims agreement when the conversation ends on it', () => {
    expect(blurb([['X', 'No, wrong!'], ['Y', 'Okay.'], ['X', 'No, wrong!']])).not.toContain('ends on agreement');
    expect(blurb([['X', 'No, wrong!'], ['Y', 'Okay, sorry. Got it.']])).toContain('ends on agreement');
  });
});

describe('showcase:select CLI', () => {
  it('rejects an invalid --top before touching the output directory', () => {
    const out = mkdtempSync(join(tmpdir(), 'gtb-sel-'));
    mkdirSync(join(out, 'matches'));
    writeFileSync(join(out, 'matches', 'keep.jsonl'), 'x');
    for (const bad of ['0', '-3', 'abc', '2.5']) {
      const r = spawnSync('npx', ['tsx', 'scripts/showcase-select.ts', '--top', bad, '--out', out, '--src', out], { cwd: join(__dirname, '..'), encoding: 'utf8' });
      expect(r.status, bad).not.toBe(0);
      expect(existsSync(join(out, 'matches', 'keep.jsonl')), bad).toBe(true);
    }
  }, 60000);
});

describe('manual showcase entries', () => {
  const text = (lines: LogLine[]): string => lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  const rec = (id: string, seed: number, texts: [string, string][] = argument): LogLine[] =>
    recordedLoss(texts).map((l) => (l.k === 'meta' ? { ...l, matchId: id } : l));
  const tmp = (): string => mkdtempSync(join(tmpdir(), 'gtb-manual-'));
  const manifestOf = (dir: string): ShowcaseManifest => JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8')) as ShowcaseManifest;
  const at = (s: string): Date => new Date(s);

  it('adds a completed, replayable game as a manual entry with a sanitized log', () => {
    const dir = tmp();
    const e = addManual({ logText: text(rec('man1', 7)), dir, now: at('2026-01-01T00:00:00Z'), title: 'Mail ada@corp.com', note: 'see https://x.io/p' });
    expect(e).toMatchObject({ matchId: 'man1', manual: true, addedAt: '2026-01-01T00:00:00.000Z' });
    expect(e.title).toBe('Mail [email]');
    expect(e.note).toBe('see [link]');
    expect(manifestOf(dir).games.map((g) => g.matchId)).toEqual(['man1']);
    expect(verifyReplay(parseJsonl(readFileSync(join(dir, 'matches', 'man1.jsonl'), 'utf8')))).toBe(true);
  });

  it('redacts chat and names in the copied log', () => {
    const dir = tmp();
    const leaky = recordedLoss([['X', 'mail ada@corp.com'], ['Y', 'key sk-abcdefghijklmnopqrstuvwx']]).map((l) =>
      l.k === 'start' ? { ...l, seats: { X: agent('ada@corp.com', 'p1'), Y: agent('Bo', 'p2') } } : l,
    );
    addManual({ logText: text([...leaky, { k: 'join', who: 'p1', token: 'tok123' }]), dir });
    const body = readFileSync(join(dir, 'matches', 'rec1.jsonl'), 'utf8') + readFileSync(join(dir, 'manifest.json'), 'utf8');
    expect(body).not.toMatch(/corp\.com|sk-abcdefghijkl|"join"|tok123/);
  });

  it('lists manual entries first, newest manual first, ahead of auto ones', () => {
    const dir = tmp();
    mkdirSync(join(dir, 'matches'));
    const [auto] = selectTop([game({ id: 'auto1', texts: argument })]);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ version: 1, selection: { method: 'x', scanned: 1, qualifying: 1, wanted: 10, note: '' }, games: [auto] }));
    addManual({ logText: text(rec('old1', 7)), dir, now: at('2026-01-01T00:00:00Z') });
    addManual({ logText: text(rec('new1', 7)), dir, now: at('2026-02-01T00:00:00Z') });
    expect(manifestOf(dir).games.map((g) => g.matchId)).toEqual(['new1', 'old1', 'auto1']);
  });

  it('rejects duplicates, non-completed games, invalid logs and replay mismatches without writing', () => {
    const dir = tmp();
    addManual({ logText: text(rec('dup1', 7)), dir });
    expect(() => addManual({ logText: text(rec('dup1', 7)), dir })).toThrow(/already featured/);
    expect(() => addManual({ logText: text(rec('inprog', 7).filter((l) => l.k !== 'end')), dir })).toThrow(/not a completed game/);
    expect(() => addManual({ logText: 'not json at all', dir })).toThrow(ManualError);
    expect(() => addManual({ logText: text(rec('human1', 7).map((l) => (l.k === 'start' ? { ...l, seats: { X: { ...agent('A', 'p1'), kind: 'human' }, Y: agent('B', 'p2') } } : l))), dir })).toThrow(/does not qualify/);
    const bad = rec('bad1', 7).map((l) => (l.k === 'meta' ? { ...l, seed: 8 } : l));
    expect(() => addManual({ logText: text(bad), dir })).toThrow(/does not reproduce/);
    expect(manifestOf(dir).games.map((g) => g.matchId)).toEqual(['dup1']);
    expect(existsSync(join(dir, 'matches', 'bad1.jsonl'))).toBe(false);
  });

  it('removes only manual entries', () => {
    const dir = tmp();
    addManual({ logText: text(rec('rm1', 7)), dir });
    const m = manifestOf(dir);
    m.games.push({ ...(selectTop([game({ id: 'auto2', texts: argument })])[0] as ShowcaseManifest['games'][number]) });
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
    expect(() => removeManual(dir, 'auto2')).toThrow(/auto-selected/);
    expect(() => removeManual(dir, 'ghost')).toThrow(/not in the showcase/);
    removeManual(dir, 'rm1');
    expect(manifestOf(dir).games.map((g) => g.matchId)).toEqual(['auto2']);
    expect(existsSync(join(dir, 'matches', 'rm1.jsonl'))).toBe(false);
  });

  it('survives a showcase:select re-run and stays on top (CLI end to end)', () => {
    const dir = tmp();
    const src = tmp();
    const root = join(__dirname, '..');
    const run = (script: string, ...a: string[]) => spawnSync('npx', ['tsx', script, ...a], { cwd: root, encoding: 'utf8' });
    const logFile = join(src, 'cand.jsonl');
    writeFileSync(logFile, text(rec('cli1', 7)));
    const added = run('scripts/showcase-add.ts', '--log', logFile, '--out', dir, '--title', 'Hand picked');
    expect(added.status, added.stderr).toBe(0);
    expect(run('scripts/showcase-add.ts', '--log', logFile, '--out', dir).status).toBe(1); // duplicate
    // select from a source that contains a different, qualifying game (plus the manual one's own log)
    writeFileSync(join(src, 'auto9.jsonl'), text(rec('auto9', 7)));
    const sel = run('scripts/showcase-select.ts', '--src', src, '--out', dir);
    expect(sel.status, sel.stderr).toBe(0);
    const m = manifestOf(dir);
    expect(m.games.map((g) => g.matchId)).toEqual(['cli1', 'auto9']);
    expect(m.games[0]).toMatchObject({ manual: true, title: 'Hand picked' });
    expect(existsSync(join(dir, 'matches', 'cli1.jsonl'))).toBe(true);
    // a second run is stable, and the manual id is never duplicated as an auto pick
    expect(run('scripts/showcase-select.ts', '--src', src, '--out', dir).status).toBe(0);
    expect(manifestOf(dir).games.map((g) => g.matchId)).toEqual(['cli1', 'auto9']);
    expect(run('scripts/showcase-remove.ts', '--id', 'cli1', '--out', dir).status).toBe(0);
    expect(manifestOf(dir).games.map((g) => g.matchId)).toEqual(['auto9']);
  }, 120000);

  const snapshot = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    const walk = (d: string): void => {
      for (const n of readdirSync(d).sort()) {
        const f = join(d, n);
        if (statSync(f).isDirectory()) {
          out[f.slice(dir.length) + '/'] = '';
          walk(f);
        } else out[f.slice(dir.length)] = readFileSync(f, 'utf8');
      }
    };
    walk(dir);
    return out;
  };

  it('a failed add leaves the directory byte-identical (manifest rename or log write failing)', () => {
    const dir = tmp();
    addManual({ logText: text(rec('keep1', 7)), dir, now: at('2026-01-01T00:00:00Z') });
    const before = snapshot(dir);
    const boom = (): never => {
      throw new Error('disk full');
    };
    expect(() => addManual({ logText: text(rec('fail1', 7)), dir, io: { renameSync: boom } })).toThrow(/disk full/);
    expect(snapshot(dir)).toEqual(before);
    const realWrite = writeFileSync;
    let n = 0;
    const flaky = ((f: string, d: string) => {
      if (++n === 2) throw new Error('write failed'); // manifest staged, log write fails
      return realWrite(f, d);
    }) as typeof writeFileSync;
    expect(() => addManual({ logText: text(rec('fail2', 7)), dir, io: { writeFileSync: flaky } })).toThrow(/write failed/);
    expect(snapshot(dir)).toEqual(before);
    // failure on a fresh directory leaves no matches/ dir or tmp file behind either
    const fresh = tmp();
    expect(() => addManual({ logText: text(rec('fail3', 7)), dir: fresh, io: { renameSync: boom } })).toThrow(/disk full/);
    expect(snapshot(fresh)).toEqual({});
  });

  it('showcase:select with --top 1 keeps the manual entry untouched and fills the one auto slot independently', () => {
    const dir = tmp();
    const src = tmp();
    const run = (script: string, ...a: string[]) => spawnSync('npx', ['tsx', script, ...a], { cwd: join(__dirname, '..'), encoding: 'utf8' });
    const manualLog = join(src, 'manual-src.jsonl');
    writeFileSync(manualLog, text(rec('man-top', 7)));
    expect(run('scripts/showcase-add.ts', '--log', manualLog, '--out', dir).status).toBe(0);
    const manualBefore = readFileSync(join(dir, 'matches', 'man-top.jsonl'), 'utf8');
    const auto = tmp();
    for (const id of ['a1', 'a2', 'a3']) writeFileSync(join(auto, `${id}.jsonl`), text(rec(id, 7)));
    const sel = run('scripts/showcase-select.ts', '--src', auto, '--src', src, '--out', dir, '--top', '1');
    expect(sel.status, sel.stderr).toBe(0);
    const ids = manifestOf(dir).games.map((g) => g.matchId);
    expect(ids).toHaveLength(2);
    expect(ids[0]).toBe('man-top'); // the manual game is also in --src but is not re-picked as auto
    expect(manifestOf(dir).games.filter((g) => g.manual !== true)).toHaveLength(1);
    expect(readFileSync(join(dir, 'matches', 'man-top.jsonl'), 'utf8')).toBe(manualBefore);
    expect(readdirSync(join(dir, 'matches')).sort()).toEqual([...ids.map((i) => `${i}.jsonl`)].sort());
  }, 120000);

  it('showcase:select aborts without deleting anything when the existing manifest is malformed', () => {
    const dir = tmp();
    const src = tmp();
    const run = (script: string, ...a: string[]) => spawnSync('npx', ['tsx', script, ...a], { cwd: join(__dirname, '..'), encoding: 'utf8' });
    const logFile = join(src, 'm.jsonl');
    writeFileSync(logFile, text(rec('guard1', 7)));
    expect(run('scripts/showcase-add.ts', '--log', logFile, '--out', dir).status).toBe(0);
    writeFileSync(join(dir, 'manifest.json'), '{ not json');
    const before = snapshot(dir);
    const sel = run('scripts/showcase-select.ts', '--src', src, '--out', dir);
    expect(sel.status).toBe(1);
    expect(sel.stderr).toMatch(/aborting before changing anything/);
    expect(snapshot(dir)).toEqual(before);
    writeFileSync(join(dir, 'manifest.json'), '{"games": 5}'); // parses but is not a manifest
    const before2 = snapshot(dir);
    expect(run('scripts/showcase-select.ts', '--src', src, '--out', dir).status).toBe(1);
    expect(snapshot(dir)).toEqual(before2);
    // a missing manifest is fine
    const empty = tmp();
    expect(run('scripts/showcase-select.ts', '--src', src, '--out', empty).status).toBe(0);
  }, 120000);

  it('a pre-existing manifest.json.tmp (file or directory) is never touched, and a failed add still rolls back fully', () => {
    const boom = (): never => {
      throw new Error('rename failed');
    };
    for (const kind of ['file', 'dir'] as const) {
      const dir = tmp();
      addManual({ logText: text(rec('base1', 7)), dir, now: at('2026-01-01T00:00:00Z') });
      if (kind === 'file') writeFileSync(join(dir, 'manifest.json.tmp'), 'precious');
      else {
        mkdirSync(join(dir, 'manifest.json.tmp'));
        writeFileSync(join(dir, 'manifest.json.tmp', 'keep.txt'), 'precious');
      }
      const before = snapshot(dir);
      // success path with the colliding name present
      addManual({ logText: text(rec('ok-' + kind, 7)), dir, now: at('2026-02-01T00:00:00Z') });
      expect(existsSync(join(dir, 'manifest.json.tmp')), kind).toBe(true);
      expect(manifestOf(dir).games.map((g) => g.matchId)).toEqual(['ok-' + kind, 'base1']);
      // failure path
      const mid = snapshot(dir);
      expect(() => addManual({ logText: text(rec('bad-' + kind, 7)), dir, io: { renameSync: boom } })).toThrow(/rename failed/);
      expect(snapshot(dir), kind).toEqual(mid);
      expect(before['/manifest.json.tmp'] ?? before['/manifest.json.tmp/keep.txt']).toBe('precious');
      expect(mid['/manifest.json.tmp'] ?? mid['/manifest.json.tmp/keep.txt']).toBe('precious');
    }
    // fresh directory with a failing add: the matches/ dir we created is gone too
    const parent = tmp();
    const out = join(parent, 'made-by-add');
    expect(() => addManual({ logText: text(rec('bad2', 7)), dir: out, io: { renameSync: boom } })).toThrow(/rename failed/);
    expect(existsSync(out)).toBe(false);
  });

  it('strictly validates every manifest entry: select/add/remove abort and change nothing', () => {
    const run = (script: string, ...a: string[]) => spawnSync('npx', ['tsx', script, ...a], { cwd: join(__dirname, '..'), encoding: 'utf8' });
    const src = tmp();
    writeFileSync(join(src, 'm.jsonl'), text(rec('strict1', 7)));
    const cases: [string, (g: Record<string, unknown>) => unknown][] = [
      ['"manual": "true"', (g) => ({ ...g, manual: 'true' })],
      ['"manual": 1', (g) => ({ ...g, manual: 1 })],
      ['manual without addedAt', (g) => ({ ...g, addedAt: undefined })],
      ['bad addedAt', (g) => ({ ...g, addedAt: 'yesterday' })],
      ['unsafe matchId', (g) => ({ ...g, matchId: '../x' })],
      ['non-string title', (g) => ({ ...g, title: 5 })],
      ['non-string note', (g) => ({ ...g, note: {} })],
      ['entry not an object', () => 'oops'],
    ];
    for (const [label, mutate] of cases) {
      const dir = tmp();
      expect(run('scripts/showcase-add.ts', '--log', join(src, 'm.jsonl'), '--out', dir).status).toBe(0);
      const m = manifestOf(dir);
      m.games = [mutate(m.games[0] as unknown as Record<string, unknown>)] as ShowcaseManifest['games'];
      writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
      const before = snapshot(dir);
      const sel = run('scripts/showcase-select.ts', '--src', src, '--out', dir);
      expect(sel.status, label).toBe(1);
      expect(sel.stderr, label).toMatch(/aborting before changing anything/);
      expect(snapshot(dir), label).toEqual(before);
      expect(run('scripts/showcase-remove.ts', '--id', 'strict1', '--out', dir).status, label).toBe(1);
      expect(snapshot(dir), label).toEqual(before);
      expect(() => addManual({ logText: text(rec('other', 7)), dir }), label).toThrow(ManualError);
      expect(snapshot(dir), label).toEqual(before);
    }
    // duplicate ids in an existing manifest are also rejected
    const dir = tmp();
    addManual({ logText: text(rec('d1', 7)), dir });
    const m = manifestOf(dir);
    m.games.push(m.games[0] as ShowcaseManifest['games'][number]);
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
    expect(() => removeManual(dir, 'd1')).toThrow(/duplicates/);
  }, 240000);

  it('API serves manual entries first (even from an unsorted manifest), stays read-only, 404s unknown ids', async () => {
    const dir = tmp();
    mkdirSync(join(dir, 'matches'));
    const [auto] = selectTop([game({ id: 'auto3', texts: argument })]);
    addManual({ logText: text(rec('m-old', 7)), dir, now: at('2026-01-01T00:00:00Z') });
    addManual({ logText: text(rec('m-new', 7)), dir, now: at('2026-03-01T00:00:00Z') });
    const m = manifestOf(dir);
    m.games = [auto as ShowcaseManifest['games'][number], ...m.games.slice().reverse()]; // hand-edited, wrong order
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify(m));
    writeFileSync(join(dir, 'matches', 'auto3.jsonl'), text(log({ id: 'auto3', texts: argument })));
    const a = await startApp({ port: 0, apiKeys: ['k'], publicDir: join(dir, 'none'), showcaseDir: dir });
    try {
      const j = (await (await fetch(a.url + '/api/showcase')).json()) as ShowcaseManifest;
      expect(j.games.map((g) => g.matchId)).toEqual(['m-new', 'm-old', 'auto3']);
      expect(j.games[0]).toMatchObject({ manual: true });
      expect((await fetch(a.url + '/api/showcase/m-new/log')).status).toBe(200);
      expect((await fetch(a.url + '/api/showcase/unlisted/log')).status).toBe(404);
      for (const method of ['POST', 'PUT', 'DELETE'])
        for (const p of ['/api/showcase', '/api/showcase/m-new/log']) expect((await fetch(a.url + p, { method })).status, `${method} ${p}`).toBe(404);
    } finally {
      await a.close();
    }
  });
});
