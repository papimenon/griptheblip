import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, rmdirSync, writeFileSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import type { renameSync as RenameFn, writeFileSync as WriteFn } from 'node:fs';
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

const ID_RE = /^[\w-]+$/;
const bad = (what: string): never => {
  throw new ManualError(`invalid manifest: ${what}`);
};

/** Strictly validate an existing manifest (every entry) before anything is filtered or mutated. */
function validateManifest(v: unknown, file: string): ShowcaseManifest {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return bad(`${file} is not an object`);
  const m = v as Record<string, unknown>;
  if (!Array.isArray(m.games)) return bad(`${file} has no games array`);
  const seen = new Set<string>();
  m.games.forEach((g: unknown, i: number) => {
    if (typeof g !== 'object' || g === null || Array.isArray(g)) return bad(`games[${i}] is not an object`);
    const e = g as Record<string, unknown>;
    if (typeof e.matchId !== 'string' || !ID_RE.test(e.matchId)) return bad(`games[${i}].matchId is missing or unsafe`);
    if (seen.has(e.matchId)) return bad(`games[${i}] duplicates matchId ${e.matchId}`);
    seen.add(e.matchId);
    if (e.manual !== undefined && typeof e.manual !== 'boolean') return bad(`games[${i}] (${e.matchId}): "manual" must be a boolean, got ${JSON.stringify(e.manual)}`);
    if (e.manual === true && (typeof e.addedAt !== 'string' || !e.addedAt || Number.isNaN(Date.parse(e.addedAt)))) return bad(`games[${i}] (${e.matchId}): manual entry needs an ISO "addedAt"`);
    if (e.addedAt !== undefined && typeof e.addedAt !== 'string') return bad(`games[${i}] (${e.matchId}): "addedAt" must be a string`);
    if (e.note !== undefined && typeof e.note !== 'string') return bad(`games[${i}] (${e.matchId}): "note" must be a string`);
    if (typeof e.title !== 'string') return bad(`games[${i}] (${e.matchId}): "title" must be a string`);
  });
  return v as ShowcaseManifest;
}

export function readManifest(dir: string): ShowcaseManifest {
  const file = join(dir, 'manifest.json');
  if (!existsSync(file)) return emptyManifest();
  return validateManifest(JSON.parse(readFileSync(file, 'utf8')), file);
}

/** Run a cleanup step; a failure here must never skip the remaining steps or mask the original error. */
const attempt = (fn: () => void): void => {
  try {
    fn();
  } catch {
    /* best effort */
  }
};

/** A temp name nobody else owns, in the same directory (so the final rename is atomic). */
const tempFor = (file: string): string => `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;

function writeManifest(dir: string, m: ShowcaseManifest): void {
  const file = join(dir, 'manifest.json');
  const tmp = tempFor(file);
  try {
    writeFileSync(tmp, JSON.stringify({ ...m, games: orderGames(m.games) }, null, 2) + '\n', { flag: 'wx' });
    renameSync(tmp, file);
  } catch (e) {
    attempt(() => rmSync(tmp, { force: true }));
    throw e;
  }
}

export interface AddOptions {
  /** raw text of the completed game's log (JSONL) */
  logText: string;
  dir: string;
  title?: string;
  note?: string;
  now?: Date;
  /** test seam: replaces the fs writers used for the log and the manifest */
  io?: { writeFileSync?: typeof WriteFn; renameSync?: typeof RenameFn };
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

  // Stage the manifest first, then the log, then publish by rename; on any failure restore the previous state exactly.
  const write = o.io?.writeFileSync ?? writeFileSync;
  const rename = o.io?.renameSync ?? renameSync;
  const matchesDir = join(o.dir, 'matches');
  const logFile = join(matchesDir, `${g.matchId}.jsonl`);
  const manifestFile = join(o.dir, 'manifest.json');
  const hadDir = existsSync(o.dir);
  const hadMatchesDir = existsSync(matchesDir);
  const tmp = tempFor(manifestFile);
  const priorLog = existsSync(logFile) ? readFileSync(logFile) : null;
  const next: ShowcaseManifest = { ...manifest, games: orderGames([...manifest.games, entry]) };
  try {
    mkdirSync(matchesDir, { recursive: true });
    write(tmp, JSON.stringify(next, null, 2) + '\n', { flag: 'wx' }); // exclusive: never touches a file we did not create
    write(logFile, sanitizeLog(lines).map((l) => JSON.stringify(l)).join('\n') + '\n');
    rename(tmp, manifestFile);
  } catch (e) {
    // each step is independent: one failing cleanup must not skip the others
    attempt(() => rmSync(tmp, { force: true }));
    attempt(() => (priorLog ? writeFileSync(logFile, priorLog) : rmSync(logFile, { force: true })));
    if (!hadMatchesDir) attempt(() => rmSync(matchesDir, { recursive: true, force: true }));
    if (!hadDir) attempt(() => rmdirSync(o.dir)); // only if we created it, and rmdir refuses a non-empty one
    throw e;
  }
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

/**
 * Rebuild-time helper for showcase:select: the manual entries of an existing manifest. A missing manifest means
 * none; a manifest that exists but cannot be read or parsed throws, so the caller aborts before touching anything.
 */
export function manualEntries(dir: string): ShowcaseEntry[] {
  return readManifest(dir).games.filter((g) => g.manual === true); // readManifest already validated every entry
}
