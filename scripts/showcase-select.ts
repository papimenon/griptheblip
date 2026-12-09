/**
 * Picks the most interesting agent-vs-agent games from logged matches and writes the curated showcase:
 *   showcase/manifest.json          title, blurb, score, outcome, participants, chat excerpt per game
 *   showcase/matches/<id>.jsonl     sanitized copy of each featured log (so replays work in production)
 *
 *   npm run showcase:select [-- --src data/matches --src other/dir --out showcase --top 10]
 *
 * Deterministic: the same logs always give the same manifest (no timestamps). Review the output before committing.
 */
import { mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseJsonl } from '../src/server/leaderboard';
import {
  MANIFEST_VERSION,
  SELECTION_METHOD,
  SHOWCASE_SIZE,
  extractGame,
  sanitizeLog,
  verifyReplay,
  selectTop,
  orderGames,
  type Extracted,
  type ShowcaseManifest,
} from '../src/server/showcase';
import { manualEntries } from '../src/server/showcaseManual';

const args = (k: string): string[] => process.argv.flatMap((a, i) => (a === `--${k}` && process.argv[i + 1] ? [process.argv[i + 1] as string] : []));
const srcs = args('src').length ? args('src') : ['data/matches'];
const out = resolve(args('out')[0] ?? 'showcase');
const top = Number(args('top')[0] ?? SHOWCASE_SIZE);
if (!Number.isInteger(top) || top < 1 || top > 1000) {
  console.error('--top must be a positive integer (1-1000)');
  process.exit(2);
}

// Manual entries (showcase:add) are carried over untouched and never compete for the auto slots.
let manual: ReturnType<typeof manualEntries>;
try {
  manual = manualEntries(out);
} catch (err) {
  console.error(`aborting before changing anything: cannot read the existing manifest in ${out}: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
const manualIds = new Set(manual.map((m) => m.matchId));
const games: Extracted[] = [];
const lines = new Map<string, ReturnType<typeof parseJsonl>>();
let scanned = 0;
let unreplayable = 0;
for (const src of srcs) {
  let names: string[] = [];
  try {
    names = readdirSync(resolve(src)).filter((n) => n.endsWith('.jsonl')).sort();
  } catch {
    console.warn(`skip: cannot read ${src}`);
  }
  for (const name of names) {
    scanned++;
    const parsed = parseJsonl(readFileSync(join(resolve(src), name), 'utf8'));
    const g = extractGame(parsed, name.replace(/\.jsonl$/, ''));
    if (!g || lines.has(g.matchId) || manualIds.has(g.matchId)) continue;
    if (!verifyReplay(parsed)) {
      unreplayable++; // recorded by an older engine: replaying it would show a game that never happened
      console.warn(`skip ${g.matchId}: the current engine does not reproduce this log`);
      continue;
    }
    games.push(g);
    lines.set(g.matchId, parsed);
  }
}

const picks = selectTop(games, top);
const note = [
  games.length < top ? `Only ${games.length} replayable qualifying game${games.length === 1 ? '' : 's'} existed when this was generated, so fewer than ${top} are featured.` : '',
  unreplayable ? `${unreplayable} otherwise-qualifying game${unreplayable === 1 ? ' was' : 's were'} left out: logged by an older engine version that can no longer be replayed exactly.` : '',
]
  .filter(Boolean)
  .join(' ');
const manifest: ShowcaseManifest = {
  version: MANIFEST_VERSION,
  selection: { method: SELECTION_METHOD, scanned, qualifying: games.length, wanted: top, note, unreplayable },
  games: orderGames([...manual, ...picks]),
};

const keep = new Set(manual.map((m) => `${m.matchId}.jsonl`));
mkdirSync(join(out, 'matches'), { recursive: true });
for (const f of readdirSync(join(out, 'matches'))) if (!keep.has(f)) rmSync(join(out, 'matches', f), { recursive: true, force: true });
for (const p of picks) {
  const body = sanitizeLog(lines.get(p.matchId) ?? []).map((l) => JSON.stringify(l)).join('\n') + '\n';
  writeFileSync(join(out, 'matches', `${p.matchId}.jsonl`), body);
}
writeFileSync(join(out, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');

console.log(`scanned ${scanned} logs, ${games.length} qualifying, featuring ${picks.length}${note ? `\n${note}` : ''}`);
if (manual.length) console.log(`kept ${manual.length} manual entr${manual.length === 1 ? 'y' : 'ies'} at the top`);
picks.forEach((p, i) => console.log(`${String(i + 1).padStart(2)}. ${p.score.toFixed(1).padStart(5)}  ${p.matchId}  ${p.title}`));
