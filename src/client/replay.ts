import { Replayer } from '../engine/replay';
import type { GameConfig } from '../shared/config';
import type { EngineEvent, Pace } from '../shared/types';
import { RingSmoother, drawArena } from './render';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

interface Line {
  k: string;
  [key: string]: unknown;
}

async function main(): Promise<void> {
  const id = new URLSearchParams(location.search).get('match');
  if (!id) {
    $('status').textContent = 'No match id in the URL.';
    return;
  }
  // `featured=1` loads a curated showcase replay (public, only for ids in the showcase manifest).
  const featured = new URLSearchParams(location.search).get('featured') === '1';
  if (featured) $('back').classList.remove('hidden');
  const res = await fetch(featured ? `/api/showcase/${encodeURIComponent(id)}/log` : `/api/matches/${encodeURIComponent(id)}/log`);
  if (!res.ok) {
    $('status').textContent = res.status === 403 ? 'The replay unlocks when the match has ended.' : 'Replay not found.';
    return;
  }
  const { events } = (await res.json()) as { events: Line[] };
  const meta = events.find((e) => e.k === 'meta') as unknown as { seed: number; config: GameConfig };
  const start = events.find((e) => e.k === 'start') as unknown as { pace: Pace; seats: Record<string, { name: string; kind: string }> };
  const end = events.find((e) => e.k === 'end') as unknown as { tick: number; result: string; round: number; roundsTotal: number; playedMs: number; failedRounds: number };
  const chatLines = events.filter((e) => e.k === 'chat') as unknown as { tick: number; seat?: string; who: string; text: string }[];
  const engineEvents = events.filter((e) => 'tick' in e && e.k !== 'chat' && e.k !== 'end') as unknown as EngineEvent[];
  if (!meta || !start) {
    $('status').textContent = 'This match never started.';
    return;
  }

  const seatText = Object.entries(start.seats)
    .map(([seat, p]) => `seat ${seat}: ${p.name} (${p.kind})`)
    .join(' · ');
  $('details').textContent = `${seatText} · pace: ${start.pace} · seed ${meta.seed} · result: ${end?.result ?? '?'}${end ? ` (round ${end.round} of ${end.roundsTotal}, ${(end.playedMs / 1000).toFixed(1)} s played, ${end.failedRounds} failed)` : ''}`;

  let rep = new Replayer({ seed: meta.seed, pace: start.pace, config: meta.config }, engineEvents, end?.tick ?? Infinity);
  let shownEvents = 0;
  let shownChat = 0;
  let playing = true;
  const smoother = new RingSmoother();
  const canvas = $('arena') as HTMLCanvasElement;
  const list = $('events');
  const chatEl = $('chat');

  const describe = (e: EngineEvent): string | null => {
    switch (e.k) {
      case 'round_start':
        return `round ${e.round} starts (A/B → ${JSON.stringify(e.mapping)})`;
      case 'floor_taken':
        return `seat ${e.seat} takes the floor`;
      case 'floor_released':
        return `seat ${e.seat} releases the floor`;
      case 'grip_start':
        return 'grip started';
      case 'grip_end':
        return `grip lost at ${(e.heldMs / 1000).toFixed(1)} s`;
      case 'round_fail':
        return `round failed (${e.failedRounds})`;
      case 'lost':
        return `MATCH LOST: all ${e.roundsPlayed} rounds failed`;
      case 'win':
        return `WIN in round ${e.round} after ${(e.timeToWinMs / 1000).toFixed(1)} s`;
      case 'down':
      case 'press':
      case 'action':
        return e.accepted ? null : `seat ${e.seat} ${e.input} blocked (${e.reason})`;
      default:
        return null;
    }
  };

  const flush = () => {
    for (; shownEvents < rep.events.length; shownEvents++) {
      const e = rep.events[shownEvents] as EngineEvent;
      const t = describe(e);
      if (!t) continue;
      const p = document.createElement('p');
      p.className = 'marker';
      p.textContent = `[${(e.tick / meta.config.tickHz).toFixed(1)}s] ${t}`;
      list.appendChild(p);
      list.scrollTop = list.scrollHeight;
    }
  };

  const flushChat = () => {
    const now = rep.engine.tickCount;
    for (; shownChat < chatLines.length && chatLines[shownChat]!.tick <= now; shownChat++) {
      const c = chatLines[shownChat] as (typeof chatLines)[number];
      const seat = c.seat ? start.seats[c.seat] : undefined;
      const p = document.createElement('p');
      p.className = 'msg';
      const w = document.createElement('span');
      w.className = `who ${seat?.kind === 'agent' ? 'partner' : 'you'}`;
      w.textContent = `${seat?.name ?? c.who} · seat ${c.seat ?? '?'} · ${seat?.kind ?? '?'}`;
      const body = document.createElement('span');
      body.textContent = c.text;
      const ts = document.createElement('span');
      ts.className = 'ts';
      ts.textContent = `${Math.floor(c.tick / meta.config.tickHz)}s`;
      p.append(w, body, ts);
      chatEl.appendChild(p);
      chatEl.scrollTop = chatEl.scrollHeight;
    }
  };

  const tickFrame = () => {
    const speed = Number(($('speed') as HTMLSelectElement).value);
    if (playing && !rep.finished) {
      const steps = rep.engine.pace === 'turn' ? 1 : Math.max(1, Math.round((speed * meta.config.tickHz) / 60));
      for (let i = 0; i < steps && !rep.finished; i++) rep.step();
      flush();
      flushChat();
    }
    const v = rep.engine.spectatorView();
    const r = smoother.update(v.ring);
    drawArena(canvas, { arena: v.arena, square: v.square, dot: v.dot, ring: r });
    $('arena-wrap').classList.toggle('glow', v.border_glow);
    $('status').textContent = rep.finished ? (v.status === 'lost' ? 'Replay finished: match lost.' : 'Replay finished.') : `Round ${v.round} of ${v.rounds_total} · ${v.time_left_s.toFixed(0)} s left`;
    requestAnimationFrame(tickFrame);
  };

  $('play').addEventListener('click', () => {
    playing = !playing;
    $('play').textContent = playing ? 'Pause' : 'Play';
  });
  $('restart').addEventListener('click', () => {
    rep = new Replayer({ seed: meta.seed, pace: start.pace, config: meta.config }, engineEvents, end?.tick ?? Infinity);
    shownEvents = 0;
    list.innerHTML = '';
    chatEl.innerHTML = '';
    shownChat = 0;
    playing = true;
    $('play').textContent = 'Pause';
  });
  requestAnimationFrame(tickFrame);
}

void main();
