// Renderer facts for WebGPURenderer (counters, shadow-map refresh, GPU name, one-off renders), read in one place.
// Why one file: counters (renderer.info), shadow-map refresh, the GPU name and one-off renders are read through three's private fields in places;
// read directly in every caller, the next three change would miss some of them.
// Plain three.js equivalent: renderer.info.render / .memory, light.shadow.autoUpdate / needsUpdate, GPUDevice.adapterInfo (WebGPU) or
// WEBGL_debug_renderer_info (its WebGL2 backend).

import { Vector4, Color } from 'three/webgpu';
import { codedError } from '../core/base/errorHints.js';
import { warnOnce, PROD } from '../core/base/validate.js';
import { notePatch, patchOn } from '../core/scene/threePatches.js';
import { isShown } from '../core/base/util.js';
import { moduleOwnerOf } from '../core/scene/things.js';
import { checkVertexInputs } from './vertexInputs.js';
import { checkBindingLimits } from './bindingLimits.js';
import { canvasViewportOf } from './threeCompat.js';
import { hookRendererMethod } from './rendererHooks.js';
import { whyNoWebGPU, addWebGPURule, webglOnlyOn } from './backendCheck.js';

export { whyNoWebGPU, addWebGPURule, webglOnlyOn };

/** Samples of the MSAA the post chain's targets use */
export const MSAA_SAMPLES = 4;

/**
 * Runtime identity for reports. Native shares Three's WebGPU node and texture conventions
 * (isWebGPUBackend) while drawing through D3D12. Use the flag for those conventions.
 * @param {any} r @returns {'webgpu' | 'webgl2' | 'native-d3d12'}
 */
export const backendName = r => r?.backend?.isNativeBackend ? 'native-d3d12' : r?.backend?.isWebGPUBackend ? 'webgpu' : 'webgl2';
/** The device's largest 2D texture side: WebGPU maxTextureDimension2D, WebGL2 MAX_TEXTURE_SIZE (spec minimum 2048, commonly 4096-16384); the WebGPU default 8192 when it cannot be read
 * @param {any} r @returns {number} */
export const maxTextureSize = r => r?.backend?.device?.limits?.maxTextureDimension2D ?? r?.backend?.gl?.getParameter(r.backend.gl.MAX_TEXTURE_SIZE) ?? 8192;
/** The largest 3D texture side (WebGPU default 2048; WebGL2 spec minimum 256): the GI pool lays out its SH atlas by it */
export const max3DTextureSize = r => r?.backend?.device?.limits?.maxTextureDimension3D ?? r?.backend?.gl?.getParameter(r.backend.gl.MAX_3D_TEXTURE_SIZE) ?? 2048;

/**
 * This frame's counters. drawCalls: WebGPURenderer counts draws in info.render.drawCalls (its render.calls counts render() calls since start).
 * @param {any} r @returns {{ drawCalls: number, triangles: number, programs: number | null, geometries: number, textures: number }}
 */
export function stats(r) {
  const i = r.info;
  return { drawCalls: i.render.drawCalls, triangles: i.render.triangles, programs: programCount(r),
    geometries: i.memory.geometries, textures: i.memory.textures };
}

/**
 * Whether r has drawn at least once (WebGPURenderer counts render() calls since start in info.render.calls).
 * @param {any} r @returns {boolean}
 */
export const drawnAFrame = r => r.info.render.calls > 0;

/** Id of the frame the renderer last started (renderer.info.frame, three's own counter); unchanged while nothing renders, so a stepped or headless engine keeps one id @param {any} r @returns {number | undefined} */
export const frameId = r => r?.info?.frame;

/**
 * Which frame each object was last drawn in (any pass, shadow included): WeakMap object -> frameId, kept by the native renderer; null on three's
 * WebGPURenderer, which keeps no such record (a caller that needs it wraps object.onBeforeRender there).
 * @param {any} r @returns {WeakMap<object, number> | null}
 */
export const drawStamps = r => r?.drawnAt ?? null;

/** Compiled node shader builds on WebGPURenderer (counted via onNodeBuilderCreated; used for compile-stall and light-recompile detection) @param {any} r @returns {number | null} */
export const programCount = r => BUILD_COUNT.get(r) ?? null;

