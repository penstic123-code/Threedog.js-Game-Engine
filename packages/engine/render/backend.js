// Renderer facts that differ between WebGLRenderer and WebGPURenderer, read in one place.
// Why one file: counters (renderer.info), shadow-map refresh, the GPU name and one-off renders are spelled differently on the two renderers;
// read directly in every caller, each one would need its own WebGPU branch and the next renderer change would miss some of them.
// Plain three.js equivalent: renderer.info.render / .memory / .programs, renderer.shadowMap.autoUpdate / needsUpdate (WebGL) or
// light.shadow.autoUpdate / needsUpdate (WebGPU), WEBGL_debug_renderer_info (WebGL) or GPUDevice.adapterInfo (WebGPU).
// Imports nothing from three at all, and only engine files that do not either: threedog/tsl (render/fx) registers the WebGPU classes here, so
// WebGL games never load three/webgpu; and threedog/tsl reaches this file, so importing 'three' here would load WebGLRenderer into it.
// The two math classes the renderer borrow needs are handed in by the engine core (mathClasses).

import { codedError } from '../core/base/errorHints.js';
import { warnOnce } from '../core/base/validate.js';
import { notePatch, patchOn } from '../core/scene/threePatches.js';
import { isShown } from '../core/base/util.js';
import { checkVertexInputs } from './vertexInputs.js';
import { checkBindingLimits } from './bindingLimits.js';
import { nodeFrameOf, startRendererAnimation } from './threeCompat.js';
import { mathClasses, holdRenderer, releaseRenderer, borrowRenderer, compileThrough, readLayer } from './borrow.js';
import { whyNoWebGPU, firstNodeMaterial, addWebGPURule, webglOnlyOn } from './backendCheck.js';

export { mathClasses, holdRenderer, releaseRenderer, borrowRenderer, compileThrough, readLayer, whyNoWebGPU, firstNodeMaterial, addWebGPURule, webglOnlyOn };

/** Page-wide tier probe cache kept in one mutable container (zero top-level lets) */
const STATE = {
  probedName: /** @type {string | null} */ (null),
};

/** Samples of the MSAA the post chain's targets use, on both renderers */
export const MSAA_SAMPLES = 4;

/** Whether this is three's WebGPURenderer (either of its backends) @param {any} r */
export const isWebGPU = r => !!r?.isWebGPURenderer;

/**
 * The backend actually drawing: 'webgl' (WebGLRenderer), 'webgpu' or 'webgl2' (WebGPURenderer on its WebGL2 backend). Read after init().
 * @param {any} r @returns {'webgl' | 'webgpu' | 'webgl2'}
 */
export const backendName = r => !isWebGPU(r) ? 'webgl' : r.backend?.isWebGPUBackend ? 'webgpu' : 'webgl2';

/**
 * This frame's counters. drawCalls: WebGLRenderer counts draws in info.render.calls (the engine resets info itself each frame),
 * WebGPURenderer in info.render.drawCalls (its render.calls counts render() calls since start). programs: WebGL only (null on WebGPU).
 * @param {any} r @returns {{ drawCalls: number, triangles: number, programs: number | null, geometries: number, textures: number }}
 */
export function stats(r) {
  const i = r.info, gpu = isWebGPU(r);
  return { drawCalls: gpu ? i.render.drawCalls : i.render.calls, triangles: i.render.triangles, programs: programCount(r),
    geometries: i.memory.geometries, textures: i.memory.textures };
}

/**
 * Whether r has drawn at least once. Why here: WebGLRenderer counts frames in info.render.frame; WebGPURenderer has no such field (its
 * info.frame is the node frame, which three's own tick moves before anything is drawn) and counts render() calls since start in info.render.calls
 * @param {any} r @returns {boolean}
 */
export const drawnAFrame = r => (isWebGPU(r) ? r.info.render.calls : r.info.render.frame) > 0;

