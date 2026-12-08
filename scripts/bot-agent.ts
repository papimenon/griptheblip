/**
 * Example agents. Run two instances against the same match:
 *
 *   npm run dev                                   # in one terminal
 *   npm run bot -- --create --name Bot1           # prints the join code, then plays
 *   npm run bot -- --code ABCD --name Bot2        # in a second terminal
 *
 * With --create the bot prints the join code and a ready-to-open spectator link (<url>/?spectate=<token>).
 *
 * Options: --url http://localhost:3000  --key dev-key  --code ABCD | --create
 *          --preset easy|standard|hard  --name <display name>
 *          --strategy explore|scripted|llm  (default: explore; llm: see scripts/llm-player.ts, needs a model backend)
 *          --verbose                    print the "what I believe and why" trail live
 *          --transcript <file>          where to write the trail (default data/transcripts/<name>-<code>.log)
 *
 * Strategies:
 *   explore   (default) a discovery agent: knows nothing about the game, learns controls, floor and cues by
 *             experiment and coordinates through chat (src/bot/explorer.ts).
 *   scripted  the scripted BASELINE (src/bot/solver.ts): the objective is hard-coded. It is a server smoke test,
 *             NOT a discovery agent.
 *
 * Both only use the public HTTP agent API (the same seven verbs the MCP server exposes).
 */
import { mkdirSync, appendFileSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Explorer, type Decision } from '../src/bot/explorer';
import type { Snap } from '../src/bot/perception';
import { Solver, type Obs } from '../src/bot/solver';

export type Strategy = 'explore' | 'scripted';

export interface BotOptions {
  baseUrl: string;
  apiKey: string;
  name: string;
  code: string;
  maxSeconds?: number;
  log?: (msg: string) => void;
  /** default 'explore' */
  strategy?: Strategy;
  /** receives each line of the explorer's belief trail */
  transcript?: (line: string) => void;
}

/**
 * Client-side pacing for presses: a sliding window that lets at most `maxPerWindow` press requests out per `windowMs`
 * (default 4 per second, under the server's 5/s policy), so the bot stays inside the budget instead of finding it out by
 * being rejected. Presses under the budget go out immediately (no fixed spacing: a fixed gap shorter than the floor's
 * hold time lets one bot keep the floor and starve the other). Clock and sleep are injectable for tests.
 */
export class PressPacer {
  private readonly sent: number[] = [];
  constructor(
    private readonly maxPerWindow = 4,
    private readonly windowMs = 1000,
    private readonly now: () => number = Date.now,
    private readonly wait: (ms: number) => Promise<void> = sleep,
  ) {}
  /**
   * Waits (without reserving) until a press would be allowed. Callers do this BEFORE observing and deciding, so the
   * decision is made on a fresh snapshot instead of one that went stale while the press waited for its slot.
   */
  async ready(): Promise<void> {
    const t = this.now();
    const prior = this.sent[this.sent.length - this.maxPerWindow];
    if (prior !== undefined && prior + this.windowMs > t) await this.wait(prior + this.windowMs - t);
  }
  /** resolves when a press may be sent; reserves the slot synchronously so concurrent callers queue behind each other */
  async slot(): Promise<void> {
    const t = this.now();
    const prior = this.sent[this.sent.length - this.maxPerWindow];
    const at = prior === undefined ? t : Math.max(t, prior + this.windowMs);
    this.sent.push(at);
    if (this.sent.length > this.maxPerWindow * 4) this.sent.splice(0, this.sent.length - this.maxPerWindow * 4);
    if (at > t) await this.wait(at - t);
  }
}

export interface BotResult {
  /** presses the server rejected as rate_limited (0 in a normal run) */
  rateLimited?: number;
  matchId: string;
  agentId: string;
  outcome: string;
  timeToWinS?: number;
  failedRounds?: number;
  roundsPlayed?: number;
  presses: number;
  strategy?: Strategy;
  /** chat lines this bot sent (explore only) */
  chatSent?: string[];
  /** partner messages the bot parsed (explore only) */
  consumed?: { text: string; claims: { kind: string }[] }[];
  /** the explorer's closing summary of what it believed */
  beliefs?: string;
}

type Json = Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const isAbort = (e: unknown): boolean => e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
/** hard cap for best-effort cleanup calls (leave_match) and host-side helpers */
const CLEANUP_MS = 3000;

export async function createMatch(baseUrl: string, preset = 'standard', extra: Json = {}): Promise<{ matchId: string; joinCode: string; spectatorToken: string }> {
  const res = await fetch(`${baseUrl}/api/matches`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preset, ...extra }),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`create failed: ${res.status}`);
  return (await res.json()) as { matchId: string; joinCode: string; spectatorToken: string };
}