// WebGPURenderer keeps no program list (renderer.info.programs is WebGL only); the code it generated lives on each RenderObject, reachable
// only from inside its render loop. renderer.debug.onNodeBuilderCreated(builder, renderObject) is three's one public hook there, so the
// last render object built per material is kept (weakly: the material's lifetime) and its NodeBuilderState read on demand.
// RECENT: the last builds in order, also weak, so a compile error (which three reports without its render object) can be matched back to one.
const NODE_PROGRAMS = new WeakMap(), BUILD_COUNT = new WeakMap(), RECENT = [], RECENT_MAX = 256;
notePatch('node-builder-hook', "renderer.debug.onNodeBuilderCreated of a WebGPURenderer: remembers the render object built per material and counts each program's vertex inputs, sampled textures and samplers " +
  "before its code is written (that builder's buildCode), a game's own hook still runs (render/backend.js)", () => {},
  { scope: 'engine renderer', lost: "on WebGPU: shader errors no longer name the material, shaderCost and the program costs in inspect.perf stay empty, and a program over the device's vertex inputs or texture bindings fails with three's raw pipeline error" });
const PROGRAM_HOOKS = new WeakMap();
/** @internal core/engine/Engine.js: remember the render object per material while attached. @param {any} r @param {AbortSignal} [signal] */
export function watchNodePrograms(r, signal) {
  hookRendererMethod(PROGRAM_HOOKS, r?.debug, 'onNodeBuilderCreated', signal, r, prev => programHook(r, prev));
}

function programHook(r, prev) {
  BUILD_COUNT.set(r, 0);
  return (builder, ro) => {
    BUILD_COUNT.set(r, (BUILD_COUNT.get(r) ?? 0) + 1);
    if (!PROD) noteLightKey(r, ro);   // a dev reading (describe().perf.compiles): a production build leaves the recorder out
    if (ro?.material && patchOn('node-builder-hook')) {
      NODE_PROGRAMS.set(ro.material, ro); RECENT.push(new WeakRef(ro)); if (RECENT.length > RECENT_MAX) RECENT.shift();
      const code = builder.buildCode;
      // the material's own build only: three's plain stand-in after a failed build gets the same render object, and must not fail again
      builder.buildCode = function () { if (this.material === ro.material) { checkVertexInputs(this, r); checkBindingLimits(this, r); } return code.call(this); };
    }
    prev?.(builder, ro);
  };
}

// Light set key changes (describe().perf.compiles): three's LightsNode.customCacheKey puts each built-in light's id, castShadow and shadow node version into the
// program key, so any change of the light set (a light added, removed or hidden, castShadow changed, a new shadow node) recompiles every lit material's program.
// A light set not settled before the startup compile makes it compile once per light set.
// Read only: each time a program is built, the light set key of its scene is compared with the last one; a different key records one entry (when, which lights
// were added / removed, the module holding each), and later builds with the same key add their count and time span to that entry.
// Cost: one key per program built (building the program costs far more); a frame that builds none does nothing.
const LIGHT_KEYS = new WeakMap(), LIGHT_KEYS_KEPT = 64;
/** A light's name and the module holding it: the first ancestor a module registered (core/scene/things.js), else the game's own @param {any} l */
function lightWho(l) {
  let owner = null;
  for (let o = l; o && !owner; o = o.parent) owner = moduleOwnerOf(o) ?? null;
  return { name: l.name || l.type, type: l.type, owner: owner ?? 'game' };
}
/** @param {any} r @param {any} ro the render object three builds the program for (a compute node has no lightsNode: skipped) */
function noteLightKey(r, ro) {
  // Unlit override passes (heightField, probe visibility) disable lighting temporarily;
  // recording them would overwrite w.last with an empty light set and fabricate added/removed transitions.
  if (r.lighting?.enabled === false) return;
  const ln = ro?.lightsNode;
  if (typeof ln?.customCacheKey !== 'function') return;
  let w = LIGHT_KEYS.get(r);
  if (!w) LIGHT_KEYS.set(r, w = { changes: [], last: new WeakMap() });
  const at = Math.round(performance.now()) / 1000, key = ln.customCacheKey(), prev = w.last.get(ln);
  if (prev?.key === key) { prev.rec.programs++; prev.rec.lastAt = at; return; }
  // the lights under this key: id -> castShadow; compared with the last key they give the added, removed and castShadow-changed ones.
  // The light objects are not kept (a removed light may be disposed): name and module are read now
  const now = new Map();
  for (const l of ln.getLights?.() ?? []) now.set(l.id, { cast: !!l.castShadow, who: lightWho(l) });
  const was = prev?.lights ?? new Map(), added = [], removed = [], changed = [];
  for (const [id, x] of now) { const p = was.get(id); if (!p) added.push(x.who); else if (p.cast !== x.cast) changed.push({ ...x.who, castShadow: x.cast }); }
  for (const [id, p] of was) if (!now.has(id)) removed.push(p.who);
  const sc = ro.scene, rec = { at, lastAt: at, scene: sc?.name || sc?.type || null, sceneId: sc?.uuid ?? null, lights: now.size, added, removed, changed, programs: 1, first: !prev };
  w.changes.push(rec);
  if (w.changes.length > LIGHT_KEYS_KEPT) w.changes.shift();
  w.last.set(ln, { key, lights: now, rec });
}
/**
 * Every change of a scene's light-set key seen when three built a program (oldest first, the last 64): at / lastAt (seconds since the page opened: the first
 * and last program built under it), scene / sceneId (each scene has its own light set: a PMREM or probe scene shows up beside the game's), lights (how many), added / removed / changed (castShadow) lights by name, type and owning module, programs built under it,
 * first: the first key of that scene. A change with nothing added, removed or changed is a shadow node that was rebuilt (its version is in the key).
 * @param {any} r @returns {any[]}
 */
