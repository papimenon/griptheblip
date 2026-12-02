import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, writeSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

export const CODE_RE = /^[A-Za-z0-9_-]{1,16}$/;

const DEFAULT_BASE = () => resolve('data/transcripts');

/** data/transcripts/<name>-<code>.log. The join code is validated and the resolved path must stay inside `base`. */
export function transcriptPath(name: string, code: string, base = DEFAULT_BASE()): string {
  if (!CODE_RE.test(code)) throw new Error('invalid join code (only letters, digits, _ and - are allowed)');
  const safe = name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 40) || 'player';
  const file = resolve(base, `${safe}-${code}.log`);
  if (!file.startsWith(resolve(base) + sep)) throw new Error('transcript path escapes data/transcripts');
  return file;
}

/** Lexical check: the resolved path must be strictly inside `base`. (Symlinks are handled by openTranscript.) */
export function confineTranscript(file: string, base = DEFAULT_BASE()): string {
  const abs = resolve(file);
  if (!abs.startsWith(resolve(base) + sep)) throw new Error('--transcript must stay inside data/transcripts');
  return abs;
}

const isLink = (p: string): boolean => {
  try {
    return lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

export interface Transcript {
  (line: string): void;
  close(): void;
}

/**
 * Opens `file` for appending, refusing any symlink escape:
 *  - `base` (data/transcripts) and its parent must not be symlinks;
 *  - every directory between `base` and the file is checked with lstat, created one level at a time (non-recursive
 *    mkdir), and must be a real directory (a symlink anywhere on the way is rejected) that realpath()s inside `base`;
 *  - the file is opened once with O_NOFOLLOW|O_APPEND|O_CREAT and all writes go through that descriptor, then the
 *    descriptor is checked to be the very file the path now names (no validate-then-reopen race).
 * Throws before any content is written; callers do this before any network call.
 *
 * KNOWN LIMITATION (not fixed, no native code): O_NOFOLLOW protects only the last path component and Node's fs has no
 * descriptor-relative traversal, so a local attacker who can swap data/transcripts ancestors concurrently with this call
 * could still redirect the write. The threat model is a local attacker with write access to the project's data
 * directory, who already owns the process's files; the checks above are defense in depth, not a sandbox.
 */
export function openTranscript(file: string, base = DEFAULT_BASE(), verbose = false): Transcript {
  const root = resolve(base);
  const abs = confineTranscript(file, root);
  if (isLink(dirname(root)) || isLink(root)) throw new Error('transcript directory must not be a symlink');
  mkdirSync(root, { recursive: true });
  if (isLink(root)) throw new Error('transcript directory must not be a symlink');
  const realRoot = realpathSync(root);
  const inside = (p: string) => p === realRoot || p.startsWith(realRoot + sep);
  let cur = root;
  for (const part of relative(root, dirname(abs)).split(sep).filter(Boolean)) {
    cur = join(cur, part);
    if (isLink(cur)) throw new Error('transcript path contains a symlink');
    if (!existsSync(cur)) mkdirSync(cur);
    if (isLink(cur) || !lstatSync(cur).isDirectory()) throw new Error('transcript path contains a symlink or non-directory');
    if (!inside(realpathSync(cur))) throw new Error('transcript path escapes data/transcripts');
  }
  if (isLink(abs)) throw new Error('transcript file is a symlink');
  const fd = openSync(abs, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const st = fstatSync(fd);
    const now = lstatSync(abs);
    if (!st.isFile() || now.isSymbolicLink() || now.ino !== st.ino || now.dev !== st.dev || !inside(realpathSync(abs))) throw new Error('transcript path changed while opening');
  } catch (e) {
    closeSync(fd);
    throw e;
  }
  let closed = false;
  const write = ((line: string) => {
    if (!closed) writeSync(fd, line + '\n');
    if (verbose) console.log(line);
  }) as Transcript;
  write.close = () => {
    if (!closed) {
      closed = true;
      closeSync(fd);
    }
  };
  return write;
}