export async function runBot(o: BotOptions): Promise<BotResult> {
  const log = o.log ?? (() => {});
  const strategy = o.strategy ?? 'explore';
  const deadline = Date.now() + (o.maxSeconds ?? 300) * 1000;
  /** every request is aborted at the overall deadline (cleanup calls get their own short cap), so nothing can hang past it */
  const pacer = new PressPacer(process.env.GTB_PRESS_PER_S !== undefined ? Number(process.env.GTB_PRESS_PER_S) : 4); // env override is for ablation experiments only
  const stats = { rateLimited: 0 };
  const call = async (tool: string, body: Json, agentId?: string): Promise<Json> => {
    if (tool === 'press') await pacer.slot(); // every press, including deliberately provoked rejected ones
    const res = await fetch(`${o.baseUrl}/api/agent/${tool}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` },
      body: JSON.stringify({ ...body, ...(agentId ? { agent_id: agentId } : {}) }),
      signal: AbortSignal.timeout(tool === 'leave_match' ? CLEANUP_MS : Math.max(1, deadline - Date.now())),
    });
    const data = (await res.json()) as Json;
    if (tool === 'press' && data.reason === 'rate_limited') stats.rateLimited += 1;
    if (!res.ok && data.error && data.error !== 'rate_limited') throw new Error(`${tool}: ${data.error} ${data.message ?? ''}`);
    return data;
  };

  let agentId = '';
  let matchId = '';
  try {
    agentId = (await call('register_agent', { display_name: o.name })).agent_id as string;
    const joined = await call('join_match', { join_code: o.code }, agentId);
    matchId = joined.match_id as string;
    log(`${o.name}: joined ${matchId} (${joined.message}) chat=${joined.chat}`);
    const ctx: PlayCtx = { o, log, call, agentId, matchId, joined, deadline, pacer };
    const result = await (strategy === 'scripted' ? playScripted(ctx) : playExplore(ctx));
    return { ...result, rateLimited: stats.rateLimited };
  } catch (e) {
    // the deadline aborted an in-flight request: report a timeout instead of hanging or crashing
    if (!isAbort(e)) throw e;
    log(`${o.name}: deadline reached while a request was in flight`);
    if (matchId) await call('leave_match', { match_id: matchId }, agentId).catch(() => {});
    return { matchId, agentId, outcome: 'timeout', presses: 0, strategy, rateLimited: stats.rateLimited };
  }
}

type Call = (tool: string, body: Json, agentId?: string) => Promise<Json>;
interface PlayCtx {
  o: BotOptions;
  log: (m: string) => void;
  call: Call;
  agentId: string;
  matchId: string;
  joined: Json;
  deadline: number;
  pacer: PressPacer;
}

