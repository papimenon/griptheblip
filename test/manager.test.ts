import { describe, expect, it } from 'vitest';
import { CODE_ALPHABET, MatchManager } from '../src/server/matchManager';
import { FakeClock } from './helpers';

import type { ManagerOptions } from '../src/server/matchManager';

const mk = (clock = new FakeClock(), opts: ManagerOptions = {}) => ({
  clock,
  mgr: new MatchManager({ clock, autoTick: false, idleTimeoutMs: 60_000, maxActiveMatches: 1000, ...opts }),
});

describe('join codes', () => {
  it('are 4 characters from the unambiguous alphabet and unique per match', () => {
    const { mgr } = mk();
    const codes = new Set<string>();
    for (let i = 0; i < 300; i++) {
      const m = mgr.create();
      expect(m.joinCode).toHaveLength(4);
      for (const ch of m.joinCode) expect(CODE_ALPHABET).toContain(ch);
      codes.add(m.joinCode);
    }
    expect(codes.size).toBe(300);
  });

  it('resolve to exactly one match, case-insensitively', () => {
    const { mgr } = mk();
    const m = mgr.create();
    const r = mgr.resolveCode(m.joinCode.toLowerCase());
    expect(r.ok && r.match.id).toBe(m.id);
    expect(mgr.resolveCode('ZZZZ')).toEqual({ ok: false, error: 'not_found' });
  });

  it('expire 15 minutes after creation', () => {
    const { mgr, clock } = mk();
    const m = mgr.create();
    clock.advance(15 * 60_000 - 1);
    expect(mgr.resolveCode(m.joinCode).ok).toBe(true);
    clock.advance(1);
    expect(mgr.resolveCode(m.joinCode)).toEqual({ ok: false, error: 'expired' });
    // the code is gone after it expired
    expect(mgr.resolveCode(m.joinCode)).toEqual({ ok: false, error: 'not_found' });
  });

  it('expiry stops new joins but does not kill a running match', () => {
    const { mgr, clock } = mk();
    const m = mgr.create();
    m.addParticipant({ name: 'a', kind: 'human', role: 'player' });
    m.addParticipant({ name: 'b', kind: 'human', role: 'player' });
    expect(m.status).toBe('running');
    clock.advance(16 * 60_000);
    m.touch();
    expect(mgr.resolveCode(m.joinCode).ok).toBe(false);
    expect(mgr.get(m.id)?.status).toBe('running');
    m.dispose();
  });

  it('sweep drops expired lobbies and abandons idle running matches', () => {
    const { mgr, clock } = mk();
    const lobby = mgr.create();
    const running = mgr.create();
    running.addParticipant({ name: 'a', kind: 'human', role: 'player' });
    running.addParticipant({ name: 'b', kind: 'human', role: 'player' });
    clock.advance(61_000);
    mgr.sweep();
    expect(mgr.get(running.id)?.status).toBe('ended');
    expect(mgr.get(running.id)?.result?.result).toBe('abandoned');
    expect(mgr.get(lobby.id)).toBeDefined();
    clock.advance(15 * 60_000);
    mgr.sweep();
    expect(mgr.get(lobby.id)).toBeUndefined();
  });

  it('host chat toggle overrides the preset; Hard is silent by default', () => {
    const { mgr } = mk();
    expect(mgr.create({ preset: 'standard' }).cfg.chat.enabled).toBe(true);
    expect(mgr.create({ preset: 'standard', chat: false }).cfg.chat.enabled).toBe(false);
    expect(mgr.create({ preset: 'hard' }).cfg.chat.enabled).toBe(false);
    expect(mgr.create({ preset: 'hard', chat: true }).cfg.chat.enabled).toBe(true);
  });
});

describe('invitation lifecycle', () => {
  it('consumes the player code once both seats are claimed', () => {
    const { mgr } = mk();
    const m = mgr.create();
    m.addParticipant({ name: 'a', kind: 'human', role: 'player' });
    expect(mgr.resolveCode(m.joinCode).ok).toBe(true); // one seat still free
    m.addParticipant({ name: 'b', kind: 'human', role: 'player' });
    expect(mgr.resolveCode(m.joinCode)).toEqual({ ok: false, error: 'consumed' });
    expect(mgr.resolveCode(m.joinCode)).toEqual({ ok: false, error: 'not_found' }); // and it is gone
    m.dispose();
  });

  it('a lobby slot freed by leaving keeps the code usable', () => {
    const { mgr } = mk();
    const m = mgr.create();
    const a = m.addParticipant({ name: 'a', kind: 'human', role: 'player' });
    if (!a.ok) throw new Error('join');
    m.leave(a.participant);
    expect(mgr.resolveCode(m.joinCode).ok).toBe(true);
  });

  it('spectating needs the separate spectator token, never the player code', () => {
    const { mgr } = mk();
    const m = mgr.create();
    expect(m.spectatorToken.length).toBeGreaterThanOrEqual(20);
    expect(m.spectatorToken).not.toBe(m.joinCode);
    expect(mgr.resolveSpectator(m.spectatorToken)?.id).toBe(m.id);
    expect(mgr.resolveSpectator(m.joinCode)).toBeNull();
    expect(mgr.resolveSpectator('nope')).toBeNull();
    // the spectator token outlives the (expired) player code while the match is live
    m.addParticipant({ name: 'a', kind: 'human', role: 'player' });
    m.addParticipant({ name: 'b', kind: 'human', role: 'player' });
    expect(mgr.resolveSpectator(m.spectatorToken)?.id).toBe(m.id);
    m.dispose();
  });

  it('match ids are long, unguessable hex', () => {
    const { mgr } = mk();
    expect(mgr.create().id).toMatch(/^[0-9a-f]{24}$/);
  });
});

describe('quota and retention', () => {
  it('caps active (lobby + running) matches', () => {
    const { mgr } = mk(new FakeClock(), { maxActiveMatches: 3 });
    for (let i = 0; i < 3; i++) mgr.create();
    expect(() => mgr.create()).toThrow(/match limit/);
  });

  it('ended matches do not count against the active cap, and are evicted past the retention cap', () => {
    const { mgr } = mk(new FakeClock(), { maxActiveMatches: 2, maxEndedMatches: 2 });
    const ids: string[] = [];
    for (let i = 0; i < 6; i++) {
      const m = mgr.create();
      ids.push(m.id);
      m.addParticipant({ name: 'a', kind: 'human', role: 'player' });
      m.addParticipant({ name: 'b', kind: 'human', role: 'player' });
      m.abandon();
    }
    mgr.evictEnded();
    expect(mgr.count()).toBe(2);
    expect(mgr.get(ids[0] as string)).toBeUndefined(); // oldest evicted
    expect(mgr.get(ids[5] as string)).toBeDefined(); // newest kept
    const kept = mgr.get(ids[5] as string)!;
    expect(mgr.resolveSpectator(kept.spectatorToken)).toBeNull(); // ended matches cannot be watched
  });

  it('evicts ended matches after the retention time (and frees their codes/tokens)', () => {
    const { mgr, clock } = mk(new FakeClock(), { endedRetentionMs: 60_000 });
    const m = mgr.create();
    m.addParticipant({ name: 'a', kind: 'human', role: 'player' });
    m.addParticipant({ name: 'b', kind: 'human', role: 'player' });
    m.abandon();
    clock.advance(59_000);
    mgr.sweep();
    expect(mgr.get(m.id)).toBeDefined();
    clock.advance(1_000);
    mgr.sweep();
    expect(mgr.get(m.id)).toBeUndefined();
  });
});
