import type * as THREE from 'three/webgpu';

export interface FloraVertexAOOptions {
  samples?: number;
  radius?: number;
  strength?: number;
  bias?: number;
  occluders?: THREE.BufferGeometry[];
  seed?: number;
}

export interface CreateTreeOptions {
  /** Borrowed by mesh name. The project owns materials and textures. Custom leaf cards need their own cutout and sidedness. */
  materials?: Partial<Record<'branches' | 'leaves' | `trellis-${number}`, THREE.Material>>;
  preset?: string;
  seed?: number;
  scale?: number;
  /** Geometry tessellation detail ('medium' default ~5k tris; 'low' ~2k for dense forests; 'high' ~24k for hero specimen trees). */
  detail?: 'low' | 'medium' | 'high';
  /** DXR/DDGI raytrace mode for leaf cards (default 'opaque' to skip expensive any-hit shaders while preserving raster alpha cutout). */
  leafRaytrace?: boolean | 'opaque' | 'alpha';
  barkColor?: THREE.ColorRepresentation;
  /** Material tint. Edit leaves.material.color in place to keep the mask and vertex AO. */
  leafColor?: THREE.ColorRepresentation;
  procedural?: boolean;
  ao?: boolean | FloraVertexAOOptions;
  castShadow?: boolean;
  receiveShadow?: boolean;
  overrides?: Record<string, unknown>;
}

export function listTreePresets(): string[];
export function createTree(presetOrOpts?: string | CreateTreeOptions): THREE.Group;
