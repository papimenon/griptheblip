/**
 * LLM player: an agent with ZERO built-in knowledge of the game. It is given only "Work together." and four neutral
 * tools (observe / press / say / wait_for_update), and has to talk to its partner and experiment.
 *
 *   npm run bot -- --strategy llm --create --name Ada            # prints the join code, then plays
 *   npm run bot -- --strategy llm --code ABCD --name Bo --verbose
 *   npx tsx scripts/llm-player.ts --code ABCD --provider claude-cli
 *
 * Options: --url --key --code | --create --preset easy|standard|hard --name
 *          --provider anthropic|claude-cli   (default: anthropic if ANTHROPIC_API_KEY is set, else claude-cli)
 *          --model <id>                      (default claude-sonnet-5-5 for anthropic; the CLI's own default otherwise)
 *          --max-turns 60  --max-seconds 300  --verbose  --transcript <file under data/transcripts>
 *
 * The transcript (every model message, tool call, result and chat line) goes to data/transcripts/<name>-<code>.log.
 */
import { pathToFileURL } from 'node:url';
import { createBackend, pickProvider } from '../src/llm/model';
import { runLlmPlayer, type PlayerResult } from '../src/llm/player';
import { CODE_RE, confineTranscript, fileTranscript, transcriptPath } from '../src/llm/transcript';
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

export async function runLlmCli(args: Args): Promise<PlayerResult> {
  const baseUrl = String(args.url ?? process.env.GTB_URL ?? 'http://localhost:3000');
  const apiKey = String(args.key ?? process.env.GTB_API_KEY ?? 'dev-key');
  const name = String(args.name ?? `Llm-${Math.floor(Math.random() * 1000)}`);
  // validate everything that touches the filesystem before any network call (including --create)
  if (typeof args.transcript === 'string') confineTranscript(args.transcript);
  let code = typeof args.code === 'string' ? args.code : '';
  if (args.create) {
    const m = await createMatch(baseUrl, String(args.preset ?? 'easy'));
    code = m.joinCode;
    console.log(`Created match ${m.matchId}.\nJoin code: ${code}\nSpectator link: ${baseUrl}/?spectate=${m.spectatorToken}\nStart a second player with: npm run bot -- --strategy llm --code ${code}`);
  }
  if (!code) throw new Error('pass --code <JOINCODE> or --create');
  if (!CODE_RE.test(code)) throw new Error('invalid join code (only letters, digits, _ and - are allowed)');
  const provider = pickProvider(typeof args.provider === 'string' ? args.provider : undefined);
  const model = createBackend(provider, typeof args.model === 'string' ? args.model : undefined);
  const file = typeof args.transcript === 'string' ? confineTranscript(args.transcript) : transcriptPath(name, code);
  const transcript = fileTranscript(file, !!args.verbose);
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
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runLlmCli(parseArgs(process.argv.slice(2))).catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
