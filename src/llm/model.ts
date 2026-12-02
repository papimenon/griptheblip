import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import Anthropic from '@anthropic-ai/sdk';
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

export interface CliRun {
  text: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
}
/** Runs one headless model call. Injectable so the JSON-action protocol is testable without the CLI. */
export type CliRunner = (prompt: string, system: string, signal: AbortSignal) => Promise<CliRun>;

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
  ) {
    this.name = `claude-cli${model ? `:${model}` : ''}`;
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

/**
 * Spawns `claude -p` in an empty temp dir. The child runs in its own process group; on abort it gets SIGTERM and,
 * after `graceMs`, SIGKILL, both to the whole group even if the parent already exited. The promise settles immediately on
 * abort, pipes are destroyed, and stdin errors (EPIPE from an early-exiting child) become an ordinary rejection.
 */
export function defaultCliRunner(model?: string, bin = process.env.GTB_CLAUDE_BIN ?? 'claude', graceMs = 2000, drainMs = 200): CliRunner {
  const cwd = mkdtempSync(join(tmpdir(), 'gtb-llm-cli-'));
  return (prompt, system, signal) =>
    new Promise<CliRun>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
      const child = spawn(bin, buildCliArgs(system, model), { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      let out = '';
      let err = '';
      let settled = false;
      let exited = false;
      let killTimer: NodeJS.Timeout | undefined;
      let drainTimer: NodeJS.Timeout | undefined;
      /**
       * Signals the WHOLE process group (the child leads it). Only used while the parent is alive or in the instant it
       * exits, so the pgid is never a stale number (pid reuse). ESRCH is fine. POSIX only: on Windows there are no
       * process groups and the fallback kills the parent only.
       */
      const killGroup = (sig: NodeJS.Signals) => {
        try {
          if (child.pid !== undefined) process.kill(-child.pid, sig);
        } catch {
          try {
            if (child.exitCode === null && child.signalCode === null) child.kill(sig);
          } catch {
            /* already gone */
          }
        }
      };
      /** SIGTERM now; SIGKILL after the grace if the parent is still running (its exit handler SIGKILLs the group itself). */
      const reapGroup = () => {
        if (exited) return;
        killGroup('SIGTERM');
        killTimer = setTimeout(() => !exited && killGroup('SIGKILL'), graceMs);
      };
      const cleanup = () => {
        signal.removeEventListener('abort', onAbort);
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
      };
      const fail = (e: unknown) => {
        if (settled) return;
        settled = true;
        cleanup();
        reapGroup();
        reject(e instanceof Error ? e : new Error(String(e)));
      };
      const finish = (code: number | null) => {
        if (settled) return;
        if (code !== 0) return fail(new Error(`claude exited ${code}: ${err.slice(0, 300)}`));
        try {
          const j = JSON.parse(out) as { result?: string; total_cost_usd?: number; usage?: { input_tokens?: number; cache_read_input_tokens?: number; cache_creation_input_tokens?: number; output_tokens?: number } };
          const u = j.usage ?? {};
          settled = true;
          cleanup();
          resolve({
            text: j.result ?? '',
            costUsd: j.total_cost_usd,
            inputTokens: (u.input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0),
            outputTokens: u.output_tokens,
          });
        } catch {
          fail(new Error(`claude gave unparseable output: ${out.slice(0, 200)}`));
        }
      };
      const onAbort = () => fail(signal.reason ?? new Error('aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => (out += d));
      child.stderr.on('data', (d: Buffer) => (err += d));
      child.stdin.on('error', (e) => fail(new Error(`claude stdin failed: ${e.message}`)));
      child.on('error', fail);
      // 'exit' is independent of 'close' (which waits for every holder of the pipes): the moment the parent is gone,
      // SIGKILL the group so no descendant outlives the turn, then give the pipes a short drain and finish with what
      // the parent wrote. Idempotent with abort (settled/exited guards).
      child.on('exit', (code) => {
        exited = true;
        clearTimeout(killTimer);
        killGroup('SIGKILL');
        if (!settled) drainTimer = setTimeout(() => finish(code), drainMs);
      });
      child.on('close', (code) => {
        clearTimeout(drainTimer);
        finish(code);
      });
      child.stdin.end(prompt);
    });
}

// ------------------------------------------------------------------ picking

export type Provider = 'anthropic' | 'claude-cli';

/** anthropic when an API key is set, otherwise claude-cli. */
export function pickProvider(requested?: string, env: NodeJS.ProcessEnv = process.env): Provider {
  if (requested === 'anthropic' || requested === 'claude-cli') return requested;
  if (requested) throw new Error(`--provider must be anthropic or claude-cli (got ${requested})`);
  return env.ANTHROPIC_API_KEY ? 'anthropic' : 'claude-cli';
}

export function createBackend(provider: Provider, model?: string): ModelBackend {
  return provider === 'anthropic' ? new AnthropicModel(model ?? DEFAULT_ANTHROPIC_MODEL) : new ClaudeCliModel(defaultCliRunner(model), model);
}
