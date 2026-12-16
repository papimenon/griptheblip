import { describe, expect, it } from 'vitest';
import { CHAT_PACE_MS, Connection, type ConnectionDeps, type Identity, type SocketLike } from '../src/client/connection';
import type { ServerMsg } from '../src/shared/types';

class FakeSocket implements SocketLike {
  readyState = 0;
  sent: Array<Record<string, unknown>> = [];
  closed = false;
  onopen: SocketLike['onopen'] = null;
  onmessage: SocketLike['onmessage'] = null;
  onclose: SocketLike['onclose'] = null;
  onerror: SocketLike['onerror'] = null;
  send(d: string) {
    this.sent.push(JSON.parse(d));
  }
  close() {
    this.closed = true;
    this.readyState = 3;
  }
  // test helpers: act like the network
  open() {
    this.readyState = 1;
    this.onopen?.({});
  }
  recv(m: unknown) {
    this.onmessage?.({ data: JSON.stringify(m) });
  }
  drop(code = 1006) {
    this.readyState = 3;
    this.onclose?.({ code });
  }
}

function setup(saved: Identity | null) {
  const socks: FakeSocket[] = [];
  const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
  let stored = saved;
  const ui = { banner: [] as string[], notices: [] as string[], gone: [] as string[], replaced: 0, dropped: 0, msgs: [] as Array<[ServerMsg, boolean]> };
  const deps: ConnectionDeps = {
    open: () => {
      const s = new FakeSocket();
      socks.push(s);
      return s;
    },
    store: { get: () => stored, set: (v) => (stored = v) },
    setTimer: (fn, ms) => {
      const t = { fn, ms, live: true };
      timers.push(t);
      return t;
    },
    clearTimer: (h) => {
      (h as { live: boolean }).live = false;
    },
    rand: () => 0,
    isEnded: () => false,
    inMatch: () => stored !== null,
    hello: () => ({ name: 'Spec', kind: 'human' }),
    ui: {
      banner: (t) => ui.banner.push(t),
      chatNotice: (t) => ui.notices.push(t),
      gone: (m) => ui.gone.push(m),
      replaced: () => ui.replaced++,
      droppedBeforeJoin: () => ui.dropped++,
      disconnected: () => {},
      message: (m, r) => ui.msgs.push([m, r]),
    },
  };
  const conn = new Connection(deps);
  const fire = () => {
    const t = timers.find((x) => x.live);
    if (!t) throw new Error('no live timer');
    t.live = false;
    t.fn();
  };
  const last = () => socks[socks.length - 1] as FakeSocket;
  return { conn, socks, timers, ui, fire, last, stored: () => stored };
}

const joined = { t: 'joined', matchId: 'm', playerId: 'p', role: 'player', message: '', chat: true } as unknown as ServerMsg;
const notFound = { t: 'error', error: 'not_found' } as unknown as ServerMsg;
const player: Identity = { matchId: 'm', playerId: 'p', role: 'player' };
const spec: Identity = { matchId: 'm', playerId: 'p', role: 'spectator', spectateToken: 'tok' };

