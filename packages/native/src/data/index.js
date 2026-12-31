// createWorld with every execution target wired: the compiler, the native target (the GPU target needs world.setGpu after the renderer exists).
// Native games, examples and tests create worlds here, so no caller repeats the injection.
import { createWorld as createCoreWorld } from '../../../engine/core/data/world.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { createRequire } from 'node:module';

// System registration is synchronous. The pack traces nativeTarget (which imports compile)
// explicitly. An empty world and rows callbacks never need the compiler or the MSVC backend.
const require = createRequire(import.meta.url);
const compile = (...args) => require('../../../engine/core/data/compile.js').compileSystem(...args);
let target;
const native = () => target ??= require('./nativeTarget.js').nativeTarget;
export const dataPoolStats = () => target?.poolStats() ?? null;
export const dataCompileStats = () => target?.compileStats() ?? null;

// A visual effect can omit a pass whose PSO is missing. A world cannot
// publish its columns if even one node in the ordered batch was skipped.
function submitGpu(renderer, nodes) {
  const backend = renderer.backend;
  if (!backend?.isNativeBackend) return renderer.compute(nodes);
  if (renderer._isDeviceLost) throw codedError('native-device-removed', 'Cannot submit data compute after device loss');
  if (renderer._initialized === false) return renderer.init().then(() => submitGpu(renderer, nodes));
  const outer = backend._requiredCompute;
  backend._requiredCompute = nodes;
  try { return renderer.compute(nodes); }
  finally { backend._requiredCompute = outer; }
}

export const createWorld = (opts = {}) => createCoreWorld({ compile, native, submitGpu, ...opts });