export const lightKeyChanges = r => (LIGHT_KEYS.get(r)?.changes ?? []).map(c => ({ ...c }));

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
 * @param {any} material @returns {{ vertexShader: string, fragmentShader: string, samplers: number } | null}
 */
export function nodeProgram(material) {
  const ro = NODE_PROGRAMS.get(material);
  if (!ro) return null;
  try {
    const s = ro.getNodeBuilderState();
    let samplers = 0;
    for (const g of s.bindings ?? []) for (const b of g.bindings ?? []) if (b.isSampledTexture) samplers++;
    return { vertexShader: s.vertexShader ?? '', fragmentShader: s.fragmentShader ?? '', samplers };
  } catch { return null; }
}

/**
 * GPU memory counters: { geometries, textures }.
 * @param {any} r
 */
export function memory(r) {
  const m = r.info.memory;
  return { geometries: m.geometries, textures: m.textures };
}

/** GPU memory in MB as three.js counts it (WebGPURenderer's info.memory.total: textures, buffers, programs it made; an estimate, not driver VRAM). @param {any} r @returns {number | null} */
export const GPU_MEMORY = "estimate: three's own count, not driver VRAM";
export const gpuMemoryMB = r => Math.round(r.info.memory.total / 104857.6) / 10;
/** Texture bytes as three.js counts them: WebGPURenderer's info.memory.texturesSize, every texture it uploaded. @param {any} r @returns {number | null} */
export const countedTextureBytes = r => r.info.memory.texturesSize ?? null;

/** Start this frame's counters from zero (the engine renders with info.autoReset off: onRender targets count too) @param {any} r */
export function resetStats(r) { r.info.reset(); }

/** Shadows on in the picture right now (the renderer's switch: what a game wrote directly counts too) @param {any} e */
export const shadowsOn = e => !!e.renderer?.shadowMap?.enabled;
/** Every material builds again: a shadow switch (the renderer's or a light's castShadow) changes the shader's light and shadow code @param {any} e */
export function rebuildMaterials(e) { e.scene.traverse(o => { if (o.material) [].concat(o.material).forEach(m => { m.needsUpdate = true; }); }); }

/**
 * Shadow-map refresh. auto: redraw every frame (true) or only when asked (false); now: redraw on the next render.
 * WebGPURenderer has the switch per light (light.shadow), so every shadow-casting light in the scene gets it.
 * @param {any} scene @param {{ auto?: boolean, now?: boolean }} o
 */
export function setShadowUpdate(scene, { auto, now } = {}) {
  for (const o of sceneLights(scene)) {
    if (!o.shadow) continue;
    // the light's own flags too: cascades built later clone them (CSMShadowNode copies light.shadow per cascade on its first build)
    for (const s of [o.shadow, ...cascadeShadows(o)]) {
      if (auto !== undefined) s.autoUpdate = auto;
      if (now) s.needsUpdate = true;
    }
  }
}

/**
 * Every light in a scene (hidden and engine-owned ones too), kept up to date on add / remove (core/scene/sceneDelta.js) instead of walking the scene.
 * Why: these are asked for every frame (the cascades' early update, the budget's shadow pass count, the GI bake's light signature); a full
 * scene walk each time costs more than the frame's game code in a large, streaming world. A reader that needs the shadow-casting ones checks `.shadow` itself.
 * @param {any} scene @returns {Set<any>}
 */
