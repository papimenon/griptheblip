import type {
  ChatEntryPlayer,
  ChatEntrySpectator,
  ClientMsg,
  InputName,
  MatchResult,
  PlayerView,
  ServerMsg,
  SpectatorView,
} from '../shared/types';
import { resolveKind } from '../shared/kind';
import { Sound } from './audio';
import { BounceCounter } from './bounce';
import { clockLevel, formatClock } from './clock';
import { RingSmoother, drawArena } from './render';

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`missing #${id}`);
  return el as T;
};

type Screen = 'lobby' | 'waiting' | 'game' | 'end';
const screens: Screen[] = ['lobby', 'waiting', 'game', 'end'];
const show = (s: Screen) => screens.forEach((x) => $(x).classList.toggle('hidden', x !== s));

const sound = new Sound();
const bounces = new BounceCounter();
// Browsers only allow audio after a user gesture: the first press/click/key anywhere (player, spectator, or after a reload) unlocks it.
for (const ev of ['pointerdown', 'keydown', 'touchstart'] as const) {
  document.addEventListener(ev, () => sound.unlock(), { capture: true, passive: true });
}
const ring = new RingSmoother();

let ws: WebSocket | null = null;
let role: 'player' | 'spectator' = 'player';
let chatOn = true;
let lastView: PlayerView | SpectatorView | null = null;
let sawPlaying = false;
let joinCode = '';
let ended = false;
/** kept after the end screen clears the stored session so the export can still authenticate */
let me: { matchId: string; playerId: string } | null = null;

const store = {
  get(): { matchId: string; playerId: string } | null {
    try {
      return JSON.parse(sessionStorage.getItem('gtb') ?? 'null');
    } catch {
      return null;
    }
  },
  set(v: { matchId: string; playerId: string } | null) {
    try {
      if (v) sessionStorage.setItem('gtb', JSON.stringify(v));
      else sessionStorage.removeItem('gtb');
    } catch {
      /* storage unavailable */
    }
  },
};

function send(m: ClientMsg): void {
  if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
}

