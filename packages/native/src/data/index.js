// createWorld with every execution target wired: the compiler, the native target (the GPU target needs world.setGpu after the renderer exists).
// Native games, examples and tests create worlds here, so no caller repeats the injection.
import { createWorld as createCoreWorld } from '../../../engine/core/data/world.js';
import { createRequire } from 'node:module';

// System registration is synchronous. The pack traces nativeTarget (which imports compile)
// explicitly. An empty world and rows callbacks never need the compiler or the MSVC backend.
const require = createRequire(import.meta.url);
const compile = (...args) => require('../../../engine/core/data/compile.js').compileSystem(...args);
let target;
const native = () => target ??= require('./nativeTarget.js').nativeTarget;
export const dataPoolStats = () => target?.poolStats() ?? null;
export const createWorld = (opts = {}) => createCoreWorld({ compile, native, ...opts });
