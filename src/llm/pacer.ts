/** Client-side pacing under the server's budgets: <= 4 presses per second (limit 5) and >= 1.2 s between messages (~1/s). */
export class Pacer {
  private readonly presses: number[] = [];
  private lastSay = -Infinity;
  constructor(
    private readonly maxPressPerS = 4,
    private readonly sayGapMs = 1200,
    private readonly now: () => number = Date.now,
    readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void> = abortableSleep,
  ) {}
  async press(signal?: AbortSignal): Promise<void> {
    const t = this.now();
    const prior = this.presses[this.presses.length - this.maxPressPerS];
    const at = prior === undefined ? t : Math.max(t, prior + 1000);
    this.presses.push(at);
    if (this.presses.length > this.maxPressPerS * 4) this.presses.splice(0, this.presses.length - this.maxPressPerS * 4);
    if (at > t) await this.sleep(at - t, signal);
  }
  async say(signal?: AbortSignal): Promise<void> {
    const t = this.now();
    const at = Math.max(t, this.lastSay + this.sayGapMs);
    this.lastSay = at;
    if (at > t) await this.sleep(at - t, signal);
  }
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal?.reason);
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}
