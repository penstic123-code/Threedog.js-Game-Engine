// @threedog/arch: zero-dependency 3D WFC solver, modular buildings with interior
// connectivity & colliders, Delaunay+MST 3D dungeons, seeded roads and layout checks.
// 100% WebGPURenderer (WebGPU + WebGL2) and headless Node compatible with zero pollution of threedog/core.
export { createWfcTileset, solveWfc3D, buildWfcScene } from './wfc.js';
export { createModularBuilding } from './building.js';
export { generateDungeon } from './dungeon.js';
export { generateRoadNetwork } from './roads.js';
export { inspectLayout } from './layout.js';
export { disposeArch } from './common.js';
