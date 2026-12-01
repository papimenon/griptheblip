/**
 * Perception + inference helpers for the exploring bot. Pure functions over observe() snapshots,
 * the same data a human sees. Nothing here knows what the game is about: it flattens a snapshot
 * into numeric paths, diffs them around its own presses and infers which path each input moves.
 */
export type Input = 'A' | 'B';
export type Flat = Record<string, number>;
export type Snap = Record<string, unknown>;

const SKIP_KEYS = new Set(['chat', 'result']);

/** Flatten a snapshot to `path -> number` (booleans become 0/1). Chat and result are not geometry. */
export function flatten(snap: Snap): Flat {
  const out: Flat = {};
  const walk = (v: unknown, path: string): void => {
    if (typeof v === 'number' && Number.isFinite(v)) out[path] = v;
    else if (typeof v === 'boolean') out[path] = v ? 1 : 0;
    else if (v && typeof v === 'object' && !Array.isArray(v)) {
      for (const [k, c] of Object.entries(v as Record<string, unknown>)) {
        if (path === '' && SKIP_KEYS.has(k)) continue;
        walk(c, path ? `${path}.${k}` : k);
      }
    }
  };
  walk(snap, '');
  return out;
}

/** after - before, for every path present in both. */
export function diff(before: Flat, after: Flat): Flat {
  const d: Flat = {};
  for (const k of Object.keys(after)) {
    const b = before[k];
    const a = after[k];
    if (b !== undefined && a !== undefined) d[k] = a - b;
  }
  return d;
}

export interface Entity {
  name: string;
  /** half-extent: size/2 when it has a size, else its radius, else 0 */
  half: number;
}

/** Things that have a position: any parent object carrying both `x` and `y`. */
export function entitiesOf(flat: Flat): Entity[] {
  const out: Entity[] = [];
  for (const k of Object.keys(flat)) {
    if (!k.endsWith('.x')) continue;
    const name = k.slice(0, -2);
    if (flat[`${name}.y`] === undefined) continue;
    const size = flat[`${name}.size`];
    const r = flat[`${name}.r`] ?? flat[`${name}.radius`];
    out.push({ name, half: size !== undefined ? size / 2 : (r ?? 0) });
  }
  return out;
}

export function splitPath(path: string): { entity: string; axis: string } {
  const i = path.lastIndexOf('.');
  return i < 0 ? { entity: '', axis: path } : { entity: path.slice(0, i), axis: path.slice(i + 1) };
}

export const isCoordinate = (path: string): boolean => /\.(x|y)$/.test(path);
export const siblingPath = (path: string): string => (path.endsWith('.x') ? `${path.slice(0, -2)}.y` : `${path.slice(0, -2)}.x`);

export interface Sample {
  input: Input;
  ms: number;
  accepted: boolean;
  reason?: string;
  /** after - before around the press (includes the world's own drift) */
  delta: Flat;
  /** game seconds that elapsed (from the countdown-free clock), 0 when unknown */
  gameDt: number;
}

export interface Effect {
  path: string;
  entity: string;
  axis: string;
  sign: 1 | -1;
  /** units of `path` per ms of press */
  rate: number;
  /** true when the sibling axis of the same entity did not move (I only steer one axis) */
  singleAxis: boolean;
  /** how this was concluded, for the transcript */
  basis: string;
}

export interface Inference {
  status: 'confirmed' | 'need_more' | 'inert';
  controls: Partial<Record<Input, Effect>>;
  notes: string[];
}

const median = (xs: number[]): number => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? (s[m] as number) : ((s[m - 1] as number) + (s[m] as number)) / 2;
};
const mad = (xs: number[]): number => {
  const m = median(xs);
  return 1.4826 * median(xs.map((x) => Math.abs(x - m)));
};

export interface InferOptions {
  inputs: Input[];
  /** coordinate paths a partner is believed to move (tie-break only) */
  partnerPaths?: Set<string>;
  /** smallest change (in snapshot units) that counts as an effect */
  minEffect?: number;
}

