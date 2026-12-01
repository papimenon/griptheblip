import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface LogLine {
  k: string;
  [key: string]: unknown;
}

/** Append-only JSONL log: every line is kept in memory and (optionally) appended to a file. */
export class EventLog {
  readonly lines: LogLine[] = [];

  constructor(private readonly file: string | null) {
    if (file) mkdirSync(dirname(file), { recursive: true });
  }

  append(line: LogLine): void {
    this.lines.push(line);
    if (this.file) appendFileSync(this.file, JSON.stringify(line) + '\n');
  }

  toJsonl(): string {
    return this.lines.map((l) => JSON.stringify(l)).join('\n') + '\n';
  }
}
