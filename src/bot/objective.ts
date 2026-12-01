/**
 * Objective discovery. The bot is NOT told what the glow means. It logs (configuration, cue) samples while it explores,
 * and only when some relationship between the thing it steers and another positioned thing separates the glow-on from the
 * glow-off samples (to within a small slack, not perfectly) does it adopt it as a hypothesis ("glow is on when X is near/far from Y within r"). Nothing here knows which entity
 * is which, whether near or far is good, or what size anything is.
 */
import { entitiesOf, type Flat } from './perception';

export interface CueSample {
  flat: Flat;
  glow: number | undefined;
  ring: number | undefined;
}

export type Feature = 'chebyshev' | 'euclid';

export interface Relation {
  /** the entity I steer and the one the cue is tied to */
  mover: string;
  other: string;
  feature: Feature;
  polarity: 'near' | 'far';
  /** measured bracket of the switching distance: near => on up to `onBound`, off from `offBound`; far => on from `onBound`, off up to `offBound` */
  onBound: number;
  offBound: number;
  nOn: number;
  nOff: number;
  /** separation quality: size of the empty gap between on and off distances relative to the spread of distances seen */
  quality: number;
}

export function distance(flat: Flat, a: string, b: string, feature: Feature): number | null {
  const ax = flat[`${a}.x`];
  const ay = flat[`${a}.y`];
  const bx = flat[`${b}.x`];
  const by = flat[`${b}.y`];
  if (ax === undefined || ay === undefined || bx === undefined || by === undefined) return null;
  const dx = Math.abs(bx - ax);
  const dy = Math.abs(by - ay);
  return feature === 'chebyshev' ? Math.max(dx, dy) : Math.hypot(dx, dy);
}

/**
 * The relation that best predicts the glow, or null when no pair/feature/polarity separates the on and off samples
 * (up to `slack` units of overlap between the two groups; not an exact fit) or there are too few of either kind.
 */
export function learnRelation(samples: CueSample[], mover: string, minOn = 4, minOff = 8, slack = 0.25): Relation | null {
  const withGlow = samples.filter((s) => s.glow !== undefined);
  const nOn = withGlow.filter((s) => s.glow === 1).length;
  const nOff = withGlow.length - nOn;
  if (nOn < minOn || nOff < minOff) return null;
  const last = withGlow[withGlow.length - 1];
  if (!last) return null;
  const others = entitiesOf(last.flat).map((e) => e.name).filter((n) => n !== mover);
  let best: Relation | null = null;
  for (const other of others) {
    // Prefer the simpler per-axis (chebyshev) description; only fall back to straight-line distance when it cannot separate the samples.
    const perOther: Relation[] = [];
    for (const feature of ['chebyshev', 'euclid'] as Feature[]) {
      if (perOther.length) break;
      const on: number[] = [];
      const off: number[] = [];
      for (const s of withGlow) {
        const d = distance(s.flat, mover, other, feature);
        if (d !== null) (s.glow === 1 ? on : off).push(d);
      }
      if (on.length < minOn || off.length < minOff) continue;
      const spread = Math.max(...on, ...off) - Math.min(...on, ...off) || 1;
      const onMax = Math.max(...on);
      const onMin = Math.min(...on);
      const offMin = Math.min(...off);
      const offMax = Math.max(...off);
      if (onMax < offMin + slack) perOther.push({ mover, other, feature, polarity: 'near', onBound: onMax, offBound: offMin, nOn: on.length, nOff: off.length, quality: (offMin - onMax) / spread });
      if (onMin > offMax - slack) perOther.push({ mover, other, feature, polarity: 'far', onBound: onMin, offBound: offMax, nOn: on.length, nOff: off.length, quality: (onMin - offMax) / spread });
    }
    for (const c of perOther) if (!best || c.quality > best.quality) best = c;
  }
  // Separation (up to `slack`) of enough on- and off-samples is the criterion; a narrow gap just means the samples sit
  // close to the boundary on both sides, which is the BEST evidence, so the gap size only ranks candidates.
  return best;
}

/** does the glow reading of this sample agree with the relation? (distances inside the bracket's blind zone count as unknown) */
export function predicts(rel: Relation, flat: Flat, glow: number): boolean | null {
  const d = distance(flat, rel.mover, rel.other, rel.feature);
  if (d === null) return null;
  const on = rel.polarity === 'near' ? d <= rel.onBound : d >= rel.onBound;
  const off = rel.polarity === 'near' ? d >= rel.offBound : d <= rel.offBound;
  if (on) return glow === 1;
  if (off) return glow === 0;
  return null;
}
