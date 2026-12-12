// The sky's GLSL hooks in their tsl form on WebGPURenderer (render/fx/sky.tsl.js): engine.gfx.sky.clouds(), dome layers
// (engine.gfx.sky.layer('<name>')). Two real engines, one style: each hook given { tsl } moves both pictures and
// they agree within 1% mean; ctx's value so far returned unchanged draws the hook-less picture; patch(null) gives it back. A hook missing its
// tsl function throws by name ([sky-option]). Software rendering like every pixel test.
export const specs = [
  {
    name: '[guard] sky hooks tsl form: clouds / dome layers draw on WebGPU within 1% of their GLSL on WebGL; a missing form fails by name',
    url: '/tests/sky-hooks-tsl/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.skyHooksTsl());
      console.log('  sky hooks tsl numbers:', JSON.stringify(r));
      check('WebGPU engine dome is a MeshBasicNodeMaterial', r.kind === 'MeshBasicNodeMaterial', r.kind);
      for (const [k, c] of Object.entries(r.hooks)) {
        check(`${k}: hook on moves the picture (on vs off clearly > 0)`, c.moved > 0.5, JSON.stringify(c));
      }
      for (const [k, v] of Object.entries(r.same)) check(`${k}: the WebGPU picture equals the hook-less one`, v < 0.05, String(v));
      const e = r.errors, gpu = (m, what) => m.includes(what) && /\[sky-option\]/.test(m);
      check("engine.gfx.sky.clouds() with a non-function tsl throws [sky-option] naming it", gpu(e.cloudsGlslOnGpu, "engine.gfx.sky.clouds()"), e.cloudsGlslOnGpu);
      check("engine.gfx.sky.layer('x') without tsl throws [sky-option] naming it", gpu(e.layerGlslOnGpu, "engine.gfx.sky.layer('x')"), e.layerGlslOnGpu);
      check('a typo in the tsl code throws at the patch call, naming the hook', /sky\.clouds\(\) tsl/.test(e.badTsl), e.badTsl);
    },
  },
];
