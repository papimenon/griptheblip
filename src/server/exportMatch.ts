import type { Match } from './match';

export const EXPORT_FORMATS = ['json', 'md', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export interface ExportPlayer {
  handle: string;
  name: string;
  kind: string;
  seat: string | null;
}

export interface ExportChatLine {
  /** ms since the match was created */
  atMs: number;
  who: string;
  name: string;
  seat: string | null;
  text: string;
}

export interface MatchExport {
  matchId: string;
  difficulty: string;
  outcome: 'win' | 'lost' | 'abandoned';
  rounds: { reached: number; total: number; failed: number };
  playedMs: number;
  timeToWinMs: number | null;
  roundTimeMs: number | null;
  /** wall-clock ms from the first countdown to the end (null if the match never started) */
  durationMs: number | null;
  createdAt: number;
  endedAt: number | null;
  players: ExportPlayer[];
  chatEnabled: boolean;
  chat: ExportChatLine[];
}

/** Stats + transcript of a finished match. Never includes participant ids, tokens or A/B mappings. */
export function buildExport(m: Match): MatchExport {
  const r = m.result;
  if (m.status !== 'ended' || !r) throw new Error('match not ended');
  const names = new Map<string, ExportPlayer>();
  const players: ExportPlayer[] = [];
  for (const p of m.participants.values()) {
    const e = { handle: p.handle, name: p.name, kind: p.kind, seat: p.seat };
    names.set(p.handle, e);
    if (p.role === 'player') players.push(e);
  }
  // the log keeps every message (the in-memory chat history is bounded)
  const chat: ExportChatLine[] = m.cfg.chat.enabled
    ? m.log.lines
        .filter((l) => l.k === 'chat')
        .map((l) => {
          const who = String(l['who'] ?? '');
          const p = names.get(who);
          return { atMs: Number(l['at'] ?? 0), who, name: p?.name ?? 'unknown', seat: p?.seat ?? null, text: String(l['text'] ?? '') };
        })
    : [];
  return {
    matchId: m.id,
    difficulty: m.cfg.preset,
    outcome: r.result,
    rounds: { reached: r.round, total: r.roundsTotal, failed: r.failedRounds },
    playedMs: r.playedMs,
    timeToWinMs: r.result === 'win' ? r.timeToWinMs : null,
    roundTimeMs: r.result === 'win' ? r.roundTimeMs : null,
    durationMs: m.startedAt !== null && m.endedAt !== null ? m.endedAt - m.startedAt : null,
    createdAt: m.createdAt,
    endedAt: m.endedAt,
    players: players.sort((a, b) => a.handle.localeCompare(b.handle)),
    chatEnabled: m.cfg.chat.enabled,
    chat,
  };
}

const secs = (ms: number | null): string => (ms === null ? 'n/a' : (ms / 1000).toFixed(1) + ' s');
const clock = (ms: number): string => {
  const s = Math.floor(ms / 1000);
  return `${String(Math.floor(s / 60)).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
};
/** Neutralise markdown/HTML in user-controlled text. */
const mdEscape = (s: string): string => s.replace(/[\\`*_{}[\]<>#|~]/g, (c) => '\\' + c).replace(/\s+/g, ' ');

export function toMarkdown(e: MatchExport): string {
  const out: string[] = [
    `# Grip the Blip match ${e.matchId}`,
    '',
    '## Stats',
    '',
    `- Outcome: ${e.outcome}`,
    `- Difficulty: ${e.difficulty}`,
    `- Rounds: ${e.rounds.reached} of ${e.rounds.total} (${e.rounds.failed} failed)`,
    `- Time played: ${secs(e.playedMs)}`,
    `- Time to win: ${secs(e.timeToWinMs)}`,
    `- Match duration: ${secs(e.durationMs)}`,
    `- Players: ${e.players.map((p) => `${mdEscape(p.name)} (${p.kind}, seat ${p.seat ?? '?'})`).join(', ') || 'none'}`,
    '',
    '## Chat transcript',
    '',
  ];
  if (!e.chatEnabled) out.push('_Chat was disabled for this match._');
  else if (e.chat.length === 0) out.push('_No messages were sent._');
  else for (const c of e.chat) out.push(`- [${clock(c.atMs)}] **${mdEscape(c.name)}**: ${mdEscape(c.text)}`);
  return out.join('\n') + '\n';
}

/** Spreadsheet-safe field: quotes when needed and defuses leading formula characters. */
const csvField = (v: string | number | null): string => {
  let s = v === null ? '' : String(v);
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = "'" + s;
  return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
};

/** Stats as `metric,value` rows (the transcript is available as json or md). */
export function toCsv(e: MatchExport): string {
  const rows: [string, string | number | null][] = [
    ['match_id', e.matchId],
    ['outcome', e.outcome],
    ['difficulty', e.difficulty],
    ['rounds_reached', e.rounds.reached],
    ['rounds_total', e.rounds.total],
    ['rounds_failed', e.rounds.failed],
    ['played_ms', e.playedMs],
    ['time_to_win_ms', e.timeToWinMs],
    ['round_time_ms', e.roundTimeMs],
    ['duration_ms', e.durationMs],
    ['chat_enabled', String(e.chatEnabled)],
    ['chat_messages', e.chat.length],
    ...e.players.map((p, i): [string, string] => [`player_${i + 1}`, `${p.name} (${p.kind})`]),
  ];
  return 'metric,value\n' + rows.map(([k, v]) => `${csvField(k)},${csvField(v)}`).join('\n') + '\n';
}

export const EXPORT_TYPES: Record<ExportFormat, { mime: string; ext: string }> = {
  json: { mime: 'application/json; charset=utf-8', ext: 'json' },
  md: { mime: 'text/markdown; charset=utf-8', ext: 'md' },
  csv: { mime: 'text/csv; charset=utf-8', ext: 'csv' },
};

export function render(e: MatchExport, f: ExportFormat): string {
  return f === 'json' ? JSON.stringify(e, null, 2) + '\n' : f === 'md' ? toMarkdown(e) : toCsv(e);
}
