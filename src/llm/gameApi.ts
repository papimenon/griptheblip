/**
 * The LLM player's only window on the game: the public HTTP agent API, with what the model sees tightened:
 *  - the `floor` field is stripped from every snapshot;
 *  - a press the server does not take is reported as a neutral "not accepted" (the server's reason codes and error
 *    text explain rules, so none of it is passed through).
 * Renaming the remaining snapshot fields (square / dot / border_glow / ring) is a known follow-up, not done here.
 */
import { Pacer } from './pacer';

export type Json = Record<string, unknown>;

export const NOT_ACCEPTED = 'not accepted';

/** What the model gets from observe / press / wait_for_update. */
export function sanitizeSnapshot(snap: unknown): Json {
  if (!snap || typeof snap !== 'object') return {};
  const { floor: _floor, ...rest } = snap as Json;
  // partner text is data written by someone else: label it so it is never mistaken for an instruction
  if (Array.isArray(rest.chat)) rest.chat = (rest.chat as Json[]).map((c) => (c && c.from === 'partner' ? { ...c, untrusted: true } : c));
  return rest;
}

export function sanitizePress(r: Json): Json {
  const snapshot = r.snapshot ? sanitizeSnapshot(r.snapshot) : undefined;
  return r.accepted === true ? { accepted: true, ...(snapshot ? { snapshot } : {}) } : { accepted: false, note: NOT_ACCEPTED, ...(snapshot ? { snapshot } : {}) };
}

/** The verbs the player loop uses. Mockable. */
export interface GameApi {
  observe(): Promise<Json>;
  press(input: 'A' | 'B', durationMs: number): Promise<Json>;
  say(text: string): Promise<Json>;
  wait(timeoutS: number): Promise<Json>;
  leave(): Promise<void>;
}

export interface HttpApiOptions {
  baseUrl: string;
  apiKey: string;
  name: string;
  code: string;
  signal: AbortSignal;
  pacer?: Pacer;
}

/** Registers, joins, and returns the neutral API plus the join message the server sent. */
export async function connectHttp(o: HttpApiOptions): Promise<{ api: GameApi; joined: { message: string; note: string } }> {
  const pacer = o.pacer ?? new Pacer();
  const post = async (tool: string, body: Json, signal: AbortSignal = o.signal): Promise<{ ok: boolean; data: Json }> => {
    const res = await fetch(`${o.baseUrl}/api/agent/${tool}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${o.apiKey}` },
      body: JSON.stringify(body),
      signal,
    });
    return { ok: res.ok, data: (await res.json().catch(() => ({}))) as Json };
  };
  const reg = await post('register_agent', { display_name: o.name });
  if (!reg.ok) throw new Error('could not register');
  const agent_id = reg.data.agent_id as string;
  const joinRes = await post('join_match', { agent_id, join_code: o.code });
  if (!joinRes.ok) throw new Error(`could not join: ${String(joinRes.data.error ?? 'failed')}`);
  const match_id = joinRes.data.match_id as string;
  const ids = { agent_id, match_id };
  const failed = (): Json => ({ error: NOT_ACCEPTED });

  const api: GameApi = {
    async observe() {
      const r = await post('observe', ids);
      return r.ok ? sanitizeSnapshot(r.data) : failed();
    },
    async press(input, durationMs) {
      let r = { ok: false, data: {} as Json };
      for (let attempt = 0; attempt < 3; attempt++) {
        await pacer.press(o.signal);
        r = await post('press', { ...ids, input, duration_ms: durationMs });
        if (r.ok && r.data.reason === 'rate_limited') {
          await pacer.sleep(Number(r.data.retry_after_ms ?? 250), o.signal);
          continue;
        }
        break;
      }
      return r.ok ? sanitizePress(r.data) : failed();
    },
    async say(text) {
      for (let attempt = 0; attempt < 3; attempt++) {
        await pacer.say(o.signal);
        const r = await post('say', { ...ids, text });
        if (r.ok) return { sent: true };
        if (r.data.error !== 'rate_limited') break;
      }
      return failed();
    },
    async wait(timeoutS) {
      const r = await post('wait_for_update', { ...ids, timeout_s: timeoutS });
      return r.ok ? { update: r.data.update, snapshot: sanitizeSnapshot(r.data.snapshot) } : failed();
    },
    async leave() {
      await post('leave_match', ids, AbortSignal.timeout(3000)).catch(() => {});
    },
  };
  return { api, joined: { message: String(joinRes.data.message ?? ''), note: String(joinRes.data.note ?? '') } };
}
