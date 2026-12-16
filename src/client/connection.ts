import type { ClientMsg, ServerMsg } from '../shared/types';
import { CLOSE_REPLACED, OutQueue, backoffDelay, shouldReconnect } from './reconnect';

/** server chat allows one message per second; queued chat is released slower than that */
export const CHAT_PACE_MS = 1100;

export interface SocketLike {
  readyState: number;
  send(data: string): void;
  close(): void;
  onopen: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: { code: number }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
}

export interface Identity {
  matchId: string;
  playerId: string;
  role?: 'player' | 'spectator';
  /** spectator link token, kept so a spectator whose seat is gone can re-spectate */
  spectateToken?: string;
}

export interface ConnectionDeps {
  open(): SocketLike;
  store: { get(): Identity | null; set(v: Identity | null): void };
  setTimer(fn: () => void, ms: number): unknown;
  clearTimer(h: unknown): void;
  rand?: () => number;
  isEnded(): boolean;
  /** true once the person is in a match (a drop before that belongs to the lobby) */
  inMatch(): boolean;
  hello(): { name: string; kind: 'human' | 'agent' };
  ui: {
    banner(text: string): void;
    chatNotice(text: string): void;
    /** recovery is over and the match is gone: show this in the lobby */
    gone(message: string): void;
    /** another tab took the seat */
    replaced(): void;
    /** the socket dropped before the person was in a match */
    droppedBeforeJoin(): void;
    /** any socket went away: release held keys */
    disconnected(): void;
    /** every other server message; `resumed` is true for the `joined` that ends a recovery */
    message(m: ServerMsg, resumed: boolean): void;
  };
}

const OPEN = 1;
const GONE_MSG = 'That match is over or no longer available. Start or join another.';

/**
 * Socket lifecycle: connect, recover from drops (rejoin with backoff, then re-spectate once),
 * and cancel everything on leave. Every callback is tied to a generation so a superseded or
 * cancelled socket can never act.
 */
export class Connection {
  private sock: SocketLike | null = null;
  private gen = 0;
  private recovering = false;
  private phase: 'rejoin' | 'respectate' = 'rejoin';
  private attempt = 0;
  private retry: unknown = null;
  private flushTimer: unknown = null;
  private lastFlushed: ClientMsg | null = null;
  private readonly outbox = new OutQueue<ClientMsg>();

  constructor(private readonly d: ConnectionDeps) {}

  get isRecovering(): boolean {
    return this.recovering;
  }
  get isOpen(): boolean {
    return this.sock !== null && this.sock.readyState === OPEN;
  }

  /** a fresh join/spectate; supersedes any recovery in progress */
  connect(onOpen: () => void): void {
    this.cancelTimers();
    this.recovering = false;
    this.attempt = 0;
    this.outbox.clear();
    this.open(onOpen);
  }

  /** reload with a saved session: rejoin it, and return to the lobby if it is gone */
  resume(): void {
    this.recovering = true;
    this.phase = 'rejoin';
    this.d.ui.banner('Reconnecting…');
    this.tryConnect();
  }

  /** the person left: cancel retries, invalidate pending sockets, forget the session */
  leave(): void {
    this.gen++;
    this.cancelTimers();
    this.detachAndClose();
    this.recovering = false;
    this.attempt = 0;
    this.lastFlushed = null;
    this.outbox.clear();
    this.d.store.set(null);
    this.d.ui.banner('');
  }

  /** tab visible / network back: skip the wait */
  retryNow(): void {
    if (!this.recovering || !this.d.store.get()) return;
    if (this.sock && (this.sock.readyState === OPEN || this.sock.readyState === 0)) return;
    this.attempt = 0;
    this.tryConnect();
  }

  send(m: ClientMsg): void {
    if (this.isOpen) {
      this.sock?.send(JSON.stringify(m));
      return;
    }
    if (m.t === 'chat' && this.recovering) {
      this.outbox.push(m);
      this.d.ui.chatNotice('Reconnecting… your message will send when you are back.');
    } else if (m.t === 'input' || m.t === 'press' || m.t === 'chat') {
      this.d.ui.chatNotice('Not connected. Reconnecting…');
    }
  }

