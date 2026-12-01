import { describe, expect, it } from 'vitest';
import { CODE_ALPHABET, MatchManager } from '../src/server/matchManager';
import { FakeClock } from './helpers';

const mk = (clock = new FakeClock()) => ({ clock, mgr: new MatchManager({ clock, autoTick: false, idleTimeoutMs: 60_000 }) });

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
