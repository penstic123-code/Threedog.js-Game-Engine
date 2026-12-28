// Optional Three geometry. Single-hue parts use material.color, vertex detail and windWeight.
// Use createFloraInstances with your own template for different silhouettes.
import type * as THREE from 'three/webgpu';

export type { FloraVertexAOOptions, CreateTreeOptions } from './tree.js';
export { listTreePresets, createTree } from './tree.js';

export type {
  CreateBushOptions,
  CreateGrassClumpOptions,
  CreateFlowerOptions,
} from './foliage.js';
export { createBush, createGrassClump, createFlower } from './foliage.js';

export type { CreateRockOptions } from './rock.js';
export { createRock } from './rock.js';

export type { FloraInstanceTransform, CreateFloraInstancesOptions } from './instances.js';
export { createFloraInstances } from './instances.js';

export function disposeFlora(object3d: THREE.Object3D | null | undefined): void;
