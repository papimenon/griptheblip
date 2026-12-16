/** Reconnect policy for the browser WebSocket; kept free of DOM so it can be unit tested. */

export const BACKOFF_BASE_MS = 500;
export const BACKOFF_MAX_MS = 10_000;
/** close code the server uses when a newer connection (another tab) takes over the seat */
export const CLOSE_REPLACED = 4000;

/** Exponential backoff with jitter: attempt 0 waits 0.5-0.75s, doubling up to a 10s cap. `rand` is in [0, 1). */
export function backoffDelay(attempt: number, rand: () => number = Math.random): number {
  const base = BACKOFF_BASE_MS * 2 ** Math.max(0, Math.min(attempt, 10));
  return Math.round(Math.min(BACKOFF_MAX_MS, base * (1 + rand() * 0.5)));
}

/** Whether a closed socket should be re-established. */
export function shouldReconnect(opts: { ended: boolean; code: number; hasIdentity: boolean }): boolean {
  return !opts.ended && opts.code !== CLOSE_REPLACED && opts.hasIdentity;
}

/** Holds a bounded queue of messages to flush after a reconnect. */
export class OutQueue<T> {
  private items: T[] = [];
  constructor(private readonly max = 20) {}
  push(m: T): void {
    this.items.push(m);
    if (this.items.length > this.max) this.items.shift();
  }
  shift(): T | undefined {
    return this.items.shift();
  }
  unshift(m: T): void {
    this.items.unshift(m);
  }
  drain(): T[] {
    const out = this.items;
    this.items = [];
    return out;
  }
  clear(): void {
    this.items = [];
  }
  get length(): number {
    return this.items.length;
  }
}