describe('Connection recovery', () => {
  it('rejoins with backoff after a drop and clears the banner on success', () => {
    const t = setup(player);
    t.conn.resume();
    t.last().open();
    expect(t.last().sent[0]).toEqual({ t: 'rejoin', matchId: 'm', playerId: 'p' });
    t.last().recv(joined);
    expect(t.ui.msgs[0]?.[1]).toBe(true);
    t.last().drop();
    expect(t.timers.at(-1)?.ms).toBe(500);
    t.fire();
    t.last().open();
    expect(t.last().sent[0]?.t).toBe('rejoin');
    t.last().recv(joined);
    expect(t.ui.banner.at(-1)).toBe('');
    expect(t.conn.isRecovering).toBe(false);
  });

  it('a failed rejoin by a player ends recovery and clears the session', () => {
    const t = setup(player);
    t.conn.resume();
    t.last().open();
    t.last().recv(notFound);
    expect(t.stored()).toBeNull();
    expect(t.ui.gone).toHaveLength(1);
    expect(t.socks).toHaveLength(1);
  });

  it('a spectator falls back to its token once, and a rejected token terminates recovery', () => {
    const t = setup(spec);
    t.conn.resume();
    t.last().open();
    t.last().recv(notFound); // seat gone -> re-spectate
    expect(t.socks).toHaveLength(2);
    t.last().open();
    expect(t.last().sent[0]).toEqual({ t: 'spectate', token: 'tok', name: 'Spec', kind: 'human' });
    t.last().recv(notFound); // token rejected -> stop
    expect(t.socks).toHaveLength(2);
    expect(t.stored()).toBeNull();
    expect(t.ui.gone).toHaveLength(1);
    expect(t.timers.filter((x) => x.live)).toHaveLength(0);
    expect(t.conn.isRecovering).toBe(false);
  });

  it('close code 4000 does not reconnect', () => {
    const t = setup(player);
    t.conn.resume();
    t.last().open();
    t.last().recv(joined);
    t.last().drop(4000);
    expect(t.ui.replaced).toBe(1);
    expect(t.timers.filter((x) => x.live)).toHaveLength(0);
  });
});

describe('Connection leave', () => {
  it('leaving while a rejoin socket is still CONNECTING cancels it and never restores the session', () => {
    const t = setup(player);
    t.conn.resume();
    const pending = t.last(); // still CONNECTING
    t.conn.leave();
    expect(pending.closed).toBe(true);
    pending.open(); // a late open must be ignored
    expect(pending.sent).toHaveLength(0);
    expect(t.stored()).toBeNull();
  });

  it('leaving during the backoff wait cancels the retry timer', () => {
    const t = setup(player);
    t.conn.resume();
    t.last().open();
    t.last().recv(joined);
    t.last().drop();
    expect(t.timers.some((x) => x.live)).toBe(true);
    t.conn.leave();
    expect(t.timers.filter((x) => x.live)).toHaveLength(0);
    expect(t.socks).toHaveLength(1);
  });
});

describe('Connection queued chat', () => {
  it('releases queued chat at least one pace interval apart', () => {
    const t = setup(player);
    t.conn.resume();
    t.last().open();
    t.last().recv(joined);
    t.last().drop();
    for (const text of ['a', 'b', 'c']) t.conn.send({ t: 'chat', text });
    t.fire();
    t.last().open();
    t.last().recv(joined);
    expect(t.last().sent.map((m) => m.t)).toEqual(['rejoin', 'chat']);
    expect(t.timers.find((x) => x.live)?.ms).toBe(CHAT_PACE_MS);
    t.fire();
    t.fire();
    expect(t.last().sent.filter((m) => m.t === 'chat').map((m) => m.text)).toEqual(['a', 'b', 'c']);
  });

  it('re-queues a chat the server rate-limited instead of losing it', () => {
    const t = setup(player);
    t.conn.resume();
    t.last().open();
    t.last().recv(joined);
    t.last().drop();
    t.conn.send({ t: 'chat', text: 'a' });
    t.fire();
    t.last().open();
    t.last().recv(joined);
    t.last().recv({ t: 'error', error: 'rate_limited' });
    t.fire();
    expect(t.last().sent.filter((m) => m.t === 'chat')).toHaveLength(2);
  });

  it('tells the person when a queued chat is rejected for good', () => {
    const t = setup(player);
    t.conn.resume();
    t.last().open();
    t.last().recv(joined);
    t.last().drop();
    t.conn.send({ t: 'chat', text: 'too long' });
    t.fire();
    t.last().open();
    t.last().recv(joined);
    t.last().recv({ t: 'error', error: 'too_long' });
    expect(t.ui.notices.at(-1)).toContain('too long');
  });
});
