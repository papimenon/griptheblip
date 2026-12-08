import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { PRESETS, PRESET_NAMES, buildConfig } from '../shared/config';
import type { AgentService } from './agents';
import { DEFAULT_MIN_GAMES, LogDirReader, aggregate, recordFromLog } from './leaderboard';
import { ApiError } from './errors';
import { EXPORT_FORMATS, EXPORT_TYPES, buildExport, render, type ExportFormat } from './exportMatch';
import type { McpHttpHandler } from './mcp';
import type { MatchManager } from './matchManager';
import { ShowcaseStore } from './showcase';
import { createMatchSchema, httpToolSchemas, parseOrThrow, type ToolName } from './schemas';

export interface HttpDeps {
  manager: MatchManager;
  agents: AgentService;
  mcp: McpHttpHandler;
  /** static API keys accepted for the agent API and MCP endpoint */
  apiKeys: string[];
  publicDir: string;
  /** directory of match JSONL logs; finished matches there feed the leaderboard (in-memory ended matches always do) */
  logDir?: string | null;
  /** curated featured replays (manifest.json + matches/<id>.jsonl); only manifest ids are ever served */
  showcaseDir?: string | null;
  /** match creations allowed per client address per minute (default 10) */
  createsPerMinute?: number;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

const MAX_BODY = 64 * 1024;

function digest(s: string): Buffer {
  return createHash('sha256').update(s).digest();
}

/**
 * Authenticate a request. Returns the caller's principal (a hash of the API key that matched)
 * or null. Agents are bound to the principal that registered them.
 */
export function authenticate(req: IncomingMessage, keys: string[]): string | null {
  const h = req.headers['authorization'];
  const bearer = typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined;
  const x = req.headers['x-api-key'];
  const given = bearer ?? (typeof x === 'string' ? x : '');
  if (!given) return null;
  const g = digest(given);
  for (const k of keys) {
    const d = digest(k);
    if (timingSafeEqual(g, d)) return d.toString('hex').slice(0, 32);
  }
  return null;
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(text);
}

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new ApiError(413, 'body_too_large');
    chunks.push(c as Buffer);
  }
  if (size === 0) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new ApiError(400, 'bad_json');
  }
}