  private open(onOpen: () => void): void {
    const g = ++this.gen;
    this.detachAndClose();
    const sock = this.d.open();
    this.sock = sock;
    sock.onopen = () => {
      if (g === this.gen) onOpen();
    };
    sock.onmessage = (ev) => {
      if (g !== this.gen) return;
      let msg: ServerMsg;
      try {
        msg = JSON.parse(String(ev.data)) as ServerMsg;
      } catch {
        console.warn('ignored malformed server message');
        return;
      }
      this.onMessage(msg);
    };
    sock.onerror = () => console.warn('websocket error');
    sock.onclose = (ev) => {
      if (g === this.gen) this.onClose(ev.code);
    };
  }

  private detachAndClose(): void {
    const s = this.sock;
    this.sock = null;
    if (!s) return;
    s.onopen = s.onmessage = s.onclose = s.onerror = null;
    s.close();
  }

  private cancelTimers(): void {
    if (this.retry !== null) this.d.clearTimer(this.retry);
    if (this.flushTimer !== null) this.d.clearTimer(this.flushTimer);
    this.retry = this.flushTimer = null;
  }

  private tryConnect(): void {
    this.cancelTimers();
    const id = this.d.store.get();
    if (!id) return;
    if (this.phase === 'respectate' && id.spectateToken) {
      const token = id.spectateToken;
      this.open(() => this.send({ t: 'spectate', token, ...this.d.hello() }));
    } else {
      this.open(() => this.send({ t: 'rejoin', matchId: id.matchId, playerId: id.playerId }));
    }
  }

  private schedule(): void {
    this.recovering = true;
    this.d.ui.banner('Reconnecting…');
    this.cancelTimers();
    this.retry = this.d.setTimer(() => this.tryConnect(), backoffDelay(this.attempt++, this.d.rand));
  }

  private onClose(code: number): void {
    this.d.ui.disconnected();
    this.cancelTimers();
    if (code === CLOSE_REPLACED) {
      this.recovering = false;
      this.d.ui.replaced();
      return;
    }
    if (shouldReconnect({ ended: this.d.isEnded(), code, hasIdentity: this.d.store.get() !== null })) this.schedule();
    else if (!this.d.isEnded() && !this.d.inMatch()) this.d.ui.droppedBeforeJoin();
  }

  private giveUp(message: string): void {
    this.leave();
    this.d.ui.gone(message);
  }

  private onMessage(m: ServerMsg): void {
    if (this.recovering && m.t === 'error' && m.error === 'not_found') {
      // a failed rejoin may fall back to the spectator token once; a failed re-spectate ends recovery
      const id = this.d.store.get();
      if (this.phase === 'rejoin' && id?.role === 'spectator' && id.spectateToken) {
        this.phase = 'respectate';
        this.tryConnect();
      } else {
        this.giveUp(GONE_MSG);
      }
      return;
    }
    if (m.t === 'error' && this.lastFlushed?.t === 'chat') {
      const lost = this.lastFlushed;
      this.lastFlushed = null;
      if (m.error === 'rate_limited') {
        this.outbox.unshift(lost);
        this.scheduleFlush();
      } else {
        this.d.ui.chatNotice(`Message not sent: ${lost.text}`);
      }
      return;
    }
    if (m.t === 'chat') this.lastFlushed = null;
    const resumed = this.recovering && m.t === 'joined';
    if (resumed) {
      this.recovering = false;
      this.attempt = 0;
      this.phase = 'rejoin';
      this.d.ui.banner('');
    }
    this.d.ui.message(m, resumed);
    if (m.t === 'joined') this.flush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer === null && this.outbox.length) this.flushTimer = this.d.setTimer(() => this.flush(), CHAT_PACE_MS);
  }

  /** release queued chat one message per CHAT_PACE_MS so the server's rate limit accepts each */
  private flush(): void {
    this.flushTimer = null;
    if (!this.isOpen) return;
    const next = this.outbox.shift();
    if (!next) return;
    this.lastFlushed = next;
    this.sock?.send(JSON.stringify(next));
    this.scheduleFlush();
  }
}
