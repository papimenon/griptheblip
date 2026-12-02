import { appendFileSync, mkdirSync } from 'node:fs';
import { existsSync, realpathSync } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';

export const CODE_RE = /^[A-Za-z0-9_-]{1,16}$/;

/** data/transcripts/<name>-<code>.log. The join code is validated and the resolved path must stay inside `base`. */
export function transcriptPath(name: string, code: string, base = resolve('data/transcripts')): string {
  if (!CODE_RE.test(code)) throw new Error('invalid join code (only letters, digits, _ and - are allowed)');
  const safe = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'player';
  const file = resolve(base, `${safe}-${code}.log`);
  if (!file.startsWith(resolve(base) + sep)) throw new Error('transcript path escapes data/transcripts');
  return file;
}

/** Appends lines to `file` (created lazily), optionally echoing them. */
export function fileTranscript(file: string, verbose = false): (line: string) => void {
  let made = false;
  return (line) => {
    if (!made) {
      mkdirSync(dirname(file), { recursive: true });
      made = true;
    }
    appendFileSync(file, line + '\n');
    if (verbose) console.log(line);
  };
}

/** Resolves a user-supplied transcript path and requires it to stay under `base` (symlinks in existing parents included). */
export function confineTranscript(file: string, base = resolve('data/transcripts')): string {
  const real = (p: string) => (existsSync(p) ? realpathSync(p) : p);
  const root = real(resolve(base));
  const abs = resolve(file);
  const parent = real(dirname(abs));
  if (!parent.startsWith(root + sep) && parent !== root) throw new Error('--transcript must stay inside data/transcripts');
  if (!abs.startsWith(resolve(base) + sep)) throw new Error('--transcript must stay inside data/transcripts');
  return abs;
}
