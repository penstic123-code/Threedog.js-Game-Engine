// An ordinary engine game for examples/pack-roundtrip-check.mjs: it imports `threedog`, one exported subpath (threedog/grid) and its generator kinds
// (virtual:threedog-gen, picture/gen) the way any game does and nothing from native, so it boots on the native runtime only when the launcher (bin/run.mjs, or a packed exe) set it up.
//   --save: sets the progress to a known state and saves it in slot 'roundtrip'; --load: loads that slot. Either way prints one line: roundtrip <json>,
//   with the points the 'points' kind made on the gen worker.
//   node bin/run.mjs examples/pack-roundtrip-game --headless --save --save-dir out/roundtrip-saves
import { createEngine, gen } from 'threedog';
import { sampleGrid } from 'threedog/grid';
import gens from 'virtual:threedog-gen';

const args = process.argv.slice(2);
const engine = createEngine({ saveKey: 'pack-roundtrip' });
engine.use(gen({ seed: 3 }));
engine.gen.add(gens);
const field = sampleGrid([0, 1, 2, 3], { width: 2, height: 2, size: [1, 1] });
const progress = { level: 0, height: 0 };
engine.saves.define('progress', { save: () => ({ ...progress }), load: d => Object.assign(progress, d) });
await engine.start();
if (args.includes('--save')) {
  Object.assign(progress, { level: 7, height: field(0.5, 0.5) });
  if (!await engine.saves.save('roundtrip')) throw new Error('save failed');
}
if (args.includes('--load') && !await engine.saves.load('roundtrip')) throw new Error('load failed');
const cell = await engine.gen.get('points', [2, 1]);
console.log(`roundtrip ${JSON.stringify({ ...progress, slots: engine.saves.list().map(s => s.slot), adapter: engine.renderer.backend.adapter ?? null, gen: { points: cell.xs.length, lane: engine.threads.lane({ name: 'gen' }).describe().where } })}`);
