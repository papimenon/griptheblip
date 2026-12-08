// Bundles the server (single Node ESM file) and the browser client with esbuild.
import { build } from 'esbuild';
import { cpSync, mkdirSync } from 'node:fs';

const target = process.argv[2] ?? 'all';

if (target === 'server' || target === 'all') {
  await build({
    entryPoints: ['src/server/index.ts'],
    outfile: 'dist/server.js',
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node20',
    packages: 'external',
    // the server bundles scripts/bot-agent.ts for its house bots; the bot CLI's lazy LLM runner is never used there
    external: ['./llm-player'],
    sourcemap: true,
  });
}

if (target === 'client' || target === 'all') {
  mkdirSync('dist/public', { recursive: true });
  await build({
    entryPoints: { app: 'src/client/main.ts', replay: 'src/client/replay.ts', leaderboard: 'src/client/leaderboard.ts', showcase: 'src/client/showcase.ts' },
    outdir: 'dist/public',
    bundle: true,
    platform: 'browser',
    format: 'esm',
    target: 'es2022',
    sourcemap: true,
  });
  cpSync('public', 'dist/public', { recursive: true });
}
console.log(`built ${target}`);
