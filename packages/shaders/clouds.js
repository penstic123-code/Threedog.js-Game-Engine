// Pure TSL 3D volumetric clouds and matched Beer-Lambert ground cloud shadow map.
// Integrates cleanly with engine.gfx.sky.clouds() and Hillaire 2020 uniforms (uSunDir, uWeatherCloud, uSkyCloudPhase)
// without modifying atmosphere.js, scene.fog, exposure, toneMapping, or lights.
import {
  Fn,
  Loop,
  cameraPosition,
  clamp,
  dot,
  exp,
  float,
  int,
  max,
  min,
  mix,
  mx_noise_float,
  normalize,
  positionWorld,
  pow,
  renderGroup,
  smoothstep,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';

const DEFAULTS = {
  steps: 10,
  shadowSteps: 3,
  altitude: 380,
  thickness: 220,
  scale: 0.0018,
  coverage: 0.55,
  density: 0.9,
  absorption: 0.012,
  silverLining: 0.72,
  opacity: 0.95,
  shadowStrength: 0.72,
  shadowDensity: 0.0065,
};

/** Henyey-Greenstein scattering phase function (normalized for dual-lobe silver lining). */
const hgPhase = Fn(([cosTheta, g]) => {
  const g2 = g.mul(g);
  const denom = max(float(1.0).add(g2).sub(g.mul(2.0).mul(cosTheta)), 0.05);
  return float(1.0).sub(g2).div(pow(denom, 1.5).mul(4.0 * Math.PI));
}).setLayout({
  name: 'tdVolCloudHG',
  type: 'float',
  inputs: [
    { name: 'cosTheta', type: 'float' },
    { name: 'g', type: 'float' },
  ],
});

/**
 * Shared 3D cloud density field emitted once as a WGSL/GLSL function and sampled identically
 * by sky raymarching and ground Beer shadow projection.
 */
const sampleCloudDensity3 = Fn(([pWorld, phase2D, scale, coverage, density, cloudBase, cloudTop]) => {
  const thickness = max(cloudTop.sub(cloudBase), 1.0);
  const h = clamp(pWorld.y.sub(cloudBase).div(thickness), 0, 1);
  const heightProfile = smoothstep(0.0, 0.2, h).mul(smoothstep(0.52, 1.0, h).oneMinus());

  const sampleP = vec3(
    pWorld.x.mul(scale).add(phase2D.x),
    pWorld.y.mul(scale.mul(1.35)),
    pWorld.z.mul(scale).add(phase2D.y),
  );

  const n = mx_noise_float(sampleP, 1, 0.5).mul(0.58)
    .add(mx_noise_float(sampleP.mul(2.07).add(vec3(17.3, 5.1, -11.7)), 1, 0.5).mul(0.28))
    .add(mx_noise_float(sampleP.mul(4.13).add(vec3(-9.2, 13.4, 21.8)), 1, 0.5).mul(0.14));

  const cov = clamp(coverage, 0, 1);
  const threshold = float(1.0).sub(cov.mul(0.86));
  const shaped = smoothstep(threshold.sub(0.18), threshold.add(0.26), n).mul(heightProfile);
  return shaped.mul(max(density, 0));
}).setLayout({
  name: 'tdVolCloudDensity3',
  type: 'float',
  inputs: [
    { name: 'pWorld', type: 'vec3' },
    { name: 'phase2D', type: 'vec2' },
    { name: 'scale', type: 'float' },
    { name: 'coverage', type: 'float' },
    { name: 'density', type: 'float' },
    { name: 'cloudBase', type: 'float' },
    { name: 'cloudTop', type: 'float' },
  ],
});

/** Fast 2-octave density function for sun-direction self-shadowing taps during volumetric marching. */
const sampleCloudDensity2 = Fn(([pWorld, phase2D, scale, coverage, density, cloudBase, cloudTop]) => {
  const thickness = max(cloudTop.sub(cloudBase), 1.0);
  const h = clamp(pWorld.y.sub(cloudBase).div(thickness), 0, 1);
  const heightProfile = smoothstep(0.0, 0.2, h).mul(smoothstep(0.52, 1.0, h).oneMinus());

  const sampleP = vec3(
    pWorld.x.mul(scale).add(phase2D.x),
    pWorld.y.mul(scale.mul(1.35)),
    pWorld.z.mul(scale).add(phase2D.y),
  );

  const n = mx_noise_float(sampleP, 1, 0.5).mul(0.674)
    .add(mx_noise_float(sampleP.mul(2.07).add(vec3(17.3, 5.1, -11.7)), 1, 0.5).mul(0.326));

  const cov = clamp(coverage, 0, 1);
  const threshold = float(1.0).sub(cov.mul(0.86));
  const shaped = smoothstep(threshold.sub(0.18), threshold.add(0.26), n).mul(heightProfile);
  return shaped.mul(max(density, 0));
}).setLayout({
  name: 'tdVolCloudDensity2',
  type: 'float',
  inputs: [
    { name: 'pWorld', type: 'vec3' },
    { name: 'phase2D', type: 'vec2' },
    { name: 'scale', type: 'float' },
    { name: 'coverage', type: 'float' },
    { name: 'density', type: 'float' },
    { name: 'cloudBase', type: 'float' },
    { name: 'cloudTop', type: 'float' },
  ],
});

/**
 * Pure TSL raymarched 3D volumetric clouds node returning `vec4(rgb, alpha)`.
 * Computes multi-octave 3D cloud density, Beer-Lambert transmittance, and dual-lobe Henyey-Greenstein silver lining.
 *
 * Accepts either standalone node inputs (`dir`, `sunDir`, `weatherCloud`, `phase`, `lit`, `shade`, `night`)
 * or a `sky.clouds()` hook context via `opts.ctx`.
 *
 * @param {object} [opts]
 * @returns {any} vec4 TSL node
 */
export function volumetricCloudsNode(opts = {}) {
  const ctx = opts.ctx ?? null;
  const steps = Math.max(4, Math.min(32, Math.round(Number(opts.steps ?? DEFAULTS.steps))));

  const dirNode = normalize(vec3(opts.dir ?? ctx?.dir ?? vec3(0, 1, 0)));
  const sunDirNode = normalize(vec3(opts.sunDir ?? ctx?.sunDir ?? ctx?.uniforms?.uSunDir ?? vec3(0.4, 0.7, 0.5)));
  const weatherNode = float(opts.weatherCloud ?? ctx?.cover ?? ctx?.uniforms?.uWeatherCloud ?? 0.5);
  const phaseNode = vec2(opts.phase ?? ctx?.uniforms?.uSkyCloudPhase ?? vec2(0, 0));
  const litNode = vec3(opts.lit ?? ctx?.lit ?? vec3(1, 0.98, 0.95));
  const shadeNode = vec3(opts.shade ?? ctx?.shade ?? vec3(0.55, 0.62, 0.72));
  const nightNode = float(opts.night ?? ctx?.night ?? 0);

  const cloudBase = float(opts.altitude ?? DEFAULTS.altitude);
  const cloudTop = opts.cloudTop !== undefined
    ? float(opts.cloudTop)
    : cloudBase.add(float(opts.thickness ?? DEFAULTS.thickness));
  const scale = float(opts.scale ?? DEFAULTS.scale);
  const coverage = clamp(weatherNode.mul(float(opts.coverage ?? DEFAULTS.coverage)).mul(1.35), 0, 1);
  const density = float(opts.density ?? DEFAULTS.density);
  const absorption = float(opts.absorption ?? DEFAULTS.absorption);
  const silverG = clamp(float(opts.silverLining ?? DEFAULTS.silverLining), 0.1, 0.92);
  const opacity = clamp(float(opts.opacity ?? DEFAULTS.opacity), 0, 1);

  return Fn(() => {
    const safeY = max(dirNode.y, 0.04);
    const tStart = max(cloudBase.sub(cameraPosition.y).div(safeY), 0.0).toVar();
    const tEnd = min(cloudTop.sub(cameraPosition.y).div(safeY), cloudTop.mul(10.0)).toVar();
    const dt = max(tEnd.sub(tStart), 0.0).div(float(steps)).toVar();
    const lightStep = max(cloudTop.sub(cloudBase), 1.0).mul(0.22).toVar();

    const cosTheta = dot(dirNode, sunDirNode);
    const hgForward = hgPhase(cosTheta, silverG);
    const hgBack = hgPhase(cosTheta, float(-0.25));
    const phaseBoost = clamp(mix(hgBack, hgForward, 0.65).mul(4.5), 0.4, 2.4).toVar();

    const nightFactor = nightNode.oneMinus().mul(0.88).add(0.12);
    const sunColor = litNode.mul(nightFactor);
    const ambientColor = shadeNode.mul(nightFactor);

    const transmittance = float(1.0).toVar();
    const accumLight = vec3(0.0).toVar();

    Loop({ start: int(0), end: int(steps), type: 'int', condition: '<', name: 'vcStep' }, ({ vcStep }) => {
      const t = tStart.add(dt.mul(float(vcStep).add(0.5)));
      const p = cameraPosition.add(dirNode.mul(t));
      const d = sampleCloudDensity3(p, phaseNode, scale, coverage, density, cloudBase, cloudTop).toVar();

      // Two-tap light march toward uSunDir for Beer-Lambert self-shadowing
      const dSun1 = sampleCloudDensity2(p.add(sunDirNode.mul(lightStep)), phaseNode, scale, coverage, density, cloudBase, cloudTop);
      const dSun2 = sampleCloudDensity2(p.add(sunDirNode.mul(lightStep.mul(2.4))), phaseNode, scale, coverage, density, cloudBase, cloudTop);
      const sunOpticalDepth = dSun1.add(dSun2).mul(lightStep).mul(absorption).mul(1.25);
      const sunBeer = exp(sunOpticalDepth.negate());
      const powder = float(1.0).sub(exp(d.mul(dt).mul(absorption).mul(-1.8))).mul(0.6).add(0.4);
      const directEnergy = clamp(sunBeer.mul(powder).mul(phaseBoost), 0.0, 2.2);

      const stepLight = mix(ambientColor, sunColor, clamp(directEnergy, 0, 1))
        .add(sunColor.mul(max(directEnergy.sub(1.0), 0.0)).mul(0.45));

      const stepTrans = exp(d.mul(dt).mul(absorption).negate());
      const stepAlpha = float(1.0).sub(stepTrans);
      accumLight.addAssign(stepLight.mul(stepAlpha).mul(transmittance));
      transmittance.mulAssign(stepTrans);
    });

    const horizonFade = smoothstep(0.015, 0.14, dirNode.y);
    const rawAlpha = float(1.0).sub(transmittance);
    const rgb = accumLight.div(max(rawAlpha, 1e-4));
    const alpha = clamp(rawAlpha.mul(horizonFade).mul(opacity), 0, 1);
    return vec4(rgb, alpha);
  })();
}

/**
 * Pure TSL Beer-Lambert ground cloud shadow node projected along `uSunDir` through the SAME
 * 3D cloud density field as `volumetricCloudsNode`.
 * Returns a scalar light factor in `[1 - shadowStrength, 1]` (1 = sunlit, lower = under cloud).
 *
 * @param {any} [worldPos=positionWorld]
 * @param {object} [opts]
 * @returns {any} float TSL node
 */
export function beerCloudShadowNode(worldPos = positionWorld, opts = {}) {
  const shadowSteps = Math.max(1, Math.min(8, Math.round(Number(opts.shadowSteps ?? DEFAULTS.shadowSteps))));

  const pWorld = vec3(worldPos);
  const sunDirNode = normalize(vec3(opts.sunDir ?? vec3(0.4, 0.7, 0.5)));
  const weatherNode = float(opts.weatherCloud ?? 0.5);
  const phaseNode = vec2(opts.phase ?? vec2(0, 0));

  const cloudBase = float(opts.altitude ?? DEFAULTS.altitude);
  const cloudTop = opts.cloudTop !== undefined
    ? float(opts.cloudTop)
    : cloudBase.add(float(opts.thickness ?? DEFAULTS.thickness));
  const scale = float(opts.scale ?? DEFAULTS.scale);
  const coverage = clamp(weatherNode.mul(float(opts.coverage ?? DEFAULTS.coverage)).mul(1.35), 0, 1);
  const density = float(opts.density ?? DEFAULTS.density);
  const shadowDensity = float(opts.shadowDensity ?? DEFAULTS.shadowDensity);
  const shadowStrength = clamp(float(opts.shadowStrength ?? DEFAULTS.shadowStrength), 0, 1);

  return Fn(() => {
    const safeSunY = max(sunDirNode.y, 0.12);
    const thickness = max(cloudTop.sub(cloudBase), 1.0);
    const stepLen = thickness.div(float(shadowSteps));
    const opticalDepth = float(0.0).toVar();

    Loop({ start: int(0), end: int(shadowSteps), type: 'int', condition: '<', name: 'bsStep' }, ({ bsStep }) => {
      const frac = float(bsStep).add(0.5).div(float(shadowSteps));
      const layerY = cloudBase.add(thickness.mul(frac));
      const t = max(layerY.sub(pWorld.y), 0.0).div(safeSunY);
      const samplePos = pWorld.add(sunDirNode.mul(t));
      const d = sampleCloudDensity3(samplePos, phaseNode, scale, coverage, density, cloudBase, cloudTop);
      opticalDepth.addAssign(d.mul(stepLen).mul(shadowDensity));
    });

    const beer = exp(opticalDepth.negate());
    const sunFade = smoothstep(0.0, 0.1, sunDirNode.y);
    return mix(float(1.0), beer, shadowStrength.mul(sunFade));
  })();
}

/** Per-sky ownership state preventing stale handle cleanup from clobbering newer mounts or original uCloudCover. */
const ACTIVE_CLOUDS = new WeakMap();

/**
 * Attach 3D volumetric clouds to an installed `engine.gfx.sky` and expose a geometrically matched
 * Beer-Lambert ground shadow node (`shadowNode` & `shadowAt(worldPos)`).
 * Never mutates `atmosphere.js`, `scene.fog`, `exposure`, `toneMapping`, or `lights`.
 * Returns an A1-style scoped handle whose `remove()` / `dispose()` restores the previous sky clouds layer cleanly.
 *
 * @param {any} engine threedog Engine instance with `sky()` installed
 * @param {object} [opts]
 * @returns {{ uniforms: Record<string, { value: any }>, shadowNode: any, shadowAt: (worldPos?: any) => any, remove: () => void, dispose: () => void }}
 */
export function attachVolumetricClouds(engine, opts = {}) {
  const sky = engine?.gfx?.sky;
  if (!sky || typeof sky.clouds !== 'function') {
    throw new Error('[shaders] attachVolumetricClouds(engine): engine.gfx.sky is not installed. Call engine.use(sky()) first.');
  }

  const steps = Math.max(4, Math.min(32, Math.round(Number(opts.steps ?? DEFAULTS.steps))));
  const shadowSteps = Math.max(1, Math.min(8, Math.round(Number(opts.shadowSteps ?? DEFAULTS.shadowSteps))));
  const altitude = opts.altitude ?? DEFAULTS.altitude;
  const thickness = opts.thickness ?? DEFAULTS.thickness;

  const customUniformDefaults = {
    uVolCloudBase: altitude,
    uVolCloudTop: altitude + thickness,
    uVolCloudScale: opts.scale ?? DEFAULTS.scale,
    uVolCloudCoverage: opts.coverage ?? DEFAULTS.coverage,
    uVolCloudDensity: opts.density ?? DEFAULTS.density,
    uVolCloudAbsorption: opts.absorption ?? DEFAULTS.absorption,
    uVolCloudSilverLining: opts.silverLining ?? DEFAULTS.silverLining,
    uVolCloudOpacity: opts.opacity ?? DEFAULTS.opacity,
    uVolCloudShadowStrength: opts.shadowStrength ?? DEFAULTS.shadowStrength,
    uVolCloudShadowDensity: opts.shadowDensity ?? DEFAULTS.shadowDensity,
  };

  // Private uniforms are shared by the dome and the ground shadow. They
  // never occupy or overwrite the built-in sky's uniform namespace.
  const engU = engine.gfx.uniforms;
  const uniforms = { uSunDir: engU.uSunDir, uWeatherCloud: engU.uWeatherCloud, uSkyCloudPhase: engU.uSkyCloudPhase };
  for (const [key, value] of Object.entries(customUniformDefaults)) uniforms[key] = uniform(value).setGroup(renderGroup);
  const volume = {
    altitude: uniforms.uVolCloudBase,
    cloudTop: uniforms.uVolCloudTop,
    scale: uniforms.uVolCloudScale,
    coverage: uniforms.uVolCloudCoverage,
    density: uniforms.uVolCloudDensity,
  };
  ACTIVE_CLOUDS.get(sky)?.();
  const cover = sky.uniforms.uCloudCover, original = cover?.value;
  const mount = sky.clouds({
    tsl: ctx => volumetricCloudsNode({
      ctx, steps, ...volume,
      absorption: uniforms.uVolCloudAbsorption,
      silverLining: uniforms.uVolCloudSilverLining,
      opacity: uniforms.uVolCloudOpacity,
    }),
  });
  if (original <= 0.01) cover.value = 1;

  const shadowAt = (worldPos = positionWorld) => beerCloudShadowNode(worldPos, {
    shadowSteps,
    sunDir: engU.uSunDir,
    weatherCloud: engU.uWeatherCloud.mul(cover ?? 1),
    phase: engU.uSkyCloudPhase,
    ...volume,
    shadowStrength: uniforms.uVolCloudShadowStrength,
    shadowDensity: uniforms.uVolCloudShadowDensity,
  });

  const shadowNode = shadowAt(positionWorld);

  const cleanup = () => {
    if (ACTIVE_CLOUDS.get(sky) !== cleanup) return;
    if (engine.gfx?.sky === sky && sky.dome?.material && mount.remove() && original <= 0.01 && cover.value === 1) cover.value = original;
    engine.signal?.removeEventListener('abort', cleanup);
    ACTIVE_CLOUDS.delete(sky);
  };
  ACTIVE_CLOUDS.set(sky, cleanup);
  engine.signal?.addEventListener?.('abort', cleanup, { once: true });

  return {
    uniforms,
    shadowNode,
    shadowAt,
    remove: cleanup,
    dispose: cleanup,
  };
}
