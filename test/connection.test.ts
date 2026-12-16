import { describe, expect, it } from 'vitest';
import { CHAT_ACK_TIMEOUT_MS, CHAT_MAX_ATTEMPTS, CHAT_PACE_MS, Connection, type ConnectionDeps, type Identity, type SocketLike } from '../src/client/connection';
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
  const timers: Array<{ fn: () => void; ms: number; due: number; live: boolean }> = [];
  let clock = 1_000_000;
  let stored = saved;
  const ui = { banner: [] as string[], notices: [] as string[], gone: [] as string[], replaced: 0, dropped: 0, msgs: [] as Array<[ServerMsg, boolean]> };
  const deps: ConnectionDeps = {
    open: () => {
      const s = new FakeSocket();
      socks.push(s);
      return s;
    },
    store: { get: () => stored, set: (v) => (stored = v) },
    now: () => clock,
    setTimer: (fn, ms) => {
      const t = { fn, ms, due: clock + ms, live: true };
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
  /** run the earliest live timer, moving the fake clock to its due time */
  const fire = () => {
    const t = timers.filter((x) => x.live).sort((a, b) => a.due - b.due)[0];
    if (!t) throw new Error('no live timer');
    t.live = false;
    clock = Math.max(clock, t.due);
    t.fn();
  };
  const advance = (ms: number) => {
    clock += ms;
  };
  const last = () => socks[socks.length - 1] as FakeSocket;
  return { conn, socks, timers, ui, fire, advance, last, stored: () => stored };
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

const echo = (text: string, from: 'you' | 'partner' = 'you') => ({ t: 'chat', entry: { from, text, t: 1 } });
/** ids the client attached to chat sends, in send order */
const sentIds = (s: FakeSocket) => s.sent.filter((m) => m.t === 'chat').map((m) => m.id as string);
/** the server accepts the chat with this text (its most recent send) */
const ack = (s: FakeSocket, text: string) => {
  const m = [...s.sent].reverse().find((x) => x.t === 'chat' && x.text === text);
  s.recv(echo(text));
  s.recv({ t: 'chat_ack', id: m?.id });
};
/** the server rejects a chat; `which` picks the nth chat sent (default: the latest) */
const reject = (s: FakeSocket, error: string, which = -1) => {
  const ids = sentIds(s);
  s.recv({ t: 'error', error, id: ids.at(which) });
};
const chats = (s: FakeSocket) => s.sent.filter((m) => m.t === 'chat').map((m) => m.text);

/** a joined, open connection */
function live() {
  const t = setup(player);
  t.conn.resume();
  t.last().open();
  t.last().recv(joined);
  return t;
}
/** drop and come back (rejoin answered) */
function reconnect(t: ReturnType<typeof live>) {
  t.last().drop();
  t.fire(); // backoff timer
  t.last().open();
  t.last().recv(joined);
}

describe('Connection chat delivery', () => {
  it('sends one chat at a time, each after the previous is acknowledged and the pace has passed', () => {
    const t = live();
    for (const x of ['a', 'b', 'c']) t.conn.send({ t: 'chat', text: x });
    expect(chats(t.last())).toEqual(['a']);
    ack(t.last(), 'a');
    expect(chats(t.last())).toEqual(['a']); // pace not yet elapsed
    t.fire();
    expect(chats(t.last())).toEqual(['a', 'b']);
    ack(t.last(), 'b');
    t.fire();
    expect(chats(t.last())).toEqual(['a', 'b', 'c']);
  });

  it('paces queued chat even when the clock has not moved (>= 1.1s between sends)', () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'a' });
    ack(t.last(), 'a');
    t.conn.send({ t: 'chat', text: 'b' });
    expect(chats(t.last())).toEqual(['a']);
    t.advance(CHAT_PACE_MS - 1);
    t.conn.send({ t: 'chat', text: 'c' }); // fresh chat does not bypass the pace either
    expect(chats(t.last())).toEqual(['a']);
    t.fire();
    expect(chats(t.last())).toEqual(['a', 'b']);
  });

  it('fresh chat cannot starve a queued retry: the retried message stays at the head', () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'A' });
    reject(t.last(), 'rate_limited');
    t.conn.send({ t: 'chat', text: 'fresh1' });
    t.conn.send({ t: 'chat', text: 'fresh2' });
    t.fire();
    expect(chats(t.last())).toEqual(['A', 'A']); // A retried before any fresh message
    ack(t.last(), 'A');
    t.fire();
    expect(chats(t.last())).toEqual(['A', 'A', 'fresh1']);
  });

  it('a delayed rate-limit reply does not lose A or duplicate B', () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'A' });
    t.conn.send({ t: 'chat', text: 'B' });
    t.advance(CHAT_PACE_MS * 2); // reply is late, longer than the pace
    expect(chats(t.last())).toEqual(['A']); // B is NOT sent while A is outstanding
    reject(t.last(), 'rate_limited');
    expect(chats(t.last())).toEqual(['A', 'A']); // pace already elapsed: A goes again, still ahead of B
    ack(t.last(), 'A');
    t.fire();
    expect(chats(t.last())).toEqual(['A', 'A', 'B']);
  });

  it("a partner's chat does not acknowledge ours", () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'mine' });
    t.last().recv(echo('hello', 'partner'));
    reject(t.last(), 'rate_limited'); // still ours that is outstanding
    t.fire();
    expect(chats(t.last())).toEqual(['mine', 'mine']);
    expect(t.ui.msgs.some(([m]) => m.t === 'chat')).toBe(true); // partner chat still shown
  });

  it('puts an unconfirmed chat back at the head when the socket closes, across repeated disconnects', () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'A' });
    t.conn.send({ t: 'chat', text: 'B' });
    reconnect(t); // A was outstanding
    t.fire(); // pace
    expect(chats(t.last())).toEqual(['A']);
    t.last().drop();
    expect(t.ui.notices.some((n) => n.startsWith('Message may not have been sent'))).toBe(false); // attempts remain
    t.fire();
    t.last().open();
    t.last().recv(joined);
    t.fire();
    expect(chats(t.last())).toEqual(['A']);
    ack(t.last(), 'A');
    t.fire();
    expect(chats(t.last())).toEqual(['A', 'B']);
  });

  it('stops retrying after the attempt bound and says so', () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'A' });
    for (let i = 1; i < CHAT_MAX_ATTEMPTS; i++) {
      reject(t.last(), 'rate_limited');
      t.fire();
    }
    expect(chats(t.last())).toHaveLength(CHAT_MAX_ATTEMPTS);
    reject(t.last(), 'rate_limited');
    expect(t.ui.notices.at(-1)).toBe('Message not sent: A');
    expect(t.timers.filter((x) => x.live && x.ms === CHAT_PACE_MS)).toHaveLength(0);
    expect(chats(t.last())).toHaveLength(CHAT_MAX_ATTEMPTS);
  });

  it('reports a chat that is never acknowledged instead of dropping it silently', () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'A' });
    t.fire(); // the ack timer
    expect(t.timers.some((x) => x.ms === CHAT_ACK_TIMEOUT_MS)).toBe(true);
    expect(t.ui.notices.at(-1)).toBe('Message may not have been sent: A');
  });

  it('tells the person when chat is rejected for good', () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'too long' });
    reject(t.last(), 'too_long');
    expect(t.ui.notices.at(-1)).toBe('Message not sent: too long');
    expect(chats(t.last())).toEqual(['too long']);
  });

  it('queues chat typed during a drop and sends it after rejoin', () => {
    const t = live();
    t.last().drop();
    t.conn.send({ t: 'chat', text: 'later' });
    t.fire();
    t.last().open();
    expect(chats(t.last())).toEqual([]);
    t.last().recv(joined);
    expect(chats(t.last())).toEqual(['later']);
  });
});

