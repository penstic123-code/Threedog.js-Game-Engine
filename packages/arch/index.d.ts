// Optional procedural architecture starter (WFC, modular buildings, dungeons, road networks).
// Skip when custom architecture geometry or .glb models fit the game's art direction better.
import type * as THREE from 'three/webgpu';

export * from './wfc.js';
export * from './building.js';
export * from './dungeon.js';
export * from './roads.js';
export * from './layout.js';

export function disposeArch(object3d: THREE.Object3D | null | undefined): void;
