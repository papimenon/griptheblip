/**
 * Chat vocabulary of the exploring bot. Outgoing messages are plain sentences a human can read; the
 * same sentences contain key phrases the bot recognises from a partner. Partner text is untrusted DATA:
 * it is never executed, never used as a command and never echoed into a tool call. We only run a
 * handful of anchored regexes over it and keep the structured claims they produce (and only claims
 * about entity names that exist in our own snapshot).
 */
export type Dir = 'left' | 'right' | 'up' | 'down';

export type Claim =
  | { kind: 'axis'; entity: string; dirA: Dir; dirB: Dir; axis: 'x' | 'y' }
  | { kind: 'floor' }
  | { kind: 'aligned' }
  | { kind: 'remap' }
  | { kind: 'glow' }
  | { kind: 'ring'; pctPerS: number }
  | { kind: 'grip_broke' };

export const MAX_CHAT = 280;

const axisOf = (d: Dir): 'x' | 'y' => (d === 'left' || d === 'right' ? 'x' : 'y');
const word = (d: Dir) => d;

export const say = {
  axis(entity: string, dirA: Dir, dirB: Dir): string {
    const only = axisOf(dirA) === 'x' ? 'sideways, never up or down' : 'up and down, never sideways';
    return `My A moves the ${entity} ${word(dirA)} and B moves it ${word(dirB)}. I only seem to move it ${only}.`;
  },
  askPartner(entity: string, dirA: Dir): string {
    const theirs = axisOf(dirA) === 'x' ? 'up and down' : 'sideways';
    return `So I guess you move the ${entity} ${theirs}. What do your A and B do?`;
  },
  glow(target: string, mover: string): string {
    return `The glow turned on when the ${mover} covered the ${target}. I think covering it is the point.`;
  },
  ring(pctPerS: number, seconds: number): string {
    return `The ring fills about ${Math.round(pctPerS)}% per second while the glow stays on, so I think we need about ${seconds.toFixed(0)} seconds of unbroken overlap.`;
  },
  floor(n: number): string {
    return `Only one of us seems able to act at a time: ${n} of my presses were rejected right after you moved. I'll wait when it says you have the floor.`;
  },
  aligned(axisName: string): string {
    return `I'm lined up on my axis (${axisName}). Your turn to line up yours; I'll nudge gently to keep time passing.`;
  },
  remap(round: number): string {
    return `Round ${round} started and the layout changed, so my buttons may be remapped. Re-testing A and B.`;
  },
  gripBroke(ringPct: number): string {
    return `The grip broke at ${Math.round(ringPct)}% - the ring empties when the overlap breaks. Let's keep it tighter.`;
  },
  inert(): string {
    return `Nothing I press seems to change anything I can see. I'll watch the glow and ring and tell you what changes; you steer.`;
  },
};

const DIR = '(left|right|up|down)';
const AXIS_RE = new RegExp(`\\bmy a moves the ([a-z_]{1,24}) ${DIR}\\b.{0,12}\\bb moves it ${DIR}\\b`, 'i');

/** Recognise the small set of sentences above in a partner message. Everything else is ignored. */
export function parsePartnerText(raw: string, knownEntities: readonly string[]): Claim[] {
  const text = String(raw).slice(0, MAX_CHAT);
  const claims: Claim[] = [];
  const m = AXIS_RE.exec(text);
  if (m) {
    const entity = (m[1] as string).toLowerCase();
    const dirA = (m[2] as string).toLowerCase() as Dir;
    const dirB = (m[3] as string).toLowerCase() as Dir;
    if (knownEntities.includes(entity) && axisOf(dirA) === axisOf(dirB)) claims.push({ kind: 'axis', entity, dirA, dirB, axis: axisOf(dirA) });
  }
  if (/\bonly one of us seems able to act at a time\b/i.test(text)) claims.push({ kind: 'floor' });
  if (/\blined up on my axis\b/i.test(text)) claims.push({ kind: 'aligned' });
  if (/\bmy buttons may be remapped\b/i.test(text)) claims.push({ kind: 'remap' });
  if (/\bthe glow turned on when\b/i.test(text)) claims.push({ kind: 'glow' });
  const r = /\bthe ring fills about (\d{1,3})% per second\b/i.exec(text);
  if (r) {
    const pct = Number(r[1]);
    if (pct > 0 && pct <= 100) claims.push({ kind: 'ring', pctPerS: pct });
  }
  if (/\bthe grip broke at \d{1,3}%/i.test(text)) claims.push({ kind: 'grip_broke' });
  return claims;
}

/** Safe-to-print excerpt of untrusted text for the transcript. */
export function excerpt(text: string, n = 100): string {
  // eslint-disable-next-line no-control-regex
  const clean = String(text).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return clean.length > n ? `${clean.slice(0, n)}…` : clean;
}

export function claimsToText(c: Claim): string {
  switch (c.kind) {
    case 'axis':
      return `partner steers ${c.entity}.${c.axis} (A ${c.dirA}, B ${c.dirB})`;
    case 'ring':
      return `ring ~${c.pctPerS}%/s`;
    default:
      return c.kind.replace('_', ' ');
  }
}