function connect(onOpen: () => void): void {
  ws?.close();
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}/ws`);
  ws.onopen = onOpen;
  ws.onmessage = (ev) => handle(JSON.parse(ev.data as string) as ServerMsg);
  ws.onclose = () => {
    if (!ended && $('lobby').classList.contains('hidden')) $('chat-notice').textContent = 'Connection lost. Reload to rejoin.';
  };
}

function lobbyError(msg: string): void {
  $('lobby-err').textContent = msg;
  show('lobby');
}

// ---- lobby ---------------------------------------------------------------------
async function createMatch(): Promise<void> {
  sound.unlock();
  $('lobby-err').textContent = '';
  const res = await fetch('/api/matches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      preset: ($('difficulty') as HTMLSelectElement).value,
      chat: ($('chat-default') as HTMLInputElement).checked,
    }),
  });
  if (!res.ok) return lobbyError('Could not create a match.');
  const m = (await res.json()) as { joinCode: string; spectatorToken: string };
  joinCode = m.joinCode;
  const specLink = `${location.origin}/?spectate=${m.spectatorToken}`;
  const name = ($('host-name') as HTMLInputElement).value;
  if (($('host-spectate') as HTMLInputElement).checked) {
    // Host as spectator only: no seat is taken. Join straight away with the spectator token and keep
    // the join code and spectator link visible so they can be shared.
    ($('host-code') as HTMLElement).textContent = m.joinCode;
    ($('host-spec-link') as HTMLInputElement).value = specLink;
    $('host-info').classList.remove('hidden');
    spectate(m.spectatorToken, name);
    return;
  }
  ($('spec-link') as HTMLInputElement).value = specLink;
  $('spec-share').classList.remove('hidden');
  join(m.joinCode, name);
}

/** whether the person at this keyboard is a human or an agent driving the browser */
function kind(): 'human' | 'agent' {
  return resolveKind({
    declared: ($('player-kind') as HTMLSelectElement).value === 'agent' ? 'agent' : 'human',
    webdriver: navigator.webdriver === true,
    query: location.search,
    userAgent: navigator.userAgent,
  });
}

function join(code: string, name: string): void {
  sound.unlock();
  role = 'player';
  joinCode = code.toUpperCase();
  connect(() => send({ t: 'join', code: joinCode, name, kind: kind() }));
}

function spectate(token: string, name: string): void {
  sound.unlock();
  role = 'spectator';
  connect(() => send({ t: 'spectate', token: token.trim(), name, kind: kind() }));
}

$('create').addEventListener('click', () => void createMatch());
$('join').addEventListener('click', () => join(($('code') as HTMLInputElement).value, ($('join-name') as HTMLInputElement).value));
$('spectate').addEventListener('click', () => spectate(($('spectate-token') as HTMLInputElement).value, ($('join-name') as HTMLInputElement).value));
$('wait-leave').addEventListener('click', () => {
  send({ t: 'leave' });
  store.set(null);
  show('lobby');
});
$('end-back').addEventListener('click', () => {
  store.set(null);
  ws?.close();
  location.href = '/';
});

// ---- messages --------------------------------------------------------------------
function handle(m: ServerMsg): void {
  switch (m.t) {
    case 'joined':
      role = m.role;
      chatOn = m.chat;
      store.set({ matchId: m.matchId, playerId: m.playerId });
      me = { matchId: m.matchId, playerId: m.playerId };
      setupGameScreen(m.message);
      $('wait-code').textContent = joinCode || '----';
      show(role === 'player' ? 'waiting' : 'game');
      break;
    case 'lobby':
      if (role === 'spectator' && !lastView) $('banner').textContent = `Waiting for players (${m.players}/2)…`;
      break;
    case 'state':
      onView(m.view);
      break;
    case 'sstate':
      onView(m.view);
      break;
    case 'chatlog':
      $('chat-log').innerHTML = '';
      m.entries.forEach(addPlayerChat);
      break;
    case 'schatlog':
      $('chat-log').innerHTML = '';
      $('events-log').innerHTML = '';
      m.entries.forEach(addSpectatorChat);
      m.markers.forEach((x) => addMarker(x.text, x.at));
      break;
    case 'chat':
      addPlayerChat(m.entry);
      break;
    case 'schat':
      addSpectatorChat(m.entry);
      break;
    case 'marker':
      addMarker(m.text, m.at);
      break;
    case 'ended':
      onEnded(m.result);
      break;
    case 'error':
      onError(m.error, m.message);
      break;
  }
}

function onError(code: string, message?: string): void {
  if (code === 'rate_limited') $('chat-notice').textContent = 'Slow down a little.';
  else if (code === 'too_long') $('chat-notice').textContent = 'That message is too long.';
  else if (code === 'disabled') $('chat-notice').textContent = 'Chat is off.';
  else lobbyError(message ?? code);
  setTimeout(() => ($('chat-notice').textContent = ''), 2500);
}

function setupGameScreen(message: string): void {
  $('banner').textContent = message;
  $('chat-card').classList.toggle('hidden', !chatOn);
  $('pads').classList.toggle('hidden', role === 'spectator');
  $('events-card').classList.toggle('hidden', role !== 'spectator');
  $('chat-title').textContent = role === 'spectator' ? 'Chat (spectator view)' : 'Chat with your partner';
  $('chat-form').classList.toggle('hidden', role === 'spectator');
  const legend = $('spec-legend');
  legend.classList.toggle('hidden', role !== 'spectator');
  if (role === 'spectator') {
    legend.textContent = 'You are watching. Players see none of the game events shown on the right.';
    $('banner').textContent = 'Waiting for players (0/2)…';
  }
}

function onView(v: PlayerView | SpectatorView): void {
  lastView = v;
  // before any status handling, so a bounce on the final tick (won/lost) still sounds; the engine stops counting after that
  const fresh = bounces.update(v.dot.bounces);
  for (let i = 0; i < fresh; i++) sound.bounce(Math.random(), i * 0.07);
  if (role === 'player' && !ended && !$('waiting').classList.contains('hidden')) show('game');
  if (v.status === 'playing') sawPlaying = true;
  const cd = $('countdown');
  cd.classList.toggle('hidden', v.status !== 'countdown');
  if (v.status === 'countdown') {
    // big centred 3-2-1 over the arena: at the start and again after a failed round
    const n = String(Math.max(1, Math.ceil(v.countdown_s)));
    const num = $('cd-num');
    if (num.textContent !== n || !num.classList.contains('tick')) {
      num.textContent = n;
      num.classList.remove('tick');
      void num.offsetWidth; // restart the pop animation
      num.classList.add('tick');
    }
    $('cd-label').textContent = sawPlaying ? `Time's up — round ${v.round} of ${v.rounds_total}` : `Round ${v.round} of ${v.rounds_total} — get ready`;
  } else {
    $('cd-num').classList.remove('tick');
  }
  $('arena-wrap').classList.toggle('glow', v.border_glow);
  $('round').textContent = `Round ${v.round} of ${v.rounds_total}`;
  $('clock').textContent = formatClock(v.time_left_s);
  const level = clockLevel(v.time_left_s, v.status);
  const bar = $('clockbar');
  bar.classList.toggle('warn', level === 'warn');
  bar.classList.toggle('crit', level === 'crit');
  if ('inputs' in v) {
    $('pad-A').classList.toggle('dim', v.floor === 'partner');
    $('pad-B').classList.toggle('dim', v.floor === 'partner');
  } else {
    const holder = v.floor === 'free' ? 'nobody' : `seat ${v.floor}`;
    $('banner').textContent = `Failed rounds: ${v.failedRounds} · floor: ${holder}`;
  }
  sound.setRing(v.status === 'won' || v.status === 'lost' ? 0 : v.ring);
}

