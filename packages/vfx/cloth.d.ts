import type * as THREE from 'three/webgpu';

export type Vec3Like = [number, number, number] | THREE.Vector3 | { x: number; y: number; z: number };

export interface SphereObstacle {
  center: Vec3Like;
  radius: number;
}

export interface VerletAttachOptions {
  /** Static wind vector, scalar, or callback(dt) => wind. Defaults to engine.gfx.uniforms.uWind. */
  wind?: Vec3Like | number | ((dt: number) => Vec3Like | number);
  /** Multiplier applied when reading engine.gfx.uniforms.uWind. Default: 1.0. */
  windScale?: number;
  /** Direction vector used when reading engine.gfx.uniforms.uWind. */
  windDir?: Vec3Like;
}

export interface VerletAttachHandle {
  remove(): void;
  dispose(): void;
}

export interface VerletRopeOptions {
  segments?: number;
  length?: number;
  start?: Vec3Like;
  end?: Vec3Like;
  radius?: number;
  radialSegments?: number;
  gravity?: Vec3Like;
  damping?: number;
  iterations?: number;
  groundY?: number | null;
  obstacles?: SphereObstacle[];
  pinStart?: boolean;
  pinEnd?: boolean;
  color?: number;
  material?: THREE.Material;
}

export interface VerletRopeHandle {
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  particleCount: number;
  step(dt: number, wind?: Vec3Like | number): void;
  pin(index: number, pos?: Vec3Like): void;
  unpin(index: number): void;
  setAnchor(index: number, pos: Vec3Like): void;
  setObstacles(obstacles: SphereObstacle[]): void;
  getPositions(): Float32Array;
  attachToEngine(engine: any, opts?: VerletAttachOptions): VerletAttachHandle;
  remove(): void;
  dispose(): void;
}

export interface VerletClothOptions {
  cols?: number;
  rows?: number;
  width?: number;
  height?: number;
  origin?: Vec3Like;
  gravity?: Vec3Like;
  damping?: number;
  iterations?: number;
  groundY?: number | null;
  obstacles?: SphereObstacle[];
  pinMode?: 'corners' | 'top' | 'none';
  color?: number;
  material?: THREE.Material;
}

export interface VerletClothHandle {
  mesh: THREE.Mesh;
  geometry: THREE.BufferGeometry;
  cols: number;
  rows: number;
  particleCount: number;
  step(dt: number, wind?: Vec3Like | number): void;
  pin(index: number, pos?: Vec3Like): void;
  unpin(index: number): void;
  setAnchor(index: number, pos: Vec3Like): void;
  setObstacles(obstacles: SphereObstacle[]): void;
  getPositions(): Float32Array;
  attachToEngine(engine: any, opts?: VerletAttachOptions): VerletAttachHandle;
  remove(): void;
  dispose(): void;
}

/**
 * Create a zero-GC Verlet rope backed by preallocated Float32Arrays.
 */
export function createVerletRope(opts?: VerletRopeOptions): VerletRopeHandle;

/**
 * Create a zero-GC Verlet cloth grid backed by preallocated Float32Arrays.
 */
export function createVerletCloth(opts?: VerletClothOptions): VerletClothHandle;
