// Post chain on WebGPU (docs/plans/done/2026-11-03-webgpu-phase2.md §7 step 7): render/PostFX.js runs the same effect list through RenderPipeline
// (render/fx/postWebGPU.tsl.js) on a WebGPURenderer (WebGL2 backend). A guard: the four slots keep their order with tone mapping placed by hand
// (ldr / final effects color the tone-mapped image), lut and a game tone stage give the same pixels, bloom and vignette look the same on both backends (screenshot mean within 3%: bloom is not
// compared pixel by pixel, UnrealBloomPass and bloom() blur differently; outline and dof are the engine's GLSL ported step by step), an effect with only a three.js Pass fails by name with the node: form,
// and post.take() stops the engine rebuilding the chain.
export const specs = [
  {
    name: '[guard] post on WebGPU: slot order around renderOutput, bloom / vignette / outline / dof match WebGL (mean < 3%), lut and a game tone stage match per pixel, create-only Pass fails by name, manual() stops rebuilds',
    url: '/tests/post-webgpu/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.postWebGPU());
      console.log('  post webgpu numbers:', JSON.stringify(r));
      for (const [n, c] of Object.entries(r.direct))
        check(`no effects (straight to the canvas), ${n}: chain inactive and frame drawn`, !c.active && c.gpu > 0, JSON.stringify(c));
      const pa = r.parity;
      check('baseline: chain on with a no-op effect draws a non-black picture', pa.base.gpu > 10, JSON.stringify(pa.base));
      for (const n of ['bloom', 'vignette'])
        check(`${n}: effect changes the mean (> 3%)`, pa[n].effectGPU > 3, JSON.stringify(pa[n]));
      const fxOk = c => c.effectGPU > 0.5;
      for (const [n, c] of Object.entries(r.outline))
        check(`outline ${n}: lines drawn on WebGPU`, fxOk(c), JSON.stringify(c));
      check('a number param set to a Color rebuilds, it does not throw', r.colorParam === '', r.colorParam);
      check('outline offLayer: the exempt sphere loses its lines (less change than without the mask)',
        r.outline.offLayer.effectGPU < r.outline.depth.effectGPU - 0.2, JSON.stringify(r.outline.offLayer));
      check('dof: blur visible on WebGPU', fxOk(r.dof), JSON.stringify(r.dof));
      const exact = c => c.effectGPU > 1;
      for (const [n, c] of Object.entries(r.lut))
        check(`lut ${n}: grading visible on WebGPU`, exact(c), JSON.stringify(c));
      for (const [n, c] of Object.entries(r.tone))
        check(`tone slot ${n}: a game tone stage replaces the default curve`, exact(c), JSON.stringify(c));
      check('ao: GTAONode builds on the scene pass depth and renders on WebGPU (picture a little darker)',
        pa.ao.darkerGPU, JSON.stringify(pa.ao));
      check('four slots in order: scene effect, hdr (bloom), output (tone mapping), ldr by order (chromatic lut vignette grain), final',
        r.order.join(',') === 'pixelScene,bloom,output (tone mapping),chromatic,lut,vignette,grain,finalTag', r.order.join(','));
      const g = r.graph;
      check('the node graph: bloom is under renderOutput, the ldr effects (vignette, lut) are outside it', g.renderOutput && g.bloomUnder && g.vigInGraph && g.vigAfter && g.lutAfter, JSON.stringify(g));
      check('post.object() on WebGPU is { pipeline, scenePass }, with outputColorTransform off (renderOutput placed by hand)',
        r.object.pipeline && r.object.scenePass && r.object.manualOutput, JSON.stringify(r.object));
      check('a number param writes its uniform (no pipeline rebuild)', r.live.same && Math.abs(r.live.value - 0.7) < 1e-6, JSON.stringify(r.live));
      check('a param the effect reads as a plain value (ctx.params in node()): set() changes the picture (about x2)',
        r.plainParam.gpu.ratio > 1.7 && r.plainParam.gpu.ratio < 2.2, JSON.stringify(r.plainParam));
      check("a three.js Pass (or an effect with only create()) throws on WebGPU naming it, with the node: form and the post-effect code",
        r.onlyCreate.includes('EffectComposer Pass') && r.onlyCreate.includes('node: (input, ctx)') && r.onlyCreate.includes('[post-effect]')
        && r.createOnly.includes('x is a node function') && r.createOnly.includes('[post-effect]') && r.onlyCreateGone, JSON.stringify([r.onlyCreate, r.createOnly]));
      check('a node() that throws in a rebuild leaves nothing added and the chain rebuilt: effects built, scene pass back to no extra buffers, picture drawn',
        r.rollback.failed.includes('bad node') && r.rollback.gone && r.rollback.built && r.rollback.buffers === '' && r.rollback.lit, JSON.stringify(r.rollback));
      check('the removed fuse form throws naming the node form', r.glslFuse.includes('node function') && r.glslFuse.includes('[post-effect]'), r.glslFuse);
      const scale = r.scaleRollback;
      check('rejected upscale keeps the old effect, resolution and pixels', scale.scaleError.includes('scale refused')
        && scale.ratio === 1 && scale.marked === 1 && scale.same && scale.scale === 1 && scale.pass === 1 && scale.disposed === 1
        && scale.originalMean > 1 && Math.abs(scale.originalMean - scale.recoveredMean) < 1, JSON.stringify(scale));
      check('retry replaces the old stage and releases each owner once', scale.rebuilt && scale.resized && scale.retry === 0.75
        && scale.afterRetry === 2 && scale.afterDispose === 3, JSON.stringify(scale));
      const rm = r.removal;
      check('refused removal keeps both stages without rebuilding a single-use node', rm.refusal.includes('rebuild refused')
        && rm.intact && rm.builds === 1 && rm.releases === 0 && rm.beforeRemove > 1
        && Math.abs(rm.restored - rm.beforeRemove) < 1, JSON.stringify(rm));
      check('same handle retries removal and frees the single-use stage once', rm.gone && rm.releasesOnRetry === 1
        && rm.retry > rm.beforeRemove + 5 && Math.abs(rm.retry - r.recovery.base) < 1, JSON.stringify(rm));
      const back = r.recovery;
      check('a rejected parameter is not replayed after a level switch', back.paramError.includes('rebuild refused')
        && back.mode === 'full' && back.base > 1 && back.low < back.base * 0.7 && Math.abs(back.high - back.base) < 1, JSON.stringify(back));
      check('a reentrant build adds no orphan handles', back.nested.includes('building') && back.clean, JSON.stringify(back));
      check('refused hand-back keeps the game writer and the same handle retries', back.handbackError.includes('rebuild refused')
        && back.failedOwner === 'manual:game' && back.owner === 'engine' && Math.abs(back.retried - back.base) < 1, JSON.stringify(back));
      check('gpu: post.take() keeps the built chain through a chain change (writer manual:game); the handle remove() rebuilds it',
        r.manual.gpu.kept && r.manual.gpu.rebuilt && r.manual.gpu.writer === 'manual:game', JSON.stringify(r.manual.gpu));
    },
  },
];
