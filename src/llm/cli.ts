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

/** Hard cap on what a child may write to stdout/stderr; more than this is a bounded failure, not unbounded memory. */
export const MAX_CLI_OUTPUT = 4_000_000;

export interface CliSpec {
  /** vendor name for error messages ("claude", "codex") */
  label: string;
  bin: string;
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
 * exit is handled independently of pipe close, and output is capped at `maxOutput` bytes.
 */
export function spawnCliRunner(spec: CliSpec): CliRunner {
  const { label, bin, graceMs = 2000, drainMs = 200, maxOutput = MAX_CLI_OUTPUT } = spec;
  const cwd = mkdtempSync(join(tmpdir(), 'gtb-llm-cli-'));
  return (prompt, system, signal) =>
    new Promise<CliRun>((resolve, reject) => {
      if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
      const child = spawn(bin, spec.argv(prompt, system), { cwd, stdio: ['pipe', 'pipe', 'pipe'], detached: true });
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
        if (code !== 0) return fail(new Error(`${label} exited ${code}: ${err.slice(0, 300)}`));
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
        out += d;
        if (out.length > maxOutput) fail(new Error(`${label} output exceeded ${maxOutput} bytes`));
      });
      child.stderr.on('data', (d: Buffer) => {
        if (err.length < 10_000) err += d;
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
