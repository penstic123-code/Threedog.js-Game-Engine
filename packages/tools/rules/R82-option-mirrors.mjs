// R82 option mirrors: a runtime property that repeats a module option (same module, same name: `rigid({ gravity })` and `engine.rigid.gravity`) is public only when a recipe
// teaches writing or reading it at run time (`rigid.gravity`, `engine.rigid.gravity = ...`). Every other copy is two names for one number, and the second one only gives an AI a
// way to write a value that nothing re-reads. Fix: mark the property `@internal` in its JSDoc (a hand-written declaration: delete it from the interface), or teach it in a recipe.
//   Engine repository only. Which names are mirrors comes from api-count.mjs (publicItems: the declared module APIs and module options).
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { publicItems } from '../api-count.mjs';
import { ENGINE } from '../paths.mjs';

// Same name, but a live value on purpose (not audited as mirrors; each stays until its owner decides): name -> why
const LIVE = {
  'terrain.viewDistance': 'the quality row writes it while the game runs',
  'terrain.density': 'the quality row writes it while the game runs',
  'colliders.cameraOcclusion': 'a game switches what the camera checks while it runs',
  'inventory.action': 'the handler the op reads, replaceable at run time',
  'nav.crowd': 'the Recast object itself (the audit merges the nav.* Recast objects into nav.recast)',
  'calendar.hoursPerDay': 'the live clock definition',
  'calendar.seasons': 'the live season table',
  'weather.types': 'the live weather table every game reads',
  'net.role': 'the negotiated role (host, client), not the option (auto)',
};

export default {
  id: 'R82', title: 'Runtime properties that only repeat a module option are not public', game: false,
  run() {
    const items = publicItems();
    const options = new Set(items.filter(i => i.group === 'module options').map(i => i.name));
    const dir = join(ENGINE, 'docs/recipes');
    const docs = readdirSync(dir).filter(n => n.endsWith('.md')).map(n => readFileSync(join(dir, n), 'utf8')).join('\n');
    const out = [];
    for (const i of items) {
      if (i.group !== 'module APIs' || !options.has(i.name) || LIVE[i.name]) continue;
      const [parent, leaf] = i.name.split('.').slice(-2);
      // taught: the recipes write it as a property of the module (rigid.gravity), not as an option key
      if (new RegExp(`\\b${parent}\\??\\.${leaf}\\b`).test(docs)) continue;
      out.push({ level: 'error', file: i.decl, line: 1, msg: `${i.name} is a runtime copy of the option ${i.name} and no recipe teaches it`,
        fix: 'mark the property @internal (a hand-written declaration: delete it), or teach it in a recipe; the option stays' });
    }
    return out;
  },
};
