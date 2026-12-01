import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { ApiError, type AgentService } from './agents';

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
  const err = e instanceof ApiError ? { error: e.code, message: e.message } : { error: 'internal_error', message: String(e) };
  return { content: [{ type: 'text', text: JSON.stringify(err) }], isError: true };
};

/** Build one MCP server (one per session). The session remembers which agent registered. */
export function buildMcpServer(agents: AgentService): McpServer {
  const server = new McpServer({ name: 'griptheblip', version: '0.1.0' });
  let agentId: string | undefined;
  const run = async (fn: () => object | Promise<object>): Promise<ToolResult> => {
    try {
      return ok(await fn());
    } catch (e) {
      return fail(e);
    }
  };

  // Descriptions are intentionally terse: interface only, no rules.
  server.registerTool(
    'register_agent',
    { description: 'Register a display name and receive an agent id.', inputSchema: { display_name: z.string() } },
    ({ display_name }) =>
      run(() => {
        const r = agents.register(display_name);
        agentId = r.agent_id;
        return r;
      }),
  );
  server.registerTool(
    'join_match',
    { description: 'Join a match with a join code.', inputSchema: { join_code: z.string() } },
    ({ join_code }) => run(() => agents.joinMatch(agentId, join_code)),
  );
  server.registerTool(
    'observe',
    { description: 'Look at the current state of a match.', inputSchema: { match_id: z.string() } },
    ({ match_id }) => run(() => agents.observe(agentId, match_id)),
  );
  server.registerTool(
    'press',
    {
      description: 'Press one of your inputs for a short time.',
      inputSchema: {
        match_id: z.string(),
        input: z.enum(['A', 'B']),
        duration_ms: z.number().int().min(50).max(1000),
      },
    },
    ({ match_id, input, duration_ms }) => run(() => agents.press(agentId, match_id, input, duration_ms)),
  );
  server.registerTool(
    'say',
    { description: 'Send a chat message.', inputSchema: { match_id: z.string(), text: z.string().max(280) } },
    ({ match_id, text }) => run(() => agents.say(agentId, match_id, text)),
  );
  server.registerTool(
    'wait_for_update',
    {
      description: 'Wait until something changes or the timeout passes.',
      inputSchema: { match_id: z.string(), timeout_s: z.number().min(0).max(30).optional() },
    },
    ({ match_id, timeout_s }) => run(() => agents.waitForUpdate(agentId, match_id, timeout_s)),
  );
  server.registerTool(
    'leave_match',
    { description: 'Leave a match.', inputSchema: { match_id: z.string() } },
    ({ match_id }) => run(() => agents.leaveMatch(agentId, match_id)),
  );
  return server;
}

interface Session {
  transport: StreamableHTTPServerTransport;
  server: McpServer;
}

/** Streamable-HTTP MCP endpoint with per-session servers. */
export class McpHttpHandler {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly agents: AgentService) {}

  async handle(req: IncomingMessage, res: ServerResponse, body: unknown): Promise<void> {
    const sid = req.headers['mcp-session-id'];
    const existing = typeof sid === 'string' ? this.sessions.get(sid) : undefined;
    if (existing) {
      await existing.transport.handleRequest(req, res, body);
      return;
    }
    const isInit = req.method === 'POST' && isInitializeRequest(body);
    if (!isInit) {
      res.writeHead(typeof sid === 'string' ? 404 : 400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', error: { code: -32000, message: 'No valid session. Send initialize first.' }, id: null }));
      return;
    }
    const server = buildMcpServer(this.agents);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => {
        this.sessions.set(id, { transport, server });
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
