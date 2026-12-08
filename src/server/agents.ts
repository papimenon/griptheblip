import { randomUUID } from 'node:crypto';
import type { InputName, PlayerView } from '../shared/types';
import { ApiError } from './errors';
import { WORK_TOGETHER, type Match, type Participant, type Update } from './match';
import type { MatchManager } from './matchManager';

export { ApiError } from './errors';

interface Agent {
  id: string;
  name: string;
  /** the API-key principal that registered this agent; only it may act as the agent */
  principal: string;
  createdAt: number;
  /** matches this agent has taken a seat in; used to tell when the registration is no longer needed */
  matchIds: Set<string>;
}

export interface AgentServiceOptions {
  /** outstanding wait_for_update long-polls allowed per agent */
  maxPollsPerAgent?: number;
  /** outstanding long-polls allowed across the whole server */
  maxPollsGlobal?: number;
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * The agent surface. The MCP server and the plain JSON-over-HTTP endpoints are both thin
 * wrappers around these seven methods, which in turn use the same Match verbs as the browser.
 * Agents only ever receive what a human could perceive. Every call after registration must come
 * from the principal (API key) that registered the agent.
 */
export class AgentService {
  private readonly agents = new Map<string, Agent>();
  private readonly pollsByAgent = new Map<string, number>();
  private pollsTotal = 0;
  private readonly maxPollsPerAgent: number;
  private readonly maxPollsGlobal: number;

  constructor(
    private readonly manager: MatchManager,
    opts: AgentServiceOptions = {},
  ) {
    this.maxPollsPerAgent = opts.maxPollsPerAgent ?? 2;
    this.maxPollsGlobal = opts.maxPollsGlobal ?? 500;
  }

  get activePolls(): number {
    return this.pollsTotal;
  }

  register(displayName: string, principal: string): { agent_id: string } {
    const name = displayName.trim().slice(0, 40);
    if (!name) throw new ApiError(400, 'invalid_name', 'display_name is required');
    const id = randomUUID();
    this.agents.set(id, { id, name, principal, createdAt: Date.now(), matchIds: new Set() });
    return { agent_id: id };
  }

  get registrations(): number {
    return this.agents.size;
  }

  /**
   * Forget this principal's agents that have no live match any more (never joined one, or every match they joined
   * has ended or been evicted). Registrations younger than `graceMs` are kept so a bot between register and join survives.
   */
  releaseIdle(principal: string, graceMs = 30_000): number {
    let n = 0;
    for (const [id, a] of this.agents) {
      if (a.principal !== principal || Date.now() - a.createdAt < graceMs) continue;
      const live = [...a.matchIds].some((m) => {
        const match = this.manager.get(m);
        return match !== undefined && match.status !== 'ended';
      });
      if (!live) {
        this.agents.delete(id);
        n += 1;
      }
    }
    return n;
  }

  private agent(agentId: string | undefined, principal: string): Agent {
    const a = agentId ? this.agents.get(agentId) : undefined;
    // Same error for "unknown" and "someone else's": do not reveal which agent ids exist.
    if (!a || a.principal !== principal) throw new ApiError(401, 'unknown_agent', 'register_agent first');
    return a;
  }

  private seat(agentId: string | undefined, principal: string, matchId: string): { match: Match; p: Participant } {
    const a = this.agent(agentId, principal);
    const match = this.manager.get(matchId);
    const p = match?.getParticipant(a.id);
    if (!match || !p) throw new ApiError(404, 'not_in_match', 'you are not in that match');
    return { match, p };
  }