export function sceneLights(scene) {
  let w = LIGHTS.get(scene);
  if (!w) {
    if (!VISITOR.fn) throw codedError('engine-misuse', '[threedog] render/backend.js sceneLights: core/scene/sceneDelta.js is not loaded (the engine core registers it)');
    const set = new Set();
    w = { set, view: VISITOR.fn(scene, { enter: o => { if (o.isLight) set.add(o); }, leave: o => { set.delete(o); } }) };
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
 * Request a shadow redraw on the next render for one light (and any extra / cascade lights) without waking other throttled shadow lights.
 * @internal
 * @param {any} light @param {any[]} [extra]
 */
export function redrawLightShadow(light, extra = []) {
  for (const s of [light.shadow, ...cascadeShadows(light), ...extra.map(l => l.shadow)]) if (s) s.needsUpdate = true;
}

/**
 * Whether a shadow redraw is already pending for one light (or its cascade lights).
 * @internal
 * @param {any} light @returns {boolean}
 */
export function lightShadowPending(light) {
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
 * The shadow maps the next render draws, as [{ shadow, faces }] (faces: 6 for a point light's cube map, else 1). A cascade shadow node
 * draws one map per cascade for a single light (its cascade lights are not in the scene and the light's own map is never drawn);
 * counting lights would count the cascades once. Before the node's first build its cascades do not exist yet: the light's shadow stands in for each, since
 * the node clones it per cascade.
 * @param {any} r @param {any} scene @returns {{ shadow: any, faces: number }[]}
 */
export function shadowMaps(r, scene) {
  /** @type {{ shadow: any, faces: number }[]} */ const out = [];
  if (!r.shadowMap?.enabled) return out;
  for (const o of sceneLights(scene)) {
    if (!o.shadow || !o.castShadow || !isShown(o)) continue;
    const node = o.shadow.shadowNode;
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
  if (r.backend?.isWebGPUBackend) {
    const a = r.backend.device?.adapterInfo;
    return a ? [a.vendor, a.architecture, a.device, a.description].filter(Boolean).join(' ') : '';
  }
  return glName(r.backend?.gl);
}
/**
 * What the renderer in use can run, for describe().renderer: an AI reads here what a game may rely on, instead of learning it from a shader that fails.
 * compute: 'compute-shaders' on WebGPU; 'transform-feedback' on WebGPURenderer's WebGL2 backend.
 * @param {any} r @returns {{ gpu: string | null, tsl: boolean, compute: 'compute-shaders' | 'transform-feedback' }}
 */
export function backendFacts(r) {
  return { gpu: gpuName(r) || null, tsl: true,
    compute: r.backend?.isWebGPUBackend ? 'compute-shaders' : 'transform-feedback' };
}

/** @param {any} gl @returns {string} */
function glName(gl) {
  if (!gl) return '';
  const ext = gl.getExtension('WEBGL_debug_renderer_info');
  return ext ? gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) : '';
}

/** Whether a software rasterizer draws (SwiftShader, Mesa llvmpipe: test pages, CI, machines without a GPU): orders of magnitude slower per triangle than any GPU,
 * so it counts as the low tier. False until the GPU name is known (after init()) @param {any} r */
export const softwareGpu = r => /swiftshader|llvmpipe|software/i.test(gpuName(r));
/** Roughly the device tier: phones and integrated / software GPUs count as low. Only sets defaults; settings can change them. The GPU name is known after init() only. @param {any} r @param {any} [host] @returns {'low' | 'high'} */
export function tier(r, host) {
  try {
    if (host?.surface.matches('(pointer: coarse)')) return 'low';
    if (softwareGpu(r) || /intel|uhd|iris|mali|adreno|powervr/i.test(gpuName(r))) return 'low';
  } catch (e) { warnOnce(`[backend] the device tier could not be detected (${e?.message ?? e}); assuming a high-end device`); }   // said once: a wrong guess changes every tier-following default
  return 'high';
}
/** Whether a renderer the game built draws to its canvas with MSAA of its own (renderer.samples, fixed at creation; the engine's own has none) @param {any} r */
export const ownMsaa = r => r.samples > 0;


/** Highest texture anisotropy the GPU allows @param {any} r @returns {number} */
export const maxAnisotropy = r => r.getMaxAnisotropy?.() ?? 1;

/** Release the GPU context of a renderer the engine built (on the WebGL2 backend, loseContext frees the context slot immediately). @param {any} r */
export function releaseContext(r) { r?.backend?.gl?.getExtension?.('WEBGL_lose_context')?.loseContext(); }

/** @type {WeakMap<any, number>} per WebGPURenderer: the node frame id the engine last drew in (freshFrame) */
const drawnIn = new WeakMap();

/**
 * Start a new node frame when the current one was already drawn in, without claiming it: what the engine's frame (core/engine/loop.js _render) does first, so
 * everything in that frame (a before hook's own draw, nodes that update once per frame) shares one id.
 * @param {any} r
 */
export function advanceFrame(r) {
  if (!r?.initialized || !r.updateFrame) return;
  // A borrowed renderer may have advanced with its animation loop. Do not count it twice.
  if (r.info.frame === 0 || drawnIn.get(r) === r.info.frame) r.updateFrame();
}

/**
 * Make the next render of r a frame of its own: advanceFrame, then claim the frame for that render.
 * @param {any} r
 */
export function freshFrame(r) {
  advanceFrame(r);
  if (r?.initialized && r.updateFrame) drawnIn.set(r, r.info.frame);
}

/**
 * Draw scene with camera once into target (null = the canvas), outside the frame loop, and put the previous target back. It starts a fresh node frame
 * first (freshFrame), so two calls in one task give two pictures.
 * No post chain here (this is the renderer-level draw): engine.gfx.renderOnce() is the one that goes through engine.gfx.post.
 * Plain three.js equivalent: renderer.setRenderTarget(target); renderer.render(scene, camera); renderer.setRenderTarget(prev).
 * @param {any} r @param {any} scene @param {any} camera @param {any} [target]
 */
export function renderOnce(r, scene, camera, target = null) {
  freshFrame(r);
  borrowRenderer(r, () => { r.setRenderTarget(target); r.render(scene, camera); });
}

/** Make three's light node drop the shadow it cached (AnalyticLightNode listens for the light's 'dispose'; its version bump recompiles) @param {any} light */
export function rebuildShadow(light) { light.dispatchEvent({ type: 'dispose' }); }

/**
 * Zero-allocation numeric check for whether `cam`'s projection changed since the last call that wrote into `cache`.
 * @param {any} cam @param {any} cache @returns {boolean}
 */
export function syncProjection(cam, cache) {
  // Track lens inputs, not the temporary projection jitter written by temporal passes.
  const p = !!cam.isPerspectiveCamera, v = cam.view?.enabled ? cam.view : null;
  const shift = p && cam.filmOffset ? cam.filmOffset / cam.getFilmWidth() : 0;
  const same = cache.p === p && cache.near === cam.near && cache.far === cam.far && cache.zoom === cam.zoom
    && (p ? cache.lens === cam.fov && cache.aspect === cam.aspect && cache.shift === shift
      : cache.left === cam.left && cache.right === cam.right && cache.top === cam.top && cache.bottom === cam.bottom);
  if (same && cache.cropped === !!v && (!v || (cache.fullWidth === v.fullWidth && cache.fullHeight === v.fullHeight
    && cache.offsetX === v.offsetX && cache.offsetY === v.offsetY && cache.width === v.width && cache.height === v.height))) return false;
  cache.p = p; cache.near = cam.near; cache.far = cam.far; cache.zoom = cam.zoom;
  if (p) { cache.lens = cam.fov; cache.aspect = cam.aspect; cache.shift = shift; }
  else { cache.left = cam.left; cache.right = cam.right; cache.top = cam.top; cache.bottom = cam.bottom; }
  cache.cropped = !!v;
  if (v) {
    cache.fullWidth = v.fullWidth; cache.fullHeight = v.fullHeight;
    cache.offsetX = v.offsetX; cache.offsetY = v.offsetY; cache.width = v.width; cache.height = v.height;
  }
  return true;
}

// ---- Renderer state borrow / restore and 3D render-target readback ----
const BORROW = { depth: 0 };

// Borrowing the renderer (design.md 4.5): every engine task that changes renderer state to draw something of its own goes through these, so
// each one puts back the same fields, and puts them back when the draw throws.
// The fields are written out below, not looped over a list: each one has its own getter / setter pair on three's renderers.
// What a task draws into (its own targets, materials, the layers of its own objects) stays the task's to make and free.
/** One saved state per nesting depth, reused: borrows run every frame (auto exposure, soft particles, onRender hooks), so the saved vectors are not made anew each time */
const held = [];

/**
 * Save the renderer state a borrow may change. Pair it with releaseRenderer(s, putBack) in a finally (borrowRenderer does both).
 * @param {any} r @param {{ scene?: any, camera?: any, clean?: boolean }} [o] @returns {any}
 */
export function holdRenderer(r, { scene = null, camera = null, clean = false } = {}) {
  const s = held[BORROW.depth] ??= { viewport: new Vector4(), scissor: new Vector4(), color: new Color() };
  s.depth = BORROW.depth++; s.r = r; s.scene = scene; s.camera = camera;
  s.target = r.getRenderTarget(); s.face = r.getActiveCubeFace(); s.mip = r.getActiveMipmapLevel();
  r.getViewport(s.viewport); r.getScissor(s.scissor); s.scissorTest = r.getScissorTest();
  r.getClearColor(s.color); s.alpha = r.getClearAlpha();
  s.autoClear = r.autoClear; s.autoColor = r.autoClearColor; s.autoDepth = r.autoClearDepth; s.autoStencil = r.autoClearStencil;
  s.toneMapping = r.toneMapping; s.exposure = r.toneMappingExposure; s.shadowAuto = r.shadowMap.autoUpdate;
  // three's Lighting switch (WebGPURenderer only): a pass that draws no lit material turns it off so its render objects carry no light set (heightField.js drawStatic)
  s.lighting = r.lighting?.enabled;
  s.mrt = r.getMRT(); s.objectFn = r.getRenderObjectFunction(); s.opaque = r.opaque; s.transparent = r.transparent;
  // Vector4.copy (getViewport) drops the depth range, and setViewport(vector) puts 0..1 back: read via threeCompat (no public getter)
  const v = canvasViewportOf(r); s.minDepth = v?.minDepth ?? 0; s.maxDepth = v?.maxDepth ?? 1;
  if (scene) { s.override = scene.overrideMaterial; s.background = scene.background; s.bgNode = scene.backgroundNode; s.fog = scene.fog; s.fogNode = scene.fogNode; }
  if (camera) s.layers = camera.layers.mask;
  if (clean) {
    r.setMRT(null); r.setRenderObjectFunction(null); r.opaque = r.transparent = true;
    r.setClearColor(0x000000, 1); r.autoClear = r.autoClearColor = r.autoClearDepth = r.autoClearStencil = true;
  }
  return s;
}

/**
 * End a hold: putBack writes every saved field back; false only lets the slot go (an onRender hook that returned keeps what it left).
 * @param {any} s @param {boolean} [putBack]
 */
export function releaseRenderer(s, putBack = true) {
  BORROW.depth = s.depth;
  const { r, scene, camera } = s;
  if (putBack) putBackState(s, r, scene, camera);
  s.r = s.scene = s.camera = s.target = s.mrt = s.objectFn = s.override = s.background = s.bgNode = s.fog = s.fogNode = null;   // a slot keeps no scene alive between borrows
}

// Only a live engine guide with no caller-supplied render function can
// share draw records. The identity expires even if the pass throws.
const guideHandlers = new WeakMap();
/** @internal */
export function activeGuideHandler(renderer, scene, draw) {
  const active = guideHandlers.get(draw);
  return active && active.r === renderer && active.scene === scene && active.guide === scene.overrideMaterial
    ? active.submit : null;
}

// PassNode borrows only a subset of renderer state and also replaces internal
// draw callbacks. Preserve the fast success path and recover the rest on throw.
/** @internal */
export function borrowGuidePass(frame, pass, guide, submit, run) {
  const r = frame.renderer;
  const previous = r.getRenderObjectFunction(), outer = r._handleObjectFunction;
  const source = r._currentSourceMaterial, current = r._currentRenderObjectFunction;
  const scene = pass.scene, override = scene?.overrideMaterial;
  // r188 PassNode has no finally. Keep just the fields it borrows, including
  // the lighting object and context (a general renderer hold misses both).
  const actual = pass.isPassNode, name = scene?.name;
  const target = actual && r.getRenderTarget(), mrt = actual && r.getMRT();
  const face = actual && r.getActiveCubeFace?.(), mip = actual && r.getActiveMipmapLevel?.();
  const clear = r.autoClear, color = r.autoClearColor, depth = r.autoClearDepth, stencil = r.autoClearStencil;
  const opaque = r.opaque, transparent = r.transparent, lighting = r.lighting, context = r.contextNode;
  const camera = actual && pass.getLayers() ? (r.getOutputRenderTarget()?.isXRRenderTarget ? r.xr.getCamera() : pass.camera) : null;
  const mask = camera?.layers.mask;
  function draw(object, scene, camera, geometry, material, group, lights, clipping, id) {
    // A nested render chooses its own handler. Leave unrelated passes and
    // compileAsync's item collector alone. Three restores the outer handler.
    if (scene.overrideMaterial === guide && this._handleObjectFunction === this._renderObjectDirect)
      this._handleObjectFunction = submit;
    return (previous ?? this.renderObject).call(this, object, scene, camera, geometry, material, group, lights, clipping, id);
  }
  let completed = false;
  r.setRenderObjectFunction(draw);
  if (actual && !previous) guideHandlers.set(draw, { r, scene, guide, submit });
  try {
    const result = run(frame);
    completed = true;
    return result;
  } finally {
    guideHandlers.delete(draw);
    r.setRenderObjectFunction(previous);
    if (!completed || r._handleObjectFunction === submit) r._handleObjectFunction = outer;
    if (!completed || r._currentRenderObjectFunction === draw) r._currentRenderObjectFunction = current;
    if (scene && (!completed || scene.overrideMaterial === guide)) scene.overrideMaterial = override;
    r._currentSourceMaterial = source;
    // Even a successful PassNode restores only the target, resetting its slice to 0.
    if (actual && (!completed || face || mip)) r.setRenderTarget(target, face, mip);
    if (actual && !completed) {
      r.setMRT(mrt);
      r.autoClear = clear; r.autoClearColor = color; r.autoClearDepth = depth; r.autoClearStencil = stencil;
      r.opaque = opaque; r.transparent = transparent; r.lighting = lighting; r.contextNode = context;
      scene.name = name;
      if (camera) camera.layers.mask = mask;
    }
  }
}

/**
 * Run draw() with the renderer borrowed: whatever draw changes of the fields holdRenderer lists is put back afterwards, also when it throws.
 * Returns what draw returns. Plain three.js equivalent: save each field, try { draw } finally { set each one back }.
 * @template T @param {any} r @param {() => T} draw @param {{ scene?: any, camera?: any, clean?: boolean }} [o] @returns {T}
 */
export function borrowRenderer(r, draw, o) {
  const s = holdRenderer(r, o);
  try { return draw(); } finally { releaseRenderer(s); }
}

/** @param {any} s @param {any} r @param {any} scene @param {any} camera */
function putBackState(s, r, scene, camera) {
  if (scene) {
    scene.overrideMaterial = s.override; scene.background = s.background; scene.fog = s.fog;
    // only where it was changed: a WebGL scene gets no such property. fogNode is the fog WebGPURenderer draws (render/fogLook.js), so a pass that
    // turned it off and threw would otherwise leave scene.fog back but the fog gone for good
    if (scene.backgroundNode !== s.bgNode) scene.backgroundNode = s.bgNode;
    if (scene.fogNode !== s.fogNode) scene.fogNode = s.fogNode;
  }
  if (camera) camera.layers.mask = s.layers;
  r.toneMapping = s.toneMapping; r.toneMappingExposure = s.exposure; r.shadowMap.autoUpdate = s.shadowAuto;
  if (r.lighting) r.lighting.enabled = s.lighting;
  r.setClearColor(s.color, s.alpha);
  r.autoClear = s.autoClear; r.autoClearColor = s.autoColor; r.autoClearDepth = s.autoDepth; r.autoClearStencil = s.autoStencil;
  r.setMRT(s.mrt); r.setRenderObjectFunction(s.objectFn); r.opaque = s.opaque; r.transparent = s.transparent;
  const v = s.viewport;
  r.setViewport(v.x, v.y, v.z, v.w, s.minDepth, s.maxDepth); r.setScissor(s.scissor); r.setScissorTest(s.scissorTest);
  r.setRenderTarget(s.target, s.face, s.mip);
}

/** On WebGPURenderer's WebGL2 backend a render target's rows are stored bottom-up (three flips y when a node shader reads one); on WebGPU (and native) top-down */
const rowsBottomUp = r => !r?.backend?.isWebGPUBackend;

/**
 * The stored row of a data texture (height h) that copyRegion puts at shader row `row` of a render target: the one place that knows a data texture goes in upside down
 * on WebGL2 (its rows are stored as given, a render target's bottom-up). Every CPU staging texture (GI offsets, SH, cover strips) writes row `stagedRow(r, row, h)`.
 * @param {any} r @param {number} row @param {number} h
 */
export const stagedRow = (r, row, h) => rowsBottomUp(r) ? h - 1 - row : row;

/**
 * The pixels of one layer of a render target (a 2D target: layer 0), RGBA, row 0 first as the target's writer meant it; x, y, w, h a region in those rows;
 * attachment = which color texture of a multiple-render-target target (rt.textures index).
 * Why the flip: WebGPURenderer's node shaders count rows from the top, and on its WebGL2 backend readPixels counts from the bottom.
 * @param {any} r @param {any} rt @param {number} w @param {number} h @param {number} layer @param {number} [x] @param {number} [y] @param {number} [attachment] @returns {Promise<any>}
 */
export async function readLayer(r, rt, w, h, layer, x = 0, y = 0, attachment = 0) {
  if (!rowsBottomUp(r)) return r.readRenderTargetPixelsAsync(rt, x, y, w, h, attachment, layer);
  const px = await r.readRenderTargetPixelsAsync(rt, x, rt.height - y - h, w, h, attachment, layer);
  const out = new /** @type {any} */ (px.constructor)(px.length), row = px.length / h;
  for (let k = 0; k < h; k++) out.set(px.subarray(k * row, (k + 1) * row), (h - 1 - k) * row);
  return out;
}

/**
 * The pixels of a render target, or of the canvas when target is null, RGBA, top row first and rows packed (width * 4 values) on every backend.
 * Why one reader: a raw readback is bottom row first on WebGL2 and top row first with rows padded to 256 bytes on WebGPU, and a WebGPU canvas has no
 * gl.readPixels, so a reader written for one backend read mirrored or garbled rows on the other.
 * The canvas is copied before the first await: call it in the same task as the draw (right after engine.dev.step()), before the browser presents the frame.
 * A target comes back in its own type (Uint8Array, Uint16Array of half floats, Float32Array); the canvas as 8-bit values.
 * @param {any} r renderer @param {any} target RenderTarget, or null for the canvas
 * @param {{ x?: number, y?: number, width?: number, height?: number, layer?: number }} [region] x, y from the top left; default the whole target
 * @returns {Promise<{ width: number, height: number, data: any }>}
 */
export async function readPixels(r, target, { x = 0, y = 0, width, height, layer = 0 } = {}) {
  if (!target) {
    if (typeof r.readPixels === 'function') {
      const full = r.readPixels(), fw = r.domElement.width || r.domElement.clientWidth, fh = r.domElement.height || r.domElement.clientHeight;
      const w = width ?? fw - x, h = height ?? fh - y;
      if (x === 0 && y === 0 && w === fw && h === fh) return { width: w, height: h, data: full };
      const data = new Uint8Array(w * h * 4);
      for (let k = 0; k < h; k++) data.set(full.subarray(((y + k) * fw + x) * 4, ((y + k) * fw + x + w) * 4), k * w * 4);
      return { width: w, height: h, data };
    }
    const c = r.domElement, w = width ?? c.width - x, h = height ?? c.height - y;
    // a 2D canvas from the canvas's own document (no browser global: a host without a DOM canvas has no ownerDocument and says so here)
    const doc = c.ownerDocument;
    if (!doc) throw codedError('read-pixels-canvas', 'readPixels(): this canvas has no document to copy it through; read a render target instead (gfx.renderOnce(target, camera))');
    const g = Object.assign(doc.createElement('canvas'), { width: w, height: h }).getContext('2d', { willReadFrequently: true });
    g.drawImage(c, x, y, w, h, 0, 0, w, h);
    return { width: w, height: h, data: g.getImageData(0, 0, w, h).data };
  }
  const w = width ?? target.width - x, h = height ?? target.height - y;
  const px = await readLayer(r, target, w, h, layer, x, y), row = px.length / h, packed = w * 4;
  if (row === packed) return { width: w, height: h, data: px };
  const data = new /** @type {any} */ (px.constructor)(packed * h);
  for (let k = 0; k < h; k++) data.set(px.subarray(k * row, k * row + packed), k * packed);
  return { width: w, height: h, data };
}

/**
 * copyTextureToTexture of a region (Box2, or Box3 for 3D textures) to a position, rows counted as node shaders count them (top row 0) on every backend.
 * Why: copyTextureToTexture copies stored rows as they are, and on WebGL2 a render target stores them bottom-up, so a region copied between render targets of
 * different heights lands on other rows than on WebGPU (a shader reading the destination then reads another slot). Here y turns into stored rows for every
 * render target. A data texture's rows are stored as given, so a staging data texture is written with stagedRow and its region counted the same way.
 * @param {any} r @param {any} src texture @param {any} dst texture @param {any} region THREE.Box2, or Box3 for 3D @param {any} at THREE.Vector2 or Vector3
 */
export function copyRegion(r, src, dst, region, at) {
  if (rowsBottomUp(r)) {
    // a render target stores its rows bottom-up; a data texture source was written with stagedRow (the same flip), so a region of either is counted from the bottom
    const h = region.max.y - region.min.y, H = src.image.height, y0 = region.min.y;
    region = region.clone(); region.min.y = H - y0 - h; region.max.y = H - y0;
    if (dst.isRenderTargetTexture) { at = at.clone(); at.y = dst.image.height - at.y - h; }
  }
  r.copyTextureToTexture(src, dst, region, at);
}
