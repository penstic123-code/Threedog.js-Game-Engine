// Optional heavy per-pixel RT package (@threedog/native-rt).
// Registers per-pixel RTGI, ReSTIR DI, ReGIR grid, and DLSS-RR guide helpers into threedog-native/gi/registry.
import { registerSpecs, registerRtFeature } from '../native/src/gi/registry.js';
import { createRTGI } from '../native/src/wheels/rtGI.js';
import { createRestir } from '../native/src/restir.js';
import { createRegirGrid, regirCellSize, regirOrigin, REGIR_MIN_LIGHTS, REGIR_CELLS } from '../native/src/regir.js';
import { rrGuideMRT, RR_GUIDES } from '../native/src/upscale/rrGuides.js';
import { createPathTracer } from '../native/src/pathtrace.js';
import { createRadianceCache } from '../native/src/radianceCache.js';

export {
  createRTGI,
  createRestir,
  createRegirGrid,
  regirCellSize,
  regirOrigin,
  REGIR_MIN_LIGHTS,
  REGIR_CELLS,
  rrGuideMRT,
  RR_GUIDES,
  createPathTracer,
  createRadianceCache,
};

export const HEAVY_RT_PASS_IDS = Object.freeze(['rtgi', 'restir']);

const HEAVY_RT_SPECS = [
  [
    'rtgi',
    {
      stage: 'per-pixel',
      experimental: false,
      requiresRayHardware: true,
      description: 'Per-pixel RayQuery diffuse GI with surface-hashed radiance cache',
      create: (opts = {}) => createRTGI(opts),
    },
  ],
  [
    'restir',
    {
      stage: 'direct',
      experimental: false,
      requiresRayHardware: true,
      description: 'ReSTIR DI spatio-temporal local light sampling',
      create: opts => createRestir(opts),
    },
  ],
];

/**
 * Register heavy per-pixel RT passes ('rtgi', 'restir') and RT helper hooks ('regir', 'rrGuides').
 * @param {{ replace?: boolean }} [opts]
 */
export function registerNativeRtPasses(opts = {}) {
  const registered = registerSpecs(HEAVY_RT_SPECS, opts);
  registerRtFeature('regir', {
    createRegirGrid,
    regirCellSize,
    regirOrigin,
    REGIR_MIN_LIGHTS,
    REGIR_CELLS,
  }, opts);
  registerRtFeature('rrGuides', { rrGuideMRT, RR_GUIDES }, opts);
  return registered;
}

registerNativeRtPasses();