/** Compiled shader programs (WebGLRenderer keeps the list), or null where the renderer keeps none (WebGPU) @param {any} r @returns {number | null} */
export const programCount = r => isWebGPU(r) ? null : r.info.programs?.length ?? null;

/** WebGLRenderer's compiled programs (three's WebGLProgram objects) for cost reports; [] on WebGPU @param {any} r @returns {any[]} */
export const programList = r => isWebGPU(r) ? [] : r.info.programs ?? [];

// WebGPURenderer keeps no program list (renderer.info.programs is WebGL only); the code it generated lives on each RenderObject, reachable
// only from inside its render loop. renderer.debug.onNodeBuilderCreated(builder, renderObject) is three's one public hook there, so the
// last render object built per material is kept (weakly: the material's lifetime) and its NodeBuilderState read on demand.
// RECENT: the last builds in order, also weak, so a compile error (which three reports without its render object) can be matched back to one.
const NODE_PROGRAMS = new WeakMap(), RECENT = [], RECENT_MAX = 256;
notePatch('node-builder-hook', "renderer.debug.onNodeBuilderCreated of a WebGPURenderer: remembers the render object built per material and counts each program's vertex inputs, sampled textures and samplers " +
  "before its code is written (that builder's buildCode), a game's own hook still runs (render/backend.js)", () => {},
  { scope: 'engine renderer', lost: "on WebGPU: shader errors no longer name the material, shaderCost and the program costs in inspect.perf stay empty, and a program over the device's vertex inputs or texture bindings fails with three's raw pipeline error" });
/** @internal core/engine/Engine.js: on WebGPURenderer, remember the render object three builds per material (a game's own hook still runs) @param {any} r */
export function watchNodePrograms(r) {
  const d = r?.debug;
  if (!isWebGPU(r) || !d || d._threedogPrograms) return;
  const prev = d.onNodeBuilderCreated;
  d.onNodeBuilderCreated = (builder, ro) => {
    if (ro?.material && patchOn('node-builder-hook')) {
      NODE_PROGRAMS.set(ro.material, ro); RECENT.push(new WeakRef(ro)); if (RECENT.length > RECENT_MAX) RECENT.shift();
      const code = builder.buildCode;
      // the material's own build only: three's plain stand-in after a failed build gets the same render object, and must not fail again
      builder.buildCode = function () { if (this.material === ro.material) { checkVertexInputs(this, r); checkBindingLimits(this, r); } return code.call(this); };
    }
    prev?.(builder, ro);
  };
  d._threedogPrograms = true;
}

/**
 * @internal render/shaderErrors.js: the newest render object three built that passes test(renderObject), or null
 * @param {(ro: any) => boolean} test @returns {any}
 */
export function findNodeBuild(test) {
  for (let i = RECENT.length - 1; i >= 0; i--) { const ro = RECENT[i].deref(); try { if (ro && test(ro)) return ro; } catch { /* a disposed one */ } }
  return null;
}
/**
 * The code WebGPURenderer generated for a material (WGSL, or GLSL on its WebGL2 backend), or null until it was drawn once / off WebGPU.
 * samplers: texture bindings of the program.
 * @param {any} r @param {any} material @returns {{ vertexShader: string, fragmentShader: string, samplers: number } | null}
 */
export function nodeProgram(r, material) {
  const ro = isWebGPU(r) ? NODE_PROGRAMS.get(material) : null;
  if (!ro) return null;
  try {
    const s = ro.getNodeBuilderState();
    let samplers = 0;
    for (const g of s.bindings ?? []) for (const b of g.bindings ?? []) if (b.isSampledTexture) samplers++;
    return { vertexShader: s.vertexShader ?? '', fragmentShader: s.fragmentShader ?? '', samplers };
  } catch { return null; }
}

/**
 * GPU memory counters: WebGL's { geometries, textures } as three keeps them; WebGPU's object has many more keys, cut to the same two
 * so a report reads the same on both @param {any} r
 */
