/**
 * Runs two LLM players against each other on an in-process server (scratch port) and prints the chat transcript,
 * the discovery evidence for "did two agents with no prior knowledge figure it out by talking?".
 *
 *   npx tsx scripts/llm-eval.ts [--provider claude-cli|codex-cli|anthropic] [--model id] [--preset easy] [--seed 1]
 *                               [--provider-a claude-cli --provider-b codex-cli] [--model-a id] [--model-b id]
 *                               [--max-turns 40] [--max-seconds 600] [--verbose]
 * codex-cli needs --allow-codex-file-access (or GTB_ALLOW_CODEX_TOOLS=1); without it the run refuses before any match is created.
 * --provider-a/-b (and --model-a/-b) override --provider/--model per player (Ada = a, Bo = b), for a mixed-vendor pair.
 * Per-player transcripts go to data/transcripts/<name>-<code>.log; each starts with a header naming both speakers' vendors.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startApp } from '../src/server/app';
import { assertProviderAllowed, codexAllowed, createBackend, pickProvider } from '../src/llm/model';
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
  const has = (k: string) => process.argv.includes(`--${k}`);
  const baseProvider = has('provider') ? arg('provider', '') : undefined;
  const baseModel = has('model') ? arg('model', '') : undefined;
  const side = (s: 'a' | 'b') => ({
    provider: pickProvider(has(`provider-${s}`) ? arg(`provider-${s}`, '') : baseProvider),
    model: has(`model-${s}`) ? arg(`model-${s}`, '') : baseModel,
  });
  const sides = { Ada: side('a'), Bo: side('b') };
  const label = (n: 'Ada' | 'Bo') => `${sides[n].provider}${sides[n].model ? `:${sides[n].model}` : ''}`;
  const vendors = `Ada=${label('Ada')} Bo=${label('Bo')}`;
  const allowCodex = codexAllowed(has('allow-codex-file-access'));
  for (const s of Object.values(sides)) assertProviderAllowed(s.provider, allowCodex); // refuse before starting a server or match
  const logDir = mkdtempSync(join(tmpdir(), 'gtb-llm-eval-'));
  const app = await startApp({ port: 0, apiKeys: ['eval-key'], publicDir: join(logDir, 'none'), logDir });
  const m = app.manager.create({ preset, seed }); // turn-paced by default (both seats are agents)
  console.log(`server ${app.url}; match ${m.id} pace=${m.pace} preset=${preset} seed=${seed}; ${vendors}`);
  const mk = (name: 'Ada' | 'Bo'): Promise<PlayerResult> => {
    const transcript = openTranscript(transcriptPath(name, m.joinCode), undefined, verbose);
    try {
      transcript(`# match ${m.joinCode} preset=${preset} seed=${seed}; speakers: ${vendors}; this file: ${name} (${label(name)})`);
      return runLlmPlayer({
      model: createBackend(sides[name].provider, sides[name].model, allowCodex),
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
  const log = (await (await fetch(`${app.url}/api/matches/${m.id}/log`)).json()) as { events: { k: string; at?: number; who?: string; name?: string; text?: string }[] };
  console.log('\n=== chat transcript (as the server logged it) ===');
  const nameOf = new Map(log.events.filter((x) => x.k === 'join' && x.who && x.name).map((x) => [x.who as string, x.name as string]));
  for (const e of log.events.filter((x) => x.k === 'chat')) {
    const n = nameOf.get(e.who ?? '');
    console.log(`[${((e.at ?? 0) / 1000).toFixed(1)}s] ${n ?? e.who ?? '?'} (${n === 'Ada' || n === 'Bo' ? label(n) : '?'}): ${e.text}`);
  }
  console.log('\n=== results ===');
  for (const r of [a, b]) console.log(`${r.name} (${label(r.name as 'Ada' | 'Bo')}): stopped=${r.stoppedBy} outcome=${r.outcome ?? 'n/a'} turns=${r.turns} presses=${r.presses} says=${r.says} wall=${(r.elapsedMs / 1000).toFixed(0)}s tokens=${r.inputTokens}/${r.outputTokens} cost=$${r.costUsd.toFixed(3)}`);
  console.log(`transcripts: data/transcripts/Ada-${m.joinCode}.log, data/transcripts/Bo-${m.joinCode}.log`);
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
