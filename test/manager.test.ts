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

describe('join code ownership', () => {
  const sameCode = () => {
    const clock = new FakeClock();
    // always hands out AAAA: only possible once the previous holder of AAAA released it
    const mgr = new MatchManager({ clock, autoTick: false, maxActiveMatches: 1000, endedRetentionMs: 0, codeGenerator: () => 'AAAA' });
    return { clock, mgr };
  };
  const fill = (m: ReturnType<MatchManager['create']>) => {
    m.addParticipant({ name: 'a', kind: 'human', role: 'player' });
    m.addParticipant({ name: 'b', kind: 'human', role: 'player' });
  };

  it('cleaning up an old match does not unregister a code that was re-issued to a newer match', () => {
    const { mgr } = sameCode();
    const a = mgr.create();
    expect(a.joinCode).toBe('AAAA');
    fill(a); // both seats claimed...
    expect(mgr.resolveCode('AAAA')).toEqual({ ok: false, error: 'consumed' }); // ...code consumed and released
    a.abandon(); // the code is only re-issued once the old match is over
    const b = mgr.create(); // the same code is issued again, to a different match
    expect(b.joinCode).toBe('AAAA');
    expect(mgr.resolveCode('AAAA')).toMatchObject({ ok: true, match: { id: b.id } });
    mgr.evictEnded(); // A is removed (creating B already swept it); this used to delete B's code
    expect(mgr.get(a.id)).toBeUndefined();
    const r = mgr.resolveCode('AAAA');
    expect(r.ok && r.match.id).toBe(b.id);
  });

  it('expiry/sweep of an old match leaves a re-issued code alone', () => {
    const { mgr, clock } = sameCode();
    const a = mgr.create();
    fill(a);
    mgr.resolveCode('AAAA'); // consumed -> released
    clock.advance(10 * 60_000);
    a.abandon();
    const b = mgr.create(); // created later, so its code outlives A's TTL
    expect(b.joinCode).toBe('AAAA');
    clock.advance(6 * 60_000); // A is past its 15 min TTL, B is not
    mgr.sweep(); // A's expiry branch runs
    const r = mgr.resolveCode('AAAA');
    expect(r.ok && r.match.id).toBe(b.id);
  });

  it('never re-issues a code while its match is still running, so Join and Spectate agree', () => {
    const clock = new FakeClock();
    const codes = ['AAAA', 'AAAA', 'BBBB'];
    const mgr = new MatchManager({ clock, autoTick: false, maxActiveMatches: 1000, codeGenerator: () => codes.shift() ?? 'CCCC' });
    const a = mgr.create();
    fill(a); // running: its code is consumed for joining but still names it
    expect(mgr.resolveMatchByCode('aaaa')).toBe(a);
    const b = mgr.create(); // the generator offers AAAA again; it must be skipped
    expect(b.joinCode).toBe('BBBB');
    expect(mgr.resolveMatchByCode('AAAA')).toBe(a);
    expect(mgr.resolveMatchByCode('BBBB')).toBe(b);
    const r = mgr.resolveCode('BBBB');
    expect(r.ok && r.match.id).toBe(b.id);
    a.abandon(); // finished matches cannot be watched by code
    expect(mgr.resolveMatchByCode('AAAA')).toBeNull();
  });

  it('keeps a running match\'s code reserved after the code is consumed, expired and swept', () => {
    const clock = new FakeClock();
    const codes = ['AAAA', 'AAAA', 'AAAA', 'BBBB'];
    const mgr = new MatchManager({ clock, autoTick: false, maxActiveMatches: 1000, idleTimeoutMs: 24 * 3600_000, codeGenerator: () => codes.shift() ?? 'CCCC' });
    const a = mgr.create();
    fill(a);
    expect(mgr.resolveCode('AAAA')).toEqual({ ok: false, error: 'consumed' }); // consumed: no longer joinable
    expect(mgr.create().joinCode).toBe('BBBB'); // ...but not free to reissue (the AAAA offers were skipped)
    clock.advance(20 * 60_000); // well past the 15 min join TTL
    mgr.sweep(); // the expiry branch releases the join code, the running match survives
    expect(a.status).toBe('running');
    expect(mgr.resolveCode('AAAA')).toMatchObject({ ok: false });
    expect(mgr.resolveMatchByCode('AAAA')).toBe(a); // still watchable, and still the only match with this code
    const codes2 = ['AAAA', 'DDDD'];
    const again = new MatchManager({ clock, autoTick: false, codeGenerator: () => codes2.shift() ?? 'EEEE' });
    expect(again.create().joinCode).toBe('AAAA'); // a different manager knows nothing of A (sanity: the skip is per-manager)
  });

  it('frees the code of a lobby that expired and was swept, since no unfinished match carries it', () => {
    const { mgr, clock } = sameCode();
    const a = mgr.create();
    clock.advance(16 * 60_000);
    mgr.sweep();
    expect(mgr.get(a.id)).toBeUndefined();
    const b = mgr.create();
    expect(b.joinCode).toBe('AAAA');
    expect(mgr.resolveMatchByCode('AAAA')).toBe(b);
  });

  it('an expired lobby cannot be watched by code, like it cannot be joined', () => {
    const { mgr, clock } = sameCode();
    mgr.create();
    clock.advance(16 * 60_000);
    expect(mgr.resolveMatchByCode('AAAA')).toBeNull();
  });

  it('a code released by a removed lobby can be re-issued and still resolves', () => {
    const { mgr, clock } = sameCode();
    const a = mgr.create();
    clock.advance(16 * 60_000);
    expect(mgr.resolveCode('AAAA')).toEqual({ ok: false, error: 'expired' });
    const b = mgr.create();
    const r = mgr.resolveCode('AAAA');
    expect(r.ok && r.match.id).toBe(b.id);
    expect(mgr.get(a.id)).toBeUndefined();
  });
});