export function memory(r) {
  const m = r.info.memory;
  return isWebGPU(r) ? { geometries: m.geometries, textures: m.textures } : { ...m };
}

/** GPU memory in MB as three.js counts it (WebGPURenderer's info.memory.total: textures, buffers, programs it made; an estimate, not driver VRAM). null on
 *  WebGLRenderer, which keeps counts but no byte sizes @param {any} r @returns {number | null} */
export const GPU_MEMORY = "estimate: three's own count, not driver VRAM";
export const gpuMemoryMB = r => isWebGPU(r) ? Math.round(r.info.memory.total / 104857.6) / 10 : null;
/** Texture bytes as three.js counts them: WebGPURenderer's info.memory.texturesSize, every texture it uploaded (render targets and shadow maps too, which no material
 *  slot holds; TSL textures sit in nodes, not slots). null on WebGLRenderer, which counts textures but not their bytes @param {any} r @returns {number | null} */
export const countedTextureBytes = r => isWebGPU(r) ? r.info.memory.texturesSize ?? null : null;

/** Start this frame's counters from zero (the engine renders with info.autoReset off: onRender targets count too) @param {any} r */
export function resetStats(r) { r.info.reset(); }

/** Shadows on in the picture right now (the renderer's switch: what a game wrote directly counts too) @param {any} e */
export const shadowsOn = e => !!e.renderer?.shadowMap?.enabled;

/**
 * Shadow-map refresh. auto: redraw every frame (true) or only when asked (false); now: redraw on the next render.
 * WebGLRenderer has one switch for all lights (renderer.shadowMap); WebGPURenderer has it per light (light.shadow), so there every
 * shadow-casting light in the scene gets it, which is what the WebGL switch means.
 * @param {any} r @param {any} scene @param {{ auto?: boolean, now?: boolean }} o
 */
export function setShadowUpdate(r, scene, { auto, now } = {}) {
  if (!isWebGPU(r)) {
    if (auto !== undefined) r.shadowMap.autoUpdate = auto;
    if (now) {
      r.shadowMap.needsUpdate = true;
      for (const o of shadowLights(scene)) o.shadow.needsUpdate = true;   // a light under a budget (light.shadow.autoUpdate off) skips the pass without its own flag
    }
    return;
  }
  for (const o of shadowLights(scene)) {
    // the light's own flags too: cascades built later clone them (CSMShadowNode copies light.shadow per cascade on its first build)
    for (const s of [o.shadow, ...cascadeShadows(o)]) {
      if (auto !== undefined) s.autoUpdate = auto;
      if (now) s.needsUpdate = true;
    }
  }
}

/**
 * The lights with a shadow in a scene, kept up to date on add / remove (core/scene/sceneDelta.js) instead of walking the scene.
 * Why: these are asked for every frame (the cascades' early update, the budget's shadow pass count); a full
 * scene walk each time costs more than the frame's game code in a large, streaming world.
 * @param {any} scene @returns {Set<any>}
 */
function shadowLights(scene) {
  let w = LIGHTS.get(scene);
  if (!w) {
    if (!VISITOR.fn) throw codedError('engine-misuse', '[threedog] render/backend.js shadowLights: core/scene/sceneDelta.js is not loaded (the engine core registers it)');
    const set = new Set();
    w = { set, view: VISITOR.fn(scene, { enter: o => { if (o.isLight && o.shadow) set.add(o); }, leave: o => { set.delete(o); } }) };
    LIGHTS.set(scene, w);
  }
  w.view.sync();
  return w.set;
}
const LIGHTS = new WeakMap();   // scene -> { set, view }
// core/scene/sceneDelta.js hands its sceneVisitor in (it patches three's Object3D, so importing it here would pull 'three' into threedog/tsl)
const VISITOR = { fn: null };
/** @internal core/scene/sceneDelta.js at load @param {Function} fn */
export function useSceneVisitor(fn) { VISITOR.fn = fn; }

