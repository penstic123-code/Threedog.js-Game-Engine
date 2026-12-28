import type * as THREE from 'three/webgpu';

export interface FloraInstanceTransform {
  x?: number;
  y?: number;
  z?: number;
  position?: [number, number, number] | THREE.Vector3;
  scale?: number | [number, number, number];
  scaleX?: number;
  scaleY?: number;
  scaleZ?: number;
  rotY?: number;
  rx?: number;
  ry?: number;
  rz?: number;
  matrix?: THREE.Matrix4;
  color?: THREE.ColorRepresentation;
}

export interface CreateFloraInstancesOptions {
  name?: string;
  castShadow?: boolean;
  receiveShadow?: boolean;
  raytrace?: boolean | 'opaque' | 'alpha' | 'shadow';
  frustumCulled?: boolean;
}

export function createFloraInstances(
  templateGroup: THREE.Object3D,
  transforms: FloraInstanceTransform[],
  opts?: CreateFloraInstancesOptions,
): THREE.Group;
