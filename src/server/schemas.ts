import { z } from 'zod';
import { ApiError } from './errors';

/**
 * Runtime schemas shared by the MCP tools, the JSON-over-HTTP mirror and the WebSocket protocol,
 * so every transport validates the same way. Numbers are strict integers where the API says so.
 */
const id = z.string().min(1).max(100);

/** zod raw shapes: used directly as MCP `inputSchema`s and wrapped in z.object() for HTTP. */
export const toolShapes = {
  register_agent: { display_name: z.string().trim().min(1).max(40) },
  join_match: { join_code: z.string().min(1).max(16) },
  observe: { match_id: id },
  press: {
    match_id: id,
    input: z.enum(['A', 'B']),
    duration_ms: z.number().int().min(50).max(1000),
  },
  say: { match_id: id, text: z.string().max(280) },
  wait_for_update: { match_id: id, timeout_s: z.number().min(0).max(30).optional() },
  leave_match: { match_id: id },
} as const;

export type ToolName = keyof typeof toolShapes;

const withAgent = <S extends z.ZodRawShape>(shape: S) => z.object({ ...shape, agent_id: id.optional() });

export const httpToolSchemas = {
  register_agent: withAgent(toolShapes.register_agent),
  join_match: withAgent(toolShapes.join_match),
  observe: withAgent(toolShapes.observe),
  press: withAgent(toolShapes.press),
  say: withAgent(toolShapes.say),
  wait_for_update: withAgent(toolShapes.wait_for_update),
  leave_match: withAgent(toolShapes.leave_match),
};

export const createMatchSchema = z.object({
  preset: z.enum(['easy', 'standard', 'hard']).optional(),
  chat: z.boolean().optional(),
  /** 'bot': a house bot takes the second seat */
  partner: z.enum(['bot']).optional(),
});

export const quickMatchSchema = z.object({
  preset: z.enum(['easy', 'standard', 'hard']).optional(),
});

const participantKind = z.enum(['human', 'agent']);

export const wsMessageSchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('join'), code: z.string().min(1).max(16), name: z.string().max(40).optional(), kind: participantKind.optional() }),
  z.object({ t: z.literal('spectate'), token: z.string().min(1).max(64).optional(), code: z.string().min(1).max(16).optional(), name: z.string().max(40).optional(), kind: participantKind.optional() }).refine((m) => (m.token === undefined) !== (m.code === undefined), { message: 'give a token or a code' }),
  z.object({ t: z.literal('rejoin'), matchId: id, playerId: id }),
  z.object({ t: z.literal('input'), input: z.enum(['A', 'B']), state: z.enum(['down', 'up']) }),
  z.object({ t: z.literal('press'), input: z.enum(['A', 'B']), duration_ms: z.number().int().min(50).max(1000) }),
  z.object({ t: z.literal('chat'), text: z.string().max(2000), id: z.string().min(1).max(40).optional() }),
  z.object({ t: z.literal('leave') }),
]);

/** Parse untrusted input or throw a 400 ApiError (never a 500). */
export function parseOrThrow<T>(schema: z.ZodType<T>, value: unknown): T {
  const r = schema.safeParse(value);
  if (!r.success) {
    const issue = r.error.issues[0];
    const where = issue && issue.path.length ? `${issue.path.join('.')}: ` : '';
    throw new ApiError(400, 'invalid_request', `${where}${issue?.message ?? 'invalid request'}`);
  }
  return r.data;
}
