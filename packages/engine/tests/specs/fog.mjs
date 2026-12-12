// The fog module's shader (modules/fog, render/fx/fog.tsl.js) against numbers worked out on the CPU; ordinary runs land on WebGPURenderer's WebGL2 backend,
// `node packages/tools/real-webgpu.mjs fog` runs the same on real WebGPU. One page, one run (tests/fog/main.js). The slot-conflict and overwrite-report checks need the
// dev server, so they are in packages/tools/tests/picture-parts.mjs.
const near = (got, want, tol) => Math.abs(got - want) <= tol;
export const specs = [
  {
    // 不许绕开: the fog must be the exact closed form, the weather must thicken it only in the shader and only down to the floor, and density 0 must be no fog at all
    name: '[guard] fog: zero fog is no fog, weather x4 and the floor, closed-form height, additive gains no fog colour, describe says why it is analytic',
    url: '/tests/fog/index.html',
    async run({ page, check, ev }) {
      await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
      const r = await ev(() => window.fogRun());
      console.log('  fog numbers:', JSON.stringify(r));
      check(`zero fog is no fog: density 0 differs from no module by ${r.zero.diff}% (limit 0.5), while density 0.05 differs by ${r.zero.withFog}%`, r.zero.diff < 0.5 && r.zero.withFog > 5, JSON.stringify(r.zero));
      check(`transmittance e^(-density * distance): ${r.base.pixel} vs ${r.base.want}`, near(r.base.pixel, r.base.want, 4), JSON.stringify(r.base));
      check(`weather 0.25 makes the density four times: ${r.weather.pixel} vs ${r.weather.want}, describe says ${r.weather.effective}`, near(r.weather.pixel, r.weather.want, 4) && near(r.weather.effective, 0.04, 1e-6), JSON.stringify(r.weather));
      const f = r.floor.pixels;
      check(`the floor holds: weather 0.1, 0.05 and 0 all give ${r.floor.want} (${f[0.1]}, ${f[0.05]}, ${f[0]})`, [0.1, 0.05, 0].every(w => near(f[w], r.floor.want, 4)), JSON.stringify(r.floor));
      check(`fogDensity is the shared base: a cutscene's x2 gives ${r.shared.pixel} vs ${r.shared.want}`, near(r.shared.pixel, r.shared.want, 4), JSON.stringify(r.shared));
      for (const [name, h] of Object.entries(r.height)) check(`closed-form height fog, ${name}: ${h.pixel} vs ${h.want}`, near(h.pixel, h.want, 3), JSON.stringify(h));
      check(`a normal surface gains the fog colour (${r.scatter.plain}), an additive one is as bright with the fog as without it (${r.scatter.additive} vs ${r.scatter.additiveNoFog})`, r.scatter.plain > 10 && Math.abs(r.scatter.additive - r.scatter.additiveNoFog) < 1, JSON.stringify(r.scatter));
      const d = r.describe;
      // the page has no shadows, so it is analytic on either backend; why must name what holds it back on the backend it runs on: WebGL2 on the WebGL2
      // backend, the shadows on real WebGPU (real-webgpu.mjs), where WebGL2 is no reason and must not be listed
      const named = d.adapter === 'webgpu' ? d.why.some(w => /shadows are off/.test(w)) && !d.why.some(w => /WebGL2/.test(w)) : d.why.some(w => /WebGL2/.test(w));
      check(`describe().fog is analytic on ${d.adapter} and says why; fog.enabled is on by default, so it is not among the reasons`, d.mode === 'analytic' && d.volumetric === false && named && !d.why.some(w => /fog.enabled/.test(w)) && ['density', 'color', 'why', 'notes'].every(k => d.keys.includes(k)), JSON.stringify(d));
      check('the node is the scene.fogNode, carries its colour for fogLook, and the shared values have no dot in their names', r.gfx.node && r.gfx.fogColor && r.gfx.color && r.gfx.points.density && r.gfx.points.volumetric && !r.gfx.points.dotted && r.gfx.volumetric === false, JSON.stringify(r.gfx));
      check('a typo, a negative density and a bad option are refused by name', /densty/.test(r.refused.typo ?? '') && /density/.test(r.refused.negative ?? '') && /falloff/.test(r.refused.option ?? ''), JSON.stringify(r.refused));
      check(`the dome is fogged in either install order: sky then fog moves it ${r.order.skyThenFog}%, fog then sky ${r.order.fogThenSky}% (each must be over 1%)`, r.order.skyThenFog > 1 && r.order.fogThenSky > 1, JSON.stringify(r.order));
      check('engine.unuse takes the node off the scene', r.removed.fogNode === null && r.removed.has === false, JSON.stringify(r.removed));
    },
  },
];
