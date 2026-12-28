// Procedural generation module -> engine.gen: generator kinds declared as pure modules, read per cell, keyed so that only what really changed is generated again.
//   import gens from 'virtual:threedog-gen';        // the dev / build plugin lists picture/gen/*.js (static imports, so the gen worker bundles them and their helpers)
//   engine.use(terrain({ ... }), gen({ seed: 7 }));
//   engine.gen.add(gens);                         // or one module: engine.gen.add(gens.district)
//   const lots = await engine.gen.get('district', [2, -1]);
// A kind: export default { name, cell?, inputs?: { layout: 'townLayout', ground: { from: 'terrain', reach: 8 } }, params?, run(ctx) } returning plain objects and typed arrays.
// run must read only ctx (ctx.rng / ctx.rngFor(id), ctx.cell, ctx.in, ctx.params, ctx.lod): no Math.random, clock or globals (threedog check, rule R84; engine.gen.verify).
// Generation runs on the 'gen' lane of engine.threads (the one worker budget); the same handler runs on the main thread when there is no worker.
import { readParams, keysSchema } from '../../core/base/params.js';
import { Gen } from './Gen.js';
import { codedError } from '../../core/base/errorHints.js';
import { holdProtos } from '../../core/assets/namedModel.js';

const GEN_PARAMS = keysSchema(['seed'], { seed: 1 }, { seed: { type: 'number', default: 1, desc: 'world seed: every instance seed is hash(seed, kind, cell, lod)' } });

/** The content/gen.js section: designer overrides of generated things (Gen.override), part of the key of the instance each one names */
const GEN_CONTENT = {
  desc: "designer overrides of generated things (list of { id: 'kind:cx,cz:anchor', set: { fields } } or { id, remove: true }); the generator applies them with ctx.apply",
  validate(d, { engine: e }) {
    if (!Array.isArray(d)) throw codedError('content-misuse', 'content gen: write a list of { id, set } / { id, remove: true } entries');
    const seen = new Set();
    for (const x of d) { if (seen.has(x?.id)) throw codedError('content-misuse', `content gen: two entries for ${x.id}: one override per generated thing`); seen.add(x?.id); }
    e.gen.checkOverrides(d);
  },
  undo: (d, { engine: e }) => e.gen.overridePoint(),
  commit(d, { engine: e }) { e.gen.override(d); },
};

/**
 * Procedural generation graph -> engine.gen (add kinds, get outputs per cell, verify determinism). Reads the terrain module when installed (a kind input 'terrain').
 * @param {{ seed?: number }} [opts]
 * @returns {import('../../types/core').ModuleDef<Gen>}
 * @example engine.use(gen({ seed: 7 })); engine.gen.add(gens);
 * @experimental
 */
export function gen(opts = {}) {
  const o = readParams('gen', GEN_PARAMS, opts);
  let G = null;
  return {
    content: { gen: GEN_CONTENT }, name: 'gen', skipKind: 'none', type: 'world', label: 'Procedural generation', stage: 'ground', optional: ['terrain', 'world'], params: GEN_PARAMS, options: o,
    noSkip: 'generation is a pure function of seed, code and inputs; nothing accumulates over time',
    install(e, ctx) {
      e.i18n.set({ 'zh-CN': { 'module.gen': '程序化生成' }, en: { 'module.gen': 'Procedural generation' } });
      G = new Gen(e, { seed: o.seed ?? 1 });
      ctx.track(holdProtos(e, G));   // the part models the visible kinds ask for (protoOf) go back when the module is removed
      if (e.stream) ctx.ground.addColliders((x, z, range, fn) => G.forEachCollider(x, z, range, fn));   // collision and path planning see the buildings
      ctx.stream?.addReadyCheck('gen', s => G.readyAt(s));
      // a part model's generator changed (hot swap): the stand-ins that merged it are made again
      ctx.track(e.assets.onSwap(async () => { await G.partsChanged(); return {}; }));
      return G;
    },
    frame(dt, e) { if (e.stream) G.update(e.stream.sources(), e.camera); },
    // The first GI compile needs the nearby generated geometry. Stream.ready only
    // counts registered builds, so it can be true before the generator mounts a roof.
    // Reuse the generator's near-ring check, never wait for distant stand-ins.
    isReady(e) {
      if (!e.stream || e.ready || !e.gfx.gi?.autoOn || e.quality?.caps?.path === 'rays') return true;
      return e.stream.sources({ detail: 'full' }).every(s => G.readyAt(s));
    },
    describe() { return G.describe(); },
    dispose() { G.dispose(); },
  };
}

export const handRolled = 'none: a hand-written generator loop has no code shape to spot; the key rules (inputs hashed, early cutoff) are what gen adds';
