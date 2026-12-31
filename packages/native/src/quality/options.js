// Offline creation choices. Availability and fallback reasons require an adapter.
export const UPSCALER_CHAIN = ['dlss', 'fsr3'];
export const UPSCALERS = ['auto', 'off', ...UPSCALER_CHAIN];
export const defaultRays = () => false;

// Per-pixel only. These bits match View::rayEffects, not the TLAS masks.
export const RAY_EFFECTS = Object.freeze({sunShadows:1, localShadows:2, reflections:4});
export const ALL_RAY_EFFECTS = Object.values(RAY_EFFECTS).reduce((a,b)=>a|b,0);
