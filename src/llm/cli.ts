import { spawn } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface CliRun {
  text: string;
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
}
/** Runs one headless model call. Injectable so the JSON-action protocol is testable without the CLI. */
export type CliRunner = (prompt: string, system: string, signal: AbortSignal) => Promise<CliRun>;

/** Hard cap on the BYTES a child may write to stdout (counted on the raw Buffers); more is a failure, not unbounded memory. */
export const MAX_CLI_OUTPUT = 4_000_000;
/** stderr is only kept for error messages: the first 10 000 bytes are retained, the rest is discarded without failing the call. */
export const MAX_CLI_STDERR = 10_000;

/** Environment variables every child may inherit (no credentials). */
const BASE_ENV = ['PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'TERM', 'TZ', 'LANG', 'TMPDIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME', 'XDG_STATE_HOME', 'XDG_RUNTIME_DIR', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY', 'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS'];
/** Extra variables each CLI strictly needs for its own authentication/config. Nothing else (other vendors' keys, game keys) is passed. */
export const CLAUDE_ENV = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR'];
export const CODEX_ENV = ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'CODEX_HOME'];

/** Explicit allowlist: the child gets BASE_ENV, LC_*, and the named extras, nothing inherited implicitly. */
export function buildChildEnv(extra: readonly string[] = [], src: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const allowed = new Set([...BASE_ENV, ...extra]);
  for (const [k, v] of Object.entries(src)) if (v !== undefined && (allowed.has(k) || k.startsWith('LC_'))) out[k] = v;
  return out;
}

export interface CliSpec {
  /** vendor name for error messages ("claude", "codex") */
  label: string;
  bin: string;
  /** extra env var names this CLI needs (see CLAUDE_ENV / CODEX_ENV); everything outside the allowlist is dropped */
  env?: readonly string[];
  argv(prompt: string, system: string): string[];
  /** what is written to the child's stdin */
  stdin(prompt: string, system: string): string;
  /** turns the child's complete stdout into a result; may throw (reported as unparseable output) */
  parse(stdout: string): CliRun;
  graceMs?: number;
  drainMs?: number;
  maxOutput?: number;
}

/**
 * Spawns a headless model CLI in an empty temp dir. The child runs in its own process group; on abort it gets SIGTERM and,
 * after `graceMs`, SIGKILL, both to the whole group even if the parent already exited. The promise settles immediately on
 * abort, pipes are destroyed, stdin errors (EPIPE from an early-exiting child) become an ordinary rejection, the parent's
 * exit is handled independently of pipe close, stdout is capped at `maxOutput` bytes, and the child gets an allowlisted
 * environment (see buildChildEnv), not the parent's.
 */
export function spawnCliRunner(spec: CliSpec): CliRunner {
  const { label, bin, graceMs = 2000, drainMs = 200, maxOutput = MAX_CLI_OUTPUT } = spec;
  const cwd = mkdtempSync(join(tmpdir(), 'gtb-llm-cli-'));
  return (prompt, system, signal) =>
    new Promise<CliRun>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
      const child = spawn(bin, spec.argv(prompt, system), { cwd, env: buildChildEnv(spec.env), stdio: ['pipe', 'pipe', 'pipe'], detached: true });
      const outChunks: Buffer[] = [];
      let outBytes = 0;
      let out = ''; // decoded once, at the end (multibyte characters can straddle chunks)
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
        if (code !== 0) return fail(new Error(`${label} exited ${code}: ${err.slice(0, 300)}`));
        out = Buffer.concat(outChunks).toString('utf8');
        let r: CliRun;
        try {
          r = spec.parse(out);
        } catch {
          return fail(new Error(`${label} gave unparseable output: ${out.slice(0, 200)}`));
        }
        settled = true;
        cleanup();
        resolve(r);
      };
      const onAbort = () => fail(signal.reason ?? new Error('aborted'));
      signal.addEventListener('abort', onAbort, { once: true });
      child.stdout.on('data', (d: Buffer) => {
        outBytes += d.length;
        if (outBytes > maxOutput) return fail(new Error(`${label} output exceeded ${maxOutput} bytes`));
        outChunks.push(d);
      });
      child.stderr.on('data', (d: Buffer) => {
        if (err.length < MAX_CLI_STDERR) err += d.subarray(0, MAX_CLI_STDERR - err.length).toString('utf8');
      });
      child.stdin.on('error', (e) => fail(new Error(`${label} stdin failed: ${e.message}`)));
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
      child.stdin.end(spec.stdin(prompt, system));
    });
}
