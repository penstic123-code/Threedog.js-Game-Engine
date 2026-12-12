// createWorld with every execution target wired: the compiler, the native target (the GPU target needs world.setGpu after the renderer exists).
// Native games, examples and tests create worlds here, so no caller repeats the injection.
import { createWorld as createCoreWorld } from '../../../engine/core/data/world.js';
import { compileSystem } from '../../../engine/core/data/compile.js';
import { nativeTarget } from './nativeTarget.js';

export const createWorld = (opts = {}) => createCoreWorld({ compile: compileSystem, native: nativeTarget, ...opts });
