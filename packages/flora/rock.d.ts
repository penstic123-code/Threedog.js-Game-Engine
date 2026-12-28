import type * as THREE from 'three/webgpu';
import type { FloraVertexAOOptions } from './tree.js';

export interface CreateRockOptions {
  /** Borrowed by mesh name. The project owns materials and textures. */
  materials?: Partial<Record<'rock', THREE.Material>>;
  seed?: number;
  radius?: number;
  detail?: number;
  flatness?: number;
  angularity?: number;
  color?: THREE.ColorRepresentation;
  mossColor?: THREE.ColorRepresentation;
  mossAmount?: number;
  ao?: boolean | FloraVertexAOOptions;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export function createRock(opts?: CreateRockOptions): THREE.Mesh;
