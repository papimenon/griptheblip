import { describe, expect, it } from 'vitest';
import { BACKOFF_MAX_MS, OutQueue, backoffDelay, shouldReconnect } from '../src/client/reconnect';

describe('reconnect backoff', () => {
  it('never waits less than 0.5s and grows exponentially', () => {
    expect(backoffDelay(0, () => 0)).toBe(500);
    expect(backoffDelay(0, () => 0.999)).toBeLessThanOrEqual(750);
    expect(backoffDelay(1, () => 0)).toBe(1000);
    expect(backoffDelay(2, () => 0)).toBe(2000);
    for (let a = 0; a < 30; a++) expect(backoffDelay(a, () => 0)).toBeGreaterThanOrEqual(500);
  });
  it('is capped at 10s', () => {
    for (const a of [5, 10, 100]) {
      expect(backoffDelay(a, () => 0.999)).toBe(BACKOFF_MAX_MS);
      expect(backoffDelay(a, () => 0)).toBe(BACKOFF_MAX_MS);
    }
  });
});

describe('shouldReconnect', () => {
  it('retries drops while a match is live', () => {
    expect(shouldReconnect({ ended: false, code: 1006, hasIdentity: true })).toBe(true);
  });
  it('does not retry after the match ended, when replaced by another tab, or with no identity', () => {
    expect(shouldReconnect({ ended: true, code: 1006, hasIdentity: true })).toBe(false);
    expect(shouldReconnect({ ended: false, code: 4000, hasIdentity: true })).toBe(false);
    expect(shouldReconnect({ ended: false, code: 1006, hasIdentity: false })).toBe(false);
  });
});

describe('OutQueue', () => {
  it('drains in order and keeps only the newest entries', () => {
    const q = new OutQueue<number>(3);
    [1, 2, 3, 4].forEach((n) => q.push(n));
    expect(q.drain()).toEqual([2, 3, 4]);
    expect(q.length).toBe(0);
  });
});
