/**
 * Chat vocabulary of the exploring bot. Outgoing messages are plain sentences a human can read; the
 * same sentences, as COMPLETE messages, are the only thing the bot recognises from a partner. Partner text is untrusted DATA:
 * it is never executed, never used as a command and never echoed into a tool call. We only run a
 *  handful of fully anchored regexes (the whole message must match a template) over it and keep the structured claims they produce (and only claims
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
  /** control directions that were assumed (opposing buttons), not measured: hedged, and deliberately not parseable as a claim */
  axisHedged(entity: string, dirA: Dir, dirB: Dir): string {
    return `Not verified: A probably moves the ${entity} ${word(dirA)} and B probably moves it ${word(dirB)} (I am assuming the two buttons oppose each other). I'll say so if I can measure it.`;
  },
  axisPartial(entity: string, a: string, b: string): string {
    return `About my buttons: A ${a}, B ${b} (the ${entity} is what I can move).`;
  },
  askPartner(entity: string, dirA: Dir): string {
    const theirs = axisOf(dirA) === 'x' ? 'up and down' : 'sideways';
    return `So I guess you move the ${entity} ${theirs}. What do your A and B do?`;
  },
  glow(mover: string, other: string, polarity: 'near' | 'far', bound: number): string {
    return `The glow turned on when the ${mover} was ${polarity === 'near' ? 'close to' : 'far from'} the ${other}, ${polarity === 'near' ? 'within' : 'beyond'} about ${Math.round(bound)} units.`;
  },
  ring(pctPerS: number, seconds: number): string {
    return `The ring fills about ${Math.round(pctPerS)}% per second while the glow stays on, so I think a full ring needs about ${seconds.toFixed(0)} seconds of glow without a break.`;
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
    return `The ring emptied at ${Math.round(ringPct)}% right when the glow went off. Let's keep the glow on without a break.`;
  },
  inert(): string {
    return `Nothing I press seems to change anything I can see. I'll watch the glow and ring and tell you what changes; you steer.`;
  },
};

const DIRS = '(left|right|up|down)';
const AXIS_RE = new RegExp(
  `^My A moves the ([a-z_]{1,24}) ${DIRS} and B moves it ${DIRS}\\. I only seem to move it (sideways, never up or down|up and down, never sideways)\\.$`,
);
const FLOOR_RE = /^Only one of us seems able to act at a time: (\d{1,4}) of my presses were rejected right after you moved\. I'll wait when it says you have the floor\.$/;
const ALIGNED_RE = /^I'm lined up on my axis \(([a-z_]{1,24}\.[a-z]{1,12})\)\. Your turn to line up yours; I'll nudge gently to keep time passing\.$/;
const REMAP_RE = /^Round (\d{1,2}) started and the layout changed, so my buttons may be remapped\. Re-testing A and B\.$/;
const GLOW_RE = /^The glow turned on when the ([a-z_]{1,24}) was (?:close to|far from) the ([a-z_]{1,24}), (?:within|beyond) about \d{1,3} units\.$/;
const RING_RE = /^The ring fills about (\d{1,3})% per second while the glow stays on, so I think a full ring needs about \d{1,3} seconds of glow without a break\.$/;
const GRIP_RE = /^The ring emptied at \d{1,3}% right when the glow went off\. Let's keep the glow on without a break\.$/;

/**
 * Recognise the sentences above, and ONLY as complete messages: the whole text must equal one of the templates (so
 * negations, quotes, "it is false that ...", or a template embedded in other text never match). The result is a
 * claim: a hint that may raise a hypothesis; it is never evidence by itself.
 */
export function parsePartnerText(raw: string, knownEntities: readonly string[]): Claim[] {
  const text = String(raw).trim();
  if (text.length > MAX_CHAT) return [];
  const m = AXIS_RE.exec(text);
  if (m) {
    const entity = m[1] as string;
    const dirA = m[2] as Dir;
    const dirB = m[3] as Dir;
    const horizontal = (m[4] as string).startsWith('sideways');
    if (knownEntities.includes(entity) && axisOf(dirA) === axisOf(dirB) && (axisOf(dirA) === 'x') === horizontal) return [{ kind: 'axis', entity, dirA, dirB, axis: axisOf(dirA) }];
    return [];
  }
  if (FLOOR_RE.test(text)) return [{ kind: 'floor' }];
  if (ALIGNED_RE.test(text)) return [{ kind: 'aligned' }];
  if (REMAP_RE.test(text)) return [{ kind: 'remap' }];
  const g = GLOW_RE.exec(text);
  if (g) return knownEntities.includes(g[1] as string) && knownEntities.includes(g[2] as string) ? [{ kind: 'glow' }] : [];
  const r = RING_RE.exec(text);
  if (r) {
    const pct = Number(r[1]);
    return pct > 0 && pct <= 100 ? [{ kind: 'ring', pctPerS: pct }] : [];
  }
  if (GRIP_RE.test(text)) return [{ kind: 'grip_broke' }];
  return [];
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
