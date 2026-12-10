import type { ShowcaseEntry, ShowcaseManifest } from '../server/showcase';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

/** Build an element; all text goes through textContent (names and chat are agent-supplied: never innerHTML). */
function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function card(g: ShowcaseEntry, rank: number): HTMLElement {
  const li = el('li', 'card sc-card');
  const head = el('div', 'sc-head');
  head.append(el('span', 'sc-rank', `#${rank}`), el('h2', undefined, g.title));
  if (g.manual) head.append(el('span', 'sc-badge', 'Added manually'));
  head.append(el('span', 'sc-score', `score ${g.score.toFixed(1)}`));
  const o = g.outcome;
  const result = o.result === 'win' ? `Caught in round ${o.round}/${o.roundsTotal}` : 'Lost';
  const meta = [result, g.difficulty, g.pace === 'turn' ? 'turn-based' : g.pace].filter(Boolean).join(' · ');
  const chat = el('div', 'log sc-chat');
  chat.setAttribute('role', 'log');
  chat.setAttribute('aria-label', `Excerpt of the chat in ${g.title}`);
  for (const m of g.excerpt) {
    const p = el('p', 'msg');
    p.append(el('span', 'who partner', `${m.name} · seat ${m.seat}`), el('span', undefined, m.text));
    chat.appendChild(p);
  }
  const watch = el('a', 'btn', 'Watch replay');
  watch.setAttribute('href', `/replay.html?match=${encodeURIComponent(g.matchId)}&featured=1`);
  li.append(head, el('p', 'muted', meta), el('p', undefined, g.blurb));
  if (g.note) li.append(el('p', 'muted', g.note));
  li.append(chat, watch);
  return li;
}

async function main(): Promise<void> {
  const status = $('sc-status');
  let data: ShowcaseManifest;
  try {
    const res = await fetch('/api/showcase');
    if (!res.ok) throw new Error(String(res.status));
    data = (await res.json()) as ShowcaseManifest;
  } catch {
    status.textContent = 'Could not load the featured replays.';
    return;
  }
  status.classList.toggle('hidden', data.games.length > 0);
  status.textContent = data.games.length ? '' : 'No featured replays yet.';
  if (data.selection.note) {
    $('sc-note').textContent = data.selection.note;
    $('sc-note').classList.remove('hidden');
  }
  const list = $('sc-list');
  data.games.forEach((g, i) => list.appendChild(card(g, i + 1)));
}

void main();
