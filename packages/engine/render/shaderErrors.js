// Shader and pipeline error context for WebGPURenderer (WebGPU and WebGL2 backends).
// A tsl patch's own JS error is caught where it runs and named `patch 'x' (slot y)` with the game's line on top of its stack
// (render/fx/patchNodes.tsl.js); a node build error carries the same name (render/fx/nodeErrors.tsl.js). Compile / pipeline errors come later,
// from code three generated from nodes, so this names the material, mesh and patches on it.
import { setConsoleFunction, getConsoleFunction } from 'three/webgpu';
import { subscribe } from './rendererHooks.js';
import { findNodeBuild } from './backend.js';
import { nodeBuilderStateOf } from './threeCompat.js';
import { materialPatches } from './patches.js';
import { notePatch, patchOn } from '../core/scene/threePatches.js';
import { coded } from '../core/base/errorHints.js';

notePatch('shader-error-hook', "renderer.debug.onShaderError of the WebGL2 backend of a WebGPURenderer, only when the game set none: names the material and patches in a compile error and still prints three's full log (render/shaderErrors.js)", () => {},
  { scope: 'engine renderer', lost: "a compile error on the WebGL2 backend names only three's line number, not the material or patches; a game's own onShaderError, set first, always wins" });

/** The stages that failed or left a message, each with its log @param {any} gl @param {any} vs @param {any} fs */
function stageLogs(gl, vs, fs) {
  return /** @type {const} */ ([['vertex', vs], ['fragment', fs]]).map(([stage, sh]) => ({ stage, sh, log: gl.getShaderInfoLog(sh) || '' }))
    .filter(({ sh, log }) => !gl.getShaderParameter(sh, gl.COMPILE_STATUS) || log.trim());
}

/**
 * Hook shader / pipeline error reporting on a WebGPURenderer.
 * @internal core/engine/Engine.js
 * @param {any} renderer
 * @param {(materialId: number) => string} [onFail] called when the device refused a pipeline of that material; returns what was done about it ('' = nothing)
 * @param {AbortSignal} [signal]
 */
export function nameShaderErrors(renderer, onFail, signal) {
  const debug = renderer.debug, before = debug?.onShaderError;
  if (onFail) ON_FAIL.set(renderer, onFail);
  nameNodeErrors(renderer);
  const installed = debug?.onShaderError;
  signal?.addEventListener('abort', () => {
    if (ON_FAIL.get(renderer) === onFail) ON_FAIL.delete(renderer);
    if (installed !== before && debug.onShaderError === installed) debug.onShaderError = before;
  }, { once: true });
}

// ---------- WebGPURenderer (docs/plans/done/2026-11-03-webgpu-phase2.md §4 "shader error location") ----------
// What exists there: a tsl patch's own JS error is caught where it runs and named `patch 'x' (slot y)` with the game's line on top of its stack
// (render/fx/patchNodes.tsl.js run()); an error while three builds the node a patch or a post effect returned carries the same name
// (render/fx/nodeErrors.tsl.js), and three's 'TSL:' build-error log gets one more line naming the material and mesh. A compile error comes later, from code three generated from nodes, and that code has no patch markers
// (TSL writes it; there is nothing to put them in), so the line cannot be mapped to a patch. What this names instead: the material and mesh
// whose program failed and the patches on it. Two hooks reach it: on the WebGL2 backend three calls debug.onShaderError like WebGLRenderer;
// on the WebGPU backend there is no callback, three reports pipeline failures (popErrorScope + getCompilationInfo, with WGSL line excerpts)
// through its console function only, so the engine wraps that once (setConsoleFunction, a game's own wrapper still runs) and adds one line.
// Not covered: other errors the device raises outside a pipeline build (renderer.onError, three's uncaptured-error handler) keep three's own message; out of memory is added below.
const NODE_HINT = "node programs have no patch markers (TSL writes them): take the listed patches off one at a time (applyEffects), or read the program with renderer.debug.getShaderAsync(scene, camera, mesh); a patch's own JS error is named patch 'x' (slot y) where it runs";

/** @internal also read by the native backend (packages/native/src/faults.js) for its own shader failures. "MeshLambertNodeMaterial 'leaf' (#12) on Mesh 'tree'; patches on it: wind, clouds" @param {any} ro a three RenderObject */
export function nodeOwner(ro) {
  const m = ro.material, o = ro.object, p = materialPatches(m);
  return `${m.type}${m.name ? ` '${m.name}'` : ''} (#${m.id}) on ${o?.type ?? 'object'} '${o?.name || '(unnamed)'}'; patches on it: ${p.join(', ') || 'none'}`;
}

/**
 * The explanation for one three console message, or '' (not a pipeline failure)
 * @param {string} message
 * @returns {string}
 */
function explainPipelineError(message) {
  const m = /[Rr]ender pipeline creation failed \(renderPipeline_.*_(\d+)\)/.exec(message);   // 'Async render pipeline ...' from compileAsync too
  return m ? `${pipelineFailed(+m[1])} three's WGSL lines follow.` : '';
}

