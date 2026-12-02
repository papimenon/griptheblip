/**
 * LLM player: an agent with ZERO built-in knowledge of the game. It is given only "Work together." and four neutral
 * tools (observe / press / say / wait_for_update), and has to talk to its partner and experiment.
 *
 *   npm run bot -- --strategy llm --create --name Ada            # prints the join code, then plays
 *   npm run bot -- --strategy llm --code ABCD --name Bo --verbose
 *   npx tsx scripts/llm-player.ts --code ABCD --provider claude-cli
 *   npm run bot -- --strategy llm --provider codex-cli --code ABCD --name Bo --verbose   # a different vendor than the partner
 *
 * Options: --url --key --code | --create --preset easy|standard|hard --name
 *          --provider anthropic|claude-cli|codex-cli   (default: anthropic if ANTHROPIC_API_KEY is set, else claude-cli)
 *          --allow-codex-file-access   REQUIRED for --provider codex-cli (see README; or GTB_ALLOW_CODEX_TOOLS=1)
 *          --model <id>                      (default claude-sonnet-5-5 for anthropic; the CLI's own default otherwise)
 *          --max-turns 60  --max-seconds 300  --verbose  --transcript <file under data/transcripts>
 *
 * The transcript (every model message, tool call, result and chat line) goes to data/transcripts/<name>-<code>.log.
 */
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { assertProviderAllowed, codexAllowed, createBackend, pickProvider } from '../src/llm/model';
import { runLlmPlayer, type PlayerResult } from '../src/llm/player';
import { CODE_RE, confineTranscript, openTranscript, transcriptPath } from '../src/llm/transcript';
import { createMatch } from './bot-agent';

export type Args = Record<string, string | boolean>;

export function parseArgs(argv: string[]): Args {
  const out: Args = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i] as string;
    if (!a.startsWith('--')) continue;
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) out[a.slice(2)] = true;
    else {
      out[a.slice(2)] = next;
      i++;
    }
  }
  return out;
}

/** `opts.transcriptBase` exists for tests only (the CLI always uses ./data/transcripts). */
export async function runLlmCli(args: Args, opts: { transcriptBase?: string } = {}): Promise<PlayerResult> {
  const base = opts.transcriptBase ?? resolve('data/transcripts');
  const baseUrl = String(args.url ?? process.env.GTB_URL ?? 'http://localhost:3000');
  const apiKey = String(args.key ?? process.env.GTB_API_KEY ?? 'dev-key');
  const name = String(args.name ?? `Llm-${Math.floor(Math.random() * 1000)}`);
  // validate everything that touches the filesystem before any network call (including --create)
  if (typeof args.transcript === 'string') confineTranscript(args.transcript, base);
  const allowCodex = codexAllowed(args['allow-codex-file-access']);
  if (args.provider === 'codex-cli') assertProviderAllowed('codex-cli', allowCodex); // before any match is created
  let code = typeof args.code === 'string' ? args.code : '';
  if (args.create) {
    const m = await createMatch(baseUrl, String(args.preset ?? 'easy'));
    code = m.joinCode;
    console.log(`Created match ${m.matchId}.\nJoin code: ${code}\nSpectator link: ${baseUrl}/?spectate=${m.spectatorToken}\nStart a second player with: npm run bot -- --strategy llm --code ${code}`);
  }
  if (!code) throw new Error('pass --code <JOINCODE> or --create');
  if (!CODE_RE.test(code)) throw new Error('invalid join code (only letters, digits, _ and - are allowed)');
  // opened (symlink-safe, O_NOFOLLOW) before the model backend or any network call; also for the default path
  const file = typeof args.transcript === 'string' ? confineTranscript(args.transcript, base) : transcriptPath(name, code, base);
  const transcript = openTranscript(file, base, !!args.verbose);
  try {
    const provider = pickProvider(typeof args.provider === 'string' ? args.provider : undefined);
    const model = createBackend(provider, typeof args.model === 'string' ? args.model : undefined, allowCodex);
    console.log(`${name}: model ${model.name}; transcript ${file}${args.verbose ? '' : '  (add --verbose to print it live)'}`);
    const ac = new AbortController();
    process.once('SIGINT', () => ac.abort());
    const result = await runLlmPlayer({
      model,
      name,
      baseUrl,
      apiKey,
      code,
      maxTurns: Number(args['max-turns'] ?? 60),
      maxSeconds: Number(args['max-seconds'] ?? 300),
      signal: ac.signal,
      transcript,
    });
  console.log(JSON.stringify({ ...result, chatSent: result.chatSent.length }));
  return result;
  } finally {
    transcript.close(); // also on an invalid provider / backend construction error
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLlmCli(parseArgs(process.argv.slice(2))).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
