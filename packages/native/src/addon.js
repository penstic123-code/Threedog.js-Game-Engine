// Shared native addon loader so NativeBackend, input, audio, and engine use the same instance.
//
// The one place a C++ failure becomes a coded error. C++ fail() (addon/common.h) throws "NativeBackend: <text>", or
// "NativeBackend: <code>: <text>" when the failure has a name (fsr3-unsupported, dlss-evaluate-failed, ...). Every addon function is wrapped
// once here so the JS error carries .code / .fix / .docs like any engine error: code "native-<code>", or native-addon-failed when C++ gave none.
// Errors that did not come from fail() (N-API argument type errors) pass through untouched.
import { createRequire } from 'node:module';
import { coded, errorInfo } from '../../engine/core/base/errorHints.js';

const FAIL = /^NativeBackend: (?:([a-z0-9]+(?:-[a-z0-9]+)+): )?/;

/** Turn a C++ fail() error into a coded one in place (same Error object, so the stack stays). @param {any} err */
export function tagNativeError(err) {
  const m = err instanceof Error && !err.code ? FAIL.exec(err.message) : null;
  if (!m) return err;
  const code = 'native-' + (m[1] ?? 'addon-failed');
  err.message = coded(code, err.message);
  return Object.assign(err, errorInfo({ code }));
}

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

/** The GPU device is gone (C++ names it device-removed): nothing can be drawn again, a pipeline that "failed to compile" on it is not the shader's fault @param {any} err */
export const isDeviceLost = err => err?.code === 'native-device-removed';
