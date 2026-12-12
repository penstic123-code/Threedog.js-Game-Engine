// Native check game: loads picture/gen through virtual:threedog-gen and prints what engine.gen made.
//   node bin/run.mjs examples/gen-game --headless --frames 3
import { createEngine, gen } from 'threedog';
import gens from 'virtual:threedog-gen';

const engine = createEngine({ saveKey: 'gen-game' });
engine.use(gen({ seed: 5 }));
engine.gen.add(gens);
const a = await engine.gen.get('tiles', [1, -2]);
const b = await engine.gen.get('tiles', [1, -2]);
const d = engine.describe().gen;
console.log(`gen-game kinds=${Object.keys(gens).join(',')} cell=${a.cx},${a.cz} points=${a.xs.length} same=${a.xs.every((v, i) => v === b.xs[i])} bundled=${gens.tiles && !!gens.tiles[Symbol.for('threedog.gen')]?.bundled} lane=${engine.threads.lane({ name: 'gen' }).describe().where} runs=${d?.runs ?? d?.stats?.runs}`);
