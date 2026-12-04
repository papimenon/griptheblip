import { describe, expect, it } from 'vitest';
import { BounceCounter } from '../src/client/bounce';

describe('BounceCounter', () => {
  it('baselines on the first view, then reports one per increment (including the final view)', () => {
    const c = new BounceCounter();
    expect(c.update(5)).toBe(0);
    expect(c.update(5)).toBe(0);
    expect(c.update(6)).toBe(1);
    expect(c.update(8)).toBe(2); // consecutive bounces between views are not merged
    expect(c.update(20)).toBe(3); // capped
  });
  it('ignores a missing counter and re-baselines when it goes backwards', () => {
    const c = new BounceCounter();
    expect(c.update(undefined)).toBe(0);
    c.update(9);
    expect(c.update(0)).toBe(0);
    expect(c.update(1)).toBe(1);
  });
});
