export { csgBoolean } from './csg.js';
export type { CsgOperationName, CsgBooleanOptions, CsgBooleanResult } from './csg.js';

export { fractureMesh, spawnFractureRigids } from './fracture.js';
export type {
  FractureMode,
  FractureMeshOptions,
  FractureShardInfo,
  FractureMeshResult,
  SpawnFractureRigidsOptions,
  FractureRigidsHandle,
} from './fracture.js';

export { initManifold, isManifoldReady, manifoldBoolean } from './manifold.js';
export type {
  ManifoldOperationName,
  InitManifoldOptions,
  ManifoldBooleanOptions,
  ManifoldBooleanResult,
} from './manifold.js';

export {
  createFireEffect,
  createExplosionEffect,
  createLightningChain,
  createMagicCircle,
  createShieldImpact,
} from './presets.js';
export type {
  FireEffectOptions,
  FireEffectHandle,
  ExplosionEffectOptions,
  ExplosionEffectHandle,
  LightningChainOptions,
  LightningChainHandle,
  MagicCircleOptions,
  MagicCircleHandle,
  ShieldImpactOptions,
  ShieldImpactHandle,
} from './presets.js';

export { createVerletRope, createVerletCloth } from './cloth.js';
export type {
  Vec3Like,
  SphereObstacle,
  VerletAttachOptions,
  VerletAttachHandle,
  VerletRopeOptions,
  VerletRopeHandle,
  VerletClothOptions,
  VerletClothHandle,
} from './cloth.js';

/**
 * Idempotently remove and dispose geometries, materials, and owned textures of an Object3D subtree or VFX handle.
 */
export function disposeVfx(
  target: any,
  opts?: { keepMaterials?: Set<any>; keepGeometries?: Set<any> },
): void;
