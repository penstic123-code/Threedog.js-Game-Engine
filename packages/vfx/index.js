// @threedog/vfx barrel entry: CSG booleans, mesh fracture + Rapier rigid bridge,
// lazy manifold-3d WASM booleans, pure TSL VFX presets, and zero-GC Verlet cloth/rope.
export { csgBoolean } from './csg.js';
export { fractureMesh, spawnFractureRigids } from './fracture.js';
export { initManifold, isManifoldReady, manifoldBoolean } from './manifold.js';
export {
  createFireEffect,
  createExplosionEffect,
  createLightningChain,
  createMagicCircle,
  createShieldImpact,
} from './presets.js';
export { createVerletRope, createVerletCloth } from './cloth.js';
export { disposeVfx } from './common.js';