/**
 * Stop shadow redraws until the returned release() puts the switch back. For renders that draw the scene again within one frame (a post
 * effect's own scene render: ao normals, outline's normals and mask): three redraws every shadow map in each render() while autoUpdate is on, so on
 * WebGL ao drew them twice a frame (tests/specs/shadow-passes.mjs). A redraw already requested (needsUpdate) still happens on the next render;
 * the scene pass before this has used it up in the usual case. WebGPURenderer: a no-op (three draws a shadow there once per camera and frame by itself, however many passes render the scene).
 * @param {any} r @param {any} scene @returns {() => void}
 */
export function holdShadowRedraw(r, scene) {
  if (isWebGPU(r)) return () => {};
  const was = r.shadowMap.autoUpdate;
  setShadowUpdate(r, scene, { auto: false });
  return () => setShadowUpdate(r, scene, { auto: was });
}

/**
 * Request a shadow redraw on the next render for one light (and any extra / cascade lights) without waking other throttled shadow lights.
 * @internal
 * @param {any} r @param {any} light @param {any[]} [extra]
 */
export function redrawLightShadow(r, light, extra = []) {
  if (!isWebGPU(r) && !r.shadowMap.autoUpdate) r.shadowMap.needsUpdate = true;
  for (const s of [light.shadow, ...cascadeShadows(light), ...extra.map(l => l.shadow)]) if (s) s.needsUpdate = true;
}

/**
 * Whether a shadow redraw is already pending for one light (or its cascade lights).
 * @internal
 * @param {any} r @param {any} light @param {any[]} [extra] @returns {boolean}
 */
export function lightShadowPending(r, light, extra = []) {
  if (!isWebGPU(r)) {
    if (r.shadowMap.needsUpdate) return true;
    return [light, ...extra].some(l => l.castShadow && l.shadow?.needsUpdate);
  }
  const c = cascadeShadows(light);
  return (c.length ? c : [light.shadow]).some(s => s?.needsUpdate);
}

/**
 * Whether `to` moved farther than one quarter of `radius` from `from` (early redraw trigger for shadow boxes and cascades).
 * @internal
 * @param {{ x: number, y: number, z: number }} from @param {{ x: number, y: number, z: number }} to @param {number} radius @returns {boolean}
 */
export function leftQuarter(from, to, radius) {
  const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z;
  return dx * dx + dy * dy + dz * dz > (radius / 4) ** 2;
}

/**
 * The per-cascade LightShadow objects of a light whose shadow is a cascade shadow node (three's CSMShadowNode: render/cascades.tsl.js),
 * else []. Its cascade lights are plain Object3Ds, not lights, so a scene walk for lights never reaches their flags.
 * @param {any} light @returns {any[]}
 */
const cascadeShadows = light => light.shadow.shadowNode?.lights?.map(l => l.shadow) ?? [];

/**
 * The shadow maps the next render draws, as [{ shadow, faces }] (faces: 6 for a point light's cube map, else 1). Why one list for both
 * renderers: on WebGL every cascade is a DirectionalLight in the scene, while on WebGPURenderer a cascade shadow node draws one map per
 * cascade for a single light (its cascade lights are not in the scene and the light's own map is never drawn); counting lights counted
 * the WebGPU cascades once. Before the node's first build its cascades do not exist yet: the light's shadow stands in for each, since
 * the node clones it per cascade.
 * @param {any} r @param {any} scene @returns {{ shadow: any, faces: number }[]}
 */
export function shadowMaps(r, scene) {
  /** @type {{ shadow: any, faces: number }[]} */ const out = [];
  if (!r.shadowMap?.enabled) return out;
  for (const o of shadowLights(scene)) {
    if (!o.castShadow || !isShown(o)) continue;
    const node = isWebGPU(r) ? o.shadow.shadowNode : null;
    if (node?.cascades > 0 && Array.isArray(node.lights)) {
      const c = cascadeShadows(o);
      for (let i = 0; i < node.cascades; i++) out.push({ shadow: c[i] ?? o.shadow, faces: 1 });
      continue;
    }
    out.push({ shadow: o.shadow, faces: o.isPointLight ? 6 : 1 });
  }
  return out;
}

