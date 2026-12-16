import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const main = readFileSync(new URL('../src/client/main.ts', import.meta.url), 'utf8');

// No DOM environment here, so this guards the wiring that makes a fresh invite link (?code=XXXX, empty name) completable.
describe('fresh invite link: name entry on the code screen', () => {
  it('the code form has a slot for the name field and the name field starts in the lobby form', () => {
    const codeForm = html.slice(html.indexOf('id="code-form"'));
    expect(codeForm.slice(0, codeForm.indexOf('</form>'))).toContain('id="code-name-slot"');
    const lobby = html.slice(html.indexOf('id="lobby-form"'), html.indexOf('id="code-form"'));
    expect(lobby).toContain('id="name-field"');
    expect(lobby).toContain('id="name"');
  });
  it('showCodeEntry moves the name field onto the code screen and focuses it when empty; showStart restores it', () => {
    expect(main).toMatch(/code-name-slot'\)\.appendChild\(\$\('name-field'\)\)/);
    expect(main).toMatch(/nameValue\(\) === '' \? 'name' : 'code'/);
    expect(main).toMatch(/insertBefore\(\$\('name-field'\)/);
  });
});
