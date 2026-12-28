// E1 @threedog/shaders dual-backend (WebGPU + WebGL2) Playwright pixel & runtime test suite.
// Verifies tsl-textures, all 8 pure TSL FX nodes, .cube 3D LUT color grading, and 3D volumetric clouds + Beer cloud shadow linkage.
export const specs = [
  {
    name: 'e1-shaders: @threedog/shaders tsl-textures, 8 TSL FX nodes, 3D LUT, and volumetric clouds + Beer cloud shadow work on WebGPU and WebGL2',
    url: '/tests/e1-shaders/index.html',
    async run({ page, check, ev }) {
      const errors = [];
      page.on('pageerror', e => errors.push(String(e)));
      page.on('console', m => { if (m.type() === 'error') errors.push(m.text()); });

      const r = await ev(() => window.runE1ShadersSuite());

      for (const [label, res] of [['webgpu', r.fxWebgpu], ['webgl2', r.fxWebgl2]]) {
        check(`${label}: @threedog/shaders FX + tsl-textures + lut3d scene compiles and renders without error`,
          res.ok === true,
          JSON.stringify(res));
        if (!res.ok) continue;

        check(`${label}: active backend matches expected route`,
          label === 'webgl2' ? res.backend === 'webgl2' : res.backend === 'webgpu' || res.backend === 'webgl2',
          String(res.backend));

        const s = res.stats;
        check(`${label}: tsl-textures marble and wood render non-trivial procedural patterns`,
          s.marble.std > 5 && s.wood.std > 3,
          JSON.stringify({ marble: s.marble, wood: s.wood }));

        check(`${label}: voronoiNoise and curlNoise render measurable 3D procedural contrast`,
          s.voronoi.std > 5 && (s.voronoi.maxL - s.voronoi.minL) > 25 && s.curl.std > 3,
          JSON.stringify({ voronoi: s.voronoi, curl: s.curl }));

        check(`${label}: triplanarMap blends world-space projections cleanly on a sphere`,
          s.triplanar.std > 5 && s.triplanar.maxL > 80,
          JSON.stringify(s.triplanar));

        const disL = res.dissolveProbe.leftRgb;
        const disR = res.dissolveProbe.rightRgb;
        check(`${label}: dissolve clips below threshold and preserves base color above threshold`,
          Math.max(...disL) < 25 && disR[2] > 150 && disR[1] > 110,
          JSON.stringify(res.dissolveProbe));

        check(`${label}: hologram and forceField render glowing stylized energy shells`,
          s.hologram.std > 3 && s.hologram.mean[2] > s.hologram.mean[0]
          && s.forceField.std > 3 && s.forceField.mean[2] > s.forceField.mean[0],
          JSON.stringify({ hologram: s.hologram, forceField: s.forceField }));

        check(`${label}: caustics and kuwahara render non-trivial filtered patterns`,
          s.caustics.std > 3 && s.kuwahara.std > 5,
          JSON.stringify({ caustics: s.caustics, kuwahara: s.kuwahara }));

        // Swap-RB LUT turns (0.85, 0.35, 0.15) into (0.15, 0.35, 0.85)
        check(`${label}: lut3d measurably swaps R and B channels compared to intensity=0 reference`,
          s.lutOff.mean[0] > 180 && s.lutOff.mean[2] < 80
          && s.lutOn.mean[2] > 180 && s.lutOn.mean[0] < 80,
          JSON.stringify({ lutOn: s.lutOn, lutOff: s.lutOff }));

        check(`${label}: lit MeshStandardNodeMaterial from createProceduralMaterial('bricks') renders cleanly`,
          res.litCenter.std > 3 && res.litCenter.maxL > 30,
          JSON.stringify(res.litCenter));
      }

      for (const [label, res] of [['webgpu', r.cloudsWebgpu], ['webgl2', r.cloudsWebgl2]]) {
        check(`${label}: volumetric clouds + Beer cloud shadow suite compiles and renders without error`,
          res.ok === true,
          JSON.stringify(res));
        if (!res.ok) continue;

        check(`${label}: attachVolumetricClouds throws clearly when sky() is not installed`,
          /engine\.gfx\.sky/.test(res.noSkyError),
          res.noSkyError);

        check(`${label}: attachVolumetricClouds never mutates scene.fog, toneMapping, exposure, or atmosphere`,
          res.untouched.fog && res.untouched.toneMapping && res.untouched.exposure && res.untouched.atmosphere,
          JSON.stringify(res.untouched));

        check(`${label}: volumetric clouds draw over sky dome and respond to uSkyCloudPhase / uWeatherCloud`,
          res.skyChangedPct > 0.5 && res.skyPhaseMovedPct > 0.3,
          JSON.stringify({ skyChangedPct: res.skyChangedPct, skyPhaseMovedPct: res.skyPhaseMovedPct }));

        check(`${label}: beerCloudShadowNode projects volumetric cloud shadows onto ground and moves in lockstep with sky clouds`,
          res.shadowIsNode
          && res.shadowStatsA.std > 2
          && (res.shadowStatsA.maxL - res.shadowStatsA.minL) > 15
          && res.shadowMovedPct > 0.5,
          JSON.stringify({ shadowStatsA: res.shadowStatsA, shadowMovedPct: res.shadowMovedPct }));

        check(`${label}: remove()/dispose() preserves newer handle on stale remove() and cleanly restores sky clouds on active remove()`,
          res.staleRemovePreserved === true && res.restoredDiffPct < 0.2 && res.leakedUniforms.length === 0,
          JSON.stringify({
            staleRemovePreserved: res.staleRemovePreserved,
            restoredDiffPct: res.restoredDiffPct,
            leakedUniforms: res.leakedUniforms,
            baseMean: res.baseMean,
            restoredMean: res.restoredMean,
            baseState: res.baseState,
            restoredState: res.restoredState,
          }));
      }

      check('zero console, page, or shader errors across both WebGPU and WebGL2',
        errors.length === 0,
        errors.slice(0, 6).join(' | '));
    },
  },
];
