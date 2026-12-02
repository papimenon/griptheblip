import { connectHttp, NOT_ACCEPTED, type GameApi, type Json } from './gameApi';
import type { Item, ModelBackend, ToolCall } from './model';
import { abortableSleep } from './pacer';
import { SYSTEM_PROMPT, TOOLS } from './prompt';

export type StopReason = 'match_over' | 'max_turns' | 'deadline' | 'aborted' | 'errors';

export interface PlayerOptions {
  model: ModelBackend;
  name: string;
  /** HTTP connection (ignored when `api` is given) */
  baseUrl?: string;
  apiKey?: string;
  code?: string;
  /** inject a GameApi (tests); otherwise connect over HTTP */
  api?: GameApi;
  joinedText?: string;
  maxTurns?: number;
  maxSeconds?: number;
  signal?: AbortSignal;
  /** receives every model message, tool call, result and chat line */
  transcript?: (line: string) => void;
  /** consecutive failures (model or tool errors) tolerated before giving up */
  maxErrors?: number;
  /** history items kept (oldest tool exchanges are dropped in pairs) */
  maxHistory?: number;
}

export interface PlayerResult {
  name: string;
  model: string;
  stoppedBy: StopReason;
  /** match outcome as the server reported it, if the match ended */
  outcome?: string;
  result?: Json;
  turns: number;
  presses: number;
  says: number;
  chatSent: string[];
  elapsedMs: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

const MAX_RESULT_CHARS = 6000;

/** The match result, wherever it appears in a tool result. */
function resultOf(r: Json): Json | undefined {
  const direct = r.result as Json | undefined;
  if (direct && typeof direct === 'object') return direct;
  const snap = r.snapshot as Json | undefined;
  const nested = snap?.result as Json | undefined;
  if (nested && typeof nested === 'object') return nested;
  return undefined;
}

function chatOf(r: Json): { from?: string; text?: string; t?: number }[] {
  const snap = (r.snapshot as Json | undefined) ?? r;
  return Array.isArray(snap.chat) ? (snap.chat as { from?: string; text?: string; t?: number }[]) : [];
}

export async function runLlmPlayer(o: PlayerOptions): Promise<PlayerResult> {
  const t0 = Date.now();
  const log = o.transcript ?? (() => {});
  const maxTurns = o.maxTurns ?? 60;
  const maxErrors = o.maxErrors ?? 4;
  const maxHistory = o.maxHistory ?? 80;
  const deadlineAt = t0 + (o.maxSeconds ?? 300) * 1000;
  const timer = AbortSignal.timeout(Math.max(1, deadlineAt - Date.now()));
  const signal = o.signal ? AbortSignal.any([o.signal, timer]) : timer;

  const res: PlayerResult = { name: o.name, model: o.model.name, stoppedBy: 'max_turns', turns: 0, presses: 0, says: 0, chatSent: [], elapsedMs: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
  const seenChat = new Set<string>();
  let api = o.api;
  let joinedText = o.joinedText ?? 'Work together.';
  const stopFor = (): StopReason => (timer.aborted || Date.now() >= deadlineAt ? 'deadline' : 'aborted');
  const done = (why: StopReason): PlayerResult => {
    res.stoppedBy = why;
    res.elapsedMs = Date.now() - t0;
    // never leave the partner waiting on a seat nobody is playing: leave on any stop except a finished match
    if (why !== 'match_over' && api) void api.leave().catch(() => {});
    log(`END: stopped by ${why}${res.outcome ? `, match outcome ${res.outcome}` : ''}; turns=${res.turns} presses=${res.presses} says=${res.says} tokens=${res.inputTokens}/${res.outputTokens} cost=$${res.costUsd.toFixed(4)}`);
    return res;
  };

  try {
    if (!api) {
      const c = await connectHttp({ baseUrl: o.baseUrl ?? '', apiKey: o.apiKey ?? '', name: o.name, code: o.code ?? '', signal });
      api = c.api;
      joinedText = [c.joined.message, c.joined.note].filter(Boolean).join(' ');
      log(`JOINED: ${joinedText}`);
      // Harness-level, not a game rule: do not spend model turns while no partner has arrived yet.
      // (a partner arriving is not an update event, so poll briefly; the overall deadline bounds this)
      while (!signal.aborted) {
        const snap = await api.observe();
        if (snap.status !== 'waiting_for_partner') break;
        await api.wait(1);
      }
    }
  } catch (e) {
    if (signal.aborted) return done(stopFor());
    log(`ERROR: could not connect: ${(e as Error).message}`);
    return done('errors');
  }

  const game = api;
  const history: Item[] = [{ role: 'user', text: joinedText }];
  let errors = 0; // consecutive tool failures
  let modelErrors = 0; // consecutive model failures / replies without a tool call
  let ended = false;

  const noteChat = (r: Json) => {
    for (const c of chatOf(r)) {
      if (c.from !== 'partner') continue;
      const key = `${c.t}|${c.text}`;
      if (seenChat.has(key)) continue;
      seenChat.add(key);
      log(`CHAT-IN (partner, untrusted): ${c.text}`);
    }
  };

  const exec = async (call: ToolCall): Promise<Json> => {
    const a = call.input;
    switch (call.name) {
      case 'observe':
        return game.observe();
      case 'press': {
        const input = a.input;
        const ms = a.duration_ms;
        if ((input !== 'A' && input !== 'B') || typeof ms !== 'number' || !Number.isInteger(ms) || ms < 50 || ms > 1000) return { accepted: false, note: NOT_ACCEPTED };
        res.presses++;
        return game.press(input, ms);
      }
      case 'say': {
        const text = typeof a.text === 'string' ? a.text.trim().slice(0, 280) : '';
        if (!text) return { sent: false, note: NOT_ACCEPTED };
        const r = await game.say(text);
        if (r.sent === true) {
          res.says++;
          res.chatSent.push(text);
          log(`CHAT-OUT: ${text}`);
        }
        return r;
      }
      case 'wait_for_update': {
        const asked = typeof a.timeout_s === 'number' && Number.isFinite(a.timeout_s) ? a.timeout_s : 5;
        const left = Math.max(0, (deadlineAt - Date.now()) / 1000 - 1);
        return game.wait(Math.max(0, Math.min(asked, 30, left)));
      }
      default:
        return { error: NOT_ACCEPTED };
    }
  };

  for (let turn = 1; turn <= maxTurns; turn++) {
    if (signal.aborted) return done(stopFor());
    res.turns = turn;
    // keep the history bounded: drop the oldest assistant+tool exchange (never split a call from its result)
    while (history.length > maxHistory) history.splice(1, history[1]?.role === 'assistant' && history[2]?.role === 'tool' ? 2 : 1);

    let mt;
    try {
      mt = await o.model.turn({ system: SYSTEM_PROMPT, tools: TOOLS, history, signal });
    } catch (e) {
      if (signal.aborted) return done(stopFor());
      log(`MODEL-ERROR: ${(e as Error).message}`);
      if (++modelErrors >= maxErrors) return done('errors');
      await abortableSleep(1000, signal).catch(() => {});
      continue;
    }
    res.inputTokens += mt.inputTokens ?? 0;
    res.outputTokens += mt.outputTokens ?? 0;
    res.costUsd += mt.costUsd ?? 0;
    log(`[turn ${turn}] MODEL: ${mt.text || '(no text)'}`);

    history.push({ role: 'assistant', text: mt.text, calls: mt.calls });
    if (mt.calls.length) modelErrors = 0;
    else {
      history.push({ role: 'user', text: 'Use one of your tools.' });
      if (++modelErrors >= maxErrors) return done('errors');
      continue;
    }
    const results: { id: string; name: string; content: string }[] = [];
    for (const call of mt.calls) {
      log(`[turn ${turn}] CALL: ${call.name} ${JSON.stringify(call.input)}`);
      let out: Json;
      try {
        out = await exec(call);
      } catch {
        if (signal.aborted) return done(stopFor());
        out = { error: NOT_ACCEPTED };
      }
      if (out.error) errors++;
      else errors = 0;
      noteChat(out);
      const result = resultOf(out);
      if (result) {
        ended = true;
        res.result = result;
        res.outcome = String(result.outcome ?? '');
      }
      const content = JSON.stringify(out).slice(0, MAX_RESULT_CHARS);
      log(`[turn ${turn}] RESULT(${call.name}): ${content}`);
      results.push({ id: call.id, name: call.name, content });
    }
    history.push({ role: 'tool', results });
    if (ended) return done('match_over');
    if (errors >= maxErrors) return done('errors');
  }
  return done('max_turns');
}
