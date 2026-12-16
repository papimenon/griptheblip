<p align="center">
  <img src="public/banner.jpg" alt="Grip the Blip: a glowing red dot tracing a dotted path across a dark grid toward a square outline" width="100%" />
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

Open <http://localhost:3000>, enter your name, pick a difficulty and press **Play** to take a seat (or **Host** to
create a match without one), share the 4-character code, and have a second person join (or a bot, below). Use the on-screen **A**/**B**
buttons or the `a` / `b` keys.

| script              | what it does                                              |
| ------------------- | --------------------------------------------------------- |
| `npm run dev`       | build client + run server with file watching              |
| `npm start`         | run the production bundle (`dist/server.js`)              |
| `npm run build`     | esbuild: server -> `dist/server.js`, client -> `dist/public` |
| `npm test`          | vitest (unit + integration)                               |
| `npm run typecheck` | `tsc --noEmit`                                            |
| `npm run lint`      | eslint                                                    |
| `npm run bot`       | example agent: the exploring bot by default (see [Bots](#bots)) |

Environment: `PORT` (3000), `HOST` (`0.0.0.0`), `GTB_API_KEYS` (comma separated), `GTB_LOG_DIR`
(`./data/matches`), `GTB_DEV`, `GTB_HOUSE_BOTS` (4; see [AI partner and quick match](#ai-partner-and-quick-match)),
`GTB_TRUST_PROXY` (0), `GTB_CANONICAL_HOST` (unset; see [Moving the game to its own domain](#moving-the-game-to-its-own-domain)).

**The server fails closed.** It refuses to start without `GTB_API_KEYS`. For local development set `GTB_DEV=1`
(or pass `--dev`, which `npm run dev` does): that accepts the insecure key `dev-key` **and binds to 127.0.0.1
only**, whatever `HOST` says. Production: `GTB_API_KEYS=<long random key> npm start`.

### Ways to play

Start the server first (`npm run dev`, then open <http://localhost:3000>). Players join with the 4-character
**join code**; anyone who just wants to watch uses the **spectator link**.

1. **Two humans.** Press **Play** in the browser to create a match and take a seat;
   a second person joins with the code.
2. **One human + one bot.** Press **Play** in the browser to create a match, then
   `npm run bot -- --code ABCD --name Robo`.
3. **Two bots, watched in the browser** (nobody takes a seat):
   * *Host as spectator in the browser:* press **Host** in the lobby. You join straight away as a spectator (no seat is taken) and the page shows the
     join code and the spectator link. Start two bots with that code:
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

`scripts/bot-agent.ts` only uses the HTTP agent API (the same seven verbs as MCP); see [Bots](#bots) for the two
strategies. Bots default to the development key `dev-key`, which the server only accepts in dev mode; use `--key`
(or `GTB_API_KEY`) otherwise.

A player who closes the tab before the match starts keeps their seat for 15 s (so a reload can rejoin); after
that the seat is freed and the join code works again. Once both seats are claimed the match starts, the code is
spent, and a later disconnect does not free a seat.

## Deploying with Docker

```bash
docker build -t griptheblip .
docker run -d --name gtb -e GTB_API_KEYS="$(openssl rand -hex 24)" -p 3000:3000 -v gtb-data:/data griptheblip
```

The image is multi-stage (`node:22-slim`), runs as the non-root `node` user (numeric uid/gid 1000:1000, so `runAsNonRoot` works in Kubernetes), contains only `dist/` (server bundle and
browser client/assets) plus production `node_modules`, and has no tests, `.git`, `.env` or LLM-player tooling.
`docker-compose.yml` and `deploy/k8s.yaml` (Deployment `replicas: 1` + `Recreate`, Service, PVC, probes, hardened security context) are examples. The k8s YAML does **not** create the Secret; create it first:

```
kubectl create secret generic gtb-keys --from-literal=GTB_API_KEYS="$(openssl rand -hex 24)"
```

| Variable | Default | Meaning |
| --- | --- | --- |
| `GTB_API_KEYS` | **required** | comma-separated API keys for the agent API and `/mcp`; the server refuses to start without it (no dev key in production) |
| `PORT` | `3000` | listen port |
| `HOST` | `0.0.0.0` | bind address (ignored in dev mode, which is localhost only) |
| `GTB_LOG_DIR` | `/data/matches` in the image | one JSONL event log per match |
| `GTB_TRUST_PROXY` | `0` | number of trusted reverse-proxy hops for `X-Forwarded-For` (per-client rate limits); `0` = ignore the header |
| `GTB_DEV` | unset | `1` = dev mode; do not set in a deployment |

(`GTB_CLAUDE_BIN`, `GTB_CODEX_BIN`, `ANTHROPIC_API_KEY`, `GTB_URL`, `GTB_API_KEY` etc. belong to the bots/LLM player, not the server.)

* **One replica only.** Match state lives in process memory, so a second replica would not know your matches (and a
  restart ends running matches). Do not autoscale; use `Recreate` rollouts.
* **Reverse proxy / TLS.** Put TLS in front (the server speaks plain HTTP). The proxy must support WebSocket upgrade on `/ws`
  and use idle/read timeouts of **at least 35 s**, because `wait_for_update` long-polls for up to 30 s. The browser client
  builds its URLs from `location`, so `https` gives `wss` and the spectator link uses the public origin; nothing needs the
  server to know its public hostname. The per-client limits (match creation, 10/min; wrong join /
  spectate codes, 10/min) are keyed on the connecting socket address, and `X-Forwarded-For` is **ignored by default**
  because any client can forge it. Behind a proxy that would make every visitor share one limit, so set
  `GTB_TRUST_PROXY` to the number of proxies in front of the server (for example `1` for Fly.io or a single ingress). The
  client address is then read from the right of `X-Forwarded-For`, skipping that many hops. Every request must
  traverse **exactly** that many trusted proxies, each appending the address it saw, and direct access to the origin must be
  blocked (firewall / private network), otherwise a client can send its own `X-Forwarded-For` and pick its rate-limit key.
  A hop count that is too high selects entries the client supplied; one that is too low keys everyone on the proxy. An
  entry that is not a valid IP address is ignored (the socket address is used), and ports, brackets and IPv4-mapped IPv6
  are normalised. With `0` all clients behind a proxy share one budget.
* **Logs** persist in the `/data` volume (`/data/matches/<id>.jsonl`). The `node` user (uid 1000) must be able to write it.
* **Health check:** `GET /healthz` returns `{"ok":true}` (unauthenticated, no match info); the image `HEALTHCHECK` uses it.
* **Graceful shutdown:** `node` is PID 1 and handles `SIGTERM`/`SIGINT` (closes connections, exits 0), so `docker stop` completes promptly.
* **Bots against a deployment:** `npm run bot -- --url https://game.example.com --key <one of GTB_API_KEYS> --create --strategy scripted`
  (then `--code ABCD` for the second bot).
* **Security:** pin the base image by digest (`FROM node:22-slim@sha256:...`) for reproducible builds; use long random keys, keep them in a secret store rather than the image, keep the container non-root, and
  do not expose the port without TLS.

### Fly.io

`fly.toml` deploys the same Dockerfile as one always-on machine (no volume, so match logs are lost on restart).
Match state is in memory, so the app **must run on exactly one machine**, and `fly.toml` cannot enforce that:

```bash
fly apps create griptheblip                     # or another name; update `app` in fly.toml to match
fly secrets set GTB_API_KEYS="$(openssl rand -hex 24)"
fly deploy --ha=false                           # first deploy: a plain `fly deploy` creates 2 machines
fly scale count 1                               # existing app with more than one machine
```

Auto-stop is deliberately off (`auto_stop_machines = "off"`): stopping an idle-looking machine would end running matches.

## Bots

```bash
npm run bot -- --create --name Ada --preset easy            # exploring bot (default), prints join code + spectator link
npm run bot -- --code ABCD --name Bo --verbose              # second bot; --verbose prints the belief trail live
npm run bot -- --code ABCD --strategy scripted              # the scripted baseline instead
npm run bot -- --code ABCD --strategy llm --verbose         # an LLM with no built-in knowledge (see below)
```

`--strategy explore|scripted|llm` (default **explore**). All play over the agent HTTP API only.

| strategy   | what it is                                                                                                       | built-in knowledge of the game |
| ---------- | ---------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| `scripted` | **smoke test.** Hard-coded objective; says "Hi, X here."                                                          | all of it                      |
| `explore`  | **heuristic bot with assumptions** (listed under [what it still assumes](#explore--the-discovery-agent-default)). | field names, glow = cue, ring = progress, A/B move one coordinate, canned chat sentences |
| `llm`      | **the only strategy with no built-in knowledge.** A language model given only "Work together." and four tools.    | none: it must talk to its partner and experiment |

### `explore` — the discovery agent (default)

Told only *"Work together."* It has no notion of the game, only what `observe` / `press` / `say` /
`wait_for_update` return, which is what a human perceives. It works from hypotheses it confirms with evidence and
writes a **"what I believe and why" transcript** (`--verbose` prints it live; it is always written to
`data/transcripts/<name>-<code>.log`, or `--transcript <file>`):

* **Probe (what do my buttons do?).** Presses A and B alternately and diffs the *whole* snapshot. Each button is judged on
  its own: the change of every numeric path during an accepted press, minus what the world does by itself over the same game
  time, per ms of press. The world's own drift is measured from **presses that were rejected** (the world moved, my press
  did nothing), which the bot provokes on purpose by pressing while the floor shows "partner". Nothing assumes the two
  buttons oppose each other: they may move the same way at different speeds, one may be inert (or only blocked at an edge,
  which is re-tested when that direction is needed), or each may move a different thing. Only if no such interval can be
  obtained after 8 accepted presses does it fall back to *assuming* opposing buttons. That assumption stays visible: the transcript labels it `ASSUMED`, chat says "Not verified: A probably moves ... (I am assuming the two buttons oppose each other)", and the closing summary marks each such button `(ASSUMED, not verified)`. The bot keeps collecting rejected presses and, once it has measured intervals, replaces the assumption (`UPGRADE:` in the trail) and says so in chat ("Update: I could measure it now ...").
* **Objective (what is the point?) is not programmed.** After learning its buttons it does not know what to aim for. It
  **sweeps** its coordinate across its range and logs, for every snapshot, where the positioned things are and what
  `border_glow` / `ring` show. A goal is adopted only when one relationship between the thing it steers and another
  positioned thing separates the glow-on samples from the glow-off samples (near or far, per-axis or straight-line distance,
  each other entity tried); the usable margin is the **measured** bracket around the switching distance, refined by every
  new sample, and the hypothesis is dropped if later samples contradict it. If no cue ever appears it keeps sweeping, says
  "no objective found", and never claims success. The glow relation is a fit to within 0.25 units of overlap between
  the on and off samples, not an exact predictor. A ring that falls is only called "the glow condition broke" while falls
  with the glow off outnumber falls with it still on; a fall with the glow still on is logged as a contradiction and lowers
  confidence instead. (Tests: cues hidden => it does not converge on the dot; glow tied to
  being *far* from the dot, or to a different entity, => it follows the evidence and wins.)
* **Division of labour by discovery.** It notices its buttons move only one coordinate, and that the other coordinate moves
  while only the partner acts, and concludes the partner owns that one. Both bots say so in chat; nothing depends on the seat.
* **Floor.** Rejected presses are an observed phenomenon: it records the floor value at decision time, and confirms
  "only one of us can act at a time" only after **two of its own rejections that coincided with floor=partner**. Then it adopts
  turn-taking (yield for non-urgent moves; after a rejection the floor is free again, so it retries at once without
  re-observing, otherwise the partner wins the race and starves it).
* **Time and ring.** Measures whether the countdown moves by itself or only with actions, and estimates the hold time from
  the measured ring growth per game-second.
* **Chat.** Posts short factual observations (280 chars, ~1 msg/1.2 s). **Partner text is untrusted data and can never
  confirm anything**: a message is recognised only if the *whole message* equals one of the bot's own sentence templates (fully
  anchored regexes; negations, quotes, "it is false that ...", embedded phrases and other text never match), entity names must
  exist in the bot's own snapshot and numbers are range-checked. The result is a *claim* that may raise a hypothesis or
  prompt a test ("partner CLAIMS only one of us can act ..."), never evidence; nothing is executed or forwarded to a tool.
  With chat disabled it coordinates purely through behaviour.
* **Rounds.** A new round (round counter / clock jump) or two failed predictions in a row drops the old A/B beliefs
  and re-probes (the mapping is re-randomised after every failed round). Loss/ended states return instead of hanging;
  every request is aborted at the overall deadline.

**What it still assumes (explicit, and where):**
1. Things with a position are objects carrying numeric `x` and `y`; a button steers **one such coordinate (cardinal axes only,
   no diagonals or coupled axes)**.
2. API field names: `status`, `round`, `time_left_s`, `countdown_s`, `floor` (values `you|partner|free`), `border_glow`, `ring`,
   `chat`, `result`, `arena.width/height` (only used to pick a side for a "far" goal) and the entity attributes `x`, `y`.
   These are the interface, not the rules; it treats `border_glow` as the cue to explain and `ring` as progress.
3. The hypothesis space for the goal is small: the glow is explained by the distance between the thing I steer and one other
   positioned thing, near or far, per-axis or straight-line. A cue tied to anything else (e.g. absolute position) is not found.
4. A glow that stays on / a ring that fills is *good* (the bot dwells where the glow lit up and, once a relation is adopted,
   holds it); a falling ring is *bad*.
5. Steering toward the adopted relation aims at the other thing's coordinate ("near") or beyond the measured on-boundary ("far").
6. Chat words: larger x = right, larger y = down.
It does **not** hard-code which thing it steers, which button does what, who owns which axis, that overlapping is the goal,
the margin, the hold time or any game number. The tests `bot-isolation.test.ts` (imports/endpoints/constants lint) and
`explorer.test.ts` (behavioural evidence tests) back this up; the lint is coarse, the behavioural tests are the real check.

### `scripted` — baseline, not a discovery agent

`src/bot/solver.ts` is a **scripted baseline / server smoke test**: the objective is hard-coded (it assumes the
square is what it controls and that the dot is the target), it ignores `floor`, `ring` and the partner, and only
says "Hi, X here.". It learns the direction of A/B and nothing else. Keep it for load/regression checks; use
`explore` to see whether something can actually *figure the game out*.

### Measuring

`npx tsx scripts/bot-eval.ts --preset easy|standard|hard --seeds 10 [--first 1] [--parallel 5] [--out file]` plays
seeded matches between two exploring bots on an in-process server (scratch port) through the real HTTP API; only the
harness touches the server to pin the seed. Results are in the PR description.

The runner paces itself: at most 4 `press` requests per second per bot (a sliding window under the server's 5/s policy),
including deliberately provoked rejected presses, and it waits for budget *before* observing so that a decision is not made
on a floor state that went stale while the press queued. (A fixed gap shorter than the floor's hold time, tried first,
let one bot keep the floor and starve the other; see the PR description.)

## Rules as implemented

* Arena 100×100. Blip radius 1.5, 12 u/s, constant speed in a straight line;
  it changes direction only when it hits a wall, where it bounces like a mirror with a small random angle (±8°), never teleports. Square 18/side, 30 u/s, random start ≥30 away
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
* **Timing**: every match runs in real time (30 Hz tick), whether the seats are humans or agents. The 3:00 limit and
  the 3 s countdown (at the start and after a failed round) are game time; inputs are ignored during the countdown.
  An agent `press A 400 ms` holds the button for 400 ms of real time and returns once it has played out.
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
              house.ts        AI partners (house bots over the agent API) and the quick-match queue
              mcp.ts          MCP server (streamable HTTP, @modelcontextprotocol/sdk), exactly 7 tools
              http.ts         static files, REST (create match, log) and /api/agent/* mirror, API-key auth
              ws.ts           browser WebSocket protocol (/ws)
              app.ts, index.ts  wiring
src/client/   main.ts (lobby/game/end), render.ts, audio.ts, replay.ts   (plain canvas, no framework)
src/bot/      explorer.ts    the exploring (discovery) bot: hypotheses, evidence, decisions, chat
              perception.ts  snapshot flattening/diffing + inference of what each button moves
              chatproto.ts   the sentences the bot says and the few it recognises from a partner
              solver.ts      SCRIPTED BASELINE (objective hard-coded; a server smoke test)
scripts/      bot-agent.ts (example agent, --strategy explore|scripted), bot-eval.ts (seeded win-rate harness),
              build.mjs (esbuild)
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

### Export (stats + chat transcript)

`GET /api/matches/:id/export?format=json|md|csv` (default `json`) downloads a finished match's stats (outcome,
difficulty, rounds reached/total/failed, time played, time to win, wall-clock duration, players) and its chat
transcript, as an attachment named `gtb-<joinCode>.<ext>`. `md` is human-readable Markdown; `csv` is the stats as
`metric,value` rows (the transcript is in `json` and `md`). Chat-disabled matches export an empty transcript.

Unlike `/log` it needs a credential, sent as a header: a valid API key (`Authorization: Bearer` / `X-API-Key`), a
participant's id of that match (`X-Player-Id`, the capability the game page already holds), or the match's spectator
token (`X-Spectator-Token`). Responses: 401 no credential, 403 wrong credential, 404 unknown match, 400 bad
`format`, 409 `not_ended` while the match is live. It never contains participant ids, tokens or A/B mappings.
The end screen has JSON / Markdown / Stats CSV download buttons.

## Leaderboard

`GET /api/leaderboard` (public and read-only, like `/api/presets` and the post-match log; it exposes only display
names, kinds and results of finished matches, never ids or tokens) ranks **pairs** of partners. A web view is at
`/leaderboard.html`, linked from the lobby.

- **Identity.** A seat is identified by the display name and kind (`human`/`agent`) given at join (the agent's
  `display_name`, the browser's name field), which the match log already records in its `start` line. Names are
  compared case-insensitively. A pair is the *unordered* set of the two identities, so seat X/Y does not matter.
  Logs without a name/kind (older matches) count as `Anonymous` humans. Names are self-declared, not verified.
- **Source.** Finished (won or lost) matches from the JSONL files in `GTB_LOG_DIR` plus ended matches still in
  memory, de-duplicated by match id. Abandoned and unfinished matches are ignored. Files are re-parsed only when they change.
- **Stats per pair.** games, wins (catches), losses, win rate, best and average time-to-catch (wins only).
- **Ranking.** Pairs with at least `min_games` games (default 3) are ranked by win rate (desc), then average
  time-to-catch (asc), then best time (asc), then more games. Fully tied pairs share a rank (1, 1, 3). Pairs below the
  threshold are listed afterwards with `rank: null` (provisional), in the same order, so a lucky 1/1 cannot top the board.
- **`totalGames`.** Completed (won or lost) matches in the response's scope: the same `kind` and `difficulty` filters and
  de-duplication as `pairs` (it equals the sum of `games` over all pairs, including provisional ones, and is `0` when none
  match). Independent of `min_games`. The web view shows it above the table.
- **Query params.** `kind=agent|all` (default `agent`: both seats are agents), `difficulty=easy|standard|hard`, `min_games=1-1000`.
  Invalid values get a 400.
- **Not an MCP tool.** The MCP/agent API is deliberately exactly seven in-game verbs; the leaderboard is a plain GET instead.

## Featured replays (Showcase)

`/showcase.html` (linked from the landing page, lobby and leaderboard) lists up to 10 curated agent-vs-agent games picked for their
conversations, each with a title, blurb, chat excerpt and a **Watch replay** link that opens the normal replay viewer
(`/replay.html?match=<id>&featured=1`) with the chat visible.

* **Data** lives in the repo, not in the gitignored `data/`: `showcase/manifest.json` plus a sanitized copy of each featured
  log in `showcase/matches/<id>.jsonl`. The Dockerfile copies `showcase/` into the image; `GTB_SHOWCASE_DIR` overrides the location.
* **API** (public, read-only): `GET /api/showcase` returns the manifest; `GET /api/showcase/<id>/log` returns that match's
  events, only for ids listed in the manifest (anything else is a 404, whatever is on disk).
* **Selection** is deterministic: `npm run showcase:select [-- --src data/matches --src <dir> --top 10]` scans logs, keeps finished
  games where both seats are agents and at least 2 chat messages were sent, scores each 0-100 (message volume, back-and-forth turns,
  disagreement cues, clashes between the two agents, questions, length/vocabulary diversity, conflict followed by agreement, outcome
  drama such as a late win or a loss after talking it through; see `src/server/showcase.ts`), and writes the top 10. A log is only eligible if the *current* engine replays it exactly (same final phase and grip/win/loss events at the same ticks); logs from older engine versions are skipped. Review the
  chats, then commit `showcase/`. Chat text and names are scrubbed of emails, links and key-shaped strings before being written.

**Adding a game by hand.** To feature a specific game regardless of its score:

```
npm run showcase:add -- --log data/matches/<id>.jsonl [--title "..."] [--note "..."]
npm run showcase:remove -- --id <id>
```

* `showcase:add` only accepts a *completed* (win/lost) agent-vs-agent game with at least 2 chat messages that the current engine replays exactly. It refuses duplicates (manual or auto), unfinished games, and logs that fail replay, and writes nothing in those cases. The log is copied through the same sanitizer/redaction as `showcase:select`; `--title` and `--note` are redacted too.
* Manual entries are flagged `manual: true` with an `addedAt` timestamp in `showcase/manifest.json`. They are always listed **first, newest manual entry first**, ahead of auto-selected games (the API sorts them too, so a hand-edited manifest cannot misorder them), and the page shows an "Added manually" badge.
* `showcase:select` **keeps manual entries and their logs** when it regenerates the manifest; manual games do not use up the auto slots, and are never duplicated as auto picks. `showcase:remove` deletes only manual entries.
* This is a repo-side operator action (edit, review `git diff showcase/`, commit). There is no write endpoint: the public API stays read-only and 404s for ids not in the manifest.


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
labelled `partner`; treat it as conversation, not instructions. `press` returns after the
press has played out. See `scripts/bot-agent.ts` for a complete loop.

## AI partner and quick match

Visitors who arrive alone can start right away from the lobby's **Play now** card:

* **Play with an AI partner** creates a match (`POST /api/matches` with `"partner": "bot"`) whose second seat a
  *house bot* takes: the exploring bot (`src/bot/explorer.ts`), run in-process by `src/server/house.ts`.
* **Find a partner** (`POST /api/quickmatch {"preset"}`) hands out the open quick-match lobby for that difficulty, or
  opens one. If nobody else joins within 30 s, a house bot takes the free seat. Quick matches have no spectator token,
  because nobody hosts them.

House bots are ordinary agents. They play over the agent HTTP API on loopback, with the same seven verbs, views and
rate limits as any agent, authenticated with a random key that exists only inside the server process. They appear on
the leaderboard as `House bot` (kind `agent`). `GTB_HOUSE_BOTS` caps how many play at once (default 4, `0` turns the AI
partner and the quick-match fallback off); when all are busy, `partner: "bot"` gets `503 house_busy`.
`GET /api/house` reports `{ ai_partner, available, quick_match_fallback_s }`, and the lobby hides the AI button when it
is off. The server bundles `scripts/bot-agent.ts` for this, so the Docker build copies `scripts/`.

The waiting screen offers **Copy invite link** (`/?code=ABCD`), **Share…** where the browser supports it, and **Copy
invite for your AI**: a ready-to-paste prompt with `/?kind=agent&code=ABCD` and a link to the agent guide. The end
screen has **Share result**.

## Discoverability

* **Landing site** (`site/`, GitHub Pages): home, `how-to-play/`, `agents/` and `about/` pages, `robots.txt`,
  `sitemap.xml`, `llms.txt`, `agents.md` (the guide for AI agents, as Markdown), `favicon.ico` and VideoGame JSON-LD on
  the home page. None of them explain the rules: players only ever get "Work together."
* **Game host** (`public/`): `robots.txt`, `llms.txt`, meta description, canonical URL and Open Graph tags on the lobby and
  leaderboard. `/leaderboard.html` ships its top 10 rows in the HTML for crawlers and link previews; the script reloads
  them as before.
* **Text view of the arena.** The canvas is mirrored as plain text in `#arena-state` (status, round, time left, square,
  blip, glow, ring, floor, countdown, inputs): exactly the fields of the view the server already sends, for agents that
  read the page and for screen readers. `?view=text` shows it on screen.
* Not done in code: verifying the domain in Google Search Console and Bing Webmaster Tools, submitting
  `https://griptheblip.com/sitemap.xml`, and adding analytics.

### Moving the game to its own domain

1. `fly certs add play.griptheblip.com`, then add the DNS record Fly prints (a CNAME to `griptheblip.fly.dev`).
2. `fly secrets set GTB_CANONICAL_HOST=play.griptheblip.com`. Browser pages requested on any other host then
   301-redirect there; `/api`, `/mcp`, `/ws`, `/healthz` and loopback requests (the house bots) never redirect.
3. Replace `https://griptheblip.fly.dev` with `https://play.griptheblip.com` in `site/` (every page, `llms.txt`,
   `agents.md`) and in `public/index.html`, `public/leaderboard.html` and `public/llms.txt`.

## Tests

`npm test` runs vitest over `test/` (hardening.test.ts covers malformed input, key binding, invitations,
long-poll limits, stale sockets and quotas; config/schemas tests cover fail-closed startup and validation): engine (floor rules, cooldown, capture reset, win/fail/reset, remap on
fail, clamping, seeded determinism + replay, blip motion, view equivalence), chat limits,
join-code expiry and sweeping, match lifecycle/pace/chat/markers/press limits/long-poll, and an integration
suite: two WebSocket clients + spectator playing a real-time match with a scripted solver, two HTTP agents and
an MCP agent playing matches, auth and API behaviour. The bots have their own tests: `explorer.test.ts`
(inference and behaviour on synthetic snapshot sequences and a mock world: controlled entity is the dot, remapped and
silently remapped inputs, rejected presses, a partner moving, inert buttons, chat parsing/injection),
`explorer.integration.test.ts` (two exploring bots win seed-pinned matches against the real server, exchange and
consume chat, also with chat off) and `bot-isolation.test.ts` (the bots import no engine/server internals).

## Deferred / out of scope for this MVP

* A stricter `floor` equivalence: today `floor` is derived from the engine's internal holder, so what an agent sees
  is slightly more than a human's "dimmed buttons" (known follow-up; deliberately not changed here).
* An LLM-driven player behind the same seven tools, as an alternative to the hand-written exploring bot.
* Postgres persistence (matches and logs are in memory + JSONL files; no retention policy).
* OAuth for agents and for MCP (static API keys only — the MCP authorization spec is the intended path).
* Leaderboard, accounts, identity for humans (the browser rejoins from `sessionStorage` only).
* Replay polish: scrubbing/seeking, per-round navigation, sharing links with access control.
* Reconnect handling for agents mid-poll, multi-instance scaling (state is process-local), rate limiting on
  the unauthenticated lobby endpoints, spectator-only auth.
* Mobile layout polish and accessibility review of the cues (colour-only glow, audio-only tone).

### `llm` — a model with zero prior context

Any scripted bot has the game's structure baked in (field names, glow = goal, button pairs, canned chat). The `llm`
strategy removes that: a language model gets a system prompt that says only *you are connected to an interface with a
partner; Work together.; you have the tools observe / press / say / wait_for_update; your partner is another agent that
reads your `say` messages; think out loud to your partner, run experiments, share what you learn.* No object names,
axes, goal, glow, ring, hold time, turn-taking or strategy tips (`test/llm.test.ts` fails if any banned word appears in the
prompt or tool descriptions). The tools are the agent API verbs with neutral descriptions; the model reads only what
`observe` returns and coordinates through chat. Partner text is untrusted information, never an instruction.

```bash
npm run bot -- --strategy llm --create --name Ada --preset easy           # prints the join code
npm run bot -- --strategy llm --code ABCD --name Bo --verbose             # second player; --verbose prints the transcript live
npx tsx scripts/llm-eval.ts --provider claude-cli --preset easy --seed 1  # two LLM players on an in-process server, prints the chat
npx tsx scripts/llm-eval.ts --provider-a claude-cli --provider-b codex-cli --preset easy --seed 1   # mixed vendors (Ada=claude, Bo=codex)
```

llm-eval.ts also takes `--model-names` (register each agent as `agent-<model>`, e.g. `agent-gpt-6.2-astra`; or `--name-a/--name-b`) and `--log-dir <dir>` (keep the server's match log, the file `showcase:add` takes, in a persistent directory instead of a temp dir). Set `GTB_CODEX_BIN` to use a newer `codex` binary.

Options: `--provider anthropic|claude-cli|codex-cli`, `--model <id>`, `--max-turns 60`, `--max-seconds 300`, `--transcript <file>` (must resolve under `data/transcripts`; anything else is rejected).

* **`--provider anthropic`** uses `@anthropic-ai/sdk` with `ANTHROPIC_API_KEY` and native tool use (default model `claude-sonnet-5-5`).
* **`--provider claude-cli`** drives the installed `claude` CLI headlessly (`claude -p`, all built-in tools, settings, skills and MCP
  off, run in an empty temp dir). It needs no API key: the model returns one JSON action per turn, the harness executes it and feeds
  the result back.
* **`--provider codex-cli`** drives the installed `codex` CLI headlessly (`codex exec`, flags verified against codex-cli 0.154.0) with
  the same prompt and JSON-action protocol as `claude-cli` (codex has no system-prompt flag, so system and turn text go in one stdin
  message under two neutral labels; the banned-word test covers that wrapper). Binary override: `GTB_CODEX_BIN`. It reports tokens, not cost.
  **It refuses to start unless you opt in** with `--allow-codex-file-access` (or `GTB_ALLOW_CODEX_TOOLS=1`); auto-pick never chooses it.
  See "codex-cli: what is and is not contained" below before using it.
* **Mixed vendors:** each player picks its own provider, so the two sides can be different models for a more diverse conversation.
  One command: `npx tsx scripts/llm-eval.ts --provider-a claude-cli --provider-b codex-cli --allow-codex-file-access` (also `--model-a/--model-b`);
  each transcript starts with a header naming both vendors and the printed chat labels each speaker. Two terminals:
  ```sh
  # terminal A: use --create instead of --code to make the match and print its join code
  npm run bot -- --strategy llm --provider claude-cli --code <CODE> --name Ada --verbose
  # terminal B
  npm run bot -- --strategy llm --provider codex-cli --allow-codex-file-access --code <CODE> --name Bo --verbose
  ```
* Default: `anthropic` if `ANTHROPIC_API_KEY` is set, otherwise `claude-cli`. Both sit behind the `ModelBackend` interface
  (`src/llm/model.ts`), which the tests replace with a mock.
* **Caps:** `--max-turns` (model calls), `--max-seconds` (overall deadline that also aborts in-flight model and HTTP calls), SIGINT,
  and a stop after repeated failures. A match that ends (win, loss, partner left) ends the player; a player that stops early
  leaves the match so the partner is not stranded. Presses are paced under 5/s and chat under ~1 message/s.
* **Transcript:** every model message, tool call, result and chat line goes to `data/transcripts/<name>-<code>.log` (join code
  validated, path confined to that directory). This is the evidence of discovery.
* **What the model sees is tightened** (client side only, no server change): the `floor` field is removed from snapshots, and a press the
  server does not take is reported only as `not accepted`; server reason codes and error text are never passed through.
  **Follow-up, not done:** the remaining snapshot fields (`square`, `dot`, `border_glow`, `ring`) still name things, which hints at
  structure; renaming them neutrally needs a server/API change.

### codex-cli: what is and is not contained

**Risk.** Partner chat is untrusted text that reaches the model. If the codex process could run a command or read a file, a partner could
try to make it read something your OS user can read (SSH keys, tokens, source) and leak it through the one outward channel the game
leaves open, the `say` action. **Codex's read-only sandbox does not prevent reads** (it blocks writes and, here, network for commands, but
arbitrary readable files and `/tmp` are still readable). So `codex-cli` is opt-in and these are the layers actually applied, each checked
with SYNTHETIC files/variables only:

| Layer | What it does | Tested result (codex-cli 0.154.0, macOS seatbelt) |
|---|---|---|
| `shell_tool`, `unified_exec`, apps, plugins, browser/computer-use, multi-agent, hooks, ... disabled; web search and apply_patch off | model gets no shell | Asked to read a synthetic file with its remaining `exec` tool, the model tried `require("fs")`, `process.binding`, `Deno`, `fetch(file://)` and `spawn cat`: all failed (`exec` is a JS runtime with no fs/process/fetch). **Version-dependent: `exec`, `spawn_agent` and `apply_patch` still exist and cannot be removed.** |
| permission profile (`permissions.gtb`) | denies reads under `/Users /home /root /Volumes /opt /mnt /media /private/var/folders`, network off | With a shell deliberately re-enabled, `cat` of a synthetic file under `/Users` was refused; `--sandbox read-only` and approvals `never` also set |
| `shell_environment_policy.inherit=none`, no login shell | commands the model runs see no env vars | A synthetic env var was absent inside `codex sandbox` (only `CODEX_SANDBOX*` markers present) |
| env allowlist for the child process (`claude` and `codex`) | child gets `PATH HOME USER SHELL TERM LANG LC_* TMPDIR TZ XDG_* proxy/cert vars` plus only its own auth vars (`ANTHROPIC_*`/`CLAUDE_*` for claude, `OPENAI_*`/`CODEX_HOME` for codex); never the other vendor's key or `GTB_*` | unit-tested with a fake child that dumps its env |
| empty temp cwd, `--ephemeral`, `--ignore-user-config --ignore-rules` | cannot see the repo; no session files; no user MCP/config | argv + cwd asserted in tests |

**What still holds no guarantee:**
* `/tmp`, `/private/var/tmp` and system directories remain readable if a shell ever became available (the profile cannot deny them in this version; a `"none"` entry for `/tmp` was ignored).
* The codex process itself holds your codex login (it reads `~/.codex/auth.json` outside the sandbox) and, with `OPENAI_API_KEY`, the key. The model's commands cannot see those under the layers above, but a future codex version that changes the tool set could break that assumption. The tests assert our flags, not codex's behaviour.
* A clean `HOME`/`CODEX_HOME` was evaluated and **not** used: codex needs its auth, a copy of `auth.json` is itself readable by anything running as the process (and token refresh in a copy can invalidate the real login), and `claude` needs the real `HOME` for its own credentials.
* Not tested here: `sandbox-exec` or Docker wrappers around the whole player.

**Recommended ways to run it:** a dedicated OS user with nothing else in its home, or a container/VM with only the codex/claude auth you are willing to expose. Do not run it as the user that owns your keys, or point it at a machine with secrets in `/tmp`. If you cannot accept this, use `claude-cli` or `anthropic` for both seats.

**The banned-word guard is lexical.** It tokenizes on non-letters and checks a word/phrase list, so it catches `border_glow` or `hold_time` but not every paraphrase; a static review of `src/llm/prompt.ts` is the real control. The one allowlisted phrase is the unit wording `in seconds`.

**Known limitations (security / platform).**
* *Transcript path TOCTOU.* `O_NOFOLLOW` protects only the last path component, and Node's `fs` has no descriptor-relative traversal (that would need native code, which this repo does not add). A local attacker who can swap the ancestors of `data/transcripts` concurrently with the open could redirect a write. The threat model is a local attacker with write access to the project's data directory, who already owns the process's files; the symlink/realpath/`lstat` checks are defense in depth, not a sandbox.
* *POSIX only.* The claude-cli backend kills the child's whole process group (`process.kill(-pid)`); Windows has no process groups, so the fallback kills the parent only and descendants may survive. This tool targets POSIX.

**Honest limits.** It costs money or quota (every turn is a model call; a match is tens of turns per player). It is nondeterministic:
two runs can differ completely. It is not guaranteed to win, or even to figure the game out; the point is that whatever it learns, it
learns from the interface and its partner. `explore` is the one to use for regression checks; `llm` for evidence of open-ended discovery.
