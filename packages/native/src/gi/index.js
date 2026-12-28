// Layer 3 (gi-passes): pluggable GI pass barrel and opt-in registration helpers.
// Default Native core registers 'ddgi' via ddgiPass.js; heavy per-pixel passes ('rtgi', 'restir')
// live in optional package @threedog/native-rt and are loaded on demand via ensureNativeRt().
import {
  registerGiPass,
  unregisterGiPass,
  getGiPass,
  hasGiPass,
  listGiPasses,
  createGiPass,
  resetGiRegistry,
  registerRtFeature,
  unregisterRtFeature,
  getRtFeature,
  hasRtFeature,
} from './registry.js';
import { registerDdgiPass } from './ddgiPass.js';
import { ensureNativeRt } from './rtLoader.js';
export {
  registerGiPass,
  unregisterGiPass,
  getGiPass,
  hasGiPass,
  listGiPasses,
  createGiPass,
  resetGiRegistry,
  registerRtFeature,
  unregisterRtFeature,
  getRtFeature,
  hasRtFeature,
  registerDdgiPass,
  ensureNativeRt,
};

export const BUILTIN_GI_PASS_IDS = Object.freeze(['rtgi', 'ddgi', 'restir']);

/**
 * Register the mainline built-in GI passes ('ddgi', plus 'rtgi'/'restir' when @threedog/native-rt is available).
 * Idempotent unless `{ replace: true }` is passed.
 * @param {{ replace?: boolean }} [opts]
 */
export function registerBuiltinGiPasses(opts = {}) {
  const out = [...registerDdgiPass(opts)];
  try {
    ensureNativeRt('gi-index', opts);
  } catch (err) {
    if (err?.code !== 'native-rt-unavailable') throw err;
  }
  return out;
}

registerBuiltinGiPasses();
