/** Remove a manually added featured replay: npm run showcase:remove -- --id <matchId> [--out showcase] */
import { resolve } from 'node:path';
import { removeManual } from '../src/server/showcaseManual';

const arg = (k: string): string | undefined => {
  const i = process.argv.indexOf(`--${k}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
};
const id = arg('id');
if (!id) {
  console.error('usage: npm run showcase:remove -- --id <matchId> [--out showcase]');
  process.exit(2);
}
try {
  removeManual(resolve(arg('out') ?? 'showcase'), id);
  console.log(`removed ${id}`);
} catch (err) {
  console.error(`rejected: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}
