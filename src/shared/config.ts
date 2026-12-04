/** All gameplay numbers live here: one GameConfig object per match. */
export interface GameConfig {
  preset: string;
  tickHz: number;
  arena: { width: number; height: number };
  blip: {
    radius: number;
    /** wall bounces reflect the heading, then add a random angle within +/- this many degrees */
    bounceJitterDeg: number;
    /** each wall bounce redraws the speed as base * (1 +/- this fraction); never compounds, so it cannot collapse or explode */
    bounceSpeedJitter: number;
    /** units / second in real-time mode */
    speed: number;
  };
  square: { size: number; speed: number; minStartDistance: number };
  floor: { releaseMs: number; cooldownMs: number };
  capture: { holdToWinMs: number };
  /** limitMs: game clock per round; countdownMs: start/reset countdown; maxRounds: the match is lost when this many rounds have failed */
  round: { limitMs: number; countdownMs: number; maxRounds: number };
  turn: {
    /** ticks of world drift after every submitted action */
    driftTicks: number;
    /** blip travels this many units during one drift step */
    driftBlipUnits: number;
    minPressMs: number;
    maxPressMs: number;
    /** minimum length of an agent's browser key press (ms); longer holds are honoured as-is */
    tapMs: number;
  };
  chat: { enabled: boolean; maxLen: number; minIntervalMs: number; historyLimit: number };
  agent: { pressesPerSec: number; maxWaitSec: number };
  joinCode: { length: number; ttlMs: number };
}

export type PresetName = 'easy' | 'standard' | 'hard';
export const PRESET_NAMES: PresetName[] = ['easy', 'standard', 'hard'];

export const STANDARD: GameConfig = {
  preset: 'standard',
  tickHz: 30,
  arena: { width: 100, height: 100 },
  blip: {
    radius: 1.5,
    bounceJitterDeg: 14,
    bounceSpeedJitter: 0.15,
    speed: 12,
  },
  square: { size: 18, speed: 30, minStartDistance: 30 },
  floor: { releaseMs: 300, cooldownMs: 150 },
  capture: { holdToWinMs: 5000 },
  round: { limitMs: 180_000, countdownMs: 3000, maxRounds: 3 },
  turn: { driftTicks: 8, driftBlipUnits: 2, minPressMs: 50, maxPressMs: 1000, tapMs: 300 },
  chat: { enabled: true, maxLen: 280, minIntervalMs: 1000, historyLimit: 200 },
  agent: { pressesPerSec: 5, maxWaitSec: 30 },
  joinCode: { length: 4, ttlMs: 15 * 60 * 1000 },
};

type DeepPartial<T> = { [K in keyof T]?: T[K] extends object ? DeepPartial<T[K]> : T[K] };
export type ConfigOverrides = DeepPartial<GameConfig>;

export const PRESETS: Record<PresetName, ConfigOverrides> = {
  easy: { preset: 'easy', square: { size: 26 }, blip: { speed: 8 } },
  standard: { preset: 'standard' },
  hard: { preset: 'hard', square: { size: 12 }, blip: { speed: 16 }, chat: { enabled: false } },
};

export function deepMerge<T>(base: T, over: unknown): T {
  if (over === undefined || over === null) return base;
  if (typeof base !== 'object' || base === null) return over as T;
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(over as Record<string, unknown>)) {
    if (v === undefined) continue;
    const b = out[k];
    out[k] = typeof b === 'object' && b !== null ? deepMerge(b, v) : v;
  }
  return out as T;
}

/** Build a per-match config from a preset plus optional overrides (a fresh deep copy). */
export function buildConfig(preset: PresetName = 'standard', overrides: ConfigOverrides = {}): GameConfig {
  return deepMerge(deepMerge(structuredClone(STANDARD), PRESETS[preset]), overrides);
}

export function isPresetName(x: unknown): x is PresetName {
  return typeof x === 'string' && (PRESET_NAMES as string[]).includes(x);
}
