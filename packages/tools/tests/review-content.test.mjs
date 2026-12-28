import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { pathToFileURL } from 'node:url';
import { pullSystem } from '../lib/lib-system.mjs';

async function pull(source, inspect = false) {
  const root = mkdtempSync(join(tmpdir(), '3dog-content-'));
  try {
    const dir = join(root,'system'), game = join(root,'game'), file = join(game,'content','index.js');
    mkdirSync(dir);
    mkdirSync(join(game,'content'), { recursive: true });
    writeFileSync(join(root,'package.json'), '{"type":"module"}');
    writeFileSync(join(dir,'system.json'), '{"module":"main.js","content":"data.js"}');
    writeFileSync(join(dir,'main.js'), 'export default () => {};');
    writeFileSync(join(dir,'data.js'), 'export default {items:{newItem:2}};');
    writeFileSync(file, source);
    const result = await pullSystem({ name:'tide', dir },game,{ plugText: () => '' });
    const text = readFileSync(file,'utf8');
    const value = !inspect || text === source ? null : (await import(pathToFileURL(file).href+'?after')).default;
    return { text, note: result.contentNote, value };
  } finally { rmSync(root, { recursive: true, force: true }); }
}

export const name = 'lib content merge: preserve existing keys and refuse ambiguous edits';

export async function run({ check }) {
  for (const prop of ['items : old', "'items': old", 'items: { own: "{" }', 'items: { own: "}" }']) {
    const { value } = await pull('const old = {own:"{"}; export default { '+prop+' };', true);
    check('preserves both sections for '+prop, value?.items.own === (prop.includes('"}"') ? '}' : '{') && value.items.newItem === 2);
  }
  for (const source of ['export default { ...{items:{own:1}} };', 'export default { ["items"]: {} };',
    'export default { items:{}, items:{} };', 'const tide = 1; export default { tide };']) {
    const { text, note } = await pull(source);
    check('preserves ambiguous source and gives manual instructions: '+source, text === source && /merge its sections/.test(note));
  }
}
