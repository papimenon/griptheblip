export type Seat = 'X' | 'Y';
export type InputName = 'A' | 'B';
export type Phase = 'countdown' | 'playing' | 'won' | 'lost';
export type Pace = 'realtime' | 'turn';
export type FloorView = 'you' | 'partner' | 'free';

/** What a participant can perceive. Deliberately has no axis, goal, target or velocity. */
export interface PlayerView {
  status: Phase;
  arena: { width: number; height: number };
  square: { x: number; y: number; size: number };
  /** `bounces`: monotonic wall-bounce counter (optional so older servers/clients stay compatible) */
  dot: { x: number; y: number; r: number; bounces?: number };
  border_glow: boolean;
  ring: number;
  floor: FloorView;
  inputs: InputName[];
  time_left_s: number;
  /** current round (1-based) and the most rounds a match can have */
  round: number;
  rounds_total: number;
  countdown_s: number;
}

/** What anyone holding only the player join code may watch: the arena, with no floor holder, no failed-round count, no chat. */
export type PublicView = Omit<PlayerView, 'floor' | 'inputs'>;

export interface SpectatorView extends Omit<PlayerView, 'floor' | 'inputs'> {
  floor: Seat | 'free';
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
  /** win: gripped in some round; lost: every round failed; abandoned: ended early */
  result: 'win' | 'lost' | 'abandoned';
  /** round reached (the winning round for a win, the last one for a loss) */
  round: number;
  roundsTotal: number;
  /** total game time played across rounds (excludes countdowns) */
  playedMs: number;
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
  | { k: 'lost'; tick: number; round: number; failedRounds: number; roundsPlayed: number; playedMs: number }
  | { k: 'win'; tick: number; round: number; timeToWinMs: number; roundTimeMs: number; failedRounds: number };

/** direction (+1/-1) each input moves the square, per seat. */
export type Mapping = Record<Seat, Record<InputName, 1 | -1>>;

export const INPUT_EVENT_KINDS = ['down', 'up', 'press', 'action'] as const;

// ---- WebSocket protocol -------------------------------------------------
export type ClientMsg =
  | { t: 'join'; code: string; name?: string; kind?: ParticipantKind }
  | { t: 'spectate'; token?: string; code?: string; name?: string; kind?: ParticipantKind }
  | { t: 'rejoin'; matchId: string; playerId: string }
  | { t: 'input'; input: InputName; state: 'down' | 'up' }
  | { t: 'press'; input: InputName; duration_ms: number }
  | { t: 'chat'; text: string; /** client-chosen, echoed back in chat_ack / the error reply so replies can be matched to messages */ id?: string }
  | { t: 'leave' };

export type ServerMsg =
  | { t: 'joined'; matchId: string; playerId: string; role: 'player' | 'spectator'; message: string; chat: boolean; /** a spectator who came in by player join code: arena view only */ restricted?: boolean }
  | { t: 'lobby'; players: number }
  | { t: 'state'; view: PlayerView }
  | { t: 'sstate'; view: SpectatorView }
  | { t: 'pstate'; view: PublicView }
  | { t: 'chat'; entry: ChatEntryPlayer }
  | { t: 'schat'; entry: ChatEntrySpectator }
  | { t: 'marker'; text: string; at: number }
  | { t: 'chatlog'; entries: ChatEntryPlayer[] }
  | { t: 'schatlog'; entries: ChatEntrySpectator[]; markers: { text: string; at: number }[] }
  | { t: 'ended'; result: MatchResult }
  | { t: 'chat_ack'; id: string }
  | { t: 'error'; error: string; message?: string; /** set when the error answers a chat that carried an id */ id?: string };
