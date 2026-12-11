import { describe, expect, it } from 'vitest';
import { formatTotalGames } from '../src/client/leaderboardTotal';

describe('formatTotalGames', () => {
  it('formats finite numbers, including zero', () => {
    expect(formatTotalGames(0)).toBe('0');
    expect(formatTotalGames(42)).toBe('42');
    expect(formatTotalGames(12345)).toBe('12,345');
  });
  it.each([undefined, null, NaN, Infinity, -Infinity, '7', {}])('shows a dash for %s', (v) => {
    expect(formatTotalGames(v)).toBe('–');
  });
});
