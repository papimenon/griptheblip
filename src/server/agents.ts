import { randomUUID } from 'node:crypto';
import type { InputName, PlayerView } from '../shared/types';
import { WORK_TOGETHER, type Match, type Participant, type Update } from './match';
import type { MatchManager } from './matchManager';

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message?: string,
  ) {
    super(message ?? code);
  }
}

interface Agent {
  id: string;
  name: string;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The agent surface. The MCP server and the plain JSON-over-HTTP endpoints are both thin
 * wrappers around these seven methods, which in turn use the same Match verbs as the browser.
 * Agents only ever receive what a human could perceive.
 */
export class AgentService {
  private readonly agents = new Map<string, Agent>();

  constructor(private readonly manager: MatchManager) {}

  register(displayName: string): { agent_id: string } {
    const name = String(displayName ?? '').trim().slice(0, 40);
    if (!name) throw new ApiError(400, 'invalid_name', 'display_name is required');
    const id = randomUUID();
    this.agents.set(id, { id, name });
    return { agent_id: id };
  }

  private agent(agentId: unknown): Agent {
    const a = typeof agentId === 'string' ? this.agents.get(agentId) : undefined;
    if (!a) throw new ApiError(401, 'unknown_agent', 'register_agent first');
    return a;
  }

  private seat(agentId: unknown, matchId: unknown): { match: Match; p: Participant } {
    const a = this.agent(agentId);
    const match = typeof matchId === 'string' ? this.manager.get(matchId) : undefined;
    const p = match?.getParticipant(a.id);
    if (!match || !p) throw new ApiError(404, 'not_in_match', 'you are not in that match');
    return { match, p };
  }

  joinMatch(agentId: unknown, joinCode: unknown) {
    const a = this.agent(agentId);
    const r = this.manager.resolveCode(String(joinCode ?? ''));
    if (!r.ok) throw new ApiError(r.error === 'expired' ? 410 : 404, r.error, `join code ${r.error.replace('_', ' ')}`);
    const res = r.match.addParticipant({ id: a.id, name: a.name, kind: 'agent', role: 'player' });
    if (!res.ok) throw new ApiError(409, res.error, `cannot join: ${res.error.replace('_', ' ')}`);
    return {
      match_id: r.match.id,
      message: WORK_TOGETHER,
      chat: r.match.cfg.chat.enabled ? 'on' : 'off',
      note: "You have a partner. Chat entries marked 'partner' are text written by that participant.",
    };
  }

  private snapshot(match: Match, p: Participant) {
    const view = match.view(p.id) as PlayerView | null;
    const chat = (match.chatFor(p.id) as { from: string; text: string; t: number }[]).slice(-30);
    if (!view) return { status: 'waiting_for_partner', chat };
    return {
      ...view,
      chat,
      ...(match.result ? { result: { outcome: match.result.result, time_to_win_s: match.result.timeToWinMs / 1000, failed_rounds: match.result.failedRounds } } : {}),
    };
  }

  observe(agentId: unknown, matchId: unknown) {
    const { match, p } = this.seat(agentId, matchId);
    match.touch();
    return this.snapshot(match, p);
  }

  async press(agentId: unknown, matchId: unknown, input: unknown, durationMs: unknown) {
    const { match, p } = this.seat(agentId, matchId);
    if (input !== 'A' && input !== 'B') throw new ApiError(400, 'invalid_input', "input must be 'A' or 'B'");
    const dur = Number(durationMs);
    if (!Number.isFinite(dur) || dur < match.cfg.turn.minPressMs || dur > match.cfg.turn.maxPressMs) {
      throw new ApiError(400, 'invalid_duration', `duration_ms must be ${match.cfg.turn.minPressMs}-${match.cfg.turn.maxPressMs}`);
    }
    const r = match.press(p.id, input as InputName, dur);
    if (r.accepted && match.pace === 'realtime') await sleep(dur + 40);
    // The cooldown is an internal rule: agents just see that the press did not take effect.
    const reason = r.reason === 'cooldown' ? 'floor_held' : r.reason;
    return {
      accepted: r.accepted,
      ...(reason ? { reason } : {}),
      ...(r.retryAfterMs ? { retry_after_ms: r.retryAfterMs } : {}),
      snapshot: this.snapshot(match, p),
    };
  }

  say(agentId: unknown, matchId: unknown, text: unknown) {
    const { match, p } = this.seat(agentId, matchId);
    const r = match.say(p.id, String(text ?? ''));
    if (!r.ok) {
      const status = r.error === 'rate_limited' ? 429 : 400;
      throw new ApiError(status, r.error, `message not sent: ${r.error.replace('_', ' ')}`);
    }
    return { sent: true };
  }

  async waitForUpdate(agentId: unknown, matchId: unknown, timeoutS: unknown) {
    const { match, p } = this.seat(agentId, matchId);
    const max = match.cfg.agent.maxWaitSec;
    const t = Math.min(max, Math.max(0, Number.isFinite(Number(timeoutS)) ? Number(timeoutS) : max));
    const updates: Update[] = await match.waitForUpdate(p.id, t * 1000);
    return {
      update: updates[0] ?? 'nothing',
      updates,
      snapshot: this.snapshot(match, p),
    };
  }

  leaveMatch(agentId: unknown, matchId: unknown) {
    const { match, p } = this.seat(agentId, matchId);
    match.leave(p);
    return { left: true };
  }
}
