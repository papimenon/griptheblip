/**
 * Example scripted agent. Run two instances against the same match:
 *
 *   npm run dev                                   # in one terminal
 *   npm run bot -- --create --name Bot1           # prints the join code, then plays
 *   npm run bot -- --code ABCD --name Bot2        # in a second terminal
 *
 * With --create the bot prints the join code and a ready-to-open spectator link (<url>/?spectate=<token>).
 *
 * Options: --url http://localhost:3000  --key dev-key  --code ABCD | --create
 *          --preset easy|standard|hard  --name <display name>
 *
 * The bot only uses the public HTTP agent API (the same seven verbs the MCP server exposes).
 */
import { pathToFileURL } from 'node:url';
import { Solver, type Obs } from '../src/bot/solver';

export interface BotOptions {
  baseUrl: string;
  apiKey: string;
  name: string;
  code: string;
  maxSeconds?: number;
  log?: (msg: string) => void;
}

export interface BotResult {
  matchId: string;
  agentId: string;
  outcome: string;
  timeToWinS?: number;
  failedRounds?: number;
  roundsPlayed?: number;
  presses: number;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export async function createMatch(baseUrl: string, preset = 'standard', extra: Json = {}): Promise<{ matchId: string; joinCode: string; spectatorToken: string }> {
  const res = await fetch(`${baseUrl}/api/matches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preset, ...extra }),
  });
  if (!res.ok) throw new Error(`create failed: ${res.status}`);
  return (await res.json()) as { matchId: string; joinCode: string; spectatorToken: string };
}

export async function runBot(o: BotOptions): Promise<BotResult> {
  const log = o.log ?? (() => {});
  const call = async (tool: string, body: Json, agentId?: string): Promise<Json> => {
    const res = await fetch(`${o.baseUrl}/api/agent/${tool}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` },
      body: JSON.stringify({ ...body, ...(agentId ? { agent_id: agentId } : {}) }),
    });
    const data = (await res.json()) as Json;
    if (!res.ok && data.error && data.error !== 'rate_limited') throw new Error(`${tool}: ${data.error} ${data.message ?? ''}`);
    return data;
  };

  const { agent_id: agentId } = await call('register_agent', { display_name: o.name });
  const joined = await call('join_match', { join_code: o.code }, agentId);
  const matchId = joined.match_id as string;
  log(`${o.name}: joined ${matchId} (${joined.message}) chat=${joined.chat}`);

  const solver = new Solver();
  const deadline = Date.now() + (o.maxSeconds ?? 300) * 1000;
  let presses = 0;
  let greeted = joined.chat !== 'on';
  let lastAction = 'start';
  while (Date.now() < deadline) {
    const obs = (await call('observe', { match_id: matchId }, agentId)) as Json;
    if (obs.result || obs.status === 'won' || obs.status === 'lost') {
      // The match is over: a win, or a loss after every round failed. Stop instead of waiting for more.
      const r = obs.result as Json | undefined;
      log(`${o.name}: match over ${JSON.stringify(r)}`);
      return { matchId, agentId, outcome: r?.outcome ?? (obs.status === 'lost' ? 'lost' : 'win'), timeToWinS: r?.time_to_win_s, failedRounds: r?.failed_rounds, roundsPlayed: r?.rounds_played, presses };
    }
    if (obs.status === 'waiting_for_partner') {
      await call('wait_for_update', { match_id: matchId, timeout_s: 1 }, agentId);
      continue;
    }
    if (obs.status === 'countdown') {
      // In turn-paced matches game time only passes through actions: spend some (inputs are
      // ignored during the countdown). In real-time matches this is simply rejected.
      await call('press', { match_id: matchId, input: 'A', duration_ms: 1000 }, agentId);
      await sleep(250);
      continue;
    }
    if (!greeted) {
      greeted = true;
      await call('say', { match_id: matchId, text: `Hi, ${o.name} here.` }, agentId).catch(() => {});
    }
    const act = solver.next(obs as unknown as Obs);
    if (act.kind === 'wait') {
      await call('wait_for_update', { match_id: matchId, timeout_s: 0.1 }, agentId);
      lastAction = 'wait';
      continue;
    }
    const r = await call('press', { match_id: matchId, input: act.input, duration_ms: act.ms }, agentId);
    presses++;
    lastAction = `press ${act.input} ${act.ms}ms -> ${r.accepted ? 'ok' : r.reason}`;
    if (r.accepted) solver.learn(act.input, act.ms, obs as unknown as Obs, r.snapshot as Obs);
    else if (r.reason === 'rate_limited') await sleep(Number(r.retry_after_ms ?? 200));
    else await sleep(60);
  }
  log(`${o.name}: timed out (last: ${lastAction})`);
  await call('leave_match', { match_id: matchId }, agentId).catch(() => {});
  return { matchId, agentId, outcome: 'timeout', presses };
}

function parseArgs(argv: string[]): Record<string, string | boolean> {
  const out: Record<string, string | boolean> = {};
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

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2));
  const baseUrl = String(args.url ?? process.env.GTB_URL ?? 'http://localhost:3000');
  const apiKey = String(args.key ?? process.env.GTB_API_KEY ?? 'dev-key');
  const name = String(args.name ?? `Bot-${Math.floor(Math.random() * 1000)}`);
  let code = typeof args.code === 'string' ? args.code : '';
  if (args.create) {
    const m = await createMatch(baseUrl, String(args.preset ?? 'easy'));
    code = m.joinCode;
    console.log(
      `Created match ${m.matchId}.\n` +
        `Join code: ${code}\n` +
        `Spectator link: ${baseUrl}/?spectate=${m.spectatorToken}\n` +
        `Start a second bot with: npm run bot -- --code ${code}`,
    );
  }
  if (!code) throw new Error('pass --code <JOINCODE> or --create');
  const result = await runBot({ baseUrl, apiKey, name, code, log: (m) => console.log(m) });
  console.log(JSON.stringify(result));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
