import type * as THREE from 'three/webgpu';
import type { FloraVertexAOOptions } from './tree.js';

export interface CreateBushOptions {
  /** Borrowed by mesh name. The project owns materials and textures. */
  materials?: Partial<Record<'foliage' | 'stems', THREE.Material>>;
  seed?: number;
  radius?: number;
  height?: number;
  clusters?: number;
  color?: THREE.ColorRepresentation;
  colorVar?: number;
  stemColor?: THREE.ColorRepresentation;
  ao?: boolean | FloraVertexAOOptions;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export interface CreateGrassClumpOptions {
  /** Borrowed by mesh name. The project owns materials and textures. */
  materials?: Partial<Record<'grass', THREE.Material>>;
  seed?: number;
  blades?: number;
  width?: number;
  height?: number;
  bend?: number;
  spread?: number;
  baseColor?: THREE.ColorRepresentation;
  /** Set to bake a two-color gradient. Otherwise edit material.color to recolor the clump. */
  tipColor?: THREE.ColorRepresentation;
  ao?: boolean | FloraVertexAOOptions;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export interface CreateFlowerOptions {
  /** Borrowed by mesh name. The project owns materials and textures. */
  materials?: Partial<Record<'flower-mesh', THREE.Material>>;
  seed?: number;
  height?: number;
  petals?: number;
  petalColor?: THREE.ColorRepresentation;
  centerColor?: THREE.ColorRepresentation;
  stemColor?: THREE.ColorRepresentation;
  count?: number;
  ao?: boolean | FloraVertexAOOptions;
  castShadow?: boolean;
  receiveShadow?: boolean;
}

export function createBush(opts?: CreateBushOptions): THREE.Group;
export function createGrassClump(opts?: CreateGrassClumpOptions): THREE.Mesh;
export function createFlower(opts?: CreateFlowerOptions): THREE.Group;
