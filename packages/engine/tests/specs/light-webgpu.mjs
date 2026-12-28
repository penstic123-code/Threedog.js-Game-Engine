// Real-time light: the guards for the three-node effects of @threedog/post-effects (reflections, temporalAA). `node packages/tools/real-webgpu.mjs light-webgpu` runs the same specs on real WebGPU.
export const specs = [
  {
    name: '[guard] temporalAA stands in for MSAA, and the FXAA method has no samples; describe() says so',
    url: '/tests/light-webgpu/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.lightGI());
      check('describe() says temporalAA stands in for MSAA, and the real samples without it', r.antialias.samples === 0 && r.antialias.replacedBy === 'temporalAA' && r.aaText && r.msaa.samples === 4 && r.msaaText, JSON.stringify([r.antialias, r.msaa]));
      check('the FXAA method stands in for MSAA: no samples, describe() names fxaa', r.fxaa.samples === 0 && r.fxaa.replacedBy === 'fxaa', JSON.stringify(r.fxaa));
    },
  },
  {
    // 不许绕开: every reason an effect is held, without a GPU, so no run can skip them
    name: '[guard] effect held: a fake effect through WebGL2 backend, the swap to WebGLRenderer, a game that chose WebGL, forceWebGL',
    url: '/tests/light-webgpu/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.lightHeld()), c = r.cases;
      check('real WebGPU on a good tier: nothing held', c.runs === null, JSON.stringify(c));
            check('the game has it off: not held, whatever the device', c.gl2Off === null, c.gl2Off);
      check('the device has no WebGPU: says so', /this device has none/.test(c.webgl2), c.webgl2);
      check('forceWebGL: the game, not the device', /game chose WebGL2 \(forceWebGL/.test(c.forced), c.forced);
      check('a hold is said once in the console', r.lowNotes === 1, String(r.lowNotes));
    },
  },
  {
    // 不许绕开: asked of three's WGSL builder directly, so it runs with no WebGPU device. On D3D's FXC a compare sample with a screen derivative inside a loop
    // failed to compile ('FXC compile failed'), and every frame with it was invalid
    name: '[guard] a shadow map compare is written as textureSampleCompareLevel (no screen derivative), a mipmapped one and the patch switched off keep the call three writes',
    url: '/tests/light-webgpu/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.compareSnippets());
      check('a one-level depth texture: textureSampleCompareLevel with the same arguments', r.on.shadowMap === 'textureSampleCompareLevel( map, map_sampler, uv, ref )', r.on.shadowMap);
      check('a shadow map array (cascades) too', /^textureSampleCompareLevel\( map, map_sampler, uv, /.test(r.on.array), r.on.array);
      check('a compare texture with mipmaps keeps the derivative', /^textureSampleCompare\(/.test(r.on.mipmapped), r.on.mipmapped);
      check('listed in threePatches, and off() gives the call three writes back', r.listed && /^textureSampleCompare\(/.test(r.off), JSON.stringify([r.listed, r.off]));
    },
  },
  {
    // The reflection must consume the guide pass without adding beauty attachments.
    name: '[guard] reflections: a metal floor reflects a bright box, numbers change in place, follows metalness, order before bloom and temporalAA, the low level lowers it in place, remove leaves nothing',
    url: '/tests/light-webgpu/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.lightMirror());
      console.log('  reflection numbers:', JSON.stringify(r));
      check(`the floor under the box's mirror image is brighter with the effect (${r.under})`, r.under > 8, JSON.stringify(r));
      check('reflection guides stay out of beauty MRT', !r.buffers.includes('normal') && !r.buffers.includes('metalRough') && /metalness/.test(r.facts?.surfaces), JSON.stringify([r.buffers, r.facts]));
      check(`intensity 0 writes its uniform without a rebuild and the reflection goes (${r.live.under})`, r.live.same && Math.abs(r.live.under) < 2, JSON.stringify(r.live));
      check(`reflections + temporalAA: only temporal AA needs velocity and still reflects (${r.combo.under})`,
        r.combo.under > 8 && r.combo.buffers.includes('velocity') && r.combo.buffers.length === 2, JSON.stringify(r.combo));
      check('order in the hdr slot: reflections, then bloom, then temporalAA', r.order.join(',') === 'reflections,bloom,temporalAA', r.order.join(','));
      check(`a build-time setting (binaryRefine) rebuilds the chain and still reflects (${r.refine.under})`, r.refine.rebuilt && r.refine.under > 8, JSON.stringify(r.refine));
      check('a black reflection replaces ambient specular light', r.covered > 5, String(r.covered));
      check('zero strength restores ambient specular and unwrapping is optional', r.muted < 2 && Math.abs(r.noUV - r.covered) < 2, JSON.stringify(r));
      check(`it follows metalness: a stone floor adds nothing (${r.stone}), metalness 0.3 some (${r.partial}), less than metal`, Math.abs(r.stone) < 2 && r.partial > 4 && r.partial < r.under, JSON.stringify([r.stone, r.partial]));
      check('low level: the effect stays in the chain with quality 0.25 and target scale 0.25, not held', r.lowLevel.order && !r.lowLevel.held && r.lowLevel.quality === 0.25 && r.lowLevel.scale === 0.25, JSON.stringify(r.lowLevel));
      check(`setup: s => { s.resolutionScale = 1 } holds (target ${r.leak.full}); the default is half (${r.facts.target})`, r.leak.full?.[0] === 320 && r.facts.target[0] === 160, JSON.stringify([r.leak.full, r.facts.target]));
      check(`add, draw, remove: its ${r.leak.made} textures go (${r.leak.left} left; with bloom and temporalAA ${r.leak.trio}) and no extra scene outputs`, r.leak.made > 0 && r.leak.left <= 0 && r.leak.trio <= 0 && !r.after.mrt, JSON.stringify([r.leak, r.after]));
    },
  },
  {
    name: '[guard] post buffers over the device limit: a named throw listing the effects, nothing added',
    url: '/tests/light-webgpu/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.lightRoom());
      if (r.backend === 'webgpu') return;   // real limits are read-only; the packing check above runs there
      check('throws naming the effect and its buffers, with the count and the limit', /many \(normal, diffuse, metalRough\) need 4 scene targets \(32 bytes.*takes 3/.test(r.msg) && !r.kept, JSON.stringify(r));
    },
  },
  {
    name: '[guard] reflections: maxDistance and thickness not given follow the camera far; given, they stay the number written',
    url: '/tests/light-webgpu/index.html',   // the runner needs a page; the node graph below is built in Node, no renderer
    async run({ check }) {
      const THREE = await import('three/webgpu'), T = await import('three/tsl'), { reflections } = await import('@threedog/post-effects');
      /** what the effect gave three's SSRNode (setup hands it over) for a camera with this far, after one frame's update of its uniforms */
      const built = (far, given = {}) => {
        const camera = new THREE.PerspectiveCamera(50, 1, 0.1, far), tex = T.texture(new THREE.Texture());
        let ssr = null;
        const fx = reflections({ ...given, setup: s => { ssr = s; } });
        const p = Object.fromEntries(Object.entries(fx.params).filter(([, v]) => typeof v === 'number').map(([k, v]) => [k, T.uniform(v)]));
        fx.node(tex, { tsl: T, camera, params: fx.params, p, scenePass: T.pass(new THREE.Scene(), camera), scene:new THREE.Scene(), display: { pass:T.pass, indirectSpecular:x=>x, own:x=>x } });
        for (const key of ['maxDistance', 'thickness']) if (given[key] == null) ssr[key].update({ camera });
        return [ssr.maxDistance.value, ssr.thickness.value];
      };
      const [d1, t1] = built(1000), [d2, t2] = built(100);
      check(`far 1000 gives 5 m reach and 0.1 m thickness (${d1}, ${t1})`, Math.abs(d1 - 5) < 1e-6 && Math.abs(t1 - 0.1) < 1e-6, `${d1} ${t1}`);
      check(`far 100 gives a tenth of it (${d2}, ${t2})`, Math.abs(d2 - 0.5) < 1e-6 && Math.abs(t2 - 0.01) < 1e-6, `${d2} ${t2}`);
      const [d3, t3] = built(100, { maxDistance: 7, thickness: 0.3 });
      check(`given numbers stay as written (${d3}, ${t3})`, d3 === 7 && Math.abs(t3 - 0.3) < 1e-9, `${d3} ${t3}`);
    },
  },
];
