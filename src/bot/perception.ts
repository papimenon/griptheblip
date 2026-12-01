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
  /** direction of the measured absolute effect; 0 = this input showed no effect (inert, or blocked at an edge) */
  sign: 1 | -1 | 0;
  /** |units of `path| per ms of press (0 when inert) */
  rate: number;
  /** true when the sibling axis of the same entity did not move (I only steer one axis) */
  singleAxis: boolean;
  /** how this was concluded, for the transcript */
  basis: string;
  /** true when the sign was NOT measured but assumed (fallback, see inferByContrast) */
  assumed?: boolean;
}

export interface Inference {
  status: 'confirmed' | 'need_more' | 'inert';
  controls: Partial<Record<Input, Effect>>;
  notes: string[];
  assumedOpposition?: boolean;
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
  /** coordinate paths a partner is believed to move (it cannot be what my buttons move: set aside) */
  partnerPaths?: Set<string>;
  /** smallest change (in snapshot units) that counts as an effect */
  minEffect?: number;
  /**
   * Intervals in which the world advanced but none of my presses took effect (rejected presses): the only way to see
   * what the world does by itself. Needed to turn "A and B differ" into absolute effects.
   */
  nulls?: Sample[];
  /** last resort when no such interval could be obtained: assume the two buttons oppose each other (labelled `assumed`) */
  allowAssumedOpposition?: boolean;
}

/**
 * Which numeric path does each input move, in which direction, how fast? Each input is judged on its OWN:
 * the displacement of every path during an accepted press, minus what the world does by itself over the same game time
 * (estimated from observe-only intervals), per ms of press. Nothing assumes the two buttons oppose each other: they may
 * move the same way at different speeds, one may do nothing, or each may move a different thing.
 */
export function inferControls(samples: Sample[], o: InferOptions): Inference {
  const notes: string[] = [];
  const minEffect = o.minEffect ?? 1.5;
  const accepted = samples.filter((s) => s.accepted);
  const per: Record<string, Sample[]> = {};
  for (const i of o.inputs) per[i] = accepted.filter((s) => s.input === i);
  const fewest = Math.min(...o.inputs.map((i) => (per[i] as Sample[]).length));
  if (fewest < 2) return { status: 'need_more', controls: {}, notes: [`need 2 accepted presses of each input (have ${o.inputs.map((i) => `${i}:${(per[i] as Sample[]).length}`).join(' ')})`] };
  const nulls = (o.nulls ?? []).filter((n) => n.gameDt > 0.1);
  if (nulls.length < 2) {
    if (o.allowAssumedOpposition) return inferByContrast(samples, o);
    return { status: 'need_more', controls: {}, notes: [`to tell what my buttons do from what the world does by itself I need intervals where my press had no effect (have ${nulls.length} of 2)`] };
  }

  const paths = new Set<string>();
  for (const s of accepted) for (const k of Object.keys(s.delta)) paths.add(k);
  const drift: Record<string, number> = {};
  for (const p of paths) drift[p] = median(nulls.map((n) => (n.delta[p] ?? 0) / n.gameDt));
  const rates = (i: Input, p: string): number[] => (per[i] as Sample[]).map((s) => ((s.delta[p] ?? 0) - (drift[p] as number) * s.gameDt) / s.ms);

  interface Pick { path: string; m: number; sib: number }
  const picks: Partial<Record<Input, Pick>> = {};
  const unclear: string[] = [];
  for (const i of o.inputs) {
    const n = (per[i] as Sample[]).length;
    const medMs = median((per[i] as Sample[]).map((s) => s.ms));
    let ranked = [...paths].map((p) => ({ p, rs: rates(i, p) })).map((r) => ({ ...r, m: median(r.rs), noise: mad(r.rs) }));
    if (o.partnerPaths?.size) ranked = ranked.filter((r) => !o.partnerPaths?.has(r.p));
    ranked.sort((a, b) => Math.abs(b.m) - Math.abs(a.m));
    const top = ranked[0];
    if (!top || Math.abs(top.m) * medMs < minEffect) continue; // nothing measurable (yet)
    const agree = top.rs.filter((r) => Math.sign(r) === Math.sign(top.m) && Math.abs(r) * medMs > 0.4 * minEffect).length;
    if (Math.abs(top.m) < 2 * top.noise || agree / n < 0.66) {
      unclear.push(`${i}: the change of ${top.p} is not consistent across presses`);
      continue;
    }
    const second = ranked[1];
    if (second && Math.abs(top.m) < 1.8 * Math.abs(second.m)) {
      unclear.push(`${i}: ${top.p} (${(top.m * medMs).toFixed(1)}) vs ${second.p} (${(second.m * medMs).toFixed(1)}) cannot be told apart yet`);
      continue;
    }
    const sibP = isCoordinate(top.p) ? siblingPath(top.p) : '';
    const sibR = sibP && paths.has(sibP) ? median(rates(i, sibP)) : 0;
    picks[i] = { path: top.p, m: top.m, sib: sibR };
  }
  notes.push(...unclear);
  const found = o.inputs.filter((i) => picks[i]);
  if (!found.length) {
    const sure = unclear.length === 0 && fewest >= 3;
    const long = Math.min(...o.inputs.flatMap((i) => (per[i] as Sample[]).map((s) => s.ms))) >= 500;
    if (sure && long) {
      notes.push(`neither input changed anything by more than ${minEffect} after subtracting the world's own drift`);
      return { status: 'inert', controls: {}, notes };
    }
    return { status: 'need_more', controls: {}, notes };
  }
  // an input with no measurable effect is only called inert after three presses without ambiguity
  const silent = o.inputs.filter((i) => !picks[i]);
  if (silent.some((i) => (per[i] as Sample[]).length < 3) || unclear.length) return { status: 'need_more', controls: {}, notes };

  const primaryPath = (picks[found.sort((a, b) => Math.abs((picks[b] as Pick).m) - Math.abs((picks[a] as Pick).m))[0] as Input] as Pick).path;
  const controls: Partial<Record<Input, Effect>> = {};
  for (const i of o.inputs) {
    const pk = picks[i];
    const { entity, axis } = splitPath(pk?.path ?? primaryPath);
    const medMs = median((per[i] as Sample[]).map((s) => s.ms));
    if (!pk) {
      controls[i] = {
        path: primaryPath, entity, axis, sign: 0, rate: 0, singleAxis: true,
        basis: `${i} changed nothing measurable in ${(per[i] as Sample[]).length} presses (after subtracting the world's own drift); inert, or blocked at an edge - I will re-test it when I need that direction`,
      };
      notes.push(`${i} has no measurable effect; it may only be blocked at an edge right now`);
      continue;
    }
    controls[i] = {
      path: pk.path, entity, axis,
      sign: pk.m >= 0 ? 1 : -1,
      rate: Math.abs(pk.m),
      singleAxis: Math.abs(pk.sib) < 0.3 * Math.abs(pk.m),
      basis: `${i} moved ${pk.path} by ${pk.m >= 0 ? '+' : ''}${(pk.m * medMs).toFixed(1)} per ${Math.round(medMs)}ms press (median of ${(per[i] as Sample[]).length}, after subtracting the world's own drift measured over ${nulls.length} intervals without my press)`,
    };
  }
  return { status: 'confirmed', controls, notes };
}

