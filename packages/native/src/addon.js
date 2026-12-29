// Shared native addon loader so NativeBackend, input, audio, and engine use the same instance.
import { createRequire } from 'node:module';
import { tagNativeError } from './addonErrors.js';
export { tagNativeError, isDeviceLost } from './addonErrors.js';

// `arguments` + apply, not rest/spread: V8 passes them through without allocating, and the argument count C++ sees (info.Length()) stays exact.
const wrapFn = fn => function () {
  try { return fn.apply(this, arguments); } catch (e) { throw tagNativeError(e); }
};

const raw = createRequire(import.meta.url)('../build/threedog_native.node');
// Node's main-thread process.exit() bypasses napi_add_env_cleanup_hook before invoking C exit():
// stop and join async PSO workers cleanly on JS exit before Windows DLL Loader Lock begins.
process.on('exit', () => { try { raw.onProcessExit?.(); } catch { /* process exiting */ } });
export const native = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k, typeof v === 'function' ? wrapFn(v) : v]));

// Descriptor errors still throw synchronously. Only PSO creation returns a promise.
for (const name of ['createPipelineAsync', 'createComputePipelineAsync']) {
  const create = native[name];
  if (create) native[name] = function () {
    return create.apply(this, arguments).catch(error => { throw tagNativeError(error); });
  };
}