// ---- chat --------------------------------------------------------------------------
const log = () => $('chat-log');

function nearBottom(): boolean {
  const el = log();
  return el.scrollHeight - el.scrollTop - el.clientHeight < 40;
}
function appendMessage(node: HTMLElement, into: HTMLElement = log()): void {
  const follow = into === log() ? nearBottom() : true;
  into.appendChild(node);
  if (into !== log()) {
    into.scrollTop = into.scrollHeight;
    return;
  }
  if (follow) {
    into.scrollTop = into.scrollHeight;
    $('new-pill').classList.add('hidden');
  } else {
    $('new-pill').classList.remove('hidden');
  }
}
function line(who: string, whoClass: string, text: string, t: number, extra = ''): HTMLElement {
  const p = document.createElement('p');
  p.className = 'msg';
  const w = document.createElement('span');
  w.className = `who ${whoClass}`;
  w.textContent = who;
  const body = document.createElement('span');
  body.textContent = text; // textContent: chat is never interpreted as HTML
  const ts = document.createElement('span');
  ts.className = 'ts';
  ts.textContent = `${extra}${t}s`;
  p.append(w, body, ts);
  return p;
}
function addPlayerChat(e: ChatEntryPlayer): void {
  appendMessage(line(e.from === 'you' ? 'You' : 'Partner', e.from, e.text, e.t));
}
function addSpectatorChat(e: ChatEntrySpectator): void {
  const label = `${e.from} · seat ${e.seat ?? '?'} · ${e.kind}`;
  appendMessage(line(label, e.kind === 'agent' ? 'partner' : 'you', e.text, e.t));
}
function addMarker(text: string, at: number): void {
  const p = document.createElement('p');
  p.className = 'marker';
  p.textContent = `[${at}s] ${text}`;
  // game events live only in the separate 'Game events' panel, never in the chat log
  appendMessage(p, $('events-log'));
}

log().addEventListener('scroll', () => {
  if (nearBottom()) $('new-pill').classList.add('hidden');
});
$('new-pill').addEventListener('click', () => {
  log().scrollTop = log().scrollHeight;
  $('new-pill').classList.add('hidden');
});
$('chat-form').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const input = $('chat-input') as HTMLInputElement;
  const text = input.value.trim();
  if (!text) return;
  send({ t: 'chat', text });
  input.value = '';
});

