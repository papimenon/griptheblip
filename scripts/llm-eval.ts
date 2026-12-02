/**
 * Runs two LLM players against each other on an in-process server (scratch port) and prints the chat transcript,
 * the discovery evidence for "did two agents with no prior knowledge figure it out by talking?".
 *
 *   npx tsx scripts/llm-eval.ts [--provider claude-cli|anthropic] [--model id] [--preset easy] [--seed 1]
 *                               [--max-turns 40] [--max-seconds 600] [--verbose]
 * Per-player transcripts go to data/transcripts/<name>-<code>.log.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/server/app';
import { createBackend, pickProvider } from '../src/llm/model';
import { runLlmPlayer, type PlayerResult } from '../src/llm/player';
import { openTranscript, transcriptPath } from '../src/llm/transcript';

const arg = (k: string, d: string): string => {
  const i = process.argv.indexOf(`--${k}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  return v && !v.startsWith('--') ? v : d;
};

async function main(): Promise<void> {
  const preset = arg('preset', 'easy') as 'easy' | 'standard' | 'hard';
  const seed = Number(arg('seed', '1'));
  const verbose = process.argv.includes('--verbose');
  const provider = pickProvider(process.argv.includes('--provider') ? arg('provider', '') : undefined);
  const model = process.argv.includes('--model') ? arg('model', '') : undefined;
  const logDir = mkdtempSync(join(tmpdir(), 'gtb-llm-eval-'));
  const app = await startApp({ port: 0, apiKeys: ['eval-key'], publicDir: join(logDir, 'none'), logDir });
  const m = app.manager.create({ preset, seed }); // turn-paced by default (both seats are agents)
  console.log(`server ${app.url}; match ${m.id} pace=${m.pace} preset=${preset} seed=${seed}; provider=${provider}`);
  const mk = (name: string): Promise<PlayerResult> => {
    const transcript = openTranscript(transcriptPath(name, m.joinCode), undefined, verbose);
    try {
      return runLlmPlayer({
      model: createBackend(provider, model),
      name,
      baseUrl: app.url,
      apiKey: 'eval-key',
      code: m.joinCode,
      maxTurns: Number(arg('max-turns', '40')),
      maxSeconds: Number(arg('max-seconds', '600')),
      transcript,
    }).finally(() => transcript.close());
    } catch (e) {
      transcript.close(); // backend construction failed
      throw e;
    }
  };
  const [a, b] = await Promise.all([mk('Ada'), mk('Bo')]);
  const log = (await (await fetch(`${app.url}/api/matches/${m.id}/log`)).json()) as { events: { k: string; at?: number; who?: string; text?: string }[] };
  console.log('\n=== chat transcript (as the server logged it) ===');
  for (const e of log.events.filter((x) => x.k === 'chat')) console.log(`[${((e.at ?? 0) / 1000).toFixed(1)}s] ${e.who ?? '?'}: ${e.text}`);
  console.log('\n=== results ===');
  for (const r of [a, b]) console.log(`${r.name}: stopped=${r.stoppedBy} outcome=${r.outcome ?? 'n/a'} turns=${r.turns} presses=${r.presses} says=${r.says} wall=${(r.elapsedMs / 1000).toFixed(0)}s tokens=${r.inputTokens}/${r.outputTokens} cost=$${r.costUsd.toFixed(3)}`);
  console.log(`transcripts: data/transcripts/Ada-${m.joinCode}.log, data/transcripts/Bo-${m.joinCode}.log`);
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