/**
 * The GPU's name as the browser reports it, or '' when it hides it. WebGL: WEBGL_debug_renderer_info. WebGPU: the device's adapterInfo
 * (known only after init(); '' before). WebGPURenderer on its WebGL2 backend: that backend's context, read like WebGL.
 * @param {any} r @returns {string}
 */
function gpuName(r) {
  if (isWebGPU(r) && r.backend?.isWebGPUBackend) {
    const a = r.backend.device?.adapterInfo;
    return a ? [a.vendor, a.architecture, a.device, a.description].filter(Boolean).join(' ') : '';
  }
  return glName(isWebGPU(r) ? r.backend?.gl : r.getContext());
}
/**
 * What the renderer in use can run, for describe().renderer: an AI reads here what a game may rely on, instead of learning it from a shader that fails.
 * compute: 'compute-shaders' on WebGPU; 'transform-feedback' on WebGPURenderer's WebGL2 backend, which runs renderer.compute() through vertex shaders, so no
 * storage textures, atomics or workgroup memory; null on WebGLRenderer.
 * @param {any} r @returns {{ gpu: string | null, tsl: boolean, glsl: boolean, compute: 'compute-shaders' | 'transform-feedback' | null }}
 */
export function backendFacts(r) {
  const name = backendName(r);
  return { gpu: gpuName(r) || null, tsl: name !== 'webgl', glsl: name === 'webgl',
    compute: name === 'webgpu' ? 'compute-shaders' : name === 'webgl2' ? 'transform-feedback' : null };
}

/** @param {any} gl @returns {string} */
function glName(gl) {
  if (!gl) return '';
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '';
}

/** Roughly the device tier: phones and integrated / software GPUs count as low. Only sets defaults; settings can change them. @param {any} r @returns {'low' | 'high'} */
export function tier(r) { return tierOf(() => gpuName(r)); }
/** @param {() => string} name @returns {'low' | 'high'} */
function tierOf(name) {
  try {
    if (matchMedia('(pointer: coarse)').matches) return 'low';
    if (/intel|uhd|iris|mali|adreno|powervr|swiftshader|llvmpipe|software/i.test(name())) return 'low';
  } catch (e) { warnOnce(`[backend] the device tier could not be detected (${e?.message ?? e}); assuming a high-end device`); }   // said once: a wrong guess changes every tier-following default
  return 'high';
}
/**
 * The tier before the engine builds its renderer, read from a throwaway 1x1 WebGL context (made once a page, then released). Why: the
 * canvas's own MSAA (antialias) is fixed when its context is created, and the default MSAA follows the tier; with the tier known first, an
 * effect-free frame draws straight to an MSAA canvas instead of through the post chain's MSAA targets (render/PostFX.js active).
 * @returns {'low' | 'high'}
 */
export function tierBeforeRenderer() {
  return tierOf(() => {
    if (STATE.probedName === null) {
      const c = document.createElement('canvas'), gl = c.getContext('webgl2') ?? c.getContext('webgl');
      STATE.probedName = glName(gl);
      gl?.getExtension('WEBGL_lose_context')?.loseContext();
    }
    return STATE.probedName;
  });
}
/** Whether r draws to its canvas with MSAA of its own (WebGL: the context's antialias; WebGPU: renderer.samples), both fixed at creation @param {any} r */
export const ownMsaa = r => (isWebGPU(r) ? r.samples > 0 : !!r.getContextAttributes?.()?.antialias);

/** The WebGL context for EXT_disjoint_timer_query GPU timing, or null (WebGPURenderer: three owns its timestamp queries) @param {any} r */
export const timerContext = r => isWebGPU(r) ? null : r.getContext();

