// The sky dome on WebGPURenderer: a node material over the sky uniforms.
// A guard: at five moments from sunrise to noon the dome draws and each time step moves the picture; cumulus, fog band, drifting clouds,
// engine.gfx.sky.uniforms live writes and sky.environment all work; GLSL-only hooks fail by code.
export const specs = [
  {
    name: '[guard] sky dome on WebGPURenderer: draws from sunrise to noon, time and uniforms move it, sky.environment refills; GLSL fails by name',
    url: '/tests/sky-tsl/index.html',
    async run({ check, ev }) {
      const r = await ev(() => window.skyTsl());
      console.log('  sky tsl numbers:', JSON.stringify(r));
      check('dome is a MeshBasicNodeMaterial', r.kind === 'MeshBasicNodeMaterial', r.kind);
      for (const [t, c] of Object.entries(r.times)) {
        check(`time ${t}: picture draws (mean > 5)`, c.mean > 5, JSON.stringify(c));
        if (c.moved !== undefined) check(`time ${t}: the time step moved the picture`, c.moved > 0.5, JSON.stringify(c.moved));
      }
      check('cumulus and fogBand draw (mean > 5), later drifts clouds', r.cumulus.cumulus.mean > 5 && r.cumulus.fogBand.mean > 5 && r.cumulus.later.mean > 5 && r.cumulus.later.moved > 0.05, JSON.stringify(r.cumulus));
      check('createEngine() + sky(): node dome draws',
        r.engine.isGPU && r.engine.dome === 'MeshBasicNodeMaterial' && r.engine.mean > 5, JSON.stringify(r.engine));
      check('engine.gfx.sky.environment builds and writes into; remove takes it off', r.env?.written && r.env?.off, JSON.stringify(r.env));
      check('[guard] a sky.environment rebuild refills the same texture', r.env?.same, JSON.stringify(r.env));
      const mv = r.engine.moved;
      check('[guard] engine.gfx.sky.uniforms .value writes move the node dome (uSkyCurve, uCloudCover, uSkyCloudScale); writing back restores it', mv.uSkyCurve > 0.5 && mv.uCloudCover > 0.1 && mv.uSkyCloudScale > 0.5 && mv.back < 0.01, JSON.stringify(mv));
      const e = r.errors;
      check('engine.gfx.sky.clouds() with a string (no tsl function) throws [sky-option], naming it', /sky\.clouds\(\)/.test(e.cloudsHookGpu) && /\[sky-option\]/.test(e.cloudsHookGpu), e.cloudsHookGpu);
    },
  },
];