// renderer -> what the engine does about a pipeline that failed for one material (core/engine/Engine.js gives it): the post chain holds the effect
// that draws with it. Why here: the device reports a failed pipeline by its label only, and this file is where a label becomes a material and its owner.
const ON_FAIL = new WeakMap();
/** @param {number} id material id @param {Iterable<any>} [renderers] live renderers on the device */
function pipelineFailed(id, renderers) {
  const ro = findNodeBuild(x => x.material?.id === id);
  let did;
  // Each post chain checks ownership by material id. A shared device has no single renderer.
  for (const r of renderers ?? [ro?.renderer]) {
    did = ON_FAIL.get(r)?.(id);
    if (did) break;
  }
  return `[threedog] WebGPU pipeline failed for ${ro ? nodeOwner(ro) : `material #${id} (not among the recent builds)`}: ${did || NODE_HINT}.`;
}

// What three's own scope misses: it wraps pipeline creation in a 'validation' error scope, and a shader the driver's compiler refuses (FXC on D3D)
// is a GPUInternalError, no validation error. The pipeline stays invalid, three keeps drawing with it, and every frame that does is lost. So the
// device's createRenderPipeline gets an 'internal' scope of its own: the failure then arrives with the pipeline's label, whatever words the browser
// uses for it. three's async path (compileAsync) reports such a failure itself, through the console line explainPipelineError reads.
notePatch('pipeline-internal-scope', "createRenderPipeline of the WebGPURenderer's GPUDevice: an 'internal' error scope around three's call, so a pipeline the driver's compiler refuses is named with its material, and a post effect that owns it is held", () => {},
  { scope: 'engine renderer', lost: 'a pipeline the driver refuses keeps failing every frame with no name, and its post effect stays on' });
const scoped = new WeakMap(), memoryWatched = new WeakMap();

// The device raises an out-of-memory error outside every scope (a texture, buffer or render target that did not fit): three's own onuncapturederror hands it to
// renderer.onError, which prints the browser's one line, and the picture shows black textures. This listens next to it (addEventListener does not replace
// three's property handler) and says what the player's machine ran out of, with what three had allocated at that moment; the game keeps running, so the
// engine only reports (and lets the page tell the player), it does not drop quality behind the game's back (docs/recipes/27-perf.md section 9).
/** "3 geometries, 41 textures, about 512 MB" from three's own counters, or '' when the renderer keeps none @param {any} r */
function allocated(r) {
  const m = r?.info?.memory;
  if (!m) return '';
  const mb = m.total > 0 ? `, about ${Math.round(m.total / 1048576)} MB` : '';
  return `${m.geometries ?? 0} geometries, ${m.textures ?? 0} textures${mb}`;
}
/** The report for one out-of-memory event: what the browser said, what three holds, what to do @param {any} r @param {any} error the GPUError */
function memoryText(r, error) {
  const held = allocated(r);
  return coded('gpu-out-of-memory', `[threedog] The GPU ran out of memory: ${error?.message || 'no detail from the browser'}. `
    + `${held ? `three had allocated ${held}. ` : ''}Textures may draw black and later allocations can fail too: lower texture sizes, render scale or shadow map sizes (recipes/27-perf.md section 7)`);
}

/** The renderer's GPUDevice when it has the error-scope API (a WebGPU backend; the WebGL2 backend has none) @param {any} r */
const gpuDevice = r => { const d = r?.backend?.device; return d?.pushErrorScope ? d : null; };

/**
 * @internal core/engine/startup.js, once the renderer has its device: report the device running out of memory (once per device)
 * @param {any} r a WebGPURenderer
 * @param {() => void} [onMemory] called once per device when it first runs out of memory (the page's player-visible notice)
 * @param {AbortSignal} [signal] the engine's: the device is three's and outlives a disposed engine, so the listener (which holds the renderer) goes with the engine
 */
export function watchGpuMemory(r, onMemory, signal) {
  const device = gpuDevice(r);
  if (device?.addEventListener) subscribe(memoryWatched, device, signal, r, { r, onMemory }, installMemoryWatcher);
}

function installMemoryWatcher(device, owners) {
  let said = false;   // one report per device: an exhausted device raises the error on every allocation, which would fill the console
  const report = ev => {
    // the standard WebGPU class (a global where WebGPU exists); no global, no WebGPU device to raise one
    if (said || typeof GPUOutOfMemoryError === 'undefined' || !(ev?.error instanceof GPUOutOfMemoryError)) return;
    said = true;
    console.error(memoryText(owners.values().next().value.r, ev.error));
    for (const owner of owners.values()) owner.onMemory?.();
  };
  device.addEventListener('uncapturederror', report);
  return () => device.removeEventListener('uncapturederror', report);
}

/**
 * @internal core/engine/startup.js, once the renderer has its device: name a pipeline the driver's compiler refuses (once per device)
 * @param {any} r a WebGPURenderer
 * @param {AbortSignal} [signal]
 */
export function watchPipelineBuilds(r, signal) {
  const device = gpuDevice(r);
  if (device) subscribe(scoped, device, signal, r, r, installPipelineScope);
}

