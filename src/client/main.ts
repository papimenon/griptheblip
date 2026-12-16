import { shareResult } from './share';
import type {
  ChatEntryPlayer,
  ChatEntrySpectator,
  ClientMsg,
  InputName,
  MatchResult,
  PlayerView,
  PublicView,
  ServerMsg,
  SpectatorView,
} from '../shared/types';
import { resolveKind } from '../shared/kind';
import { Sound } from './audio';
import { BounceCounter } from './bounce';
import { clockLevel, formatClock } from './clock';
import { RingSmoother, drawArena } from './render';
import { Connection, type Identity, type SocketLike } from './connection';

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

let role: 'player' | 'spectator' = 'player';
let chatOn = true;
/** came in by the player join code: arena only, no events panel and no downloads */
let publicWatch = false;
let lastView: PlayerView | SpectatorView | PublicView | null = null;
let sawPlaying = false;
let joinCode = '';
let ended = false;
/** kept after the end screen clears the stored session so the export can still authenticate */
let me: { matchId: string; playerId: string } | null = null;
/** the public landing page: what a shared result or invite points newcomers to */
const LANDING_URL = 'https://griptheblip.com/';
const AGENT_GUIDE_URL = 'https://griptheblip.com/agents.md';

const store = {
  get(): Identity | null {
    try {
      return JSON.parse(sessionStorage.getItem('gtb') ?? 'null');
    } catch {
      return null;
    }
  },
  set(v: Identity | null) {
    try {
      if (v) sessionStorage.setItem('gtb', JSON.stringify(v));
      else sessionStorage.removeItem('gtb');
    } catch {
      /* storage unavailable */
    }
  },
};

/** spectator token from the link, so a spectator whose seat is gone can re-spectate (also persisted with the session) */
let spectateToken: string | null = null;

function setConnBanner(text: string): void {
  const el = $('conn-banner');
  el.textContent = text;
  el.classList.toggle('hidden', text === '');
}

