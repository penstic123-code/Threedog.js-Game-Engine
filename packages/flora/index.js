// @threedog/flora: procedural trees (@dgreenheck/ez-tree), bushes, grass clumps, flowers, and rocks.
// 100% WebGPURenderer (WebGPU + WebGL2) and headless Node compatible with zero pollution of threedog/core.
export { listTreePresets, createTree } from './tree.js';
export { createBush, createGrassClump, createFlower } from './foliage.js';
export { createRock } from './rock.js';
export { createFloraInstances } from './instances.js';
export { disposeFlora } from './common.js';
