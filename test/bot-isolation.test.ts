import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = resolve(__dirname, '..');
const botFiles = readdirSync(join(root, 'src/bot')).filter((f) => f.endsWith('.ts')).map((f) => join('src/bot', f));
const runner = 'scripts/bot-agent.ts';
const read = (f: string) => readFileSync(join(root, f), 'utf8');

const importsOf = (src: string): string[] =>
  [...src.matchAll(/(?:^|\n)\s*(?:import|export)\s[^;]*?from\s+['"]([^'"]+)['"]/g)].map((m) => m[1] as string).concat([...src.matchAll(/import\(\s*['"]([^'"]+)['"]\s*\)/g)].map((m) => m[1] as string));

describe('the bots only use what an agent can perceive', () => {
  it('src/bot never imports the engine, the server or the shared game config/types', () => {
    expect(botFiles.length).toBeGreaterThanOrEqual(4);
    for (const f of botFiles) {
      for (const spec of importsOf(read(f))) {
        expect(spec, `${f} imports ${spec}`).toMatch(/^\.\/[a-zA-Z]+$/); // siblings inside src/bot only, no node: or package imports either
      }
    }
  });

  it('the runner only imports src/bot, node builtins and (lazily, for --strategy llm) its sibling LLM runner', () => {
    for (const spec of importsOf(read(runner))) expect(spec, `${runner} imports ${spec}`).toMatch(/^(node:[a-z/]+|\.\.\/src\/bot\/[a-zA-Z]+|\.\/llm-player)$/);
  });

  it('the in-match code path calls only the seven agent verbs', () => {
    const src = read(runner);
    const urls = [...src.matchAll(/\$\{[^}]*baseUrl\}(\/[^`'"]*)/g)].map((m) => m[1] as string);
    // '/?spectate=' is only the link the --create CLI prints for a human to open; the bots never fetch it
    expect(new Set(urls)).toEqual(new Set(['/api/matches', '/api/agent/${tool}', '/?spectate=${m.spectatorToken}\\n']));
    const verbs = new Set([...src.matchAll(/call\(\s*'([a-z_]+)'/g)].map((m) => m[1]));
    expect([...verbs].sort()).toEqual(['join_match', 'leave_match', 'observe', 'press', 'register_agent', 'say', 'wait_for_update']);
    // the only use of POST /api/matches is the host-side createMatch helper (--create), never the bot loops
    const loops = src.slice(src.indexOf('async function playScripted'), src.indexOf('function parseArgs'));
    expect(loops).not.toMatch(/\/api\/matches|spectat|\/log|replay|seed/i);
  });

  it('the bot sources do not mention server-side secrets (seed, mapping, log endpoints, spectator data)', () => {
    for (const f of botFiles) {
      const code = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      expect(code, f).not.toMatch(/\bseed\b|spectat|\.jsonl|\/api\/|GameConfig|buildConfig|PRESETS|holdToWinMs/i);
    }
  });

  it('lint: the exploring bot sources name no preset and no hold-time/size constants (a coarse check only: that discovery really depends on evidence is tested in explorer.test.ts)', () => {
    for (const f of ['src/bot/explorer.ts', 'src/bot/perception.ts', 'src/bot/chatproto.ts']) {
      const code = read(f).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
      // no square size, blip speed, hold time, preset names
      expect(code, f).not.toMatch(/\b(5000|holdTime|easy|standard|hard)\b/);
      expect(code, f).not.toMatch(/\b(18|26|12|30)\s*\/\s*2\b/);
    }
  });
});
