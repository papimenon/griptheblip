/** Counts failed lookups per key (remote address) so a code cannot be enumerated across many sockets. */
export class FailureThrottle {
  private readonly log = new Map<string, number[]>();

  constructor(
    private readonly maxFailures = 10,
    private readonly windowMs = 60_000,
  ) {}

  private recent(key: string, now: number): number[] {
    const r = (this.log.get(key) ?? []).filter((t) => now - t < this.windowMs);
    if (r.length) this.log.set(key, r);
    else this.log.delete(key);
    return r;
  }

  blocked(key: string, now = Date.now()): boolean {
    return this.recent(key, now).length >= this.maxFailures;
  }

  fail(key: string, now = Date.now()): void {
    const r = this.recent(key, now);
    r.push(now);
    this.log.set(key, r);
    if (this.log.size > 5000) for (const k of [...this.log.keys()]) this.recent(k, now);
  }
}