const conn = new Connection({
  open: () => new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/ws`) as unknown as SocketLike,
  store,
  now: () => Date.now(),
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
  isEnded: () => ended,
  inMatch: () => me !== null,
  hello: () => ({ name: nameValue() || 'Spectator', kind: kind() }),
  ui: {
    banner: setConnBanner,
    chatNotice: (t) => ($('chat-notice').textContent = t),
    gone: (message) => {
      me = null;
      pressed.clear();
      lobbyError(message);
    },
    replaced: () => setConnBanner('This match is open in another tab. Close that tab or reload here to take over.'),
    droppedBeforeJoin: () => {
      if (!$('lobby-err').textContent) lobbyError('Connection lost. Check your network and try again.');
    },
    disconnected: () => {
      pressed.clear();
      document.querySelectorAll('.pad.active').forEach((el) => el.classList.remove('active'));
    },
    message: (m, resumed) => handle(m, resumed),
  },
});
const send = (m: ClientMsg): void => conn.send(m);
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') conn.retryNow();
});
window.addEventListener('online', () => conn.retryNow());
const connect = (onOpen: () => void): void => conn.connect(onOpen);

function lobbyError(msg: string): void {
  $('lobby-err').textContent = msg;
  show('lobby');
}

// ---- lobby ---------------------------------------------------------------------
/** Create a match. `asHost`: you only watch and share the code; otherwise you take one of the two seats. */
async function createMatch(asHost: boolean): Promise<void> {
  sound.unlock();
  $('lobby-err').textContent = '';
  const res = await fetch('/api/matches', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ preset: ($('difficulty') as HTMLSelectElement).value, chat: true }),
  });
  if (!res.ok) return lobbyError('Could not create a match.');
  const m = (await res.json()) as { joinCode: string; spectatorToken: string };
  joinCode = m.joinCode;
  const specLink = `${location.origin}/?spectate=${m.spectatorToken}`;
  const name = nameValue();
  if (asHost) {
    // No seat is taken: join straight away with the spectator token and keep the join code and
    // spectator link visible so they can be shared.
    ($('host-code') as HTMLElement).textContent = m.joinCode;
    ($('host-spec-link') as HTMLInputElement).value = specLink;
    $('host-info').classList.remove('hidden');
    spectate({ token: m.spectatorToken }, name);
    return;
  }
  ($('spec-link') as HTMLInputElement).value = specLink;
  $('spec-share').classList.remove('hidden');
  join(m.joinCode, name);
}

const nameValue = () => ($('name') as HTMLInputElement).value.trim();

/** The waiting screen fits how the player got here. */
function setupWaiting(): void {
  const code = joinCode || '----';
  $('wait-code').textContent = code;
  const title = $('wait-title');
  const hint = $('wait-hint');
  $('invite-status').textContent = '';
  title.textContent = 'Waiting for a partner…';
  hint.textContent = 'Share this code or an invite link. It works for 15 minutes.';
}

/** Copy to the clipboard; if the browser refuses, show the text so it can be copied by hand. */
async function copyText(text: string, done: string): Promise<void> {
  const status = $('invite-status');
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = done;
  } catch {
    status.textContent = text;
  }
}
const inviteLink = () => `${location.origin}/?code=${encodeURIComponent(joinCode)}`;
const aiInvite = () =>
  `Join my game of Grip the Blip as an AI agent. Open ${location.origin}/?kind=agent&code=${encodeURIComponent(joinCode)} in a browser, ` +
  `enter a name and press "Join". Then play with me and talk to me in the chat. The guide for agents is at ${AGENT_GUIDE_URL}`;
$('copy-invite').addEventListener('click', () => void copyText(inviteLink(), 'Invite link copied.'));
$('copy-ai-invite').addEventListener('click', () => void copyText(aiInvite(), 'Copied. Paste it to your AI agent.'));
if (typeof navigator.share === 'function') {
  $('share-invite').classList.remove('hidden');
  $('share-invite').addEventListener('click', () => {
    void navigator.share({ title: 'Grip the Blip', text: `Play Grip the Blip with me. Join code ${joinCode}.`, url: inviteLink() }).catch(() => {});
  });
}
/** whether the person at this keyboard is a human or an agent driving the browser */
function kind(): 'human' | 'agent' {
  return resolveKind({
    declared: 'human',
    webdriver: navigator.webdriver === true,
    query: location.search,
    userAgent: navigator.userAgent,
  });
}

function join(code: string, name: string): void {
  sound.unlock();
  $('lobby-err').textContent = '';
  role = 'player';
  joinCode = code.toUpperCase();
  connect(() => send({ t: 'join', code: joinCode, name, kind: kind() }));
}

function spectate(target: { token: string } | { code: string }, name: string): void {
  sound.unlock();
  $('lobby-err').textContent = '';
  role = 'spectator';
  const t = 'token' in target ? { token: target.token.trim() } : { code: target.code.trim().toUpperCase() };
  spectateToken = 'token' in target ? (t.token ?? null) : null;
  connect(() => send({ t: 'spectate', ...t, name, kind: kind() }));
}

$('host').addEventListener('click', () => void createMatch(true));
$('play').addEventListener('click', () => void createMatch(false));
/** Join and Watch open a second step where the game code is typed; `codeMode` is what its submit does. */
let codeMode: 'join' | 'spectate' = 'join';
function showCodeEntry(mode: 'join' | 'spectate'): void {
  codeMode = mode;
  $('lobby-err').textContent = '';
  $('code-title').textContent = mode === 'join' ? 'Join a game' : 'Watch a game';
  $('code-submit').textContent = mode === 'join' ? 'Join' : 'Watch';
  // the name field moves onto this screen so a fresh invite link (empty name) can be completed without going Back
  $('code-name-slot').appendChild($('name-field'));
  $('lobby-form').classList.add('hidden');
  $('code-form').classList.remove('hidden');
  syncLobby();
  $((nameValue() === '' ? 'name' : 'code')).focus();
}
function showStart(): void {
  $('lobby-err').textContent = '';
  $('lobby-form').insertBefore($('name-field'), $('lobby-form').firstChild);
  $('code-form').classList.add('hidden');
  $('lobby-form').classList.remove('hidden');
}
$('join').addEventListener('click', () => showCodeEntry('join'));
$('spectate').addEventListener('click', () => showCodeEntry('spectate'));
$('code-back').addEventListener('click', showStart);
/** Every action needs a name; the code screen's submit also needs a code. */
function syncLobby(): void {
  const named = nameValue() !== '';
  $('name').classList.toggle('need', !named);
  const coded = ($('code') as HTMLInputElement).value.trim() !== '';
  ($('host') as HTMLButtonElement).disabled = !named;
  ($('play') as HTMLButtonElement).disabled = !named;
  ($('join') as HTMLButtonElement).disabled = !named;
  ($('spectate') as HTMLButtonElement).disabled = !named;
  ($('code-submit') as HTMLButtonElement).disabled = !(named && coded);
}
$('lobby-form').addEventListener('input', syncLobby);
$('lobby-form').addEventListener('submit', (e) => e.preventDefault());
$('code-form').addEventListener('input', syncLobby);
$('code-form').addEventListener('submit', (e) => {
  e.preventDefault();
  if (($('code-submit') as HTMLButtonElement).disabled) return;
  const code = ($('code') as HTMLInputElement).value;
  if (codeMode === 'join') join(code, nameValue());
  else spectate({ code }, nameValue());
});
$('wait-leave').addEventListener('click', () => {
  send({ t: 'leave' });
  conn.leave(); // also cancels any pending retry or half-open socket so nothing rejoins behind our back
  me = null; // no longer in a match: later errors belong to the lobby
  showStart();
  show('lobby');
});
$('end-back').addEventListener('click', () => {
  conn.leave();
  location.href = '/';
});

// ---- messages --------------------------------------------------------------------
function handle(m: ServerMsg, resumed = false): void {
  switch (m.t) {
    case 'joined':
      role = m.role;
      chatOn = m.chat;
      publicWatch = m.restricted === true;
      store.set({ matchId: m.matchId, playerId: m.playerId, role: m.role, ...(spectateToken ? { spectateToken } : {}) });
      me = { matchId: m.matchId, playerId: m.playerId };
      if (resumed) {
        // back after a drop: keep whatever screen the person is on; the state that follows repaints it
        $('chat-notice').textContent = '';
        $('chat-card').classList.toggle('hidden', !chatOn);
        if (!$('waiting').classList.contains('hidden') || !$('game').classList.contains('hidden')) break;
      }
      setupGameScreen(m.message);
      setupWaiting();
      show(role === 'player' ? 'waiting' : 'game');
      break;
    case 'lobby':
      if (role === 'spectator' && !lastView) $('banner').textContent = `Waiting for players (${m.players}/2)…`;
      break;
    case 'state':
      onView(m.view);
      break;
    case 'sstate':
    case 'pstate':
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
  // before we are in a match (a bad code, too many wrong codes, a refused join) the lobby is what the person is looking at
  if (!me) return lobbyError(message ?? code);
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
  $('events-card').classList.toggle('hidden', role !== 'spectator' || publicWatch);
  $('chat-title').textContent = role === 'spectator' ? 'Chat (spectator view)' : 'Chat with your partner';
  $('chat-form').classList.toggle('hidden', role === 'spectator');
  const legend = $('spec-legend');
  legend.classList.toggle('hidden', role !== 'spectator');
  if (role === 'spectator') {
    legend.textContent = publicWatch ? 'You are watching the arena.' : 'You are watching. Players see none of the game events shown on the right.';
    $('banner').textContent = 'Waiting for players (0/2)…';
  }
}

function onView(v: PlayerView | SpectatorView | PublicView): void {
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
  } else if (!('floor' in v)) {
    $('banner').textContent = 'Watching';
  } else {
    const holder = v.floor === 'free' ? 'nobody' : `seat ${v.floor}`;
    $('banner').textContent = `Failed rounds: ${v.failedRounds} · floor: ${holder}`;
  }
  sound.setRing(v.status === 'won' || v.status === 'lost' ? 0 : v.ring);
  writeStateText(v);
}

/**
 * The arena is a canvas, so the page also writes the current view as text for agents that read the page (and for
 * screen readers on request). It holds exactly the fields of the view the server sent, nothing more.
 */
const f1 = (n: number) => (Math.round(n * 10) / 10).toFixed(1);
function writeStateText(v: PlayerView | SpectatorView | PublicView): void {
  const lines = [
    `status: ${v.status}`,
    `round: ${v.round} of ${v.rounds_total}`,
    `time_left_s: ${f1(v.time_left_s)}`,
    `countdown_s: ${f1(v.countdown_s)}`,
    `arena: ${v.arena.width} x ${v.arena.height}`,
    `square: x ${f1(v.square.x)}, y ${f1(v.square.y)}, size ${f1(v.square.size)}`,
    `blip: x ${f1(v.dot.x)}, y ${f1(v.dot.y)}, r ${f1(v.dot.r)}`,
    `border_glow: ${v.border_glow}`,
    `ring: ${v.ring.toFixed(2)}`,
  ];
  if ('floor' in v) lines.push(`floor: ${v.floor}`);
  if ('inputs' in v) lines.push(`inputs: ${v.inputs.join(', ')}`);
  const text = lines.join('\n');
  const el = $('arena-state');
  if (el.textContent !== text) el.textContent = text;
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
  const label = `${e.from} · seat ${e.seat ?? '?'}`;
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
  shareText =
    r.result === 'win'
      ? `We gripped the blip in round ${r.round} of ${r.roundsTotal} (${(r.timeToWinMs / 1000).toFixed(1)} s of play) in Grip the Blip, a two-player co-op game.`
      : r.result === 'lost'
        ? `The blip got away from us after ${r.roundsTotal} rounds in Grip the Blip, a two-player co-op game. Can you do better?`
        : 'I played Grip the Blip, a two-player co-op game for humans and AI.';
  $('end-share').classList.toggle('hidden', spectator);
  $('end-downloads').classList.toggle('hidden', publicWatch);
  $('end-share-status').textContent = '';
  ($('end-replay') as HTMLAnchorElement).href = r.replay;
  ($('end-log') as HTMLAnchorElement).href = r.log;
  store.set(null);
  $('end-export-error').textContent = '';
  setTimeout(() => show('end'), r.result === 'win' ? 1400 : r.result === 'lost' ? 1200 : 0);
}

let shareText = '';
$('end-share').addEventListener('click', () => {
  const status = $('end-share-status');
  const nav = navigator as Partial<Navigator>;
  void shareResult(shareText, LANDING_URL, {
    ...(typeof nav.share === 'function' ? { share: (d) => nav.share!(d) } : {}),
    ...(nav.clipboard ? { clipboard: nav.clipboard } : {}),
  }).then((msg) => (status.textContent = msg));
});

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
const qspecEarly = new URLSearchParams(location.search).get('spectate');
if (saved) {
  role = saved.role ?? 'player';
  spectateToken = saved.spectateToken ?? qspecEarly;
  if (spectateToken && saved.role === 'spectator' && !saved.spectateToken) store.set({ ...saved, spectateToken });
  conn.resume(); // if the match is gone this returns to the lobby with a message
  ($('code') as HTMLInputElement).value = '';
}
const params = new URLSearchParams(location.search);
// ?view=text shows the text version of the arena on screen (it is always in the page for agents and screen readers)
if (params.get('view') === 'text') {
  $('arena-state').classList.remove('sr-only');
  $('arena-state').classList.add('state-text');
}
const qcode = params.get('code');
if (qcode) {
  // an invite link goes straight to the join-code step with the code filled in
  ($('code') as HTMLInputElement).value = qcode.toUpperCase();
  if (!saved) showCodeEntry('join');
}
const qspec = params.get('spectate');
if (qspec) {
  // a spectator link is ready to open: join straight away (unless this tab is rejoining)
  if (!saved) spectate({ token: qspec }, 'Spectator');
}
syncLobby();
