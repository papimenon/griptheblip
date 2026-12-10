import Anthropic from '@anthropic-ai/sdk';
import { CLAUDE_ENV, spawnCliRunner } from './cli';
import { defaultCodexRunner } from './codex';
import { actionProtocol, type ToolDef } from './prompt';

/** A tool call the model asked for. */
export interface ToolCall {
  id: string;
  name: string;
  input: Record<string, unknown>;
}

/** Backend-neutral conversation history. */
export type Item =
  | { role: 'user'; text: string }
  | { role: 'assistant'; text: string; calls: ToolCall[] }
  | { role: 'tool'; results: { id: string; name: string; content: string }[] };

export interface ModelTurn {
  text: string;
  calls: ToolCall[];
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface TurnRequest {
  system: string;
  tools: ToolDef[];
  history: Item[];
  signal: AbortSignal;
}

/** The model-call layer. The player loop only knows this interface, so tests plug in a mock. */
export interface ModelBackend {
  readonly name: string;
  turn(req: TurnRequest): Promise<ModelTurn>;
}

/** Registered agent name for a model id: `agent-<model>`, restricted to letters, digits, `.`, `_`, `-`, at most 40 characters. */
export function agentNameFor(model: string): string {
  return `agent-${model.replace(/[^A-Za-z0-9._-]/g, '-')}`.slice(0, 40);
}

export const DEFAULT_ANTHROPIC_MODEL = 'claude-sonnet-5-5';

// ---------------------------------------------------------------- anthropic

type Msg = Anthropic.MessageParam;

export function toAnthropicMessages(history: Item[]): Msg[] {
  const out: Msg[] = [];
  for (const it of history) {
    if (it.role === 'user') out.push({ role: 'user', content: it.text || '(empty)' });
    else if (it.role === 'assistant') {
      const content: Anthropic.ContentBlockParam[] = [];
      if (it.text) content.push({ type: 'text', text: it.text });
      for (const c of it.calls) content.push({ type: 'tool_use', id: c.id, name: c.name, input: c.input });
      if (!content.length) content.push({ type: 'text', text: '(no output)' });
      out.push({ role: 'assistant', content });
    } else {
      out.push({ role: 'user', content: it.results.map((r) => ({ type: 'tool_result' as const, tool_use_id: r.id, content: r.content })) });
    }
  }
  return out;
}

export class AnthropicModel implements ModelBackend {
  readonly name: string;
  private readonly client: Anthropic;
  constructor(
    private readonly model = DEFAULT_ANTHROPIC_MODEL,
    apiKey = process.env.ANTHROPIC_API_KEY,
    private readonly maxTokens = 1024,
  ) {
    this.name = `anthropic:${model}`;
    this.client = new Anthropic({ apiKey });
  }
  async turn(req: TurnRequest): Promise<ModelTurn> {
    const res = await this.client.messages.create(
      {
        model: this.model,
        max_tokens: this.maxTokens,
        system: req.system,
        tools: req.tools as Anthropic.Tool[],
        messages: toAnthropicMessages(req.history),
      },
      { signal: req.signal },
    );
    let text = '';
    const calls: ToolCall[] = [];
    for (const b of res.content) {
      if (b.type === 'text') text += (text ? '\n' : '') + b.text;
      else if (b.type === 'tool_use') calls.push({ id: b.id, name: b.name, input: (b.input ?? {}) as Record<string, unknown> });
    }
    return { text, calls, inputTokens: res.usage.input_tokens, outputTokens: res.usage.output_tokens };
  }
}

// --------------------------------------------------------------- claude CLI

export type { CliRun, CliRunner } from './cli';
import type { CliRun, CliRunner } from './cli';

const MAX_RENDERED_ITEMS = 40;

/** Renders the history as plain text for a stateless `claude -p` call. */
export function renderHistory(history: Item[]): string {
  const skipped = Math.max(0, history.length - MAX_RENDERED_ITEMS);
  const shown = history.slice(skipped);
  const lines: string[] = [];
  if (skipped) lines.push(`(${skipped} earlier steps omitted)`);
  for (const it of shown) {
    if (it.role === 'user') lines.push(`[message] ${it.text}`);
    else if (it.role === 'assistant') {
      for (const c of it.calls) lines.push(`[you did] ${JSON.stringify({ tool: c.name, ...c.input })}`);
      if (!it.calls.length) lines.push(`[you said to yourself] ${it.text}`);
    } else for (const r of it.results) lines.push(`[result of ${r.name}] ${r.content}`);
  }
  return lines.join('\n');
}

/** Pulls the first balanced top-level JSON object out of free text (tolerates prose and code fences). */
export function extractJsonObject(text: string): Record<string, unknown> | undefined {
  for (let start = text.indexOf('{'); start >= 0; start = text.indexOf('{', start + 1)) {
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < text.length; i++) {
      const ch = text[i];
      if (inStr) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === '"') inStr = false;
      } else if (ch === '"') inStr = true;
      else if (ch === '{') depth++;
      else if (ch === '}' && --depth === 0) {
        try {
          const v = JSON.parse(text.slice(start, i + 1)) as unknown;
          if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
        } catch {
          /* try the next opening brace */
        }
        break;
      }
    }
  }
  return undefined;
}

