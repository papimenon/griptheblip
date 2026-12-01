import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { PRESETS, PRESET_NAMES, buildConfig, isPresetName } from '../shared/config';
import type { PaceChoice } from '../shared/types';
import { ApiError, type AgentService } from './agents';
import type { McpHttpHandler } from './mcp';
import type { MatchManager } from './matchManager';

export interface HttpDeps {
  manager: MatchManager;
  agents: AgentService;
  mcp: McpHttpHandler;
  /** static API keys accepted for the agent API and MCP endpoint */
  apiKeys: string[];
  publicDir: string;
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

export function isAuthorized(req: IncomingMessage, keys: string[]): boolean {
  const h = req.headers['authorization'];
  const bearer = typeof h === 'string' && h.toLowerCase().startsWith('bearer ') ? h.slice(7).trim() : undefined;
  const x = req.headers['x-api-key'];
  const given = bearer ?? (typeof x === 'string' ? x : '');
  if (!given) return false;
  const g = digest(given);
  return keys.some((k) => timingSafeEqual(g, digest(k)));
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

  const handleAgentCall = async (tool: string, body: Record<string, unknown>, headerAgent: unknown) => {
    const agentId = body.agent_id ?? headerAgent;
    switch (tool) {
      case 'register_agent':
        return agents.register(body.display_name as string);
      case 'join_match':
        return agents.joinMatch(agentId, body.join_code);
      case 'observe':
        return agents.observe(agentId, body.match_id);
      case 'press':
        return agents.press(agentId, body.match_id, body.input, body.duration_ms);
      case 'say':
        return agents.say(agentId, body.match_id, body.text);
      case 'wait_for_update':
        return agents.waitForUpdate(agentId, body.match_id, body.timeout_s);
      case 'leave_match':
        return agents.leaveMatch(agentId, body.match_id);
      default:
        throw new ApiError(404, 'unknown_tool');
    }
  };

  const route = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    if (path === '/healthz') return json(res, 200, { ok: true });

    if (path === '/mcp') {
      if (!isAuthorized(req, deps.apiKeys)) return json(res, 401, { error: 'unauthorized' });
      const body = method === 'POST' ? await readBody(req) : undefined;
      return mcp.handle(req, res, body);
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
      const body = (await readBody(req)) as { preset?: string; chat?: boolean; pace?: string };
      if (body.preset !== undefined && !isPresetName(body.preset)) throw new ApiError(400, 'invalid_preset');
      const pace = (['auto', 'realtime', 'turn'] as const).includes(body.pace as 'auto') ? (body.pace as PaceChoice) : 'auto';
      const m = manager.create({
        preset: body.preset as 'easy' | 'standard' | 'hard' | undefined,
        ...(typeof body.chat === 'boolean' ? { chat: body.chat } : {}),
        pace,
      });
      return json(res, 201, {
        matchId: m.id,
        joinCode: m.joinCode,
        expiresAt: manager.expiresAt(m),
        preset: m.cfg.preset,
        chat: m.cfg.chat.enabled,
      });
    }

    const logMatch = /^\/api\/matches\/([\w-]+)\/log$/.exec(path);
    if (logMatch && method === 'GET') {
      const m = manager.get(logMatch[1] as string);
      if (!m) throw new ApiError(404, 'not_found');
      // The log contains seats and A/B mappings, so it is only released once the match is over.
      if (m.status !== 'ended') throw new ApiError(403, 'not_ended', 'The log is available when the match has ended.');
      if (url.searchParams.get('format') === 'jsonl') {
        res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8' });
        res.end(m.log.toJsonl());
        return;
      }
      return json(res, 200, { matchId: m.id, events: m.log.lines });
    }

    const agentCall = /^\/api\/agent\/(\w+)$/.exec(path);
    if (agentCall && method === 'POST') {
      if (!isAuthorized(req, deps.apiKeys)) throw new ApiError(401, 'unauthorized');
      const body = (await readBody(req)) as Record<string, unknown>;
      const hdr = req.headers['x-agent-id'];
      const out = (await handleAgentCall(agentCall[1] as string, body, typeof hdr === 'string' ? hdr : undefined)) as { accepted?: boolean; reason?: string };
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
  let rel = decodeURIComponent(path);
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
