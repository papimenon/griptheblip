import { existsSync, realpathSync } from 'node:fs';
import { delimiter, dirname, join } from 'node:path';
import { CODEX_ENV, spawnCliRunner, type CliRun, type CliRunner } from './cli';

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
 * Containment layers for `codex exec` (flags verified against codex-cli 0.154.0; each layer was tested with SYNTHETIC files
 * only, see README "codex-cli: what is and is not contained"):
 *  1. shell_tool / unified_exec / apps / plugins / ... disabled: the only tool left is a JavaScript runtime with no fs,
 *     process, require, Deno or fetch (a model told to read a synthetic file failed all five ways it tried).
 *  2. a permission profile that denies reads under the user-data roots (/Users, /home, /root, /Volumes, /opt, /mnt, /media,
 *     /private/var/folders; shell on: `cat` of a synthetic file under /Users was refused) and has no network. It does NOT
 *     cover /tmp, /private/var/tmp or system directories, which stay readable. The codex binary's own directory is
 *     re-allowed (the sandbox helper must exec it). Auth is read by the codex process itself, outside this sandbox.
 *  3. shell_environment_policy.inherit=none and no login shell: model-run commands see no environment variables.
 *  4. approvals never, read-only sandbox, ephemeral session, user config/rules ignored, web search off, apply_patch off,
 *     and an empty temp cwd (set by the runner).
 * The prompt arrives on stdin ('-'); events come back as JSONL (--json).
 */
export const CODEX_DISABLED_FEATURES = ['shell_tool', 'unified_exec', 'apps', 'plugins', 'browser_use', 'computer_use', 'in_app_browser', 'multi_agent', 'multi_agent_v2', 'hooks', 'image_generation', 'view_image', 'skill_search', 'tool_suggest', 'sleep_tool', 'memories', 'goals'];
export const CODEX_DENIED_READ_ROOTS = ['/Users', '/home', '/root', '/Volumes', '/opt', '/mnt', '/media', '/private/var/folders'];

/** Directories that must stay readable so the sandbox helper can exec the codex binary (only those under a denied root). */
export function codexBinDirs(bin: string): string[] {
  let abs = bin;
  if (!bin.includes('/')) abs = (process.env.PATH ?? '').split(delimiter).map((d) => join(d, bin)).find((f) => existsSync(f)) ?? bin;
  const dirs = new Set<string>();
  for (const f of [abs, (() => { try { return realpathSync(abs); } catch { return abs; } })()]) dirs.add(dirname(f));
  return [...dirs].filter((d) => CODEX_DENIED_READ_ROOTS.some((r) => d === r || d.startsWith(r + '/')));
}

export function buildCodexArgs(model?: string, bin = 'codex'): string[] {
  const fs = [`":minimal"="read"`, ...CODEX_DENIED_READ_ROOTS.map((r) => `"${r}"="none"`), ...codexBinDirs(bin).map((d) => `${JSON.stringify(d)}="read"`)].join(',');
  const args = [
    'exec', '--skip-git-repo-check', '--sandbox', 'read-only', '--ephemeral', '--ignore-user-config', '--ignore-rules', '--json',
    '-c', 'approval_policy="never"', '-c', 'web_search="disabled"', '-c', 'include_apply_patch_tool=false',
    '-c', 'default_permissions="gtb"', '-c', `permissions.gtb.filesystem={${fs}}`, '-c', 'permissions.gtb.network.enabled=false',
    '-c', 'shell_environment_policy.inherit="none"', '-c', 'allow_login_shell=false',
  ];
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
  return spawnCliRunner({ label: 'codex', bin, env: CODEX_ENV, argv: () => buildCodexArgs(model, bin), stdin: codexStdin, parse: parseCodexOutput, graceMs, drainMs });
}
