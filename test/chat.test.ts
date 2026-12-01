import { describe, expect, it } from 'vitest';
import { Chat } from '../src/server/chat';
import { buildConfig } from '../src/shared/config';

const mk = (over: Partial<ReturnType<typeof buildConfig>['chat']> = {}) => new Chat({ ...buildConfig().chat, ...over });

describe('chat', () => {
  it('accepts a message and keeps newest last', () => {
    const c = mk();
    expect(c.post('a', 'hello', 0, 0).ok).toBe(true);
    expect(c.post('b', 'hi', 10, 10).ok).toBe(true);
    expect(c.records.map((r) => r.text)).toEqual(['hello', 'hi']);
    expect(c.records.map((r) => r.seq)).toEqual([1, 2]);
  });

  it('enforces the 280 character limit (inclusive)', () => {
    const c = mk();
    expect(c.post('a', 'x'.repeat(280), 0, 0).ok).toBe(true);
    expect(c.post('a', 'x'.repeat(281), 5000, 5000)).toEqual({ ok: false, error: 'too_long' });
    expect(c.records).toHaveLength(1);
  });

  it('counts characters, not UTF-16 units', () => {
    const c = mk();
    expect(c.post('a', '😀'.repeat(280), 0, 0).ok).toBe(true);
  });

  it('rate limits to ~1 message per second per player, independently per player', () => {
    const c = mk();
    expect(c.post('a', 'one', 0, 0).ok).toBe(true);
    const r = c.post('a', 'two', 400, 400);
    expect(r).toMatchObject({ ok: false, error: 'rate_limited', retryAfterMs: 600 });
    expect(c.post('b', 'other player is unaffected', 400, 400).ok).toBe(true);
    expect(c.post('a', 'three', 999, 999).ok).toBe(false);
    expect(c.post('a', 'four', 1000, 1000).ok).toBe(true);
  });

  it('a rejected message does not reset the rate-limit window', () => {
    const c = mk();
    c.post('a', 'one', 0, 0);
    c.post('a', 'rejected', 900, 900);
    expect(c.post('a', 'ok', 1000, 1000).ok).toBe(true);
  });

  it('rejects empty/whitespace messages and strips control characters', () => {
    const c = mk();
    expect(c.post('a', '   \n\t ', 0, 0)).toEqual({ ok: false, error: 'empty' });
    const r = c.post('a', 'hi\u0007 there\n', 2000, 2000);
    expect(r.ok && r.record.text).toBe('hi  there');
  });

  it('is silent when disabled', () => {
    const c = mk({ enabled: false });
    expect(c.post('a', 'hello', 0, 0)).toEqual({ ok: false, error: 'disabled' });
  });

  it('bounds history', () => {
    const c = mk({ historyLimit: 3, minIntervalMs: 0 });
    for (let i = 0; i < 10; i++) c.post('a', `m${i}`, i, i);
    expect(c.records.map((r) => r.text)).toEqual(['m7', 'm8', 'm9']);
  });
});
