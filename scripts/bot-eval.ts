/**
 * Evaluation harness: plays N seeded matches between two bots on an in-process server (scratch port) and prints
 * the win rate. The bots talk to it over the real HTTP agent API; only the harness reaches into the server to
 * pin the seed (the public API has no seed parameter).
 *
 *   npx tsx scripts/bot-eval.ts --preset standard --seeds 10 [--strategy explore|scripted] [--verbose]
 */
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/server/app';
import { runBot, type BotResult, type Strategy } from './bot-agent';

const arg = (k: string, d: string): string => {
  const i = process.argv.indexOf(`--${k}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v && !v.startsWith('--') ? v : d;
};

async function main(): Promise<void> {
  const preset = arg('preset', 'standard') as 'easy' | 'standard' | 'hard';
  const n = Number(arg('seeds', '10'));
  const first = Number(arg('first', '1'));
  const strategy = arg('strategy', 'explore') as Strategy;
  const parallel = Math.max(1, Number(arg('parallel', '1')));
  const out = arg('out', '');
  const verbose = process.argv.includes('--verbose');
  const logDir = mkdtempSync(join(tmpdir(), 'gtb-eval-'));
  const app = await startApp({ port: Number(arg('port', '0')), apiKeys: ['eval-key'], publicDir: join(logDir, 'none'), logDir });
  console.log(`server on ${app.url}  preset=${preset} strategy=${strategy} seeds=${first}..${first + n - 1}`);
  const rows: { seed: number; outcome: string; round?: number; playS?: number; wallS: number; presses: number; chat: number; consumed: number }[] = [];
  const transcripts: string[] = [];
  const seeds = Array.from({ length: n }, (_, i) => first + i);
  const runSeed = async (seed: number): Promise<void> => {
    const m = app.manager.create({ preset, seed });
    const t0 = Date.now();
    const lines: string[] = [];
    const mk = (name: string) =>
      runBot({
        baseUrl: app.url,
        apiKey: 'eval-key',
        name,
        code: m.joinCode,
        strategy,
        maxSeconds: 400,
        log: process.env.GTB_TRACE ? (l) => console.log(l) : undefined,
        transcript: (l) => {
          lines.push(l);
          if (verbose) console.log(l);
        },
      });
    const [a, b] = (await Promise.all([mk('Ada'), mk('Bo')])) as [BotResult, BotResult];
    rows.push({
      seed,
      outcome: a.outcome,
      round: a.roundsPlayed,
      playS: a.timeToWinS,
      wallS: (Date.now() - t0) / 1000,
      presses: a.presses + b.presses,
      chat: (a.chatSent?.length ?? 0) + (b.chatSent?.length ?? 0),
      consumed: (a.consumed?.length ?? 0) + (b.consumed?.length ?? 0),
    });
    transcripts.push(`===== seed ${seed} (${a.outcome}) =====\n${lines.join('\n')}`);
    console.log(`seed ${seed}: ${a.outcome}${a.roundsPlayed ? ` round ${a.roundsPlayed}` : ''}${a.timeToWinS ? ` play ${a.timeToWinS}s` : ''} wall ${(Date.now() - t0) / 1000}s presses ${a.presses + b.presses}`);
  };
  for (let i = 0; i < seeds.length; i += parallel) await Promise.all(seeds.slice(i, i + parallel).map(runSeed));
  rows.sort((x, y) => x.seed - y.seed);
  const wins = rows.filter((r) => r.outcome === 'win').length;
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  console.log(
    `\n${preset}/${strategy}: ${wins}/${rows.length} wins; mean play time to win ${avg(rows.filter((r) => r.playS).map((r) => r.playS as number)).toFixed(1)}s; mean wall ${avg(rows.map((r) => r.wallS)).toFixed(1)}s; wins in round 1: ${rows.filter((r) => r.outcome === 'win' && r.round === 1).length}`,
  );
  if (out) writeFileSync(out, transcripts.join('\n\n'));
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