/**
 * Which numeric path does each input move, in which direction, how fast?
 *
 * The world also moves by itself (the dot drifts), so a raw delta proves nothing. We press each
 * input several times with the SAME duration and look at the CONTRAST between inputs: whatever
 * moves the same way under A and under B (drift, clocks) cancels, whatever flips with the input
 * is caused by it. An input that does nothing (e.g. blocked) shows up as a one-sided contrast.
 */
export function inferControls(samples: Sample[], o: InferOptions): Inference {
  const notes: string[] = [];
  const minEffect = o.minEffect ?? 1.2;
  const accepted = samples.filter((s) => s.accepted);
  if (!accepted.length) return { status: 'need_more', controls: {}, notes: ['no accepted presses yet'] };
  // Only compare presses of equal duration: the drift part of a delta does not scale with it.
  const ms = (accepted[accepted.length - 1] as Sample).ms;
  const group = accepted.filter((s) => s.ms === ms);
  const per: Record<string, Sample[]> = {};
  for (const i of o.inputs) per[i] = group.filter((s) => s.input === i);
  const fewest = Math.min(...o.inputs.map((i) => (per[i] as Sample[]).length));
  if (fewest < 2) return { status: 'need_more', controls: {}, notes: [`need 2 accepted presses of each input at ${ms}ms (have ${o.inputs.map((i) => `${i}:${(per[i] as Sample[]).length}`).join(' ')})`] };

  const paths = new Set<string>();
  for (const s of group) for (const k of Object.keys(s.delta)) paths.add(k);
  const med: Record<string, Record<string, number>> = {};
  const noise: Record<string, Record<string, number>> = {};
  for (const i of o.inputs) {
    med[i] = {};
    noise[i] = {};
    for (const p of paths) {
      const xs = (per[i] as Sample[]).map((s) => s.delta[p] ?? 0);
      (med[i] as Record<string, number>)[p] = median(xs);
      (noise[i] as Record<string, number>)[p] = mad(xs);
    }
  }
  const ref: Record<string, number> = {};
  for (const p of paths) ref[p] = o.inputs.reduce((a, i) => a + ((med[i] as Record<string, number>)[p] as number), 0) / o.inputs.length;
  const eff = (i: Input, p: string): number => ((med[i] as Record<string, number>)[p] as number) - (ref[p] as number);

  const best: Partial<Record<Input, { path: string; e: number; second: number }>> = {};
  let ambiguous = '';
  for (const i of o.inputs) {
    let ranked = [...paths].map((p) => ({ p, e: eff(i, p) })).sort((a, b) => Math.abs(b.e) - Math.abs(a.e));
    // What my partner is known to move cannot be what my buttons move: set it aside (it is the natural confound).
    if (o.partnerPaths?.size) {
      const mine = ranked.filter((r) => !o.partnerPaths?.has(r.p));
      const first = ranked[0];
      if (first && mine.length && mine[0] !== first && Math.abs(first.e) >= minEffect) notes.push(`${i}: ${first.p} also moved, but that is what my partner moves, so I attribute only ${(mine[0] as { p: string }).p} to my press`);
      ranked = mine;
    }
    const top = ranked[0];
    if (!top || Math.abs(top.e) < minEffect) continue;
    const sampleNoise = (noise[i] as Record<string, number>)[top.p] as number;
    if (Math.abs(top.e) < 2 * sampleNoise) {
      ambiguous = `${i}: effect on ${top.p} (${top.e.toFixed(1)}) is within the scatter of repeated presses (${sampleNoise.toFixed(1)})`;
      continue;
    }
    const agree = (per[i] as Sample[]).filter((s) => Math.sign((s.delta[top.p] ?? 0) - (ref[top.p] as number)) === Math.sign(top.e)).length;
    if (agree / (per[i] as Sample[]).length < 0.66) {
      ambiguous = `${i}: direction of ${top.p} is not consistent across presses`;
      continue;
    }
    const pick = top;
    const other = ranked.find((r) => r.p !== pick.p);
    // the sibling axis of the same entity is the natural confound (partner steering it): compare against the runner-up
    if (other && Math.abs(pick.e) < 1.8 * Math.abs(other.e)) {
      ambiguous = `${i}: ${pick.p} (${pick.e.toFixed(1)}) vs ${other.p} (${other.e.toFixed(1)}) cannot be told apart yet`;
      continue;
    }
    best[i] = { path: pick.p, e: pick.e, second: other ? Math.abs(other.e) : 0 };
  }

  const found = o.inputs.filter((i) => best[i]);
  if (!found.length) {
    const enough = fewest >= 3 && ms >= 500;
    if (ambiguous) notes.push(ambiguous);
    if (enough && !ambiguous) notes.push(`neither input changed anything by more than ${minEffect} at ${ms}ms`);
    return { status: enough && !ambiguous ? 'inert' : 'need_more', controls: {}, notes };
  }
  const paths2 = new Set(found.map((i) => (best[i] as { path: string }).path));
  if (paths2.size > 1) return { status: 'need_more', controls: {}, notes: [...notes, `inputs seem to affect different things (${[...paths2].join(', ')}); collecting more`] };
  const path = [...paths2][0] as string;
  const { entity, axis } = splitPath(path);
  const controls: Partial<Record<Input, Effect>> = {};
  const biggest = Math.max(...o.inputs.map((j) => Math.abs((med[j] as Record<string, number>)[path] as number)));
  const anyBlocked = o.inputs.some((j) => Math.abs((med[j] as Record<string, number>)[path] as number) < 0.3 * biggest);
  for (const i of o.inputs) {
    const e = eff(i, path);
    const raw = (med[i] as Record<string, number>)[path] as number;
    const sib = isCoordinate(path) ? siblingPath(path) : '';
    const sibMoved = sib && paths.has(sib) ? Math.abs(eff(i, sib)) : 0;
    const blocked = Math.abs(raw) < 0.3 * Math.max(...o.inputs.map((j) => Math.abs((med[j] as Record<string, number>)[path] as number)));
    // An input that barely moved anything alone is probably blocked; the contrast then only shows half of the real effect.
    const magnitude = anyBlocked ? 2 * Math.abs(e) : Math.abs(e);
    controls[i] = {
      path,
      entity,
      axis,
      sign: e >= 0 ? 1 : -1,
      rate: magnitude / ms,
      singleAxis: sibMoved < 0.3 * Math.abs(e),
      basis: blocked
        ? `${i} barely changed ${path} by itself (raw ${raw.toFixed(1)}); direction inferred from the contrast with the other input`
        : `${i} changed ${path} by ${raw >= 0 ? '+' : ''}${raw.toFixed(1)} per ${ms}ms press, ${(per[i] as Sample[]).length} presses, contrast with the other input ${e >= 0 ? '+' : ''}${e.toFixed(1)}`,
    };
    if (blocked) notes.push(`${i} did almost nothing alone: maybe it pushes against a limit; I will re-check it once ${path} is away from the edge`);
  }
  return { status: 'confirmed', controls, notes };
}

export interface MoveChoice {
  input: Input | null;
  ms: number;
  /** signed distance I intend to cover along my axis */
  move: number;
}

/**
 * Plan one corrective press along my axis. `err` = target - mine, `v` = target velocity along the axis
 * (units/s), `lead` = seconds until the press has played out (so we aim where the target WILL be).
 */
export function planMove(err: number, v: number, lead: number, eff: Partial<Record<Input, Effect>>, minMs = 50, maxMs = 500): MoveChoice {
  const want = err + v * lead;
  const s = Math.sign(want) || 1;
  const input = (['A', 'B'] as Input[]).find((i) => eff[i] && eff[i]?.sign === s) ?? null;
  if (!input) return { input: null, ms: 0, move: want };
  const rate = (eff[input] as Effect).rate;
  const denom = Math.max(0.3 * rate, rate - (s * v) / 1000);
  const ms = Math.round(Math.min(maxMs, Math.max(minMs, Math.abs(want) / denom)));
  return { input, ms, move: want };
}