/**
 * FALLBACK (explicitly labelled): without any interval in which my press had no effect, absolute effects cannot be
 * separated from the world's drift, so assume the two buttons oppose each other and use their contrast.
 */
function inferByContrast(samples: Sample[], o: InferOptions): Inference {
  const accepted = samples.filter((s) => s.accepted);
  const ms = (accepted[accepted.length - 1] as Sample).ms;
  const group = accepted.filter((s) => s.ms === ms);
  const per: Record<string, Sample[]> = {};
  for (const i of o.inputs) per[i] = group.filter((s) => s.input === i);
  if (Math.min(...o.inputs.map((i) => (per[i] as Sample[]).length)) < 2) return { status: 'need_more', controls: {}, notes: ['need 2 equal-length presses of each input for the contrast fallback'] };
  const paths = new Set<string>();
  for (const s of group) for (const k of Object.keys(s.delta)) paths.add(k);
  const med = (i: Input, p: string) => median((per[i] as Sample[]).map((s) => s.delta[p] ?? 0));
  const ref = (p: string) => o.inputs.reduce((a, i) => a + med(i, p), 0) / o.inputs.length;
  const eff = (i: Input, p: string) => med(i, p) - ref(p);
  const best = (i: Input) => [...paths].map((p) => ({ p, e: eff(i, p) })).sort((a, b) => Math.abs(b.e) - Math.abs(a.e));
  const ra = best(o.inputs[0] as Input);
  const top = ra[0];
  const second = ra[1];
  const minEffect = o.minEffect ?? 1.5;
  if (!top || Math.abs(top.e) < minEffect || (second && Math.abs(top.e) < 1.8 * Math.abs(second.e))) return { status: 'need_more', controls: {}, notes: ['contrast fallback: no clear winner yet'] };
  const { entity, axis } = splitPath(top.p);
  const controls: Partial<Record<Input, Effect>> = {};
  for (const i of o.inputs) {
    const e = eff(i, top.p);
    controls[i] = {
      path: top.p, entity, axis, sign: e >= 0 ? 1 : -1, rate: Math.abs(e) / ms, singleAxis: true, assumed: true,
      basis: `ASSUMED (no observe-only interval was available): ${i} ${e >= 0 ? 'raises' : 'lowers'} ${top.p} by ${Math.abs(e).toFixed(1)} per ${ms}ms press, taking the two buttons to oppose each other`,
    };
  }
  return { status: 'confirmed', controls, notes: ['using the labelled fallback that assumes the two buttons oppose each other'], assumedOpposition: true };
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
