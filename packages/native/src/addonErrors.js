// The one place a C++ failure becomes a coded error. C++ fail() (addon/common.h) throws "NativeBackend: <text>", or
// "NativeBackend: <code>: <text>" when the failure has a name (fsr3-unsupported, dlss-evaluate-failed, ...). Every addon function is wrapped
// once here so the JS error carries .code / .fix / .docs like any engine error: code "native-<code>", or native-addon-failed when C++ gave none.
// Errors that did not come from fail() (N-API argument type errors) pass through untouched.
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

/** The GPU device is gone (C++ names it device-removed): nothing can be drawn again, a pipeline that "failed to compile" on it is not the shader's fault @param {any} err */
export const isDeviceLost = err => err?.code === 'native-device-removed';
