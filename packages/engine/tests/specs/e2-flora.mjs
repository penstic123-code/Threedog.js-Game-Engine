// E2 @threedog/flora dual-backend (WebGPU + WebGL2) Playwright pixel & runtime test suite.
// Verifies createTree (textured preset + procedural), createBush, createGrassClump, createFlower, createRock,
// engine.assets.manifest + vegetation() integration, and clean disposeFlora teardown on WebGPU and WebGL2.
export const specs = [
  {
    name: 'e2-flora: @threedog/flora trees, bushes, grass, flowers, rocks, and vegetation/manifest integration work on WebGPU and WebGL2',
    url: '/tests/e2-flora/index.html',
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

      const r = await ev(() => window.runE2FloraSuite());

      for (const [label, res] of [['webgpu', r.showcaseWebgpu], ['webgl2', r.showcaseWebgl2]]) {
        check(`${label}: @threedog/flora 6-asset showcase compiles and renders without error`,
          res.ok === true,
          JSON.stringify(res));
        if (!res.ok) continue;

        check(`${label}: active backend matches expected route`,
          label === 'webgl2' ? res.backend === 'webgl2' : res.backend === 'webgpu' || res.backend === 'webgl2',
          String(res.backend));

        const s = res.stats;
        check(`${label}: textured preset createTree renders substantial non-background foliage/trunk pixels`,
          s.treePreset.fgPct > 5 && s.treePreset.std > 6 && s.treePreset.meanRgb[1] > s.treePreset.meanRgb[2],
          JSON.stringify(s.treePreset));

        check(`${label}: procedural createTree renders substantial non-background pixels with green canopy bias`,
          s.treeProc.fgPct > 8 && s.treeProc.std > 6 && s.treeProc.meanRgb[1] > s.treeProc.meanRgb[2],
          JSON.stringify(s.treeProc));

        check(`${label}: createBush renders distinct shaded green foliage pixels`,
          s.bush.fgPct > 10 && s.bush.std > 5 && s.bush.meanRgb[1] > s.bush.meanRgb[0],
          JSON.stringify(s.bush));

        check(`${label}: createGrassClump renders distinct non-background green blade pixels`,
          s.grass.fgPct > 4 && s.grass.std > 4 && s.grass.meanRgb[1] > s.grass.meanRgb[2],
          JSON.stringify(s.grass));

        check(`${label}: createFlower renders distinct non-background blossom/stem pixels`,
          s.flower.fgPct > 3 && s.flower.std > 5,
          JSON.stringify(s.flower));

        check(`${label}: createRock renders distinct shaded mossy rock pixels`,
          s.rock.fgPct > 12 && s.rock.std > 5,
          JSON.stringify(s.rock));
      }

      for (const [label, res] of [['webgpu', r.forestWebgpu], ['webgl2', r.forestWebgl2]]) {
        check(`${label}: mini forest (assets.manifest + vegetation.define + wind) renders cleanly`,
          res.ok === true
          && res.manifestTreeValid === true
          && res.speciesCount === 5
          && res.sceneStats.fgPct > 10
          && res.sceneStats.std > 5,
          JSON.stringify(res));
      }

      check('zero console, page, or shader errors across both WebGPU and WebGL2',
        errors.length === 0,
        errors.slice(0, 8).join(' | '));
    },
  },
];
