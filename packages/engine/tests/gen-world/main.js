// Gen world test page: engines with terrain + world + gen (+ content) over the procedural town or a small test kind, for specs/gen-world.mjs: generated gameplay entities as world records,
// release / rebase / orphans, designer overrides.
import gens from 'virtual:threedog-gen';
import { createEngine, gen, world, THREE } from '../../index.js';
import { content } from '@threedog/kits/rpg';
import { terrain } from '@threedog/kits/open-world';
import packs from '../../examples/procedural-town/models.js';

/**
 * A kind with three entities in every cell (a gate, a chest, a bed), no picture: what the lifecycle tests need. The gate's type and extra entities are written into the source of
 * run (a module object that is not from virtual:threedog-gen is keyed by the text of run), so "the generator changed the door type" is a new module with new text, as an edit would be.
 * ctx.apply is the designer's override hook.
 */
const yard = (type = 'wood', extra = []) => ({
  name: 'yard', cell: 64, show: { distance: 100 },
  run: new Function('return ' + String(function run(ctx) {
    const c = ctx.cell, ents = [];
    for (const [anchor, kind, def] of [['gate', 'yardGate', { type: TYPE, open: false }], ['chest', 'yardChest', { gold: 3 }], ['bed', 'yardBed', {}], ...EXTRA]) {
      const e = ctx.apply(anchor, { anchor, kind, position: [c.x0 + 8 + ents.length * 16, 2, c.z0 + 8], ...def });
      if (e) ents.push(e);
    }
    return { entities: ents };
  }).replace('TYPE', JSON.stringify(type)).replace('...EXTRA', '...' + JSON.stringify(extra)))(),
});

/** A throwaway engine: the real-time loop (headless: true advances only when stepped) over gentle ground with world, gen and content; kinds: the town's by default, or a list / null */
function make({ headless = false, threads = false, saveKey = 'gen-world', view = 160, kinds = gens, height = (x, z) => 3 + Math.sin(x * 0.01) * 2 + Math.cos(z * 0.013) * 2 } = {}) {
  const E = createEngine({ canvas: document.createElement('canvas'), headless, ui: { loading: false }, urlState: false, pauseOnBlur: false, saveKey, ...(threads ? {} : { threads: false }) });
  E.use(terrain({ height, viewDistance: view }), world({ radius: 60 }), gen({ seed: 5 }), content());
  E.assets.manifest(packs);
  // the far stand-in kinds are tests/gen-town's business (no hlod here to draw them)
  if (kinds) E.gen.add(Object.fromEntries(Object.entries(kinds).filter(([, k]) => k.engine !== 'proxy')));
  return E;
}
/** Resolve after n frames of this engine's own loop */
const frames = (E, n) => new Promise(r => { let k = 0; const h = E.onFrame(() => { if (++k >= n) { h.remove(); r(); } }); });
window.threedogGenWorld = { createEngine, make, frames, yard, THREE, gens };
window.engine = createEngine({ canvas: document.getElementById('view'), headless: true, ui: { loading: false }, urlState: false, saveKey: 'gen-world-test' });
window.engine.start();
