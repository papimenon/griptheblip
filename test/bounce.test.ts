import { describe, expect, it } from 'vitest';
import { BounceDetector } from '../src/client/bounce';

const arena = { width: 100, height: 100 };

describe('BounceDetector', () => {
  it('detects a reversal at a wall but not in open space', () => {
    const d = new BounceDetector();
    expect(d.update(90, 50, arena, 1.5)).toBe(false);
    expect(d.update(96, 52, arena, 1.5)).toBe(false);
    expect(d.update(97, 54, arena, 1.5)).toBe(false);
    expect(d.update(95, 56, arena, 1.5)).toBe(true);
    expect(d.update(89, 58, arena, 1.5)).toBe(false);
    const e = new BounceDetector();
    e.update(50, 50, arena, 1.5);
    e.update(52, 50, arena, 1.5);
    expect(e.update(50, 50, arena, 1.5)).toBe(false); // reversal away from any wall
  });
  it('detects horizontal-wall bounces and forgets state on reset', () => {
    const d = new BounceDetector();
    d.update(50, 10, arena, 1.5);
    d.update(51, 2, arena, 1.5);
    expect(d.update(52, 4, arena, 1.5)).toBe(true);
    d.reset();
    expect(d.update(52, 3, arena, 1.5)).toBe(false);
  });
});
