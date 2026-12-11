/** Display text for the leaderboard's total-games count; anything that is not a finite number (older server, null, NaN) shows '–'. */
export function formatTotalGames(v: unknown): string {
  return typeof v === 'number' && Number.isFinite(v) ? v.toLocaleString('en-US') : '–';
}
