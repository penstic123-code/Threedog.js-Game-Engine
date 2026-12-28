import type * as THREE from 'three/webgpu';

export type CsgOperationName = 'union' | 'subtract' | 'intersect';

export interface CsgBooleanOptions {
  /** Output material for the returned mesh. Defaults to a WebGPU-safe MeshStandardMaterial. */
  material?: THREE.Material;
  /** Preserve material groups from operands. Default: false. */
  useGroups?: boolean;
  /** Apply world transform matrices of Mesh operands before CSG. Default: true. */
  applyTransform?: boolean;
  /** Explicit transform matrix override for targetA. */
  matrixA?: THREE.Matrix4;
  /** Explicit transform matrix override for targetB. */
  matrixB?: THREE.Matrix4;
  /** Center the resulting geometry around the origin. Default: false. */
  center?: boolean;
}

export interface CsgBooleanResult {
  geometry: THREE.BufferGeometry;
  mesh: THREE.Mesh;
  dispose(): void;
}

/**
 * Perform a CSG boolean operation ('union' | 'subtract' | 'intersect') via three-bvh-csg.
 */
export function csgBoolean(
  targetA: THREE.Mesh | THREE.BufferGeometry,
  targetB: THREE.Mesh | THREE.BufferGeometry,
  op: CsgOperationName,
  opts?: CsgBooleanOptions,
): CsgBooleanResult;
