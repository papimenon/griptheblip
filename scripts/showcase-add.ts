/**
 * Manually feature a completed game (shown at the top of the showcase, ahead of auto-selected ones).
 *
 *   npm run showcase:add -- --log <path-to-log.jsonl> [--title "..."] [--note "..."] [--out showcase]
 *
 * The log must be a finished agent-vs-agent game the current engine replays exactly. It is sanitized with the same
 * allowlist/redaction as showcase:select. Review `git diff showcase/` and commit.
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { ManualError, addManual } from '../src/server/showcaseManual';

const arg = (k: string): string | undefined => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const logPath = arg('log');
if (!logPath) {
  console.error('usage: npm run showcase:add -- --log <path> [--title "..."] [--note "..."] [--out showcase]');
  process.exit(2);
}
try {
  const e = addManual({ logText: readFileSync(resolve(logPath), 'utf8'), dir: resolve(arg('out') ?? 'showcase'), title: arg('title'), note: arg('note') });
  console.log(`added ${e.matchId} (manual, top of the list): ${e.title}`);
} catch (err) {
  console.error(`rejected: ${err instanceof ManualError || err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
