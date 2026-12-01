import type { GameConfig } from '../shared/config';

export type ChatError = 'disabled' | 'empty' | 'too_long' | 'rate_limited';

export interface ChatRecord {
  seq: number;
  senderId: string;
  text: string;
  /** ms since match start */
  atMs: number;
}

export type ChatPostResult =
  | { ok: true; record: ChatRecord }
  | { ok: false; error: ChatError; retryAfterMs?: number };

/** Shared match chat: length cap, per-sender rate limit, bounded history. */
export class Chat {
  readonly records: ChatRecord[] = [];
  private readonly lastSentAt = new Map<string, number>();
  private seq = 0;

  constructor(private readonly cfg: GameConfig['chat']) {}

  get enabled(): boolean {
    return this.cfg.enabled;
  }

  post(senderId: string, raw: string, nowMs: number, atMs: number): ChatPostResult {
    if (!this.cfg.enabled) return { ok: false, error: 'disabled' };
    // strip control characters, trim
    const text = String(raw ?? '')
      // eslint-disable-next-line no-control-regex -- stripping control characters is the point
      .replace(/[\u0000-\u001f\u007f]/g, ' ')
      .trim();
    if (text.length === 0) return { ok: false, error: 'empty' };
    if (Array.from(text).length > this.cfg.maxLen) return { ok: false, error: 'too_long' };
    const last = this.lastSentAt.get(senderId);
    if (last !== undefined && nowMs - last < this.cfg.minIntervalMs) {
      return { ok: false, error: 'rate_limited', retryAfterMs: Math.ceil(this.cfg.minIntervalMs - (nowMs - last)) };
    }
    this.lastSentAt.set(senderId, nowMs);
    const record: ChatRecord = { seq: ++this.seq, senderId, text, atMs };
    this.records.push(record);
    if (this.records.length > this.cfg.historyLimit) this.records.shift();
    return { ok: true, record };
  }
}