/** The scripted baseline: the objective is hard-coded in the Solver. */
async function playScripted({ o, log, call, agentId, matchId, joined, deadline }: PlayCtx): Promise<BotResult> {
  const solver = new Solver();
  let presses = 0;
  let greeted = joined.chat !== 'on';
  let lastAction = 'start';
  while (Date.now() < deadline) {
    const obs = (await call('observe', { match_id: matchId }, agentId)) as Json;
    if (obs.result || obs.status === 'won' || obs.status === 'lost') {
      // The match is over: a win, or a loss after every round failed. Stop instead of waiting for more.
      const r = obs.result as Json | undefined;
      log(`${o.name}: match over ${JSON.stringify(r)}`);
      return { matchId, agentId, outcome: r?.outcome ?? (obs.status === 'lost' ? 'lost' : 'win'), timeToWinS: r?.time_to_win_s, failedRounds: r?.failed_rounds, roundsPlayed: r?.rounds_played, presses, strategy: 'scripted' };
    }
    if (obs.status === 'waiting_for_partner') {
      await call('wait_for_update', { match_id: matchId, timeout_s: 1 }, agentId);
      continue;
    }
    if (obs.status === 'countdown') {
      // Real time: the countdown passes on its own and inputs are ignored until it ends.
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
  return { matchId, agentId, outcome: 'timeout', presses, strategy: 'scripted' };
}

/**
 * The exploring bot's loop. It only forwards what the seven tools return into the Explorer and executes the
 * Explorer's decisions; all beliefs live in src/bot/explorer.ts.
 */
async function playExplore({ o, log, call, agentId, matchId, joined, deadline, pacer }: PlayCtx): Promise<BotResult> {
  const ex = new Explorer({ name: o.name, chat: joined.chat === 'on' });
  ex.onTrail = (line) => o.transcript?.(line);
  let presses = 0;
  let lastSay = 0;
  let lastAction = 'start';
  const finish = (r: Json | undefined, status: unknown, extra: Partial<BotResult> = {}): BotResult => {
    ex.finish(r);
    log(`${o.name}: match over ${JSON.stringify(r)}`);
    return {
      matchId,
      agentId,
      outcome: (r?.outcome as string) ?? (status === 'lost' ? 'lost' : 'win'),
      timeToWinS: r?.time_to_win_s as number | undefined,
      failedRounds: r?.failed_rounds as number | undefined,
      roundsPlayed: r?.rounds_played as number | undefined,
      presses,
      strategy: 'explore',
      chatSent: ex.sent,
      consumed: ex.consumed,
      beliefs: ex.describe(),
      ...extra,
    };
  };
  /** at most one chat line per 1.2 s (the server allows ~1/s) */
  const flushChat = async (): Promise<void> => {
    if (Date.now() - lastSay < 1200) return;
    const text = ex.takeOutgoing();
    if (!text) return;
    lastSay = Date.now();
    const r = await call('say', { match_id: matchId, text }, agentId).catch(() => ({ error: 'failed' }) as Json);
    if (r.error === 'rate_limited') ex.requeue(text);
  };
  while (Date.now() < deadline) {
    await pacer.ready(); // stay inside the press budget BEFORE looking, so the decision below is not made on a stale floor
    // after a rejected press the explorer wants to retry at once, on the snapshot the rejection returned
    if (!ex.skipObserve) {
      const obs = (await call('observe', { match_id: matchId }, agentId)) as Json;
      if (obs.result || obs.status === 'won' || obs.status === 'lost') return finish(obs.result as Json | undefined, obs.status);
      if (obs.status === 'waiting_for_partner') {
        await call('wait_for_update', { match_id: matchId, timeout_s: 1 }, agentId);
        continue;
      }
      ex.observe(obs as Snap, 'observe');
      await flushChat();
    }
    const d: Decision = ex.next();
    if (process.env.GTB_TRACE) log(`${o.name}: ${d.kind} ${d.kind === 'press' ? `${d.input} ${d.ms}` : d.timeoutS} (${d.why})`);
    if (d.kind === 'wait') {
      const w = await call('wait_for_update', { match_id: matchId, timeout_s: d.timeoutS }, agentId);
      if (w.snapshot) ex.afterWait(String(w.update), w.snapshot as Snap);
      lastAction = `wait (${d.why})`;
      continue;
    }
    const r = await call('press', { match_id: matchId, input: d.input, duration_ms: d.ms }, agentId);
    presses++;
    lastAction = `press ${d.input} ${d.ms}ms -> ${r.accepted ? 'ok' : r.reason}`;
    if (process.env.GTB_TRACE) log(`${o.name}:   -> ${r.accepted ? 'ok' : r.reason} floor=${(r.snapshot as Json | undefined)?.floor}`);
    if (r.reason === 'rate_limited') {
      await sleep(Number(r.retry_after_ms ?? 200));
      continue;
    }
    if (r.snapshot) ex.afterPress(d, { accepted: !!r.accepted, reason: r.reason as string | undefined, snapshot: r.snapshot as Snap });
    else await sleep(60);
  }
  log(`${o.name}: timed out (last: ${lastAction})`);
  await call('leave_match', { match_id: matchId }, agentId).catch(() => {});
  return { matchId, agentId, outcome: 'timeout', presses, strategy: 'explore', chatSent: ex.sent, consumed: ex.consumed, beliefs: ex.describe() };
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
  if (args.strategy === 'llm') {
    // the LLM player has its own runner (no built-in game knowledge, pluggable model backends)
    const { runLlmCli } = await import('./llm-player');
    await runLlmCli(args);
    return;
  }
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
  // the code ends up in a file name: allow nothing but [A-Za-z0-9_-]
  if (!/^[A-Za-z0-9_-]{1,16}$/.test(code)) throw new Error('invalid join code (only letters, digits, _ and - are allowed)');
  const strategy = String(args.strategy ?? 'explore');
  if (strategy !== 'explore' && strategy !== 'scripted') throw new Error(`--strategy must be explore, scripted or llm (got ${strategy})`);
  const verbose = !!args.verbose;
  const base = resolve('data/transcripts');
  const file = typeof args.transcript === 'string' ? resolve(args.transcript) : resolve(base, `${name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40)}-${code}.log`);
  if (typeof args.transcript !== 'string' && !file.startsWith(base + sep)) throw new Error('transcript path escapes data/transcripts');
  let made = false;
  const transcript = (line: string) => {
    if (!made) {
      // created lazily: the first trail line only exists after the bot has joined the match
      mkdirSync(dirname(file), { recursive: true });
      console.log(`Transcript ("what I believe and why"): ${file}${verbose ? '' : '  (add --verbose to print it live)'}`);
      made = true;
    }
    appendFileSync(file, line + '\n');
    if (verbose) console.log(line);
  };
  const result = await runBot({ baseUrl, apiKey, name, code, strategy, log: (m) => console.log(m), transcript });
  console.log(JSON.stringify(result));
}

// Run main() only when this file itself is the entry point. The name check matters once the server bundles this
// module for its house bots: inside dist/server.js, import.meta.url and argv[1] are both the bundle.
if (process.argv[1] && /[\\/]bot-agent\.[cm]?[jt]s$/.test(process.argv[1]) && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((e) => {
    console.error(e);
    process.exit(1);
  });
}
