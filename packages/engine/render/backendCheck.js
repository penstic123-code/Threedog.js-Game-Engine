// WebGPU adapter probing and scene / material compatibility checks (split from render/backend.js).
// Imports nothing from three.

const CHECK_STATE = { deviceFrom: /** @type {any} */ (null) };

// The defaults a game's picture can pass, asked for at the adapter's own value in the one place the engine requests a device (a game's own renderer keeps the game's limits):
// the post chain's merged scene targets pass 32 bytes per pixel (render/fx/postWebGPU.tsl.js); a material with several texture layers, plus the lights' shadow maps, passes
// 16 textures and samplers per stage; a compute pass over scene data (storage buffers) passes the default 256 MB buffer and 128 MB storage binding
const ADAPTER_LIMITS = ['maxColorAttachmentBytesPerSample', 'maxColorAttachments', 'maxSampledTexturesPerShaderStage', 'maxSamplersPerShaderStage', 'maxBufferSize', 'maxStorageBufferBindingSize'];

/**
 * Why this browser cannot give WebGPU, or null when it can. Asks the same two questions three's init() asks (an adapter, then a device),
 * because three answers "no" only with a console warning and a silent switch to its WebGL2 backend, and the reason is lost there.
 * The probe device is destroyed at once; three's init() requests its own. A yes is kept per navigator.gpu, so only the page's first engine pays for a probe device;
 * the adapter is still asked each time, it costs no device. If the GPU goes bad later, three's own fallback still lands and _startRenderer says so.
 * @param {Record<string, number>} [limits] three's requiredLimits of a renderer the engine made: filled before its init() requests the device @param {string} [powerPreference] @param {any} [gpu]
 * @returns {Promise<string | null>}
 */
export async function whyNoWebGPU(limits, powerPreference, gpu) {
  if (!gpu) return 'navigator.gpu is missing';
  let adapter;
  try { adapter = await gpu.requestAdapter({ featureLevel: 'compatibility', powerPreference }); } catch (err) { return `requestAdapter() failed: ${err?.message ?? err}`; }
  if (!adapter) return 'requestAdapter() returned no adapter';
  // WebGPU hands out its default limits unless a higher one is asked for, whatever the hardware can do; asking what this adapter supports costs nothing and lifts each where it can
  if (limits) for (const k of ADAPTER_LIMITS) limits[k] ??= adapter.limits[k];
  if (CHECK_STATE.deviceFrom === gpu) return null;
  try { (await adapter.requestDevice()).destroy?.(); } catch (err) { return `requestDevice() failed: ${err?.message ?? err}`; }
  CHECK_STATE.deviceFrom = gpu;
  return null;
}

/**
 * The game's own onBeforeCompile on a material, or null.
 * three's default is the empty method on the farthest prototype that defines it (Material.prototype; read this way so this file imports nothing from three).
 * @param {any} m @returns {Function | null}
 */
function gameCompileHook(m) {
  const f = m.onBeforeCompile;
  if (typeof f !== 'function') return null;
  let base = null;
  for (let p = Object.getPrototypeOf(m); p; p = Object.getPrototypeOf(p)) if (Object.hasOwn(p, 'onBeforeCompile')) base = p.onBeforeCompile;
  return f === base ? null : f;
}

/**
 * What WebGPURenderer does not run, material by material; WebGPURenderer skips these without a word, so the engine names them.
 * Covered: ShaderMaterial / RawShaderMaterial, a game's onBeforeCompile, and (a rule render/patches.js adds) a patched classic material whose
 * patches cannot all run as nodes.
 */
const WEBGL_ONLY = [
  { test: m => m.isShaderMaterial, what: m => m.isRawShaderMaterial ? 'RawShaderMaterial' : 'ShaderMaterial',
    fix: 'write it as a NodeMaterial with TSL (three/tsl, the engine functions in threedog/tsl; see recipes/22-shaders.md)' },
  { test: m => !!gameCompileHook(m), what: m => `${m.type} with onBeforeCompile`,
    fix: "onBeforeCompile edits GLSL, which WebGPURenderer never compiles: set the material's nodes instead (a NodeMaterial's positionNode / colorNode with three/tsl), "
      + 'or a patch with a tsl version through applyEffects (recipes/22-shaders.md)' },
];

/** @type {((m: any) => string | null)[]} rules added by other files, each returning its own message (or null) */
const MORE_RULES = [];

/**
 * @internal render/patches.js: one more "does not run on WebGPURenderer" check (it knows the patch lists; this file imports nothing of it)
 * @param {(m: any) => string | null} rule
 */
export function addWebGPURule(rule) { MORE_RULES.push(rule); }

/** The message for one material on object o that WebGPURenderer will not run, or null */
function webglOnlyMaterial(m, o) {
  const rule = WEBGL_ONLY.find(w => w.test(m));
  if (rule) return `${rule.what(m)}${m.name ? ` '${m.name}'` : ''} on ${o.type} '${o.name || '(unnamed)'}' does not run on WebGPURenderer: ${rule.fix}`;
  for (const more of MORE_RULES) { const msg = more(m); if (msg) return `${msg.replace(/^\[threedog\] /, '')} (on ${o.type} '${o.name || '(unnamed)'}')`; }
  return null;
}

/** What WebGPURenderer will not run on one object's own materials (not its children), as a message naming it and the fix, or null @param {any} o */
export function webglOnlyOn(o) {
  for (const m of [o.material].flat()) { const msg = m && webglOnlyMaterial(m, o); if (msg) return msg; }
  return null;
}
