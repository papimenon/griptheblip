import { describe, expect, it } from 'vitest';
import { clockLevel, formatClock } from '../src/client/clock';
import { buildConfig } from '../src/shared/config';

describe('round clock display', () => {
  it('formats mm:ss and starts at 3:00 for the configured round length', () => {
    expect(formatClock(buildConfig().round.limitMs / 1000)).toBe('3:00');
    expect(formatClock(179.9)).toBe('3:00');
    expect(formatClock(180)).toBe('3:00');
    expect(formatClock(125)).toBe('2:05');
    expect(formatClock(60)).toBe('1:00');
    expect(formatClock(59.1)).toBe('1:00');
    expect(formatClock(9.2)).toBe('0:10');
    expect(formatClock(0.1)).toBe('0:01');
    expect(formatClock(0)).toBe('0:00');
    expect(formatClock(-3)).toBe('0:00');
  });

  it('turns amber under 60 s and red under 20 s while playing', () => {
    expect(clockLevel(180, 'playing')).toBe('normal');
    expect(clockLevel(61, 'playing')).toBe('normal');
    expect(clockLevel(60, 'playing')).toBe('warn');
    expect(clockLevel(21, 'playing')).toBe('warn');
    expect(clockLevel(20, 'playing')).toBe('crit');
    expect(clockLevel(0, 'playing')).toBe('crit');
  });

  it('shows no urgency during the countdown or after a win', () => {
    expect(clockLevel(10, 'countdown')).toBe('normal');
    expect(clockLevel(10, 'won')).toBe('normal');
  });
});
