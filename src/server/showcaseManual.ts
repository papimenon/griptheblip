import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseJsonl } from './leaderboard';
import {
  MANIFEST_VERSION,
  SELECTION_METHOD,
  SHOWCASE_SIZE,
  extractGame,
  orderGames,
  redact,
  sanitizeLog,
  scoreGame,
  toEntry,
  verifyReplay,
  type ShowcaseEntry,
  type ShowcaseManifest,
} from './showcase';

/**
 * Operator-added ("manual") featured replays. A manual entry is a normal manifest entry flagged `manual: true`
 * with an `addedAt` timestamp. They always sort ahead of auto-selected entries (newest first), and
 * `showcase:select` carries them over untouched. There is deliberately no network write path: these functions
 * are only reachable from the CLI scripts, which operate on the checked-in `showcase/` directory.
 */

export class ManualError extends Error {}

const MAX_TITLE = 120;
const MAX_NOTE = 500;
const clip = (t: string, n: number): string => (Array.from(t).length > n ? Array.from(t).slice(0, n - 1).join('') + '…' : t);

export function emptyManifest(): ShowcaseManifest {
  return { version: MANIFEST_VERSION, selection: { method: SELECTION_METHOD, scanned: 0, qualifying: 0, wanted: SHOWCASE_SIZE, note: '' }, games: [] };
}

export function readManifest(dir: string): ShowcaseManifest {
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) return emptyManifest();
  const parsed = JSON.parse(readFileSync(file, 'utf8')) as ShowcaseManifest;
  if (!parsed || !Array.isArray(parsed.games)) throw new ManualError(`${file} is not a showcase manifest`);
  return parsed;
}

function writeManifest(dir: string, m: ShowcaseManifest): void {
  const file = join(dir, 'manifest.json');
  writeFileSync(`${file}.tmp`, JSON.stringify({ ...m, games: orderGames(m.games) }, null, 2) + '\n');
  renameSync(`${file}.tmp`, file);
}

export interface AddOptions {
  /** raw text of the completed game's log (JSONL) */
  logText: string;
  dir: string;
  title?: string;
  note?: string;
  now?: Date;
}

/** Validate, replay-verify, sanitize and record a completed game as a manual featured entry. Throws ManualError on any rejection. */
export function addManual(o: AddOptions): ShowcaseEntry {
  const lines = parseJsonl(o.logText);
  const end = lines.find((l) => l.k === 'end');
  if (!end || (end.result !== 'win' && end.result !== 'lost')) throw new ManualError('not a completed game: the log has no win/lost end line');
  const g = extractGame(lines);
  if (!g) throw new ManualError('log does not qualify: it needs two agent seats, at least 2 chat messages and a safe match id');
  if (!verifyReplay(lines)) throw new ManualError('the current engine does not reproduce this log (recorded by a different engine version, or altered)');

  const manifest = readManifest(o.dir);
  if (manifest.games.some((x) => x.matchId === g.matchId)) throw new ManualError(`${g.matchId} is already featured`);

  const entry: ShowcaseEntry = { ...toEntry(g, scoreGame(g)), manual: true, addedAt: (o.now ?? new Date()).toISOString() };
  if (o.title?.trim()) entry.title = clip(redact(o.title.trim()), MAX_TITLE);
  if (o.note?.trim()) entry.note = clip(redact(o.note.trim()), MAX_NOTE);

  mkdirSync(join(o.dir, 'matches'), { recursive: true });
  const body = sanitizeLog(lines).map((l) => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(join(o.dir, 'matches', `${g.matchId}.jsonl`), body);
  manifest.games.push(entry);
  writeManifest(o.dir, manifest);
  return entry;
}

/** Remove a manually added entry and its log. Auto-selected entries are managed by showcase:select, not here. */
export function removeManual(dir: string, id: string): void {
  if (!/^[\w-]+$/.test(id)) throw new ManualError('invalid id');
  const manifest = readManifest(dir);
  const found = manifest.games.find((g) => g.matchId === id);
  if (!found) throw new ManualError(`${id} is not in the showcase`);
  if (found.manual !== true) throw new ManualError(`${id} is auto-selected, not a manual entry; it is managed by showcase:select`);
  manifest.games = manifest.games.filter((g) => g.matchId !== id);
  writeManifest(dir, manifest);
  rmSync(join(dir, 'matches', `${id}.jsonl`), { force: true });
}

/** Rebuild-time helper for showcase:select: the manual entries of an existing manifest. */
export function manualEntries(dir: string): ShowcaseEntry[] {
  try {
    return readManifest(dir).games.filter((g) => g.manual === true && /^[\w-]+$/.test(g.matchId));
  } catch {
    return [];
  }
}