/** Highest texture anisotropy the GPU allows @param {any} r @returns {number} */
export const maxAnisotropy = r => (isWebGPU(r) ? r.getMaxAnisotropy?.() : r.capabilities?.getMaxAnisotropy?.()) ?? 1;

/** Release the GPU context of a renderer the engine built (after renderer.dispose()). WebGPURenderer's dispose already lets the device go. @param {any} r */
export function releaseContext(r) { if (!isWebGPU(r)) r.forceContextLoss(); }

/** @type {WeakMap<any, number>} per WebGPURenderer: the node frame id the engine last drew in (freshFrame) */
const drawnIn = new WeakMap();

/**
 * Make the next render of r a frame of its own. Why: WebGPURenderer runs a node's per-frame work (NodeUpdateType.FRAME, e.g. the scene pass of
 * a RenderPipeline, pass()) once per node frame, and three advances that frame only in its own requestAnimationFrame tick (Animation.js:
 * nodeFrame.update(), info.frame = frameId). A second engine render in the same task (a photo after the loop's frame, step() run several times,
 * two renderOnce() calls) would otherwise show the first render's scene pass again: same picture, wrong camera. This advances the node frame
 * the same two lines three's tick does, only when the engine already drew in the current one, so the normal loop (one draw per tick) is
 * untouched. WebGLRenderer has no node frames: nothing to do.
 * @param {any} r
 */
export function freshFrame(r) {
  const f = isWebGPU(r) ? nodeFrameOf(r) : null;   // available after init(); before it nothing has been drawn
  if (!f) return;
  // three's first render() starts that tick, and starting it runs one tick at once: left to render(), the id moves inside the first draw, after the
  // line below noted it, so the next draw took the id for new and its scene pass, already done in that id, showed the first draw's picture again
  startRendererAnimation(r);
  if (drawnIn.get(r) === f.frameId) { f.update(); r.info.frame = f.frameId; }
  drawnIn.set(r, f.frameId);
}

/**
 * Draw scene with camera once into target (null = the canvas), outside the frame loop, and put the previous target back. The same call on
 * both renderers; on WebGPURenderer it starts a fresh node frame first (freshFrame), so two calls in one task give two pictures.
 * No post chain here (this is the renderer-level draw): engine.renderOnce() is the one that goes through engine.post.
 * Plain three.js equivalent: renderer.setRenderTarget(target); renderer.render(scene, camera); renderer.setRenderTarget(prev).
 * @param {any} r @param {any} scene @param {any} camera @param {any} [target]
 */
export function renderOnce(r, scene, camera, target = null) {
  freshFrame(r);
  borrowRenderer(r, () => { r.setRenderTarget(target); r.render(scene, camera); });
}

/** Make three's light node drop the shadow it cached (AnalyticLightNode listens for the light's 'dispose'; its version bump recompiles) @param {any} light */
export function rebuildShadow(light) { light.dispatchEvent({ type: 'dispose' }); }

/** A text that changes when the camera's projection does, for "did it change" checks @param {any} cam @returns {string} */
export const projectionKey = cam => (cam.isPerspectiveCamera ? `${cam.fov},${cam.aspect},${cam.near},${cam.far},${cam.zoom}` : `${cam.left},${cam.right},${cam.top},${cam.bottom},${cam.near},${cam.far},${cam.zoom}`);

/**
 * Zero-allocation numeric check for whether `cam`'s projection changed since the last call that wrote into `cache`.
 * @param {any} cam @param {any} cache @returns {boolean}
 */