function installPipelineScope(device, owners) {
  const create = device.createRenderPipeline;
  const scopedCreate = function (desc) {
    if (!owners.size || !patchOn('pipeline-internal-scope')) return create.call(this, desc);
    // An internal scope consumes the error. Only take ownership of material pipelines
    // we can report, leaving texture passes and the caller's own pipelines alone.
    const material = /^renderPipeline_.*_(\d+)$/.exec(desc?.label ?? '');
    if (!material) return create.call(this, desc);
    const id = Number(material[1]);   // three resets the descriptor after the call
    this.pushErrorScope('internal');
    try { return create.call(this, desc); }
    finally {
      this.popErrorScope().then(err => {
        if (err && owners.size) console.error(`${pipelineFailed(id, owners.values())} The device said: ${err.message}`);
      }, () => { /* the device was lost: its own report covers it */ });
    }
  };
  device.createRenderPipeline = scopedCreate;
  return () => {
    if (device.createRenderPipeline === scopedCreate) device.createRenderPipeline = create;
  };
}

/** The explanation for three's node build-error log ('THREE.TSL: TypeError: ...', NodeManager), or '' (another message) @param {string} message */
function explainBuildError(message) {
  if (!/^THREE\.TSL: \w*Error: /.test(message)) return '';
  // three logs right after building the stand-in for the failed one, with the same render object: the newest build is the one that failed
  const ro = findNodeBuild(() => true), named = /\[threedog\] (patch|post effect) '/.test(message);
  return `[threedog] node build failed for ${ro ? nodeOwner(ro) : 'a material not among the recent builds'}; three draws it with a plain NodeMaterial instead (the black or white mesh). `
    + (/\[vertex-inputs\]/.test(message) ? 'The vertex inputs counted above are the cause (render/vertexInputs.js).'
      : /\[texture-bindings\]/.test(message) ? 'The texture / sampler bindings counted above are the cause (render/bindingLimits.js).'
      : named ? 'The patch or post effect named above returned the node that failed.'
      : "Not inside a patch's or post effect's node (those are named when they fail): look at the material's own nodes (colorNode, positionNode ...)");
}

const consoleHook = { hooked: false, prev: /** @type {any} */ (null), wrap: /** @type {any} */ (null) };
notePatch('three-console-hook', "three's setConsoleFunction (page-wide): appends material and patch context after three's WebGPU pipeline and TSL build-error logs (render/shaderErrors.js)",
  () => {
    if (consoleHook.hooked && getConsoleFunction() === consoleHook.wrap) setConsoleFunction(consoleHook.prev);
    consoleHook.hooked = false; consoleHook.prev = null; consoleHook.wrap = null;
  },
  { scope: 'page', lost: "WebGPU pipeline and TSL build errors print three's raw log without naming the material or patches" });
/** Wrap three's console function once per page: three's own message first, then the explanation for a pipeline failure */
function hookThreeConsole() {
  if (consoleHook.hooked || !patchOn('three-console-hook')) return;
  consoleHook.hooked = true;
  const prev = consoleHook.prev = getConsoleFunction();
  const wrap = consoleHook.wrap = (type, message, ...params) => {
    if (prev) prev(type, message, ...params);
    else if (params[0]?.isStackTrace) console[type](params[0].getError(message));   // what three prints when no function is set
    else console[type](message, ...params);
    if (!patchOn('three-console-hook')) return;
    const why = type === 'error' ? explainPipelineError(String(message)) || explainBuildError(String(message)) : '';
    if (why) console.error(why);
  };
  setConsoleFunction(wrap);
}

/** @param {any} r a WebGPURenderer */
function nameNodeErrors(r) {
  const d = r.debug;
  if (d && !d.onShaderError && patchOn('shader-error-hook')) d.onShaderError = (gl, program, vs, fs) => {
    const src = [gl.getShaderSource(vs), gl.getShaderSource(fs)];
    // nodeBuilderStateOf reads the already-built state without triggering a new build from inside an error report
    const ro = findNodeBuild(x => { const s = nodeBuilderStateOf(x); return !!s && (s.vertexShader === src[0] || s.fragmentShader === src[1]); });
    const logs = [];
    for (const { stage, sh, log } of stageLogs(gl, vs, fs)) {
      const lines = (gl.getShaderSource(sh) || '').split('\n');
      const rows = log.split('\n').filter(l => /ERROR:/.test(l)).map(l => { const n = /ERROR:\s*\d+:(\d+):/.exec(l)?.[1]; return n ? `${l.trim()} | ${lines[+n - 1]?.trim() ?? ''}` : l.trim(); });
      logs.push(`[threedog] ${stage} shader log:\n${rows.join('\n') || log.trim()}`);
    }
    const link = gl.getProgramInfoLog(program) || '';
    console.error(`[threedog] shader error in a node program (WebGPURenderer, WebGL2 backend) for ${ro ? nodeOwner(ro) : 'a material not among the recent builds'}: ${NODE_HINT}\n`
      + logs.join('\n') + (link.trim() ? `\n[threedog] program link: ${link.trim()}` : ''));
  };
  hookThreeConsole();
}