export function createHttpServer(deps: HttpDeps): Server {
  const { manager, agents, mcp } = deps;
  const createLog = new Map<string, number[]>();
  const logReader = new LogDirReader(deps.logDir ?? null);
  const showcase = new ShowcaseStore(deps.showcaseDir ?? null);

  const checkCreateQuota = (ip: string): void => {
    const now = Date.now();
    const recent = (createLog.get(ip) ?? []).filter((t) => now - t < 60_000);
    if (recent.length >= (deps.createsPerMinute ?? 10)) throw new ApiError(429, 'rate_limited', 'too many matches created; slow down');
    recent.push(now);
    createLog.set(ip, recent);
    if (createLog.size > 5000) for (const [k, v] of createLog) if (v.every((t) => now - t >= 60_000)) createLog.delete(k);
  };

  const handleAgentCall = async (
    tool: ToolName,
    rawBody: unknown,
    headerAgent: string | undefined,
    principal: string,
    signal: AbortSignal,
  ): Promise<object> => {
    const hdr = headerAgent;
    switch (tool) {
      case 'register_agent': {
        const b = parseOrThrow(httpToolSchemas.register_agent, rawBody);
        return agents.register(b.display_name, principal);
      }
      case 'join_match': {
        const b = parseOrThrow(httpToolSchemas.join_match, rawBody);
        return agents.joinMatch(b.agent_id ?? hdr, principal, b.join_code);
      }
      case 'observe': {
        const b = parseOrThrow(httpToolSchemas.observe, rawBody);
        return agents.observe(b.agent_id ?? hdr, principal, b.match_id);
      }
      case 'press': {
        const b = parseOrThrow(httpToolSchemas.press, rawBody);
        return agents.press(b.agent_id ?? hdr, principal, b.match_id, b.input, b.duration_ms);
      }
      case 'say': {
        const b = parseOrThrow(httpToolSchemas.say, rawBody);
        return agents.say(b.agent_id ?? hdr, principal, b.match_id, b.text);
      }
      case 'wait_for_update': {
        const b = parseOrThrow(httpToolSchemas.wait_for_update, rawBody);
        return agents.waitForUpdate(b.agent_id ?? hdr, principal, b.match_id, b.timeout_s, signal);
      }
      case 'leave_match': {
        const b = parseOrThrow(httpToolSchemas.leave_match, rawBody);
        return agents.leaveMatch(b.agent_id ?? hdr, principal, b.match_id);
      }
    }
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/healthz') return json(res, 200, { ok: true });

    if (path === '/mcp') {
      const principal = authenticate(req, deps.apiKeys);
      if (!principal) return json(res, 401, { error: 'unauthorized' });
      const body = method === 'POST' ? await readBody(req) : undefined;
      return mcp.handle(req, res, body, principal);
    }

    if (path === '/api/presets' && method === 'GET') {
      return json(
        res,
        200,
        PRESET_NAMES.map((name) => {
          const c = buildConfig(name);
          return { name, squareSize: c.square.size, blipSpeed: c.blip.speed, chat: c.chat.enabled, label: PRESETS[name].preset };
        }),
      );
    }

    if (path === '/api/matches' && method === 'POST') {
      const body = parseOrThrow(createMatchSchema, await readBody(req));
      checkCreateQuota(req.socket.remoteAddress ?? 'unknown');
      const m = manager.create({
        preset: body.preset,
        ...(body.chat !== undefined ? { chat: body.chat } : {}),
      });
      return json(res, 201, {
        matchId: m.id,
        joinCode: m.joinCode,
        // Capability for watching (reveals seats and game events). Keep it away from the players.
        spectatorToken: m.spectatorToken,
        expiresAt: manager.expiresAt(m),
        preset: m.cfg.preset,
        chat: m.cfg.chat.enabled,
      });
    }

    // Public like /log: only display names, kinds and results of finished matches (no ids or tokens).
    if (path === '/api/leaderboard' && method === 'GET') {
      const q = url.searchParams;
      const kind = q.get('kind') ?? 'agent';
      if (kind !== 'agent' && kind !== 'all') throw new ApiError(400, 'invalid_request', 'kind must be agent or all');
      const mg = q.get('min_games');
      const minGames = mg === null ? DEFAULT_MIN_GAMES : Number(mg);
      if (!Number.isInteger(minGames) || minGames < 1 || minGames > 1000) throw new ApiError(400, 'invalid_request', 'min_games must be an integer 1-1000');
      const difficulty = q.get('difficulty') ?? undefined;
      if (difficulty !== undefined && !PRESET_NAMES.includes(difficulty as (typeof PRESET_NAMES)[number])) {
        throw new ApiError(400, 'invalid_request', 'difficulty must be one of ' + PRESET_NAMES.join(', '));
      }
      const records = [
        ...manager.endedMatches().map((m) => recordFromLog(m.log.lines)),
        ...(await logReader.read()),
      ].filter((r) => r !== null);
      const pairs = aggregate(records, { minGames, kind, ...(difficulty ? { difficulty } : {}) });
      return json(res, 200, { kind, difficulty: difficulty ?? null, minGames, pairs });
    }

    // Public, read-only: the curated manifest and the logs of exactly the featured matches (no live data, no tokens).
    if (path === '/api/showcase' && method === 'GET') return json(res, 200, showcase.manifest);
    const showcaseLog = /^\/api\/showcase\/([\w-]+)\/log$/.exec(path);
    if (showcaseLog && method === 'GET') {
      const events = showcase.events(showcaseLog[1] as string);
      if (!events) throw new ApiError(404, 'not_found');
      return json(res, 200, { matchId: showcaseLog[1], events });
    }

    const logMatch = /^\/api\/matches\/([\w-]+)\/log$/.exec(path);
    if (logMatch && method === 'GET') {
      const m = manager.get(logMatch[1] as string);
      if (!m) throw new ApiError(404, 'not_found');
      // The log contains seats and A/B mappings, so it is only released once the match is over.
      // Participant capabilities (player/agent ids) are never written to it; it uses handles.
      if (m.status !== 'ended') throw new ApiError(403, 'not_ended', 'The log is available when the match has ended.');
      if (url.searchParams.get('format') === 'jsonl') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
        res.end(m.log.toJsonl());
        return;
      }
      return json(res, 200, { matchId: m.id, events: m.log.lines });
    }

    // Stats + chat transcript of a finished match, as a download. Unlike /log this needs a credential:
    // a valid API key, a participant's id (X-Player-Id) or the match's spectator token (X-Spectator-Token).
    const exportMatch = /^\/api\/matches\/([\w-]+)\/export$/.exec(path);
    if (exportMatch && method === 'GET') {
      const m = manager.get(exportMatch[1] as string);
      if (!m) throw new ApiError(404, 'not_found');
      const format = (url.searchParams.get('format') ?? 'json') as ExportFormat;
      if (!EXPORT_FORMATS.includes(format)) throw new ApiError(400, 'invalid_request', 'format must be one of ' + EXPORT_FORMATS.join(', '));
      const pid = req.headers['x-player-id'];
      const tok = req.headers['x-spectator-token'];
      const hasCred = authenticate(req, deps.apiKeys) !== null;
      const isParticipant = typeof pid === 'string' && m.participants.has(pid);
      const isSpectator = typeof tok === 'string' && tok.length > 0 && timingSafeEqual(digest(tok), digest(m.spectatorToken));
      if (!hasCred && !isParticipant && !isSpectator) {
        const gave = req.headers['authorization'] || req.headers['x-api-key'] || pid || tok;
        throw new ApiError(gave ? 403 : 401, gave ? 'forbidden' : 'unauthorized');
      }
      if (m.status !== 'ended') throw new ApiError(409, 'not_ended', 'The export is available when the match has ended.');
      const t = EXPORT_TYPES[format];
      res.writeHead(200, {
        'content-type': t.mime,
        'content-disposition': `attachment; filename="gtb-${m.joinCode}.${t.ext}"`,
        'cache-control': 'no-store',
      });
      res.end(render(buildExport(m), format));
      return;
    }

    const agentCall = /^\/api\/agent\/(\w+)$/.exec(path);
    if (agentCall && method === 'POST') {
      const principal = authenticate(req, deps.apiKeys);
      if (!principal) throw new ApiError(401, 'unauthorized');
      const tool = agentCall[1] as string;
      if (!Object.prototype.hasOwnProperty.call(httpToolSchemas, tool)) throw new ApiError(404, 'unknown_tool');
      const body = await readBody(req);
      // Cancel long-polls when the client goes away.
      const ac = new AbortController();
      res.on('close', () => {
        if (!res.writableEnded) ac.abort();
      });
      const hdr = req.headers['x-agent-id'];
      const out = (await handleAgentCall(tool as ToolName, body, typeof hdr === 'string' ? hdr : undefined, principal, ac.signal)) as {
        reason?: string;
      };
      if (ac.signal.aborted) return;
      return json(res, out.reason === 'rate_limited' ? 429 : 200, out);
    }

    if (method === 'GET' || method === 'HEAD') return serveStatic(path, res, deps.publicDir, method === 'HEAD');
    throw new ApiError(404, 'not_found');
  };

  return createServer((req, res) => {
    route(req, res).catch((e: unknown) => {
      if (res.headersSent) return res.end();
      if (e instanceof ApiError) return json(res, e.status, { error: e.code, message: e.message });
      console.error(e);
      json(res, 500, { error: 'internal_error' });
    });
  });
}

async function serveStatic(path: string, res: ServerResponse, root: string, headOnly: boolean): Promise<void> {
  let rel: string;
  try {
    rel = decodeURIComponent(path);
  } catch {
    throw new ApiError(400, 'bad_path');
  }
  if (rel.endsWith('/')) rel += 'index.html';
  const base = resolve(root);
  const file = resolve(join(base, normalize(rel)));
  if (file !== base && !file.startsWith(base + sep)) throw new ApiError(403, 'forbidden');
  try {
    const s = await stat(file);
    if (!s.isFile()) throw new Error('not file');
    const data = await readFile(file);
    res.writeHead(200, {
      'content-type': MIME[extname(file)] ?? 'application/octet-stream',
      'cache-control': 'no-cache',
    });
    res.end(headOnly ? undefined : data);
  } catch {
    throw new ApiError(404, 'not_found');
  }
}
