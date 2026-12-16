import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ServerMsg } from '../shared/types';
import { WORK_TOGETHER, type Match, type Participant } from './match';
import type { MatchManager } from './matchManager';
import { resolveKind } from '../shared/kind';
import { wsMessageSchema } from './schemas';
import { clientIp } from './clientIp';
import { FailureThrottle } from './throttle';

const MAX_MSG_BYTES = 4096;
/** ping every socket this often; one that has not answered by the next round is dead */
const HEARTBEAT_MS = 20_000;

/** Browser transport. Same Match verbs as the agent API; no extra privileges. */
export function attachWebSocket(server: Server, manager: MatchManager, opts: { codeFailuresPerMinute?: number; trustProxy?: number; heartbeatMs?: number } = {}): WebSocketServer {
  /** failed code lookups (join and spectate-by-code), shared by every socket from one remote address */
  const codeFailures = new FailureThrottle(opts.codeFailuresPerMinute ?? 10);
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MSG_BYTES });

  // Keepalive: idle proxies drop silent sockets, and half-open ones never fire 'close'.
  const alive = new WeakMap<WebSocket, boolean>();
  const touchers = new WeakMap<WebSocket, () => void>();
  const heartbeat = setInterval(() => {
    for (const client of wss.clients) {
      if (alive.get(client) === false) {
        client.terminate();
        continue;
      }
      alive.set(client, false);
      try {
        client.ping();
      } catch {
        client.terminate();
      }
    }
  }, opts.heartbeatMs ?? HEARTBEAT_MS);
  heartbeat.unref();
  wss.on('close', () => clearInterval(heartbeat));

  wss.on('connection', (ws: WebSocket, req) => {
    alive.set(ws, true);
    ws.on('pong', () => {
      alive.set(ws, true);
      touchers.get(ws)?.();
    });
    const kindOf = (declared?: 'human' | 'agent') => resolveKind({ declared, userAgent: req.headers['user-agent'] });
    let match: Match | null = null;
    let me: Participant | null = null;
    /** this socket's connection generation; once a newer socket attaches, this one is stale */
    let gen = 0;
    const msgTimes: number[] = [];
    const ip = clientIp(req, opts.trustProxy);

    const send = (m: ServerMsg) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
    };
    const fail = (error: string, message?: string, id?: string) => send({ t: 'error', error, ...(message ? { message } : {}), ...(id ? { id } : {}) });
    const current = (): boolean => me !== null && match !== null && me.connGen === gen;

    const enter = (m: Match, p: Participant) => {
      match = m;
      me = p;
      // a pong from a connected participant is activity: an idle but connected match is not abandoned
      touchers.set(ws, () => {
        if (current()) m.touch();
      });
      send({
        t: 'joined',
        matchId: m.id,
        playerId: p.id,
        role: p.role,
        message: p.role === 'player' ? WORK_TOGETHER : '',
        chat: m.cfg.chat.enabled && !p.restricted,
        ...(p.restricted ? { restricted: true } : {}),
      });
      // attach() closes any older socket for this participant; its close event is then ignored.
      gen = m.attach(p, send, () => ws.close(4000, 'replaced by a newer connection'));
    };

    const dispatch = (data: unknown): void => {
      const parsed = wsMessageSchema.safeParse(data);
      if (!parsed.success) return fail('bad_message');
      const msg = parsed.data;

      switch (msg.t) {
        case 'join': {
          if (me) return fail('already_joined');
          if (codeFailures.blocked(ip)) return fail('rate_limited', 'Too many wrong codes. Try again in a minute.');
          const r = manager.resolveCode(msg.code);
          if (!r.ok) {
            codeFailures.fail(ip);
            const text = { expired: 'That code has expired.', consumed: 'That match already has two players.', not_found: 'No match with that code.' }[r.error];
            return fail(r.error, text);
          }
          const name = msg.name?.trim() || 'Player';
          const res = r.match.addParticipant({ name, kind: kindOf(msg.kind), role: 'player', via: 'ws' });
          if (!res.ok) return fail(res.error, 'That match is not accepting players.');
          enter(r.match, res.participant);
          return;
        }
        case 'spectate': {
          if (me) return fail('already_joined');
          const byCode = msg.token === undefined;
          if (byCode && codeFailures.blocked(ip)) return fail('rate_limited', 'Too many wrong codes. Try again in a minute.');
          const m = byCode ? manager.resolveMatchByCode(msg.code ?? '') : manager.resolveSpectator(msg.token ?? '');
          if (!m) {
            if (byCode) codeFailures.fail(ip);
            return fail('not_found', byCode ? 'No match with that code.' : 'No match with that spectator link.');
          }
          // the join code is a player capability: it only buys the public arena view, never the spectator token's extras
          const res = m.addParticipant({ name: msg.name?.trim() || 'Spectator', kind: kindOf(msg.kind), role: 'spectator', restricted: byCode, via: 'ws' });
          if (!res.ok) return fail(res.error);
          enter(m, res.participant);
          return;
        }
        case 'rejoin': {
          const m = manager.get(msg.matchId);
          const p = m?.getParticipant(msg.playerId);
          if (!m || !p || p.via !== 'ws') return fail('not_found');
          if (me) return fail('already_joined');
          enter(m, p);
          return;
        }
        default:
      }

      // Everything below controls a participant: only the current connection may do it.
      if (!match || !me || !current()) return;
      switch (msg.t) {
        case 'input':
          match.input(me.id, msg.input, msg.state);
          return;
        case 'press':
          match.press(me.id, msg.input, msg.duration_ms);
          return;
        case 'chat': {
          const r = match.say(me.id, msg.text);
          if (!r.ok) fail(r.error, undefined, msg.id);
          else if (msg.id) send({ t: 'chat_ack', id: msg.id });
          return;
        }
        case 'leave':
          match.leave(me);
          match = null;
          me = null;
          return;
        default:
      }
    };

    ws.on('message', (data) => {
      try {
        // crude flood protection: 120 messages / second / socket
        const now = Date.now();
        while (msgTimes.length && now - (msgTimes[0] as number) > 1000) msgTimes.shift();
        if (msgTimes.length >= 120) return;
        msgTimes.push(now);
        let parsed: unknown;
        try {
          parsed = JSON.parse(data.toString());
        } catch {
          return fail('bad_json');
        }
        dispatch(parsed);
      } catch (e) {
        // A bad payload must never take the server down.
        console.error('ws handler error', e);
        fail('internal_error');
      }
    });

    ws.on('close', (code, reason) => {
      // the close reason is client-controlled: log it as a quoted, truncated JSON string (no raw control chars / newlines)
      console.log(`ws close code=${code} reason=${JSON.stringify(reason.toString().slice(0, 64))} ip=${JSON.stringify(ip)}`);
      try {
        if (match && me) match.disconnect(me, gen);
      } catch (e) {
        console.error('ws close error', e);
      }
    });
    ws.on('error', (e) => {
      console.error(`ws error ip=${ip}`, e);
      ws.terminate();
    });
  });

  return wss;
}
