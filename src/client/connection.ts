import type { ClientMsg, ServerMsg } from '../shared/types';
import { CLOSE_REPLACED, backoffDelay, shouldReconnect } from './reconnect';

/** server chat allows one message per second; queued chat is released slower than that */
export const CHAT_PACE_MS = 1100;
/** a sent chat that is neither echoed nor rejected within this long is reported as possibly lost */
export const CHAT_ACK_TIMEOUT_MS = 5000;
/** a chat is sent at most this many times (rate-limit retries and reconnects included) */
export const CHAT_MAX_ATTEMPTS = 3;
const CHAT_QUEUE_MAX = 20;

interface ChatEntry {
  /** correlates the server's ack / error with this message, whatever happened to earlier ones */
  id: string;
  text: string;
  attempts: number;
}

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
  now(): number;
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
  // Chat delivery: ONE queue for all outgoing chat, one message outstanding at a time, paced.
  private readonly chatQueue: ChatEntry[] = [];
  private pending: ChatEntry | null = null;
  private ackTimer: unknown = null;
  private paceTimer: unknown = null;
  private lastChatAt = -Infinity;
  private chatSeq = 0;
  private readonly idPrefix = Math.random().toString(36).slice(2, 8);
  /** true once the server has confirmed this socket as a participant (`joined`) */
  private ready = false;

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
    this.resetChat();
    if (this.recovering) this.d.ui.banner('');
    this.recovering = false;
    this.attempt = 0;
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
    this.resetChat();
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
    if (m.t === 'chat') return this.sendChat(m.text);
    if (this.isOpen) {
      this.sock?.send(JSON.stringify(m));
      return;
    }
    if (m.t === 'input' || m.t === 'press') this.d.ui.chatNotice('Not connected. Reconnecting…');
  }

  /** all outgoing chat, fresh or retried, goes through here */
  sendChat(text: string): void {
    if (!this.isOpen && !this.recovering) {
      this.d.ui.chatNotice('Not connected. Reconnecting…');
      return;
    }
    // the cap counts the outstanding message too, so requeueing it on close can never exceed it
    if (this.chatQueue.length + (this.pending ? 1 : 0) >= CHAT_QUEUE_MAX) {
      this.d.ui.chatNotice('Too many unsent messages. Wait a moment.');
      return;
    }
    this.chatQueue.push({ id: `${this.idPrefix}-${++this.chatSeq}`, text, attempts: 0 });
    if (!this.isOpen) this.d.ui.chatNotice('Reconnecting… your message will send when you are back.');
    this.pump();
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
    this.retry = null;
  }

  private resetChat(): void {
    this.chatQueue.length = 0;
    this.pending = null;
    this.stopChatTimers();
  }

  private stopChatTimers(): void {
    if (this.ackTimer !== null) this.d.clearTimer(this.ackTimer);
    if (this.paceTimer !== null) this.d.clearTimer(this.paceTimer);
    this.ackTimer = this.paceTimer = null;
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
    this.ready = false;
    this.stopChatTimers();
    // a chat that was sent but never confirmed may or may not have arrived: retry it first rather than lose it
    if (this.pending) this.settleChat('closed');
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
    // Chat replies are matched by id. A reply for any message other than the outstanding one
    // (e.g. a late ack for one that already timed out) never settles the current message.
    if (m.t === 'chat_ack') {
      if (this.pending?.id === m.id) {
        this.pending = null;
        if (this.ackTimer !== null) this.d.clearTimer(this.ackTimer);
        this.ackTimer = null;
        this.pump();
      }
      return;
    }
    if (m.t === 'error' && m.id !== undefined) {
      if (this.pending?.id === m.id) this.settleChat(m.error);
      return;
    }
    const resumed = this.recovering && m.t === 'joined';
    if (resumed) {
      this.recovering = false;
      this.attempt = 0;
      this.phase = 'rejoin';
      this.d.ui.banner('');
    }
    if (m.t === 'joined') this.ready = true;
    this.d.ui.message(m, resumed);
    if (m.t === 'joined') this.pump();
  }

  /**
   * The outstanding chat was rejected (`reason` is the server's error), or the socket closed / the
   * ack timed out. Retry it first in line while attempts remain; otherwise tell the person.
   */
  private settleChat(reason: string): void {
    const e = this.pending;
    this.pending = null;
    if (this.ackTimer !== null) this.d.clearTimer(this.ackTimer);
    this.ackTimer = null;
    if (!e) return;
    const retryable = reason === 'rate_limited' || reason === 'closed';
    if (retryable && e.attempts < CHAT_MAX_ATTEMPTS) {
      this.chatQueue.unshift(e);
      this.pump();
    } else if (reason === 'timeout' || reason === 'closed') {
      this.d.ui.chatNotice(`Message may not have been sent: ${e.text}`);
      this.pump();
    } else {
      this.d.ui.chatNotice(`Message not sent: ${e.text}`);
      this.pump();
    }
  }

  /** send the next queued chat if nothing is outstanding, the socket is ready, and the pace allows */
  private pump(): void {
    if (this.pending || this.paceTimer !== null || !this.ready || !this.isOpen) return;
    const e = this.chatQueue[0];
    if (!e) return;
    const wait = this.lastChatAt + CHAT_PACE_MS - this.d.now();
    if (wait > 0) {
      this.paceTimer = this.d.setTimer(() => {
        this.paceTimer = null;
        this.pump();
      }, wait);
      return;
    }
    this.chatQueue.shift();
    e.attempts++;
    this.pending = e;
    this.lastChatAt = this.d.now();
    this.sock?.send(JSON.stringify({ t: 'chat', text: e.text, id: e.id }));
    this.ackTimer = this.d.setTimer(() => {
      this.ackTimer = null;
      this.settleChat('timeout');
    }, CHAT_ACK_TIMEOUT_MS);
  }
}