describe('Connection chat: replies are matched to their own message', () => {
  /** A is sent, never answered, times out; B is then sent while A's reply is still in flight */
  function stalledA() {
    const t = live();
    t.conn.send({ t: 'chat', text: 'A' });
    t.conn.send({ t: 'chat', text: 'B' });
    t.fire(); // 5s ack timeout for A
    expect(t.ui.notices.at(-1)).toBe('Message may not have been sent: A');
    expect(chats(t.last())).toEqual(['A', 'B']); // B went out after the stall
    return t;
  }

  it("a late ack for timed-out A does not acknowledge outstanding B (B's rate-limit is still retried)", () => {
    const t = stalledA();
    const [idA, idB] = sentIds(t.last());
    t.last().recv({ t: 'chat_ack', id: idA }); // A accepted after all
    t.last().recv({ t: 'error', error: 'rate_limited', id: idB }); // B rejected
    t.fire();
    expect(chats(t.last())).toEqual(['A', 'B', 'B']); // B retried, not lost
    expect(t.ui.notices.some((n) => n.includes('Message not sent: B'))).toBe(false);
    t.last().recv({ t: 'chat_ack', id: sentIds(t.last())[2] });
    expect(t.ui.msgs.some(([m]) => m.t === 'error')).toBe(false);
  });

  it('a late error for timed-out A is ignored and does not disturb outstanding B', () => {
    const t = stalledA();
    const [idA, idB] = sentIds(t.last());
    t.last().recv({ t: 'error', error: 'rate_limited', id: idA });
    expect(t.timers.filter((x) => x.live && x.ms === CHAT_PACE_MS)).toHaveLength(0);
    expect(chats(t.last())).toEqual(['A', 'B']);
    t.last().recv({ t: 'chat_ack', id: idB });
    expect(t.ui.notices.at(-1)).toBe('Message may not have been sent: A');
  });

  it('errors without an id are not chat replies and reach the UI untouched', () => {
    const t = live();
    t.conn.send({ t: 'chat', text: 'A' });
    t.last().recv({ t: 'error', error: 'bad_message' });
    expect(t.ui.msgs.at(-1)?.[0]).toMatchObject({ t: 'error', error: 'bad_message' });
    ack(t.last(), 'A');
  });

  it('the queue cap counts the outstanding message, so requeueing it on close never exceeds the cap', () => {
    const t = live();
    for (let i = 0; i < 20; i++) t.conn.send({ t: 'chat', text: `m${i}` });
    expect(t.ui.notices).not.toContain('Too many unsent messages. Wait a moment.');
    t.conn.send({ t: 'chat', text: 'm20' }); // 1 outstanding + 19 queued = full
    expect(t.ui.notices.at(-1)).toBe('Too many unsent messages. Wait a moment.');
    t.last().drop(); // outstanding goes back: still 20 in total
    t.conn.send({ t: 'chat', text: 'm21' });
    expect(t.ui.notices.at(-1)).toBe('Too many unsent messages. Wait a moment.');
    t.fire();
    t.last().open();
    t.last().recv(joined);
    const delivered: string[] = [];
    for (let i = 0; i < 20; i++) {
      t.fire(); // pace timer: the next queued chat goes out
      const sent = chats(t.last());
      const next = sent[sent.length - 1] as string;
      delivered.push(next);
      ack(t.last(), next);
    }
    expect(delivered).toEqual(Array.from({ length: 20 }, (_, i) => `m${i}`));
  });
});

describe('Connection banner', () => {
  it('a fresh join during reload recovery clears the Reconnecting banner', () => {
    const t = setup(player);
    t.conn.resume();
    expect(t.ui.banner.at(-1)).toBe('Reconnecting…');
    t.conn.connect(() => {});
    expect(t.ui.banner.at(-1)).toBe('');
    expect(t.conn.isRecovering).toBe(false);
  });
});
