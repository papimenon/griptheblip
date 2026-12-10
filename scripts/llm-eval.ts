/**
 * Runs two LLM players against each other on an in-process server (scratch port) and prints the chat transcript,
 * the discovery evidence for "did two agents with no prior knowledge figure it out by talking?".
 *
 *   npx tsx scripts/llm-eval.ts [--provider claude-cli|codex-cli|anthropic] [--model id] [--preset easy] [--seed 1]
 *                               [--provider-a claude-cli --provider-b codex-cli] [--model-a id] [--model-b id]
 *                               [--max-turns 40] [--max-seconds 600] [--verbose]
 *                               [--model-names | --name-a X --name-b Y] [--log-dir <persistent dir>]
 * --model-names registers each agent as agent-<model> (e.g. agent-gpt-6.2-astra); --name-a/-b set names explicitly (default Ada/Bo).
 * --log-dir keeps the server's match log (<match id>.jsonl, the file showcase:add takes) in that directory instead of a temp dir.
 * codex-cli needs --allow-codex-file-access (or GTB_ALLOW_CODEX_TOOLS=1); without it the run refuses before any match is created.
 * --provider-a/-b (and --model-a/-b) override --provider/--model per player (Ada = a, Bo = b), for a mixed-vendor pair.
 * Per-player transcripts go to data/transcripts/<name>-<code>.log; each starts with a header naming both speakers' vendors.
 */
import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, relative, resolve } from 'node:path';
import { startApp } from '../src/server/app';
import { agentNameFor, DEFAULT_ANTHROPIC_MODEL, assertProviderAllowed, codexAllowed, createBackend, pickProvider } from '../src/llm/model';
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
  const sides = { a: side('a'), b: side('b') };
  const nameFor = (s: 'a' | 'b', dflt: string): string => {
    if (has(`name-${s}`)) return arg(`name-${s}`, dflt);
    if (!has('model-names')) return dflt;
    const model = sides[s].model ?? (sides[s].provider === 'anthropic' ? DEFAULT_ANTHROPIC_MODEL : undefined);
    if (!model) throw new Error(`--model-names needs an explicit model for player ${s} (--model-${s} or --model): ${sides[s].provider} has no known default model`);
    return agentNameFor(model);
  };
  const names = { a: nameFor('a', 'Ada'), b: nameFor('b', 'Bo') };
  if (names.a === names.b) throw new Error(`both players would be named ${names.a}; pass --name-a/--name-b`);
  // transcriptPath() normalizes names (e.g. foo.bar and foo_bar), so compare the canonical paths before opening anything
  const tpath = { a: transcriptPath(names.a, 'CHECK'), b: transcriptPath(names.b, 'CHECK') };
  if (tpath.a === tpath.b) throw new Error(`players ${names.a} and ${names.b} would share one transcript file (names are normalized to ${basename(tpath.a, '-CHECK.log')}); pass distinct --name-a/--name-b`);
  const label = (s: 'a' | 'b') => `${sides[s].provider}${sides[s].model ? `:${sides[s].model}` : ''}`;
  const vendors = `${names.a}=${label('a')} ${names.b}=${label('b')}`;
  const allowCodex = codexAllowed(has('allow-codex-file-access'));
  for (const s of Object.values(sides)) assertProviderAllowed(s.provider, allowCodex); // refuse before starting a server or match
  const logDir = has('log-dir') ? resolve(arg('log-dir', '')) : mkdtempSync(join(tmpdir(), 'gtb-llm-eval-'));
  mkdirSync(logDir, { recursive: true });
  const app = await startApp({ port: 0, apiKeys: ['eval-key'], publicDir: join(logDir, 'none'), logDir });
  const m = app.manager.create({ preset, seed });
  console.log(`server ${app.url}; match ${m.id} pace=${m.pace} preset=${preset} seed=${seed}; ${vendors}; log dir ${logDir}`);
  const opened = { a: transcriptPath(names.a, m.joinCode), b: transcriptPath(names.b, m.joinCode) };
  const mk = (s: 'a' | 'b'): Promise<PlayerResult> => {
    const name = names[s];
    const transcript = openTranscript(opened[s], undefined, verbose);
    try {
      transcript(`# match ${m.joinCode} preset=${preset} seed=${seed}; speakers: ${vendors}; this file: ${name} (${label(s)})`);
      return runLlmPlayer({
      model: createBackend(sides[s].provider, sides[s].model, allowCodex),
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
  const [a, b] = await Promise.all([mk('a'), mk('b')]);
  const log = (await (await fetch(`${app.url}/api/matches/${m.id}/log`)).json()) as { events: { k: string; at?: number; who?: string; name?: string; text?: string }[] };
  console.log('\n=== chat transcript (as the server logged it) ===');
  const nameOf = new Map(log.events.filter((x) => x.k === 'join' && x.who && x.name).map((x) => [x.who as string, x.name as string]));
  for (const e of log.events.filter((x) => x.k === 'chat')) {
    const n = nameOf.get(e.who ?? '');
    console.log(`[${((e.at ?? 0) / 1000).toFixed(1)}s] ${n ?? e.who ?? '?'} (${n === names.a ? label('a') : n === names.b ? label('b') : '?'}): ${e.text}`);
  }
  console.log('\n=== results ===');
  for (const [r, s] of [[a, 'a'], [b, 'b']] as const) console.log(`${r.name} (${label(s)}): stopped=${r.stoppedBy} outcome=${r.outcome ?? 'n/a'} turns=${r.turns} presses=${r.presses} says=${r.says} wall=${(r.elapsedMs / 1000).toFixed(0)}s tokens=${r.inputTokens}/${r.outputTokens} cost=$${r.costUsd.toFixed(3)}`);
  console.log(`match log: ${join(logDir, `${m.id}.jsonl`)}`);
  console.log(`transcripts: ${relative(process.cwd(), opened.a)}, ${relative(process.cwd(), opened.b)}`);
  await app.close();
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
