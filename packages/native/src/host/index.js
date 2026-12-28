// Layer 1 (native-host): pure desktop host shell entry.
// Aggregates window/input/audio bridge, filesystem saves, worker shim, remote UI bridge,
// GPU timer, fault isolation, dev bridge, and hot reload with zero rendering or GI dependencies.
export { createNativeHost, WebWorkerShim } from '../nativeHost.js';
export { FsSaveStore, gameDir } from '../saveStoreFs.js';
export { createNativeUIHost, makeFileStorage } from '../uiBridge.js';
export { sdlDevices, addonKeyLayout } from '../input.js';
export { NativeGpuTimer } from '../gpuTimer.js';
export { createFaults } from '../faults.js';
export { startDevBridge } from './devBridge.js';
export { NativeHot } from '../hot.js';
