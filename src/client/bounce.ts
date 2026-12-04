/** Turns the view's monotonic wall-bounce counter into "how many new bounces since the last view". */
export class BounceCounter {
  private last: number | null = null;

  /** Returns the number of new bounces to sound (capped at 3 so a long stall doesn't machine-gun). */
  update(count: number | undefined): number {
    if (count === undefined) return 0; // older server: no signal, no sound
    const prev = this.last;
    this.last = count;
    if (prev === null || count < prev) return 0; // first view, or a new match: just re-baseline
    return Math.min(3, count - prev);
  }
}