export function syncProjection(cam, cache) {
  if (cam.isPerspectiveCamera) {
    if (cache.p === true && cache.lens === cam.fov && cache.aspect === cam.aspect && cache.near === cam.near && cache.far === cam.far && cache.zoom === cam.zoom) return false;
    cache.p = true; cache.lens = cam.fov; cache.aspect = cam.aspect; cache.near = cam.near; cache.far = cam.far; cache.zoom = cam.zoom;
    return true;
  }
  if (cache.p === false && cache.left === cam.left && cache.right === cam.right && cache.top === cam.top && cache.bottom === cam.bottom && cache.near === cam.near && cache.far === cam.far && cache.zoom === cam.zoom) return false;
  cache.p = false; cache.left = cam.left; cache.right = cam.right; cache.top = cam.top; cache.bottom = cam.bottom; cache.near = cam.near; cache.far = cam.far; cache.zoom = cam.zoom;
  return true;
}

// ---------- the WebGPU route (createEngine({ renderer: 'webgpu' }); docs/plans/2026-11-03-webgpu-phase2.md section 1) ----------

// One registration entry for everything threedog/tsl brings (the three/webgpu classes and each node-side part). Why one table here: before,
// the classes had their own setter and five parts each had a global symbol, a lookup function and its own "not loaded" error (four codes);
// a sixth part had nothing to copy. Now a .tsl.js file calls registerWebGPUPart(name, impl) once at load, and every user asks
// webgpuPart(name, who): the same error code and the same fix line wherever threedog/tsl is missing.
// Module scope, not a page global: the .tsl.js files import this file, so they always fill the table the engine copy using them reads.
/** @typedef {'classes' | 'nodePatches' | 'particles' | 'post' | 'sky' | 'cascades' | 'shadowCache' | 'impostor'} WebGPUPartName */
/** @type {Map<string, any>} */
const PARTS = new Map();
/**
 * @internal threedog/tsl files: hand over one WebGPU part (render/fx/index.js loads them all)
 * @param {WebGPUPartName} name @param {any} impl
 */
export function registerWebGPUPart(name, impl) { PARTS.set(name, impl); }
/**
 * A registered WebGPU part, or the one error for "threedog/tsl not loaded" naming who needed it
 * @param {WebGPUPartName} name @param {string} who  what was being built, e.g. "[sky] the dome"
 */
export function webgpuPart(name, who) {
  const p = PARTS.get(name);
  if (!p) throw codedError('webgpu-needs-tsl', `[threedog] ${who} on WebGPURenderer needs threedog/tsl loaded: add import 'threedog/tsl' at the top of the game's entry `
    + '(the engine core never imports it, so WebGL games stay small)');
  return p;
}
/** A registered WebGPU part or null (for code that has a WebGL answer when threedog/tsl is absent) @param {WebGPUPartName} name */
export const webgpuPartOrNull = name => PARTS.get(name) ?? null;
/** @internal tests: take a part away (null) or put one back, to check the "not loaded" error; returns the previous one @param {WebGPUPartName} name @param {any} impl */
export function swapWebGPUPart(name, impl) { const prev = PARTS.get(name) ?? null; if (impl == null) PARTS.delete(name); else PARTS.set(name, impl); return prev; }

// Parts built for the renderer before start() knew the backend. createEngine({ renderer: 'webgpu', fallback: 'webgl' }) swaps the
// WebGPURenderer for a WebGLRenderer inside start(), after modules installed and built node materials (the sky dome). Each such part
// registers a rebuild here; start() runs them right after the swap (core/engine/startup.js), so no part keeps a node material WebGL cannot draw.
const SWAP = new WeakMap();   // engine -> Set of rebuilds
/**
 * @internal Run fn when the engine's renderer is replaced in start() (fallback 'webgl'); returns { remove() }
 * @param {any} engine @param {() => void} fn
 */
export function onRendererSwap(engine, fn) {
  let set = SWAP.get(engine);
  if (!set) SWAP.set(engine, set = new Set());
  set.add(fn);
  return { remove: () => { set.delete(fn); } };
}
/** @internal core/engine/startup.js after the swap: rebuild every registered part for engine.renderer @param {any} engine */
export function rendererSwapped(engine) { for (const fn of [...(SWAP.get(engine) ?? [])]) fn(); }
