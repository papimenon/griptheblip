import type { Server } from 'node:http';
import { WebSocketServer, type WebSocket } from 'ws';
import type { ClientMsg, ServerMsg } from '../shared/types';
import { WORK_TOGETHER, type Match, type Participant } from './match';
import type { MatchManager } from './matchManager';

const MAX_MSG_BYTES = 4096;

/** Browser transport. Same Match verbs as the agent API; no extra privileges. */
export function attachWebSocket(server: Server, manager: MatchManager): WebSocketServer {
  const wss = new WebSocketServer({ server, path: '/ws', maxPayload: MAX_MSG_BYTES });

  wss.on('connection', (ws: WebSocket) => {
    let match: Match | null = null;
    let me: Participant | null = null;
    const msgTimes: number[] = [];

    const send = (m: ServerMsg) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(m));
    };
    const fail = (error: string, message?: string) => send({ t: 'error', error, ...(message ? { message } : {}) });

    const enter = (m: Match, p: Participant) => {
      match = m;
      me = p;
      send({
        t: 'joined',
        matchId: m.id,
        playerId: p.id,
        role: p.role,
        message: p.role === 'player' ? WORK_TOGETHER : '',
        chat: m.cfg.chat.enabled,
      });
      m.attach(p, send);
    };

    ws.on('message', (data) => {
      // crude flood protection: 120 messages / second / socket
      const now = Date.now();
      while (msgTimes.length && now - (msgTimes[0] as number) > 1000) msgTimes.shift();
      if (msgTimes.length >= 120) return;
      msgTimes.push(now);

      let msg: ClientMsg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return fail('bad_json');
      }
      if (!msg || typeof msg !== 'object') return fail('bad_message');

      switch (msg.t) {
        case 'join': {
          if (me) return fail('already_joined');
          const r = manager.resolveCode(msg.code);
          if (!r.ok) return fail(r.error, r.error === 'expired' ? 'That code has expired.' : 'No match with that code.');
          const role = msg.role === 'spectator' ? 'spectator' : 'player';
          const name = String(msg.name ?? '').trim() || (role === 'player' ? 'Player' : 'Spectator');
          const res = r.match.addParticipant({ name, kind: 'human', role });
          if (!res.ok) return fail(res.error, 'That match is not accepting players.');
          enter(r.match, res.participant);
          return;
        }
        case 'rejoin': {
          const m = manager.get(String(msg.matchId));
          const p = m?.getParticipant(String(msg.playerId));
          if (!m || !p) return fail('not_found');
          if (p.kind === 'agent') return fail('not_found');
          if (me) return fail('already_joined');
          enter(m, p);
          return;
        }
        case 'input':
          if (match && me && (msg.input === 'A' || msg.input === 'B') && (msg.state === 'down' || msg.state === 'up')) {
            match.input(me.id, msg.input, msg.state);
          }
          return;
        case 'press':
          if (match && me) match.press(me.id, msg.input, Number(msg.duration_ms));
          return;
        case 'chat':
          if (match && me) {
            const r = match.say(me.id, String(msg.text ?? ''));
            if (!r.ok) fail(r.error);
          }
          return;
        case 'leave':
          if (match && me) {
            match.leave(me);
            match = null;
            me = null;
          }
          return;
        default:
          fail('unknown_message');
      }
    });

    ws.on('close', () => {
      if (match && me) match.disconnect(me);
    });
    ws.on('error', () => ws.terminate());
  });

  return wss;
}
