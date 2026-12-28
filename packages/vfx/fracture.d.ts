import type * as THREE from 'three/webgpu';

export type FractureMode = 'voronoi' | 'voronoi25d' | 'simple';

export interface FractureMeshOptions {
  /** Number of shards to generate (clamped to [2, 64]). Default: 8. */
  count?: number;
  /** Deterministic PRNG seed. Default: 1. */
  seed?: number;
  /** Fracture algorithm mode. Default: 'voronoi'. */
  mode?: FractureMode;
  /** Material for outer original faces. */
  outsideMaterial?: THREE.Material;
  /** Material for newly exposed interior cut faces. */
  insideMaterial?: THREE.Material;
  /** Local-space impact point for denser Voronoi shards. */
  impactPoint?: [number, number, number] | THREE.Vector3;
  /** Radius around impactPoint with higher shard density. */
  impactRadius?: number;
  /** UV scale on cut faces. Default: [1, 1]. */
  textureScale?: [number, number];
}

export interface FractureShardInfo {
  index: number;
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  position: THREE.Vector3;
  quaternion: THREE.Quaternion;
  size: THREE.Vector3;
  volume: number;
}

export interface FractureMeshResult {
  shards: FractureShardInfo[];
  geometries: THREE.BufferGeometry[];
  materials: THREE.Material[];
  bounds: THREE.Box3;
  count: number;
  dispose(): void;
}

export interface SpawnFractureRigidsOptions {
  /** World-space origin of outward explosion impulse (default: centroid of shards). */
  origin?: [number, number, number] | THREE.Vector3;
  /** Outward impulse strength in kg*m/s. Default: 2.5. */
  impulse?: number;
  /** Upward direction bias added to outward impulse. Default: 0.45. */
  upwardBias?: number;
  /** Random seeded torque impulse magnitude. Default: 0.35. */
  torque?: number;
  /** Total mass distributed across shards by volume. Default: 4.0. */
  totalMass?: number;
  /** Collider shape registered in engine.rigid. Default: 'box'. */
  shape?: 'box' | 'hull' | 'ball';
  friction?: number;
  restitution?: number;
  damping?: number;
  angularDamping?: number;
  /** Deterministic seed for impulse/torque jitter and auto-fracture. Default: 1. */
  seed?: number;
  /** Shard count when passing a raw Mesh/BufferGeometry. Default: 8. */
  count?: number;
  /** Fracture mode when passing a raw Mesh/BufferGeometry. Default: 'voronoi'. */
  mode?: FractureMode;
  outsideMaterial?: THREE.Material;
  insideMaterial?: THREE.Material;
  /** Optional auto-cleanup time-to-live in seconds via engine.time.after. */
  ttl?: number;
}

export interface FractureRigidsHandle {
  group: THREE.Group;
  shards: THREE.Mesh[];
  bodies: any[];
  remove(): void;
  dispose(): void;
}

/**
 * Fracture a THREE.Mesh or THREE.BufferGeometry into deterministic shards via @dgreenheck/three-pinata.
 */
export function fractureMesh(
  meshOrGeo: THREE.Mesh | THREE.BufferGeometry,
  opts?: FractureMeshOptions,
): FractureMeshResult;

/**
 * Spawn fractured shards into engine.scene as Rapier rigid bodies via engine.rigid.
 */
export function spawnFractureRigids(
  engine: any,
  fractureResultOrMesh: FractureMeshResult | THREE.Mesh | THREE.BufferGeometry,
  opts?: SpawnFractureRigidsOptions,
): FractureRigidsHandle;