export class ClaudeCliModel implements ModelBackend {
  readonly name: string;
  private n = 0;
  constructor(
    private readonly run: CliRunner = defaultCliRunner(),
    model?: string,
    prefix = 'claude-cli',
  ) {
    this.name = `${prefix}${model ? `:${model}` : ''}`;
  }
  async turn(req: TurnRequest): Promise<ModelTurn> {
    const system = `${req.system}\n\n${actionProtocol(req.tools)}`;
    const prompt = `${renderHistory(req.history)}\n\nReply with your next action as one JSON object.`;
    const r = await this.run(prompt, system, req.signal);
    const obj = extractJsonObject(r.text);
    const usage = { inputTokens: r.inputTokens, outputTokens: r.outputTokens, costUsd: r.costUsd };
    const tool = typeof obj?.tool === 'string' ? obj.tool : undefined;
    if (!obj || !tool) return { text: `(reply was not a valid action) ${r.text.slice(0, 300)}`, calls: [], ...usage };
    const { tool: _t, thought, ...input } = obj;
    return { text: typeof thought === 'string' ? thought : '', calls: [{ id: `cli-${++this.n}`, name: tool, input }], ...usage };
  }
}

/** argv for `claude -p`: every built-in tool, settings source, slash command/skill and MCP server is turned off. */
export function buildCliArgs(system: string, model?: string): string[] {
  const args = ['-p', '--output-format', 'json', '--tools', '', '--system-prompt', system, '--disable-slash-commands', '--no-session-persistence', '--setting-sources', '', '--strict-mcp-config'];
  if (model) args.push('--model', model);
  return args;
}

/** Spawns `claude -p` in an empty temp dir via the shared hardened runner (see cli.ts). */
export function defaultCliRunner(model?: string, bin = process.env.GTB_CLAUDE_BIN ?? 'claude', graceMs = 2000, drainMs = 200): CliRunner {
  return spawnCliRunner({
    label: 'claude',
    bin,
    env: CLAUDE_ENV,
    argv: (_prompt, system) => buildCliArgs(system, model),
    stdin: (prompt) => prompt,
    parse: parseClaudeOutput,
    graceMs,
    drainMs,
  });
}

function parseClaudeOutput(out: string): CliRun {
  const j = JSON.parse(out) as { result?: string; total_cost_usd?: number; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number } };
  const u = j.usage ?? {};
  return {
    text: j.result ?? '',
    costUsd: j.total_cost_usd,
    inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
    outputTokens: u.output_tokens,
  };
}

/** codex-cli: same JSON-action protocol and prompt as claude-cli; only the subprocess differs (see codex.ts). */
export class CodexCliModel extends ClaudeCliModel {
  constructor(run: CliRunner = defaultCodexRunner(), model?: string) {
    super(run, model, 'codex-cli');
  }
}

// ------------------------------------------------------------------ picking

export type Provider = 'anthropic' | 'claude-cli' | 'codex-cli';

/** anthropic when an API key is set, otherwise claude-cli. */
export function pickProvider(requested?: string, env: NodeJS.ProcessEnv = process.env): Provider {
  if (requested === 'anthropic' || requested === 'claude-cli' || requested === 'codex-cli') return requested;
  if (requested) throw new Error(`--provider must be anthropic, claude-cli or codex-cli (got ${requested})`);
  return env.ANTHROPIC_API_KEY ? 'anthropic' : 'claude-cli';
}

export const CODEX_OPT_IN_FLAG = '--allow-codex-file-access';
export const CODEX_OPT_IN_ENV = 'GTB_ALLOW_CODEX_TOOLS';
export const CODEX_RISK_MESSAGE = `codex-cli refused to start. The codex CLI runs with its own built-in tool runtime, and this version cannot prove that runtime has no access to files. Model-run commands could read files that your OS user can read and could leak them through the chat (a partner's message can try to steer it). Mitigations are applied (see README, "codex-cli: what is and is not contained"), but they are not a guarantee. If you accept that risk, run it as a dedicated OS user or in a container/VM, and pass ${CODEX_OPT_IN_FLAG} or set ${CODEX_OPT_IN_ENV}=1.`;

export function codexAllowed(flag: boolean | string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return flag === true || env[CODEX_OPT_IN_ENV] === '1';
}

/** Throws unless codex-cli has the explicit opt-in. Call early (before creating a match) and again in createBackend. */
export function assertProviderAllowed(provider: Provider, allowCodex: boolean): void {
  if (provider === 'codex-cli' && !allowCodex) throw new Error(CODEX_RISK_MESSAGE);
}

/** codex-cli only starts with the explicit opt-in (`allowCodex`, from the flag or GTB_ALLOW_CODEX_TOOLS=1). */
export function createBackend(provider: Provider, model?: string, allowCodex: boolean = codexAllowed(false)): ModelBackend {
  assertProviderAllowed(provider, allowCodex);
  if (provider === 'anthropic') return new AnthropicModel(model ?? DEFAULT_ANTHROPIC_MODEL);
  if (provider === 'codex-cli') return new CodexCliModel(defaultCodexRunner(model), model);
  return new ClaudeCliModel(defaultCliRunner(model), model);
}
