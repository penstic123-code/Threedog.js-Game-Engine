// E3 @threedog/arch dual-backend (WebGPU + WebGL2) Playwright pixel & engine.colliders integration test suite.
// Verifies L-shaped hip-roof modular building, 3D WFC assembly, Delaunay+MST dungeon, seeded road network,
// real engine.colliders.lineClear doorway pass-through vs solid wall blocking, and clean disposeArch teardown.
export const specs = [
  {
    name: 'e3-arch: @threedog/arch building, WFC, dungeon, road network, and engine.colliders doorway/wall integration work on WebGPU and WebGL2',
    url: '/tests/e3-arch/index.html',
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

      const r = await ev(() => window.runE3ArchSuite());

      for (const [label, res] of [['webgpu', r.showcaseWebgpu], ['webgl2', r.showcaseWebgl2]]) {
        check(`${label}: @threedog/arch 4-generator showcase compiles and renders without error`,
          res.ok === true,
          JSON.stringify(res));
        if (!res.ok) continue;

        check(`${label}: active backend matches expected route`,
          label === 'webgl2' ? res.backend === 'webgl2' : res.backend === 'webgpu' || res.backend === 'webgl2',
          String(res.backend));

        const s = res.stats;
        check(`${label}: L-shaped hip-roof modular building renders distinct shaded pixels`,
          s.building.fgPct > 8 && s.building.std > 5,
          JSON.stringify(s.building));

        check(`${label}: 3D WFC assembly renders distinct shaded pixels`,
          s.wfc.fgPct > 8 && s.wfc.std > 5,
          JSON.stringify(s.wfc));

        check(`${label}: multi-floor Delaunay+MST dungeon renders distinct shaded pixels`,
          s.dungeon.fgPct > 8 && s.dungeon.std > 5,
          JSON.stringify(s.dungeon));

        check(`${label}: seeded road network & city blocks render distinct shaded pixels`,
          s.roads.fgPct > 8 && s.roads.std > 4,
          JSON.stringify(s.roads));
      }

      for (const [label, res] of [['webgpu', r.collidersWebgpu], ['webgl2', r.collidersWebgl2]]) {
        check(`${label}: building wall colliders in engine.colliders pass lineClear through exterior/interior doorways and block on solid walls & lintels`,
          res.ok === true
          && res.colliderCount > 10
          && res.extDoorClear === true
          && res.extLintelBlocked === true
          && res.intDoorClear === true
          && res.solidWallBlocked === true
          && res.sceneStats.fgPct > 8
          && res.sceneStats.std > 5,
          JSON.stringify(res));
      }

      check('zero console, page, or shader errors across both WebGPU and WebGL2',
        errors.length === 0,
        errors.slice(0, 8).join(' | '));
    },
  },
];
