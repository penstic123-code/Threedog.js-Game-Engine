import type * as THREE from 'three/webgpu';

export type ManifoldOperationName = 'union' | 'subtract' | 'intersect';

export interface InitManifoldOptions {
  /** Custom Emscripten locateFile override for manifold.wasm resolution. */
  locateFile?: (path: string, prefix: string) => string;
  /** Direct URL or filesystem path to manifold.wasm. */
  wasmUrl?: string;
}

export interface ManifoldBooleanOptions extends InitManifoldOptions {
  /** Apply world transform matrices of Mesh operands before boolean. Default: true. */
  applyTransform?: boolean;
  /** Explicit transform matrix override for operand A. */
  matrixA?: THREE.Matrix4;
  /** Explicit transform matrix override for operand B. */
  matrixB?: THREE.Matrix4;
  /** Vertex welding tolerance passed to Mesh.merge(). Default: 1e-5. */
  mergeTolerance?: number;
  /** Output material for returned mesh. Defaults to MeshStandardMaterial. */
  material?: THREE.Material;
}

export interface ManifoldBooleanResult {
  geometry: THREE.BufferGeometry;
  mesh: THREE.Mesh;
  volume: number;
  surfaceArea: number;
  genus: number;
  isWatertight: boolean;
  status: string;
  dispose(): void;
}

/**
 * Returns true if the manifold-3d WASM runtime has already been lazily initialized.
 */
export function isManifoldReady(): boolean;

/**
 * Lazily load and initialize the manifold-3d WASM singleton.
 */
export function initManifold(opts?: InitManifoldOptions): Promise<any>;

/**
 * Perform a watertight manifold boolean operation via manifold-3d WASM.
 * Automatically frees all temporary WASM Manifold instances in try/finally.
 */
export function manifoldBoolean(
  geoA: THREE.Mesh | THREE.BufferGeometry,
  geoB: THREE.Mesh | THREE.BufferGeometry,
  op: ManifoldOperationName,
  opts?: ManifoldBooleanOptions,
): Promise<ManifoldBooleanResult>;
