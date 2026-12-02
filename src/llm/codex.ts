import { spawnCliRunner, type CliRun, type CliRunner } from './cli';

/**
 * `codex exec` has no system-prompt flag, so the (vendor-neutral) system text and the turn text travel in one stdin
 * message. The only wrapper words are these labels; test/llm.test.ts runs the banned-word guard over them.
 */
export const CODEX_SYSTEM_LABEL = 'Instructions:';
export const CODEX_TURN_LABEL = 'Conversation so far:';
export function codexStdin(prompt: string, system: string): string {
  return `${CODEX_SYSTEM_LABEL}\n${system}\n\n${CODEX_TURN_LABEL}\n${prompt}\n`;
}

/**
 * argv for `codex exec` (flags verified against codex-cli 0.154.0 `codex exec --help` / `codex features list`):
 * read-only sandbox, approvals never, no session persistence, no user config / execpolicy rules, web search off, apply_patch
 * tool off, and every tool-bearing feature the CLI lets us turn off. The prompt arrives on stdin ('-'). Events come back
 * as JSONL (--json). The cwd is an empty temp dir set by the runner. Some built-in tools (exec, spawn_agent) cannot be
 * removed in this version; they can only run inside the read-only sandbox in the empty dir.
 */
export const CODEX_DISABLED_FEATURES = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'computer_use', 'in_app_browser', 'multi_agent', 'multi_agent_v2', 'hooks', 'image_generation', 'view_image', 'skill_search', 'tool_suggest', 'sleep_tool', 'memories', 'goals'];
export function buildCodexArgs(model?: string): string[] {
  const args = ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--json', '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'include_apply_patch_tool=false'];
  for (const f of CODEX_DISABLED_FEATURES) args.push('--disable', f);
  if (model) args.push('--model', model);
  args.push('-');
  return args;
}

/** Last agent message in the JSONL event stream, plus token usage. Throws when there is none. */
export function parseCodexOutput(out: string): CliRun {
  let text: string | undefined;
  let inputTokens: number | undefined;
  let outputTokens: number | undefined;
  for (const line of out.split('\n')) {
    if (!line.startsWith('{')) continue;
    let ev: { type?: string; item?: { type?: string; text?: string }; usage?: { input_tokens?: number; output_tokens?: number } };
    try {
      ev = JSON.parse(line);
    } catch {
      continue;
    }
    if (ev.type === 'item.completed' && ev.item?.type === 'agent_message' && typeof ev.item.text === 'string') text = ev.item.text;
    else if (ev.type === 'turn.completed' && ev.usage) {
      inputTokens = (inputTokens ?? 0) + (ev.usage.input_tokens ?? 0);
      outputTokens = (outputTokens ?? 0) + (ev.usage.output_tokens ?? 0);
    }
  }
  if (text === undefined) throw new Error('no agent message');
  return { text, inputTokens, outputTokens };
}

export function defaultCodexRunner(model?: string, bin = process.env.GTB_CODEX_BIN ?? 'codex', graceMs = 2000, drainMs = 200): CliRunner {
  return spawnCliRunner({ label: 'codex', bin, argv: () => buildCodexArgs(model), stdin: codexStdin, parse: parseCodexOutput, graceMs, drainMs });
}
