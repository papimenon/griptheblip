import { describe, expect, it } from 'vitest';
import { ApiError } from '../src/server/errors';
import { createMatchSchema, httpToolSchemas, parseOrThrow, toolShapes, wsMessageSchema } from '../src/server/schemas';

const bad = (fn: () => unknown) => {
  try {
    fn();
  } catch (e) {
    expect(e).toBeInstanceOf(ApiError);
    return (e as ApiError).status;
  }
  throw new Error('expected a 400');
};

describe('shared schemas', () => {
  it('duration_ms is a strict integer in 50..1000', () => {
    const ok = (d: unknown) => httpToolSchemas.press.safeParse({ match_id: 'm', input: 'A', duration_ms: d }).success;
    expect(ok(50)).toBe(true);
    expect(ok(1000)).toBe(true);
    for (const d of [49, 1001, 100.5, '100', null, NaN, Infinity, undefined, [], {}]) expect(ok(d)).toBe(false);
  });

  it('HTTP and WS use the same press rules', () => {
    for (const d of [49, 1001, 100.5, '100']) {
      expect(wsMessageSchema.safeParse({ t: 'press', input: 'A', duration_ms: d }).success).toBe(false);
    }
    expect(wsMessageSchema.safeParse({ t: 'press', input: 'A', duration_ms: 400 }).success).toBe(true);
  });

  it('inputs are exactly A or B', () => {
    for (const i of ['a', 'C', '', null, 1]) {
      expect(httpToolSchemas.press.safeParse({ match_id: 'm', input: i, duration_ms: 100 }).success).toBe(false);
    }
  });

  it('non-object bodies become 400s, not exceptions', () => {
    for (const v of [null, undefined, 1, 'x', [], true]) {
      expect(bad(() => parseOrThrow(httpToolSchemas.observe, v))).toBe(400);
      expect(bad(() => parseOrThrow(createMatchSchema, v))).toBe(400);
    }
  });

  it('create-match fields are type-checked', () => {
    expect(createMatchSchema.safeParse({}).success).toBe(true);
    expect(createMatchSchema.safeParse({ preset: 'hard', chat: false, pace: 'turn' }).success).toBe(true);
    for (const b of [{ preset: null }, { preset: 'nope' }, { chat: 'yes' }, { pace: 5 }]) {
      expect(createMatchSchema.safeParse(b).success).toBe(false);
    }
  });

  it('ws messages: every malformed shape is rejected', () => {
    const bads: unknown[] = [
      null, 1, 'join', [], {}, { t: 'nope' }, { t: 'join' }, { t: 'join', code: 123 }, { t: 'join', code: '' },
      { t: 'join', code: 'ABCD', name: {} }, { t: 'join', code: 'ABCD', name: 5 },
      { t: 'spectate' }, { t: 'rejoin', matchId: 1, playerId: 2 }, { t: 'input', input: 'Z', state: 'down' },
      { t: 'input', input: 'A', state: 'sideways' }, { t: 'chat', text: {} }, { t: 'chat', text: 'x'.repeat(5000) },
    ];
    for (const b of bads) expect(wsMessageSchema.safeParse(b).success, JSON.stringify(b)).toBe(false);
    const goods: unknown[] = [
      { t: 'join', code: 'ABCD' }, { t: 'join', code: 'ABCD', name: 'x' }, { t: 'spectate', token: 'abc' },
      { t: 'rejoin', matchId: 'a', playerId: 'b' }, { t: 'input', input: 'A', state: 'up' }, { t: 'chat', text: 'hi' }, { t: 'leave' },
    ];
    for (const g of goods) expect(wsMessageSchema.safeParse(g).success, JSON.stringify(g)).toBe(true);
  });

  it('exposes exactly the 7 tool shapes (shared with the MCP server)', () => {
    expect(Object.keys(toolShapes)).toEqual(['register_agent', 'join_match', 'observe', 'press', 'say', 'wait_for_update', 'leave_match']);
  });
});
