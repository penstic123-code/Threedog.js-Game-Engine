// E5 @threedog/characters-ext dual-backend (WebGPU + WebGL2) Playwright verification spec.
// Verifies WebGPU-native VRM 1.0 MToonNodeMaterial rendering, Chinese/English Text3D + dynamic setText resize,
// FloatingTextPool rise/render, SpatialPanel UI + clickAtUv, stylized humanoid/quadruped proceduralRig animation + tintParts,
// and leak-free idempotent teardown with zero console/shader errors.
export const specs = [
  {
    name: 'e5-characters-ext: @threedog/characters-ext VRM MToonNodeMaterial, Chinese Text3D, floating text pool, spatial panel, and procedural creatures work on WebGPU and WebGL2',
    url: '/tests/e5-characters-ext/index.html',
    async run({ page, check, ev }) {
      const errors = [];
      const warnings = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => {
        if (m.type() === 'error') errors.push(m.text());
        if (m.type() === 'warning' && /ops-guard|shader|wgsl|glsl|mtoon|character model/i.test(m.text())) {
          warnings.push(m.text());
        }
      });

      const r = await ev(() => window.runE5CharactersExtSuite());

      for (const [label, res] of [['webgpu', r.webgpu], ['webgl2', r.webgl2]]) {
        check(`${label}: @threedog/characters-ext showcase compiles and renders without error`,
          res.ok === true,
          JSON.stringify(res));
        if (!res.ok) continue;

        check(`${label}: active backend matches expected route`,
          label === 'webgl2' ? res.backend === 'webgl2' : res.backend === 'webgpu' || res.backend === 'webgl2',
          String(res.backend));

        check(`${label}: VRM 1.0 loads with MToonNodeMaterial (0 legacy MToon), sets expression, and renders distinct pixels`,
          res.vrmMatReport?.ok === true
          && res.vrmMatReport.mtoonNodeCount >= 1
          && res.vrmMatReport.legacyMToonCount === 0
          && Math.abs(res.happyWeight - 0.85) < 1e-4
          && res.stats.vrm.fgPct > 3,
          JSON.stringify({ vrmMatReport: res.vrmMatReport, happyWeight: res.happyWeight, vrm: res.stats.vrm }));

        check(`${label}: Chinese/English Text3D renders crisp distinct pixels and survives dynamic setText() resize`,
          res.stats.text3d.fgPct > 3 && res.stats.text3d.std > 3
          && res.textAfterSet.fgPct > 3 && res.textAfterSet.std > 3
          && res.textPixelsChanged === true,
          JSON.stringify({ text3d: res.stats.text3d, textAfterSet: res.textAfterSet, textPixelsChanged: res.textPixelsChanged }));

        check(`${label}: FloatingTextPool spawns, rises, and renders distinct pixels`,
          res.floatRose > 0.1 && res.stats.floating.fgPct > 1.5,
          JSON.stringify({ floatRose: res.floatRose, floating: res.stats.floating }));

        check(`${label}: SpatialPanel renders UI pixels and triggers button onClick via clickAtUv`,
          res.stats.panel.fgPct > 10 && res.stats.panel.std > 3
          && Array.isArray(res.panelClicks) && res.panelClicks.includes('cast'),
          JSON.stringify({ panel: res.stats.panel, panelClicks: res.panelClicks }));

        check(`${label}: Stylized humanoid & quadruped integrate with engine Character (tintParts + live limb animation) and render distinct pixels`,
          res.humanTinted === true && res.quadTinted === true
          && res.humanLimbMoved === true && res.quadLimbMoved === true
          && res.stats.humanoid.fgPct > 3 && res.stats.quadruped.fgPct > 3,
          JSON.stringify({
            humanTinted: res.humanTinted,
            quadTinted: res.quadTinted,
            humanLimbMoved: res.humanLimbMoved,
            quadLimbMoved: res.quadLimbMoved,
            humanoid: res.stats.humanoid,
            quadruped: res.stats.quadruped,
          }));

        check(`${label}: idempotent remove()/dispose() leaves 0 leaked scene children`,
          res.leakedSceneChildren === 0
          && res.leakedAddedRoots === 0
          && res.removedCount === res.expectedRemovedCount,
          JSON.stringify({
            leakedSceneChildren: res.leakedSceneChildren,
            leakedAddedRoots: res.leakedAddedRoots,
            removedCount: res.removedCount,
            expectedRemovedCount: res.expectedRemovedCount,
          }));
      }

      check('zero console, page, shader, MToon, or rig warnings/errors across both WebGPU and WebGL2',
        errors.length === 0 && warnings.length === 0,
        JSON.stringify({ errors: errors.slice(0, 8), warnings: warnings.slice(0, 8) }));
    },
  },
];
