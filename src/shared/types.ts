export type Seat = 'X' | 'Y';
export type InputName = 'A' | 'B';
export type Phase = 'countdown' | 'playing' | 'won';
export type Pace = 'realtime' | 'turn';
export type PaceChoice = Pace | 'auto';
export type FloorView = 'you' | 'partner' | 'free';

/** What a participant can perceive. Deliberately has no axis, goal, target or velocity. */
export interface PlayerView {
  status: Phase;
  arena: { width: number; height: number };
  square: { x: number; y: number; size: number };
  dot: { x: number; y: number; r: number };
  border_glow: boolean;
  ring: number;
  floor: FloorView;
  inputs: InputName[];
  time_left_s: number;
  countdown_s: number;
}

export interface SpectatorView extends Omit<PlayerView, 'floor' | 'inputs'> {
  floor: Seat | 'free';
  round: number;
  failedRounds: number;
}

export type ParticipantKind = 'human' | 'agent';

export interface ChatEntryPlayer {
  from: 'you' | 'partner';
  text: string;
  /** seconds since match start */
  t: number;
}
export interface ChatEntrySpectator {
  from: string;
  seat: Seat | null;
  kind: ParticipantKind;
  text: string;
  t: number;
}

export interface MatchResult {
  result: 'win' | 'abandoned';
  timeToWinMs: number;
  roundTimeMs: number;
  failedRounds: number;
  replay: string;
  log: string;
}

/** Engine event stream (also the JSONL telemetry schema). */
export type EngineEvent =
  | { k: 'round_start'; tick: number; round: number; countdownMs: number; mapping: Mapping; square: { x: number; y: number }; blip: { x: number; y: number } }
  | { k: 'play_start'; tick: number; round: number }
  | { k: 'down'; tick: number; round: number; seat: Seat; input: InputName; accepted: boolean; reason?: string }
  | { k: 'up'; tick: number; round: number; seat: Seat; input: InputName }
  | { k: 'press'; tick: number; round: number; seat: Seat; input: InputName; durationMs: number; accepted: boolean; reason?: string }
  | { k: 'action'; tick: number; round: number; seat: Seat; input: InputName; durationMs: number; accepted: boolean; reason?: string }
  | { k: 'floor_taken'; tick: number; round: number; seat: Seat }
  | { k: 'floor_released'; tick: number; round: number; seat: Seat }
  | { k: 'grip_start'; tick: number; round: number }
  | { k: 'grip_end'; tick: number; round: number; heldMs: number }
  | { k: 'round_fail'; tick: number; round: number; failedRounds: number }
  | { k: 'win'; tick: number; round: number; timeToWinMs: number; roundTimeMs: number; failedRounds: number };

/** direction (+1/-1) each input moves the square, per seat. */
export type Mapping = Record<Seat, Record<InputName, 1 | -1>>;

export const INPUT_EVENT_KINDS = ['down', 'up', 'press', 'action'] as const;

// ---- WebSocket protocol -------------------------------------------------
export type ClientMsg =
  | { t: 'join'; code: string; name?: string }
  | { t: 'spectate'; token: string; name?: string }
  | { t: 'rejoin'; matchId: string; playerId: string }
  | { t: 'input'; input: InputName; state: 'down' | 'up' }
  | { t: 'press'; input: InputName; duration_ms: number }
  | { t: 'chat'; text: string }
  | { t: 'leave' };

export type ServerMsg =
  | { t: 'joined'; matchId: string; playerId: string; role: 'player' | 'spectator'; message: string; chat: boolean }
  | { t: 'lobby'; players: number }
  | { t: 'state'; view: PlayerView }
  | { t: 'sstate'; view: SpectatorView }
  | { t: 'chat'; entry: ChatEntryPlayer }
  | { t: 'schat'; entry: ChatEntrySpectator }
  | { t: 'marker'; text: string; at: number }
  | { t: 'chatlog'; entries: ChatEntryPlayer[] }
  | { t: 'schatlog'; entries: ChatEntrySpectator[]; markers: { text: string; at: number }[] }
  | { t: 'ended'; result: MatchResult }
  | { t: 'error'; error: string; message?: string };
