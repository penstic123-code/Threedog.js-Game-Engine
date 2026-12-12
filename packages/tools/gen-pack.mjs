// threedog bake --gen [-w game] [--page /path/] (bake.mjs reads the line and calls genPack): the pack of generated outputs a release ships (gen/pack/, engine core/gen/pack.js).
// What it does: builds the game for release (its own tool build), serves that build statically, opens the game page, asks the running engine for every instance of the kinds that ship
// 'pack' or 'auto' (engine.gen.packRecords: the cells each kind names in `pack: { cells }`, a kind without cells once, everything they read on the way recorded too), then decides what ships
// (the kind's `ship`, `auto` by cost per byte), simplifies the far stand-ins that ship, and writes public/gen/pack/*.pack and index.json. `npm run build` copies public/ into the build.
// Why the release build and not the dev server: an instance key holds the height function's source text and the kind code hashes as the build has them, so only the build's own page
// makes keys the player's game will ask for. A kind whose keys did not change since the last bake keeps its files (the fingerprint in index.json); the rest are written again.
//   page: the page that creates the game's engine (default the game's /); it must have added the kinds (a test page may need `prepare`, run in the page first)
import { resolve } from 'node:path';
import { bakeGenPack } from './lib/genPack.mjs';

/** The pack of one workspace, written to its public/gen/pack. bake.mjs parses the line (-w, --page, --gpu / --software) and calls this @param {string} ROOT the workspace @param {string} pageUrl the page that creates the engine */
export async function genPack(ROOT, pageUrl) {
  const { withBrowser, buildAndPreview, newGamePage } = await import('./browser.mjs');
  const t0 = Date.now(), errors = [];
  let result = null;
  await withBrowser(async ({ base, launch }) => {
    const page = await newGamePage(await launch(), { errors });
    await page.goto(base + pageUrl);
    result = await bakeGenPack(page, resolve(ROOT, 'public/gen/pack'), { root: ROOT });
  }, { exitOnFail: true, server: () => buildAndPreview(ROOT, { kind: 'gen-pack' }) });
  for (const n of result.notes) console.log('  ' + n);
  for (const k of result.kept) console.log(`  unchanged  ${k}`);
  const size = [...Object.values(result.index.kinds)].flatMap(k => Object.values(k.regions)).length;
  console.log(`gen pack: ${size} region file(s) in public/gen/pack, ${result.written.length} written (${((Date.now() - t0) / 1000).toFixed(1)} s)`);
  if (errors.length) { console.log('Page errors:\n  ' + errors.join('\n  ')); process.exit(1); }
}
