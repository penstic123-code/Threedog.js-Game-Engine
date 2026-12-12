// The heavy engine.dev.inspect.* readers and engine.dev.catalog in one lazy chunk: dev.js loads this file with a dynamic import, so a player's first load does not carry
// code only a test, the dev bridge or an AI session calls (core/inspect/dev.js: toolsReady / loadTools).
export { inspectScene } from './InspectScene.js';
export { inspectSeen } from './InspectSeen.js';
export { inspectGi } from './InspectGi.js';
export { inspectHdr } from './InspectHdr.js';
export { inspectMaterials } from './InspectMaterials.js';
export { inspectPerf } from './InspectPerf.js';
export { catalog } from './catalog.js';
