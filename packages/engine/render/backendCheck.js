// WebGPU adapter probing and scene / material compatibility checks (split from render/backend.js).
// Imports nothing from three.

const CHECK_STATE = { deviceFrom: /** @type {any} */ (null) };

// The defaults a game's picture can pass, asked for at the adapter's own value in the one place the engine requests a device (a game's own renderer keeps the game's limits):
// the post chain's merged scene targets pass 32 bytes per pixel (render/fx/postWebGPU.tsl.js); a material with several texture layers, plus the lights' shadow maps, passes
// 16 textures and samplers per stage; voxelGI's triangle buffer (three's VXGIVolume, about 200 bytes a triangle) passes a 256 MB buffer and a 128 MB storage binding
const ADAPTER_LIMITS = ['maxColorAttachmentBytesPerSample', 'maxColorAttachments', 'maxSampledTexturesPerShaderStage', 'maxSamplersPerShaderStage', 'maxBufferSize', 'maxStorageBufferBindingSize'];

/**
 * Why this browser cannot give WebGPU, or null when it can. Asks the same two questions three's init() asks (an adapter, then a device),
 * because three answers "no" only with a console warning and a silent switch to its WebGL2 backend, and the reason is lost there.
 * The probe device is destroyed at once; three's init() requests its own. A yes is kept per navigator.gpu, so only the page's first engine pays for a probe device;
 * the adapter is still asked each time, it costs no device. If the GPU goes bad later, three's own fallback still lands and _startRenderer says so.
 * @param {Record<string, number>} [limits] three's requiredLimits of a renderer the engine made: filled before its init() requests the device @param {string} [powerPreference]
 * @returns {Promise<string | null>}
 */
export async function whyNoWebGPU(limits, powerPreference) {
  const gpu = typeof navigator === 'undefined' ? undefined : /** @type {any} */ (navigator).gpu;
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

/** Each material on a scene object, once @param {any} scene @param {(m: any, o: any) => void} fn */
function eachMaterial(scene, fn) {
  const seen = new Set();
  scene.traverse(o => { for (const m of [o.material].flat()) if (m && !seen.has(m)) { seen.add(m); fn(m, o); } });
}

/** The first NodeMaterial in the scene (TSL; WebGLRenderer cannot draw it) as { material, object }, or null @param {any} scene */
export function firstNodeMaterial(scene) {
  /** @type {{ material: any, object: any } | null} */ let hit = null;
  eachMaterial(scene, (m, o) => { if (!hit && m.isNodeMaterial) hit = { material: m, object: o }; });
  return hit;
}

/**
 * The game's own onBeforeCompile on a material, or null. The engine's patch wrapper (render/patches.js patchMaterial) is not the game's:
 * it marks itself and hands out the game's part kept under it, so a patched engine material counts only when the game added a hook too.
 * three's default is the empty method on the farthest prototype that defines it (Material.prototype; read this way so this file imports nothing from three).
 * @param {any} m @returns {Function | null}
 */
function gameCompileHook(m) {
  let f = m.onBeforeCompile;
  const kept = f?.[Symbol.for('threedog.patchWrapper')];
  if (kept) f = kept();
  if (typeof f !== 'function') return null;
  let base = null;
  for (let p = Object.getPrototypeOf(m); p; p = Object.getPrototypeOf(p)) if (Object.hasOwn(p, 'onBeforeCompile')) base = p.onBeforeCompile;
  return f === base ? null : f;
}

/**
 * What WebGPURenderer does not run (plan section 1.3), material by material; WebGPURenderer skips these without a word, so the engine names them.
 * Covered: ShaderMaterial / RawShaderMaterial, a game's onBeforeCompile, and (a rule render/patches.js adds) a patched classic material whose
 * patches cannot all run as nodes. three Pass objects in engine.post are named by the WebGPU post chain itself (render/fx/postWebGPU.tsl.js).
 */
const WEBGL_ONLY = [
  { test: m => m.isShaderMaterial, what: m => m.isRawShaderMaterial ? 'RawShaderMaterial' : 'ShaderMaterial',
    fix: 'write it as a NodeMaterial with TSL (three/tsl, the engine functions in threedog/tsl), or stay on WebGL (no renderer option)' },
  { test: m => !!gameCompileHook(m), what: m => `${m.type} with onBeforeCompile`,
    fix: "onBeforeCompile edits GLSL, which WebGPURenderer never compiles: set the material's nodes instead (a NodeMaterial's positionNode / colorNode with three/tsl), "
      + 'or a patch with a tsl version through applyEffects, or stay on WebGL (no renderer option)' },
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
