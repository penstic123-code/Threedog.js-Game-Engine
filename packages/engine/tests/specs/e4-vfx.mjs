// E4 @threedog/vfx dual-backend (WebGPU + WebGL2) Playwright pixel, physics, and leak-free cleanup test suite.
// Verifies CSG boolean mesh, fractured shards spawned into real engine.rigid, all 5 TSL VFX presets on
// engine.gfx.particles + addTrail, Verlet cloth/rope, and zero leaked bodies/emitters/trails/meshes after cleanup.
export const specs = [
  {
    name: 'e4-vfx: @threedog/vfx CSG, fracture + Rapier rigids, 5 TSL VFX presets, Verlet cloth/rope, and clean teardown work on WebGPU and WebGL2',
    url: '/tests/e4-vfx/index.html',
    async run({ page, check, ev }) {
      const errors = [];
      const warnings = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => {
        if (m.type() === 'error') errors.push(m.text());
        if (m.type() === 'warning' && /ops-guard|shader|wgsl|glsl|rigid-misuse/i.test(m.text())) {
          warnings.push(m.text());
        }
      });

      const r = await ev(() => window.runE4VfxSuite());

      for (const [label, res] of [['webgpu', r.showcaseWebgpu], ['webgl2', r.showcaseWebgl2]]) {
        check(`${label}: @threedog/vfx showcase compiles and renders without error`,
          res.ok === true,
          JSON.stringify(res));
        if (!res.ok) continue;

        check(`${label}: active backend matches expected route`,
          label === 'webgl2' ? res.backend === 'webgl2' : res.backend === 'webgpu' || res.backend === 'webgl2',
          String(res.backend));

        const s = res.stats;
        check(`${label}: CSG boolean mesh renders distinct shaded pixels`,
          s.csg.fgPct > 5 && s.csg.std > 4,
          JSON.stringify(s.csg));

        check(`${label}: all 5 TSL VFX presets (fire, explosion+trails, lightning, magic circle, shield impact) render distinct pixels on existing particles`,
          res.activeParticles > 0
          && res.activeTrails >= 4
          && s.fire.fgPct > 3
          && s.explosion.fgPct > 3
          && s.lightning.fgPct > 2
          && s.magic.fgPct > 4
          && s.shield.fgPct > 5,
          JSON.stringify({ activeParticles: res.activeParticles, activeTrails: res.activeTrails, fire: s.fire, explosion: s.explosion, lightning: s.lightning, magic: s.magic, shield: s.shield }));

        check(`${label}: Verlet cloth and Verlet rope render distinct shaded pixels`,
          s.cloth.fgPct > 4 && s.cloth.std > 3 && s.rope.fgPct > 2,
          JSON.stringify({ cloth: s.cloth, rope: s.rope }));

        check(`${label}: idempotent remove()/dispose() leaves 0 leaked particle effects, emitters, trails, and scene objects`,
          res.afterCleanup.effects === 0
          && res.afterCleanup.emitters === 0
          && res.afterCleanup.trails === 0
          && res.afterCleanup.leakedSceneChildren === 0,
          JSON.stringify(res.afterCleanup));
      }

      for (const [label, res] of [['webgpu', r.fractureWebgpu], ['webgl2', r.fractureWebgl2]]) {
        check(`${label}: fractureMesh + spawnFractureRigids spawns Rapier rigid bodies that scatter under physics, render pixels, and clean up with 0 leaks`,
          res.ok === true
          && res.shardCount >= 4
          && res.bodiesSpawned === res.shardCount
          && res.movedCount >= Math.floor(res.shardCount / 2)
          && res.maxDisplacement > 0.2
          && res.sceneStats.fgPct > 3
          && res.bodiesAfter === 0
          && res.leakedChildren === 0
          && res.groupDetached === true,
          JSON.stringify(res));
      }

      check('browser/Vite: manifoldBoolean loads manifold-3d WASM lazily and returns watertight genus===0 geometry',
        r.browserManifold.ok === true
        && r.browserManifold.lazyBefore === false
        && r.browserManifold.readyAfter === true
        && r.browserManifold.isWatertight === true
        && r.browserManifold.genus === 0
        && r.browserManifold.volume > 4.0 && r.browserManifold.volume < 8.0
        && r.browserManifold.verts > 30,
        JSON.stringify(r.browserManifold));

      check('zero console, page, shader, or ops-guard errors/warnings across both WebGPU and WebGL2',
        errors.length === 0 && warnings.length === 0,
        JSON.stringify({ errors: errors.slice(0, 8), warnings: warnings.slice(0, 8) }));
    },
  },
];
