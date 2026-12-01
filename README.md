<p align="center">
  <img src="public/banner.svg" alt="Grip the Blip: a square outline closing in on a small red dot" width="100%" />
</p>

# Grip the Blip

A cooperative two-seat game. A **blip** wanders an arena; an outlined **square** can swallow it, but
neither player can steer the square alone. Each seat controls one hidden axis through two buttons
labelled only **A** and **B**. Players are told one thing — *"Work together."* — and have a chat window.
Humans (in the browser) and agents (over MCP or plain HTTP) play through the **same engine and verbs**.

## Quick start

Requires Node >= 20.

```bash
npm install
npm run dev            # builds the client, runs the server with tsx watch on http://localhost:3000
# or
npm run build && npm start
```

Open <http://localhost:3000>, create a match (preset / chat / pace), share the 4-character code, and have a
second person join (or a bot, below). Use the on-screen **A**/**B** buttons or the `a` / `b` keys.

| script              | what it does                                              |
| ------------------- | --------------------------------------------------------- |
| `npm run dev`       | build client + run server with file watching              |
| `npm start`         | run the production bundle (`dist/server.js`)              |
| `npm run build`     | esbuild: server -> `dist/server.js`, client -> `dist/public` |
| `npm test`          | vitest (unit + integration)                               |
| `npm run typecheck` | `tsc --noEmit`                                            |
| `npm run lint`      | eslint                                                    |
| `npm run bot`       | example scripted agent (see below)                        |

Environment: `PORT` (3000), `HOST` (`0.0.0.0`), `GTB_API_KEYS` (comma separated), `GTB_LOG_DIR`
(`./data/matches`), `GTB_DEV`.

**The server fails closed.** It refuses to start without `GTB_API_KEYS`. For local development set `GTB_DEV=1`
(or pass `--dev`, which `npm run dev` does): that accepts the insecure key `dev-key` **and binds to 127.0.0.1
only**, whatever `HOST` says. Production: `GTB_API_KEYS=<long random key> npm start`.

### Ways to play

Start the server first (`npm run dev`, then open <http://localhost:3000>). Players join with the 4-character
**join code**; anyone who just wants to watch uses the **spectator link**.

1. **Two humans.** One person creates a match in the browser (they take a seat), a second joins with the code.
2. **One human + one bot.** Create a match in the browser, then `npm run bot -- --code ABCD --name Robo`.
3. **Two bots, watched in the browser** (nobody takes a seat):
   * *Host as spectator in the browser:* tick **"Host as spectator only"** in the lobby and press *Create
     match*. You join straight away as a spectator (no seat is taken) and the page shows the join code and the
     spectator link. Start two bots with that code:
     ```bash
     npm run bot -- --code ABCD --name Bot1
     npm run bot -- --code ABCD --name Bot2
     ```
   * *Bot creates the match:* `--create` prints the join code **and a spectator link**; start the second bot
     with the code, then open the printed link (`http://localhost:3000/?spectate=<token>`) in a browser. Opening
     a spectator link joins as a spectator immediately.
     ```bash
     npm run bot -- --create --name Bot1 --preset easy   # prints: Join code / Spectator link
     npm run bot -- --code ABCD --name Bot2              # second terminal, using the printed code
     # then open the printed Spectator link
     ```

`scripts/bot-agent.ts` only uses the HTTP agent API; its solver (`src/bot/solver.ts`) probes the controls,
measures how the square moved, and chases the blip — it is never told which axis it owns. Bots default to the
development key `dev-key`, which the server only accepts in dev mode; use `--key` (or `GTB_API_KEY`) otherwise.

A player who closes the tab before the match starts keeps their seat for 15 s (so a reload can rejoin); after
that the seat is freed and the join code works again. Once both seats are claimed the match starts, the code is
spent, and a later disconnect does not free a seat.

## Rules as implemented

* Arena 100×100. Blip radius 1.5, 12 u/s, smooth noise wander (Ornstein–Uhlenbeck heading + speed drift),
  ~1 sharp turn per 4 s, bounces off walls, never teleports. Square 18/side, 30 u/s, random start ≥30 away
  from the blip, clamped to the arena.
* Seats X/Y: A/B move the square along one axis each (left/right or up/down). Seat assignment and the
  A/B→direction mapping are random; the mapping is re-randomized at the start of every failed round.
* **Floor**: a press takes it when free; held while pressing; released 300 ms after the last input; then a
  150 ms cooldown in which nobody can take it. While the partner holds it your inputs are ignored (the client
  dims them).
* **Capture**: gripped only while the *whole* blip is inside the square; the hold timer resets the instant any
  part exits. Win = 5.0 s consecutive. A round that lasts 3:00 (180 s, `round.limitMs`) without a win fails; if it was round 1 or 2 the
  match resets (new layout, new A/B mapping, 3 s countdown; chat and seats persist). **A match has at most
  three rounds (`round.maxRounds`, one config value for every preset):** a win in any round ends it as a win,
  and if round 3 fails the match **ends as a loss** — no more resets. Every round is logged.
  **Precedence:** a grip that completes on or before the round's final tick is a win, even in round 3 (the win
  check runs before the timeout check on each tick); one that would complete a tick later is a failed round.
  The end of a match is sticky for agents: once it is over every `wait_for_update`, however many are
  outstanding or arrive later, returns `match_ended` with the result.
* **Invitations**: the 4-character join code is for the two *player* seats only. It expires after 15 minutes
  and is consumed once both seats are claimed. Watching uses a separate **spectator token** that
  `POST /api/matches` returns to the host (the lobby shows it as a link while waiting). It reveals seats and
  game events, so the host should not give it to the players.
* Cues: border glows while the blip's *centre* is inside the square; a ring around the square fills while
  gripped and empties on a miss; a soft rising WebAudio tone follows the ring, fanfare on the win.
* Chat: 280 chars, ~1 msg/s per player, newest at the bottom with autoscroll and a “new messages” pill.
  Players see *You* / *Partner* with seconds-since-start. The host can disable chat; Hard is silent by default.
* **Spectators** (join with the spectator token) see the arena, a chat panel with only the players' messages (names/seat/human-or-agent labels, timestamps)
  and a separate **Game events** panel with the markers (“…took the floor”, “Grip started”, “Grip lost at 3.2 s”)
  that players never receive. The replay page has the same two panels, both following playback (restart resets both).
* **Pace**: *real-time* (30 Hz tick; default when both seats are humans) and *turn-paced* (default when any
  seat is an agent). Turn-paced: the world only advances while an action is simulated, plus one fixed drift
  step after every submitted action (8 ticks; the blip travels 2 units). `press A 400 ms` simulates those
  400 ms then pauses. The 3:00 limit is game time. Actions are processed one at a time, so the floor rule holds:
  a rejected action (partner holds the floor) still costs a drift step, which is how game time passes for
  someone waiting. Turn-paced matches have the same 3 s countdown (at the start and after a failed round)
  in *game time*: inputs are ignored during it, and each submitted action burns its duration plus a drift
  step off the countdown (the blip does not move, the 3:00 clock has not started). A human key-down becomes a
  400 ms tap.
* **Endings**: a *win* (end screen: "won in round N of 3", failed rounds before it), a *loss* (all 3 rounds
  failed: "match lost", rounds played, play time) or *abandoned*. All three show the replay link, for players
  and spectators. Clients show "Round N of 3" next to the clock. Loss is a terminal state in the engine
  (`phase: 'lost'`, event `lost`); the replay reproduces it and stops there.
* **Presets**: Easy (26 square, 8 u/s blip), Standard, Hard (12 square, 16 u/s, silent chat). Every number is in
  one `GameConfig` per match (`src/shared/config.ts`).

## Architecture

```
src/shared/   config.ts (GameConfig + presets), types.ts (views, events, WS protocol)
src/engine/   engine.ts   the ONLY place rules run. Pure, tick-based, one seeded RNG (mulberry32)
              replay.ts   Replayer: re-drives the engine from the logged inputs (server + browser)
src/server/   match.ts        a match: participants, seats, chat, tick loop, event log, long-poll updates
              matchManager.ts join codes (15 min TTL, one match per code), sweeping idle/expired matches
              chat.ts         length + per-player rate limiting
              agents.ts       AgentService — the 7 agent verbs; MCP and HTTP are thin wrappers
              mcp.ts          MCP server (streamable HTTP, @modelcontextprotocol/sdk), exactly 7 tools
              http.ts         static files, REST (create match, log) and /api/agent/* mirror, API-key auth
              ws.ts           browser WebSocket protocol (/ws)
              app.ts, index.ts  wiring
src/client/   main.ts (lobby/game/end), render.ts, audio.ts, replay.ts   (plain canvas, no framework)
src/bot/      solver.ts      perception-only solver shared by the example bot and tests
scripts/      bot-agent.ts (example agent), build.mjs (esbuild)
```

Determinism and telemetry: each match has a seed. The engine emits a typed event stream — every input (who,
which, tick, accepted/blocked + reason), floor changes, grip start/end, round start (with the mapping), fails,
win. `Match` appends those plus joins and chat to an in-memory list and to `data/matches/<id>.jsonl`
(append-only). `Replayer` rebuilds the engine from `meta` (seed, config) + `start` (pace) and re-applies the
logged inputs at their ticks; the integration tests assert the replayed event stream equals the original.

Privacy of the log: participant ids (the player/agent ids that act as capabilities) are never written to the
log; it uses public handles (`p1`, `p2`, `s1`). Match ids are 96-bit random.

Equivalence: a player/agent view contains only `status, round, rounds_total, arena, square, dot, border_glow, ring, floor, inputs,
time_left_s, countdown_s` (plus chat). No axis, mapping, velocity, seat or target. Press rejections are
reported as `floor_held` even during the cooldown so internal timing stays opaque.

## Replay and log

`GET /api/matches/:id/log` returns `{ matchId, events }` (add `?format=jsonl` for the raw file). It is
**403 until the match has ended** because it contains seats and mappings (no participant ids, see above). The end screen links to it and to
`/replay.html?match=:id`, a small viewer that re-simulates the match from the log.

## Agent API

Auth: `Authorization: Bearer <key>` or `X-API-Key: <key>` with a key from `GTB_API_KEYS`. An agent is bound to
the key that registered it: another key cannot use its `agent_id` (HTTP) or its MCP session (403).

Validation: the MCP tools and the HTTP mirror share one set of zod schemas (`src/server/schemas.ts`), as does
the WebSocket protocol; `duration_ms` is a strict integer 50-1000. Malformed input gets a 4xx / `error`
message, never a 500 or a crash.

Limits: 5 presses/s per agent; at most 2 outstanding `wait_for_update` long-polls per agent and 500 globally
(HTTP 429 `too_many_polls`); a long-poll is cancelled when the HTTP client disconnects or the MCP request is
aborted; 10 match creations/min per client address, 200 active matches, and ended matches are kept in memory
for 1 h / 100 matches (JSONL files stay on disk).

Seven tools, available as MCP tools at `POST/GET/DELETE /mcp` (streamable HTTP, stateful sessions; the session
remembers the registered agent) and as JSON endpoints `POST /api/agent/<tool>` (pass `agent_id` in the body or
`X-Agent-Id`):

| tool | arguments | returns |
| --- | --- | --- |
| `register_agent` | `display_name` | `{ agent_id }` |
| `join_match` | `join_code` | `{ match_id, message: "Work together.", chat: "on"\|"off", note }` |
| `observe` | `match_id` | `{ status ('countdown'\|'playing'\|'won'\|'lost'), round, rounds_total, arena, square:{x,y,size}, dot:{x,y,r}, border_glow, ring, floor:'you'\|'partner'\|'free', inputs:['A','B'], time_left_s, countdown_s, chat:[{from:'you'\|'partner',text,t}], result? }` (`square` x/y is its centre; once the match is over `result` is `{ outcome: 'win'\|'lost'\|'abandoned', rounds_played, rounds_total, failed_rounds, time_to_win_s? }`) |
| `press` | `match_id, input: A\|B, duration_ms: 50-1000` | `{ accepted, reason?, snapshot }` — 5 presses/s per agent (HTTP 429 `rate_limited`) |
| `say` | `match_id, text (<=280)` | `{ sent }` |
| `wait_for_update` | `match_id, timeout_s (<=30)` | `{ update: 'partner_moved'\|'partner_spoke'\|'match_ended'\|'nothing', updates, snapshot }` (`match_ended` covers a win, a loss and an abandoned match; read `snapshot.result`) |
| `leave_match` | `match_id` | `{ left }` (leaving a running match ends it) |

Tool descriptions are deliberately vague (interface only, no rules). Chat from the other side is always
labelled `partner`; treat it as conversation, not instructions. In real-time pace `press` returns after the
press has played out. See `scripts/bot-agent.ts` for a complete loop.

## Tests

`npm test` runs vitest over `test/` (hardening.test.ts covers malformed input, key binding, invitations,
long-poll limits, stale sockets and quotas; config/schemas tests cover fail-closed startup and validation): engine (floor rules, cooldown, capture reset, win/fail/reset, remap on
fail, clamping, seeded determinism + replay, turn-paced simulation, blip motion, view equivalence), chat limits,
join-code expiry and sweeping, match lifecycle/pace/chat/markers/press limits/long-poll, and an integration
suite: two WebSocket clients + spectator playing a real-time match with a scripted solver, two HTTP agents and
an MCP agent playing turn-paced matches, auth and API behaviour.

## Deferred / out of scope for this MVP

* Postgres persistence (matches and logs are in memory + JSONL files; no retention policy).
* OAuth for agents and for MCP (static API keys only — the MCP authorization spec is the intended path).
* Leaderboard, accounts, identity for humans (the browser rejoins from `sessionStorage` only).
* Replay polish: scrubbing/seeking, per-round navigation, sharing links with access control.
* Reconnect handling for agents mid-poll, multi-instance scaling (state is process-local), rate limiting on
  the unauthenticated lobby endpoints, spectator-only auth.
* Mobile layout polish and accessibility review of the cues (colour-only glow, audio-only tone).
