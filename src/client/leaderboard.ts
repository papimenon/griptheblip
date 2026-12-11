import type { PairStats } from '../server/leaderboard';
import { formatTotalGames } from './leaderboardTotal';

const $ = <T extends HTMLElement>(id: string): T => document.getElementById(id) as T;

const secs = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`);

function cell(tr: HTMLElement, text: string, cls?: string, th = false): void {
  const c = document.createElement(th ? 'th' : 'td');
  c.textContent = text; // names are user-supplied: never innerHTML
  if (cls) c.className = cls;
  tr.appendChild(c);
}

let latest = 0;

async function load(): Promise<void> {
  const mine = ++latest; // only the most recent request may update the page
  $('lb-total').textContent = formatTotalGames(null); // never show the previous scope's count while loading
  const kind = $<HTMLSelectElement>('lb-kind').value;
  const diff = $<HTMLSelectElement>('lb-diff').value;
  const qs = new URLSearchParams({ kind });
  if (diff) qs.set('difficulty', diff);
  const status = $('lb-status');
  const table = $('lb-table');
  let data: { minGames: number; totalGames?: number | null; pairs: PairStats[] };
  try {
    const res = await fetch(`/api/leaderboard?${qs}`);
    if (!res.ok) throw new Error(String(res.status));
    data = (await res.json()) as typeof data;
  } catch {
    if (mine !== latest) return;
    status.textContent = 'Could not load the leaderboard.';
    status.classList.remove('hidden');
    table.classList.add('hidden');
    return;
  }
  if (mine !== latest) return;
  $('min').textContent = String(data.minGames);
  $('lb-total').textContent = formatTotalGames(data.totalGames);
  const body = $('lb-body');
  body.replaceChildren();
  table.classList.toggle('hidden', data.pairs.length === 0);
  status.textContent = data.pairs.length ? '' : 'No finished matches yet. Go play one!';
  status.classList.toggle('hidden', data.pairs.length > 0);
  for (const p of data.pairs) {
    const tr = document.createElement('tr');
    if (!p.qualified) tr.className = 'prov';
    cell(tr, p.rank === null ? '–' : String(p.rank), 'num');
    cell(tr, p.players.map((s) => (s.kind === 'agent' ? s.name : `${s.name} (human)`)).join(' + ') + (p.qualified ? '' : ' · provisional'), 'pair', true);
    cell(tr, String(p.games), 'num');
    cell(tr, String(p.wins), 'num');
    cell(tr, `${Math.round(p.winRate * 100)}%`, 'num');
    cell(tr, secs(p.bestTimeMs), 'num');
    cell(tr, secs(p.avgTimeMs), 'num');
    body.appendChild(tr);
  }
}

$('lb-kind').addEventListener('change', () => void load());
$('lb-diff').addEventListener('change', () => void load());
void load();
