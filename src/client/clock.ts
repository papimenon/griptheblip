/** Display helpers for the big round clock (pure, so they can be unit-tested without a DOM). */
export type ClockLevel = 'normal' | 'warn' | 'crit';

/** Presentation thresholds (not gameplay numbers): amber under a minute, red + pulsing under 20 s. */
export const CLOCK_WARN_S = 60;
export const CLOCK_CRIT_S = 20;

/** mm:ss, rounded up so the clock reads 3:00 at the start and 0:00 only when time is really up. */
export function formatClock(timeLeftS: number): string {
  const total = Math.max(0, Math.ceil(timeLeftS - 1e-9));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/** Urgency only applies while the round is actually being played. */
export function clockLevel(timeLeftS: number, status: 'countdown' | 'playing' | 'won' | 'lost'): ClockLevel {
  if (status !== 'playing') return 'normal';
  if (timeLeftS <= CLOCK_CRIT_S) return 'crit';
  if (timeLeftS <= CLOCK_WARN_S) return 'warn';
  return 'normal';
}
