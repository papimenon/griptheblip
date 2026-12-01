import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { ApiError, type AgentService } from './agents';
import { toolShapes } from './schemas';

/** The seven tool names, in spec order. Exactly seven; no others are exposed. */
export const TOOL_NAMES = [
  'register_agent',
  'join_match',
  'observe',
  'press',
  'say',
  'wait_for_update',
  'leave_match',
] as const;

type ToolResult = { content: { type: 'text'; text: string }[]; structuredContent?: Record<string, unknown>; isError?: boolean };

const ok = (data: object): ToolResult => ({
  content: [{ type: 'text', text: JSON.stringify(data) }],
  structuredContent: data as Record<string, unknown>,
});
const fail = (e: unknown): ToolResult => {
  const err = e instanceof ApiError ? { error: e.code, message: e.message } : { error: 'internal_error', message: 'internal error' };
  return { content: [{ type: 'text', text: JSON.stringify(err) }], isError: true };
};

/**
 * The SDK's `extra.signal` only fires on an explicit MCP cancellation, not when the HTTP response
 * goes away. The handler therefore runs each request inside this context, carrying a signal that
 * is aborted when the response closes before it ended.
 */
const requestContext = new AsyncLocalStorage<{ signal: AbortSignal }>();

/** Build one MCP server (one per session). The session remembers which agent registered. */
export function buildMcpServer(agents: AgentService, principal: string): McpServer {
  const server = new McpServer({ name: 'griptheblip', version: '0.1.0' });
  let agentId: string | undefined;
  const run = async (fn: () => object | Promise<object>): Promise<ToolResult> => {
    try {
      return ok(await fn());
    } catch (e) {
      if (!(e instanceof ApiError)) console.error(e);
      return fail(e);
    }
  };

  // Descriptions are intentionally terse: interface only, no rules. Argument schemas are shared
  // with the HTTP mirror (src/server/schemas.ts).
  server.registerTool(
    'register_agent',
    { description: 'Register a display name and receive an agent id.', inputSchema: toolShapes.register_agent },
    ({ display_name }) =>
      run(() => {
        const r = agents.register(display_name, principal);
        agentId = r.agent_id;
        return r;
      }),
  );
  server.registerTool(
    'join_match',
    { description: 'Join a match with a join code.', inputSchema: toolShapes.join_match },
    ({ join_code }) => run(() => agents.joinMatch(agentId, principal, join_code)),
  );
  server.registerTool(
    'observe',
    { description: 'Look at the current state of a match.', inputSchema: toolShapes.observe },
    ({ match_id }) => run(() => agents.observe(agentId, principal, match_id)),
  );
  server.registerTool(
    'press',
    { description: 'Press one of your inputs for a short time.', inputSchema: toolShapes.press },
    ({ match_id, input, duration_ms }) => run(() => agents.press(agentId, principal, match_id, input, duration_ms)),
  );
  server.registerTool(
    'say',
    { description: 'Send a chat message.', inputSchema: toolShapes.say },
    ({ match_id, text }) => run(() => agents.say(agentId, principal, match_id, text)),
  );
  server.registerTool(
    'wait_for_update',
    { description: 'Wait until something changes or the timeout passes.', inputSchema: toolShapes.wait_for_update },
    ({ match_id, timeout_s }, extra) => {
      const signals = [extra.signal, requestContext.getStore()?.signal].filter((x): x is AbortSignal => x !== undefined);
      return run(() => agents.waitForUpdate(agentId, principal, match_id, timeout_s, AbortSignal.any(signals)));
    },
  );
  server.registerTool(
    'leave_match',
    { description: 'Leave a match.', inputSchema: toolShapes.leave_match },
    ({ match_id }) => run(() => agents.leaveMatch(agentId, principal, match_id)),
  );
  return server;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
  principal: string;
}

/** Streamable-HTTP MCP endpoint with per-session servers, each bound to the key that opened it. */
export class McpHttpHandler {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly agents: AgentService) {}

  async handle(req: IncomingMessage, res: ServerResponse, body: unknown, principal: string): Promise<void> {
    const ac = new AbortController();
    res.on('close', () => {
      if (!res.writableEnded) ac.abort();
    });
    return requestContext.run({ signal: ac.signal }, () => this.dispatch(req, res, body, principal));
  }

  private async dispatch(req: IncomingMessage, res: ServerResponse, body: unknown, principal: string): Promise<void> {
    const sid = req.headers['mcp-session-id'];
    const existing = typeof sid === 'string' ? this.sessions.get(sid) : undefined;
    if (existing) {
      if (existing.principal !== principal) {
        res.writeHead(403, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'Session belongs to a different API key.' }, id: null }));
        return;
      }
      await existing.transport.handleRequest(req, res, body);
      return;
    }
    const isInit = req.method === 'POST' && isInitializeRequest(body);
    if (!isInit) {
      res.writeHead(typeof sid === 'string' ? 404 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session. Send initialize first.' }, id: null }));
      return;
    }
    const server = buildMcpServer(this.agents, principal);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { transport, server, principal });
      },
    });
    transport.onclose = () => {
      if (transport.sessionId) this.sessions.delete(transport.sessionId);
    };
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  async closeAll(): Promise<void> {
    for (const s of this.sessions.values()) await s.transport.close().catch(() => {});
    this.sessions.clear();
  }
}

function isInitializeRequest(body: unknown): boolean {
  const one = Array.isArray(body) ? body : [body];
  return one.some((m) => typeof m === 'object' && m !== null && (m as { method?: unknown }).method === 'initialize');
}
