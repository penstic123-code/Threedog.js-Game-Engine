// Native check game for the generator hot swap: makes a cell, rewrites the helper picture/lib/count.js and then the kind picture/gen/tiles.js while running (--dev),
// waits for engine.hot to swap each time and makes the cell again. The files are put back at the end.
//   node bin/run.mjs examples/gen-hot-game --headless --dev --frames 1
import { readFileSync, writeFileSync } from 'node:fs';
import { gen } from 'threedog';
import { runGame } from 'threedog-native/core';
import gens from 'virtual:threedog-gen';

const file = rel => new URL(rel, import.meta.url);
const original = { lib: readFileSync(file('picture/lib/count.js'), 'utf8'), kind: readFileSync(file('picture/gen/tiles.js'), 'utf8') };
await runGame({ saveKey: 'gen-hot-game', streaming: true, picture: false, quality: { rt: false, upscaler: 'off' } }, async engine => {
  engine.use(gen({ seed: 5 }));
  engine.gen.add(gens);

  const points = async () => (await engine.gen.get('tiles', [1, -2])).xs.length;
  const state = () => `bundled=${!!engine.gen._kinds.tiles[Symbol.for('threedog.gen')]?.bundled} lane=${engine.threads.lane({ name: 'gen' }).describe().where}`;
  const swapTo = async (path, text) => { const swapped = engine.hot.waitForSwap('gen', 15000); writeFileSync(file(path), text); await swapped; };
  try {
    const out = [await points()];
    await swapTo('picture/lib/count.js', original.lib.replace('POINTS = 4', 'POINTS = 6'));   // a helper the kind imports
    out.push(await points());
    await swapTo('picture/gen/tiles.js', original.kind.replace('Float32Array(POINTS)', 'Float32Array(POINTS + 1)'));   // the kind itself
    out.push(await points());
    console.log(`gen-hot-game points=${out.join(',')} ${state()} swaps=${engine.gen.lastSwap ? 'yes' : 'no'}`);
  } finally {
    writeFileSync(file('picture/lib/count.js'), original.lib);
    writeFileSync(file('picture/gen/tiles.js'), original.kind);
  }
});