// ---- input ---------------------------------------------------------------------------
const pressed = new Set<InputName>();
function press(i: InputName, down: boolean): void {
  if (role !== 'player') return;
  if (down === pressed.has(i)) return;
  if (down) pressed.add(i);
  else pressed.delete(i);
  $(`pad-${i}`).classList.toggle('active', down);
  send({ t: 'input', input: i, state: down ? 'down' : 'up' });
}
for (const i of ['A', 'B'] as const) {
  const b = $(`pad-${i}`);
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    sound.unlock();
    press(i, true);
  });
  for (const ev of ['pointerup', 'pointerleave', 'pointercancel'] as const) b.addEventListener(ev, () => press(i, false));
}
const typing = () => document.activeElement instanceof HTMLInputElement || document.activeElement instanceof HTMLTextAreaElement;
window.addEventListener('keydown', (e) => {
  if (typing() || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
  const k = e.key.toLowerCase();
  if (k === 'a' || k === 'b') {
    e.preventDefault();
    press(k === 'a' ? 'A' : 'B', true);
  }
});
window.addEventListener('keyup', (e) => {
  const k = e.key.toLowerCase();
  if (k === 'a' || k === 'b') press(k === 'a' ? 'A' : 'B', false);
});
window.addEventListener('blur', () => {
  press('A', false);
  press('B', false);
});

// ---- end -------------------------------------------------------------------------------
function onEnded(r: MatchResult): void {
  ended = true;
  pressed.clear();
  const spectator = role === 'spectator';
  const of = `round ${r.round} of ${r.roundsTotal}`;
  $('end').classList.toggle('lost', r.result === 'lost');
  if (r.result === 'win') {
    sound.fanfare();
    $('end-result').textContent = spectator ? 'The players gripped the blip!' : 'You gripped the blip!';
    $('end-detail').textContent = `Won in ${of}`;
    $('end-time').textContent = `Time to win: ${(r.timeToWinMs / 1000).toFixed(1)} s of play`;
    $('end-failed').textContent = `Failed rounds before the win: ${r.failedRounds}`;
  } else if (r.result === 'lost') {
    $('end-result').textContent = spectator ? 'The players lost' : 'Time ran out';
    $('end-detail').textContent = `Match lost: all ${r.roundsTotal} rounds failed. The blip got away.`;
    $('end-time').textContent = `Rounds played: ${r.round} of ${r.roundsTotal} (${(r.playedMs / 1000).toFixed(0)} s of play)`;
    $('end-failed').textContent = `Failed rounds: ${r.failedRounds}`;
  } else {
    $('end-result').textContent = 'The match ended early.';
    $('end-detail').textContent = `Reached ${of}`;
    $('end-time').textContent = 'Nobody gripped the blip this time.';
    $('end-failed').textContent = `Failed rounds: ${r.failedRounds}`;
  }
  ($('end-replay') as HTMLAnchorElement).href = r.replay;
  ($('end-log') as HTMLAnchorElement).href = r.log;
  store.set(null);
  $('end-export-error').textContent = '';
  setTimeout(() => show('end'), r.result === 'win' ? 1400 : r.result === 'lost' ? 1200 : 0);
}

async function downloadExport(format: 'json' | 'md' | 'csv'): Promise<void> {
  const err = $('end-export-error');
  err.textContent = '';
  if (!me) {
    err.textContent = 'Download unavailable: no session.';
    return;
  }
  try {
    const res = await fetch(`/api/matches/${encodeURIComponent(me.matchId)}/export?format=${format}`, { headers: { 'x-player-id': me.playerId } });
    if (!res.ok) throw new Error(String(res.status));
    const cd = res.headers.get('content-disposition') ?? '';
    const name = /filename="([^"]+)"/.exec(cd)?.[1] ?? `gtb-${me.matchId}.${format}`;
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10_000);
  } catch {
    err.textContent = 'Could not download. Try again.';
  }
}
for (const f of ['json', 'md', 'csv'] as const) $(`end-dl-${f}`).addEventListener('click', () => void downloadExport(f));

// ---- render loop ------------------------------------------------------------------------
const canvas = $('arena') as HTMLCanvasElement;
function frame(): void {
  if (lastView && !$('game').classList.contains('hidden')) {
    const r = ring.update(lastView.status === 'won' ? 1 : lastView.ring);
    drawArena(canvas, { arena: lastView.arena, square: lastView.square, dot: lastView.dot, ring: r });
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);

// ---- reload: rejoin ----------------------------------------------------------------------
const saved = store.get();
if (saved) {
  role = 'player';
  connect(() => send({ t: 'rejoin', matchId: saved.matchId, playerId: saved.playerId }));
  ($('code') as HTMLInputElement).value = '';
}
const params = new URLSearchParams(location.search);
if (resolveKind({ webdriver: navigator.webdriver === true, query: location.search, userAgent: navigator.userAgent }) === 'agent') ($('player-kind') as HTMLSelectElement).value = 'agent';
const qcode = params.get('code');
if (qcode) ($('code') as HTMLInputElement).value = qcode.toUpperCase();
const qspec = params.get('spectate');
if (qspec) {
  ($('spectate-token') as HTMLInputElement).value = qspec;
  // a spectator link is ready to open: join straight away (unless this tab is rejoining)
  if (!saved) spectate(qspec, 'Spectator');
}