  joinMatch(agentId: string | undefined, principal: string, joinCode: string) {
    const a = this.agent(agentId, principal);
    const r = this.manager.resolveCode(joinCode);
    if (!r.ok) {
      const status = r.error === 'expired' ? 410 : r.error === 'consumed' ? 409 : 404;
      throw new ApiError(status, r.error, `join code ${r.error.replace('_', ' ')}`);
    }
    const res = r.match.addParticipant({ id: a.id, name: a.name, kind: 'agent', role: 'player', via: 'http' });
    if (!res.ok) throw new ApiError(409, res.error, `cannot join: ${res.error.replace('_', ' ')}`);
    a.matchIds.add(r.match.id);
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
      ...(match.result
        ? {
            result: {
              outcome: match.result.result,
              ...(match.result.result === 'win' ? { time_to_win_s: match.result.timeToWinMs / 1000 } : {}),
              rounds_played: match.result.round,
              rounds_total: match.result.roundsTotal,
              failed_rounds: match.result.failedRounds,
            },
          }
        : {}),
    };
  }

  observe(agentId: string | undefined, principal: string, matchId: string) {
    const { match, p } = this.seat(agentId, principal, matchId);
    match.touch();
    return this.snapshot(match, p);
  }

  async press(agentId: string | undefined, principal: string, matchId: string, input: InputName, durationMs: number) {
    const { match, p } = this.seat(agentId, principal, matchId);
    if (!Number.isInteger(durationMs) || durationMs < match.cfg.turn.minPressMs || durationMs > match.cfg.turn.maxPressMs) {
      throw new ApiError(400, 'invalid_duration', `duration_ms must be an integer ${match.cfg.turn.minPressMs}-${match.cfg.turn.maxPressMs}`);
    }
    const r = match.press(p.id, input, durationMs);
    if (r.accepted) await sleep(durationMs + 40);
    // The cooldown is an internal rule: agents just see that the press did not take effect.
    const reason = r.reason === 'cooldown' ? 'floor_held' : r.reason;
    return {
      accepted: r.accepted,
      ...(reason ? { reason } : {}),
      ...(r.retryAfterMs ? { retry_after_ms: r.retryAfterMs } : {}),
      snapshot: this.snapshot(match, p),
    };
  }

  say(agentId: string | undefined, principal: string, matchId: string, text: string) {
    const { match, p } = this.seat(agentId, principal, matchId);
    const r = match.say(p.id, text);
    if (!r.ok) {
      const status = r.error === 'rate_limited' ? 429 : 400;
      throw new ApiError(status, r.error, `message not sent: ${r.error.replace('_', ' ')}`);
    }
    return { sent: true };
  }

  /**
   * Long-poll. Outstanding polls are capped per agent and globally; `signal` (client disconnect)
   * cancels the wait and frees its slot immediately.
   */
  async waitForUpdate(
    agentId: string | undefined,
    principal: string,
    matchId: string,
    timeoutS: number | undefined,
    signal?: AbortSignal,
  ) {
    const { match, p } = this.seat(agentId, principal, matchId);
    const mine = this.pollsByAgent.get(p.id) ?? 0;
    if (mine >= this.maxPollsPerAgent || this.pollsTotal >= this.maxPollsGlobal) {
      throw new ApiError(429, 'too_many_polls', 'too many outstanding wait_for_update calls');
    }
    const max = match.cfg.agent.maxWaitSec;
    const t = Math.min(max, Math.max(0, timeoutS ?? max));
    this.pollsByAgent.set(p.id, mine + 1);
    this.pollsTotal += 1;
    let updates: Update[];
    try {
      updates = await match.waitForUpdate(p.id, t * 1000, signal);
    } finally {
      this.pollsTotal -= 1;
      const left = (this.pollsByAgent.get(p.id) ?? 1) - 1;
      if (left <= 0) this.pollsByAgent.delete(p.id);
      else this.pollsByAgent.set(p.id, left);
    }
    return {
      update: updates[0] ?? 'nothing',
      updates,
      snapshot: this.snapshot(match, p),
    };
  }

  leaveMatch(agentId: string | undefined, principal: string, matchId: string) {
    const { match, p } = this.seat(agentId, principal, matchId);
    match.leave(p);
    return { left: true };
  }
}
