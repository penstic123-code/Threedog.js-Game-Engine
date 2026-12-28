// Compile content for the scene pass the frame really draws through (startup and engine.gfx.prepare), so the frame that first draws it builds nothing.
// With a post chain the scene is never drawn to the canvas: the chain's scene pass draws it into its own target, with its MRT and its context node
// (the ao effect's builtinAOContext merged with the renderer's). A pipeline is keyed by all three, so renderer.compileAsync(obj, camera, scene)
// under the canvas state built programs no frame uses. The owner of the frame's scene pass names it once (setFramePass); compileForFrame then
// compiles under that pass's state. Streamed meshes may also be the first objects in an
// opaque guide pass. Prepare these serially. Three restores the material side, but its
// shared override loses the per-object cutout and deformation inputs after collection.
// Why the call depth is not matched: three keys a render context by call depth too (RenderContexts.get), so the compile makes its own records
// for the object (bindings, never a program: depth is in no shader and in no RenderObject cache key). They live as long as the object stays in a
// scene and go with its other records when it leaves (render/recordSweep.js).
// Assumed of the frame pass: no layers, override material or opaque / transparent of its own (PassNode.updateBefore sets those; the chain's and
// native's scene passes have none). One compileAsync at a time on a renderer (three keeps one precompile state; render/prepare.js chains them).
// Plain three.js equivalent: scenePass.compileAsync(renderer), which compiles the whole scene and holds renderer.contextNode across its awaits.
// compileForTarget is the same step for a draw that changes the scene around itself (a GI probe capture: its stand-in sun, no fog, the environment as
// background): the caller's enter() sets that state only while three collects the work items, and each item builds under the scene state it was queued
// with, so the main picture never draws under it.
import { warnOnce } from '../core/base/validate.js';
import { coded } from '../core/base/errorHints.js';
import { notePatch, patchOn } from '../core/scene/threePatches.js';

let broken = false;                 // page-wide: three's code shape is one per page, so one failed shape check turns every patched renderer back into three's own
const GUIDES = new WeakMap();
const CUTOUT_GUIDES = new WeakMap();
const CUTOUT_DRAW = 'guide-cutout-draw';
notePatch(CUTOUT_DRAW, 'Read AO cutout inputs from the source after onBeforeRender and before the renderer binds the override',
  () => {}, { scope: 'engine renderer', lost: 'the AO guide uses only the default Three override inputs' });

// r188 forwards alphaTest and alphaMap to an override, but only shadow overrides
// get the source map's alpha. Let NodeMaterial run its normal diffuse/opacity
// tests on these inputs, without bringing lighting into a depth/normal guide.
// Three's uniform observer checks a plain material only once per render. Keeping
// its own materialOpacity node explicit makes each cutout binding follow its source
// even when the first object in this pass was solid and the map changed in place.
/** @internal */
export function copyCoverage(out, source, guideOpacity = null) {
  // r188's override expression returns undefined for ordinary materials and
  // null for node materials. Preserve explicit booleans for blend-state selection.
  out.transparent ??= null;
  const alpha = (source.alphaTest > 0 || source.alphaHash || source.alphaTestNode) &&
    (guideOpacity || !source.castShadowNode);
  const coverage = alpha || (guideOpacity && source.maskNode);
  out.opacity = coverage ? source.opacity : 1;
  out.opacityNode = alpha ? source.opacityNode ?? guideOpacity : null;
  out.vertexColors = !!(alpha && source.vertexColors);
  out.alphaHash = !!(alpha && source.alphaHash);
  out.alphaTestNode = alpha ? source.alphaTestNode ?? null : null;
  if (!guideOpacity) return; // Three owns shadow color, mask and position, including custom castShadowNode.
  // colorNode replaces the default color calculation, but may itself read
  // materialColor (color * map). A mask can use the same inputs without alphaTest.
  out.map = coverage ? source.map ?? null : null;
  out.color = coverage && (source.colorNode || source.maskNode || source.opacityNode || source.alphaTestNode)
    ? source.color : undefined;
  out.colorNode = alpha ? source.colorNode ?? null : null;
  out.maskNode = source.maskNode ?? null;
}

/** Keep the same per-group coverage at draw time and when compileAsync queues a guide. @internal */
export function followCutouts(pass, opacity) {
  const guide = pass.overrideMaterial, run = pass.updateBefore.bind(pass);
  CUTOUT_GUIDES.set(guide, opacity);
  const solid = {};
  // Start with the same slots as a compiled solid or a guide reset after a cutout.
  copyCoverage(guide, solid, opacity);
  let clipped = false;
  // r188 chooses the direct draw handler at render entry. Its renderObject then
  // runs the object's callback and selects the actual source for each group.
  // Reading it here also preserves custom render functions that skip a draw.
  function submit(object, material, scene, camera, lights, group, clipping, id) {
    const source = this._currentSourceMaterial;
    if (material === guide && source) {
      const clip = source.alphaTest > 0 || source.alphaHash || source.alphaTestNode || source.maskNode;
      if (clip || clipped) copyCoverage(guide, source, opacity);
      else guide.transparent ??= null;
      clipped = !!clip;
    }
    return this._renderObjectDirect(object, material, scene, camera, lights, group, clipping, id);
  }
  pass.updateBefore = frame => {
    const r = frame.renderer;
    if (!r || !patchOn(CUTOUT_DRAW)) return run(frame);
    const previous = r.getRenderObjectFunction(), outer = r._handleObjectFunction;
    const source = r._currentSourceMaterial, current = r._currentRenderObjectFunction;
    const scene = pass.scene, override = scene?.overrideMaterial;
    const nested = outer === submit ? overrideOf(guide) : null, wasClipped = clipped;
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
    try {
      const result = run(frame);
      completed = true;
      return result;
    } finally {
      r.setRenderObjectFunction(previous);
      if (!completed || r._handleObjectFunction === submit) r._handleObjectFunction = outer;
      if (!completed || r._currentRenderObjectFunction === draw) r._currentRenderObjectFunction = current;
      if (scene && (!completed || scene.overrideMaterial === guide)) scene.overrideMaterial = override;
      r._currentSourceMaterial = source;
      if (nested) { Object.assign(guide, nested); clipped = wasClipped; }
      else if (clipped) { copyCoverage(guide, solid, opacity); clipped = false; }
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
  };
}
// A pipeline may be replaced while preparation is in flight. Its registered
// passes leave with their owner, including on rollback of an incomplete build.
export function registerGuide(pass, guide, enabled = null) {
  if (!GUIDES.has(pass)) GUIDES.set(pass, new Map());
  const guides = GUIDES.get(pass);
  guides.set(guide, enabled);
  return { dispose: () => guides.delete(guide) };
}
const FRAME_PASS = new WeakMap();   // renderer -> the PassNode the frame draws the scene through
const PATCHED = new WeakSet();      // renderers whose compile items keep their context node
const SWITCH = 'compile-item-state';
notePatch(SWITCH, "Snapshot shared attachment and scene state while compileAsync queues a capture. Three owns target, MRT, context and restoration across yields (render/passCompile.js)",
  () => {}, { scope: 'engine renderer', lost: "content compiled after start compiles for the canvas, not for the post chain scene pass: its first draw with a post chain builds its shaders; a GI probe capture is not compiled ahead, its first bake builds its shaders" });

/**
 * Name the pass the frame draws the scene through (null: the canvas). One owner per renderer: the post chain, or native's Quality.
 * @param {any} renderer @param {any} passNode a PassNode, or null
 */
export function setFramePass(renderer, passNode) {
  if (passNode) FRAME_PASS.set(renderer, passNode); else FRAME_PASS.delete(renderer);
}

/** The pass named by setFramePass, or null @param {any} renderer */
export const framePassOf = renderer => FRAME_PASS.get(renderer) ?? null;

/**
 * renderer.compileAsync(obj, camera, scene) for what the frame draws through: under the frame pass's target, MRT and merged context when there is
 * one (and the item patch holds), else for the canvas. The pass state is set only while three collects the work items (synchronously); each item
 * then carries its own context, restored before each yield by Three.
 * @param {any} r @param {any} obj @param {any} camera @param {any} scene
 * @param {((start:()=>Promise<void>)=>Promise<void>) | null} collect Synchronous scope for streaming content. Startup draws a warm-up frame instead.
 * @returns {Promise<void>}
 */
export function compileForFrame(r, obj, camera, scene, collect = null) {
  const pass = FRAME_PASS.get(r);
  const start = () => !pass || !patchOn(SWITCH) || !patchItems(r)
    ? r.compileAsync(obj, camera, scene) : compilePass(r, obj, scene, pass);
  if (!collect) return start();
  const ready = collect(start);
  const guides = GUIDES.get(pass);
  if (!guides?.size || broken || !patchOn(SWITCH)) return ready;
  return ready.then(async () => {
    for (const [guide, enabled] of [...guides]) {
      if (!guides.has(guide) || FRAME_PASS.get(r) !== pass || r._isDeviceLost || (enabled && !enabled())) continue;
      await collect(() => compilePass(r, obj, scene, guide));
    }
  });
}

function compilePass(r, obj, scene, pass) {
  const root = obj.isScene ? obj : scene;
  const override = root.overrideMaterial, transparent = r.transparent;
  return compileUnder(r, obj, pass.camera, scene, () => {
    if (pass.overrideMaterial) root.overrideMaterial = pass.overrideMaterial;
    if (pass.transparent === false) r.transparent = false;
    // Materialize every MRT output texture onto pass.renderTarget before compileAsync runs:
    // PassNode lazily appends extra MRT textures only on first getTexture/getTextureNode call,
    // which otherwise causes compileForFrame to compile every material for targets=1 and then
    // recompile all of them for targets=N (e.g. 5-target DLSS-RR MRT) on the warm-up frame.
    const mrtNode = pass.getMRT?.();
    if (mrtNode?.outputNodes && typeof pass.getTexture === 'function') {
      for (const name of Object.keys(mrtNode.outputNodes)) {
        if (name !== 'depth') pass.getTexture(name);
      }
    }
    r.setRenderTarget(pass.renderTarget); r.setMRT(mrtNode ?? pass.getMRT());
    // the merged node the pass draws under (PassNode.updateBefore makes the same one): its id is in every render object's cache key
    if (pass.contextNode !== null) r.contextNode = pass._getContextNode(r);
  }, () => {
    root.overrideMaterial = override;
    r.transparent = transparent;
  }, 'the post chain scene pass', 'this content compiled for the canvas');
}

/**
 * renderer.compileAsync(scene, camera) for a draw into target (the renderer's MRT and context node as they are) under a scene state the draw sets up
 * around itself: enter() sets it and exit() puts it back, both synchronously, enter() before three collects the work items and exit() as soon as the
 * collection ended (before the first item builds). Each item keeps the scene state of its queueing (patchItems), so it builds the draw's programs while
 * the scene is back as the frame draws it. Without the item patch nothing is compiled (resolves at once): the draw's first run builds its programs.
 * The caller must not start another compileAsync on r until this one settles (render/prepare.js chains them).
 * @param {any} r @param {any} scene @param {any} camera @param {any} target @param {{ enter(): void, exit(): void }} state @returns {Promise<void>}
 */
export function compileForTarget(r, scene, camera, target, state) {
  if (!patchOn(SWITCH) || !patchItems(r)) return Promise.resolve();
  return compileUnder(r, scene, camera, scene, () => { state.enter(); r.setRenderTarget(target); }, () => state.exit(), 'a capture target', 'nothing was compiled for it');
}

// r188 restores render target, MRT and context before every yield. A capture still needs
// its own scene snapshot because its stand-in lights disappear as soon as collection ends.
function compileUnder(r, obj, camera, scene, set, leave, what, lost) {
  r[CALLER] = { state: stateOf(r), leave };
  try { set(); return r.compileAsync(obj, camera, scene); } finally {
    // compileAsync put the caller's state back when its collection ended (patchItems). Still set: it returned before collecting (lost device, an
    // init or a drawing pipeline's prepare to await), or set() threw, so nothing was compiled under the state
    if (r[CALLER]) { endCollection(r); if (!r._isDeviceLost) warnOnce(coded('compile-items-unread', `compiling for ${what}: renderer.compileAsync awaited before collecting its work items, so ${lost}`)); }
  }
}

const CALLER = Symbol('threedog.compileCaller');   // { state, leave }: what to put back once the collection of a compileUnder call ends
const ITEM_OVERRIDE = Symbol('threedog.itemOverride'), OUTER_OVERRIDE = Symbol('threedog.outerOverride');
function overrideOf(m, source = null) {
  const snapshot = {
    positionNode: m.positionNode, _alphaTest: m._alphaTest, alphaMap: m.alphaMap, transparent: m.transparent,
    displacementMap: m.displacementMap, displacementScale: m.displacementScale, displacementBias: m.displacementBias
  };
  const opacity = patchOn(CUTOUT_DRAW) && CUTOUT_GUIDES.get(m);
  if (opacity) {
    if (source) copyCoverage(snapshot, source, opacity);
    else {
      // The outer material may be between groups. Preserve the exact slots,
      // including an unset opacity node, across each asynchronous yield.
      for (const k of ['map', 'color', 'colorNode', 'opacity', 'opacityNode', 'vertexColors', 'alphaHash', 'alphaTestNode', 'maskNode']) snapshot[k] = m[k];
    }
  }
  return snapshot;
}
const ITEM_TARGET = Symbol('threedog.itemTarget'); // on an item's precompilation state: its render context's attachments when it was queued
const TARGET_OUTER = Symbol('threedog.targetOuter'); // on an item's precompilation state while it builds: the attachments the shared context held
const ITEM_SCENE = Symbol('threedog.itemScene');   // on an item's precompilation state: the scene state when it was queued (sceneOf)
const SCENE_OUTER = Symbol('threedog.sceneOuter'); // on an item's precompilation state while it builds: the scene state it found
/** what a pipeline is built from (formats, sample count, depth / stencil state); three writes them into the render context on every render @param {any} c */
const targetOf = c => ({ textures: c.textures, depthTexture: c.depthTexture, depth: c.depth, stencil: c.stencil });

/** @param {any} r */
const endCollection = r => { const c = r[CALLER]; r[CALLER] = null; putBack(r, c.state); c.leave?.(); };

/**
 * Every scene field three reads while it builds a work item's nodes and keys (NodeManager getEnvironmentNode / getFogNode / getCacheKey), plus the
 * background pair, which only the collection reads (Background.update) and is kept so an item never sees a half-restored scene. Read at draw time as
 * uniforms, so not kept: environmentIntensity / environmentRotation, backgroundIntensity / backgroundRotation / backgroundBlurriness. Not kept either:
 * overrideMaterial itself. Each queued guide item keeps its material inputs in ITEM_OVERRIDE.
 */
const SCENE_KEYS = ['fog', 'fogNode', 'environment', 'environmentNode', 'background', 'backgroundNode'];
/**
 * The scene state an item builds under. The light set is in it because three 0.187 keeps one LightsNode per scene (Lighting.getNode), shared by every
 * camera, and each render or collection writes its own light list into it: a capture's stand-in sun and the main picture's sun take turns there.
 * @param {any} scene @param {any} lightsNode
 */
function sceneOf(scene, lightsNode) {
  /** @type {any} */ const s = { scene, lightsNode, lights: lightsNode?.getLights?.() ?? null };
  for (const k of SCENE_KEYS) s[k] = scene[k];
  return s;
}
/**
 * Write state s into its scene (only the fields that differ: a WebGL scene gets no node fields it lacked) and return the state it replaced, or null when
 * nothing differed. three caches the scene's environment / fog / light key per (scene, LightsNode) and render call (NodeManager.callHashCache), and only
 * render / compute start a new call: the entry may hold another state's key computed in the same call (a collection writes its own light list into the
 * LightsNode and leaves it there, so the next item sees no difference against a key from the main compile), so it is dropped on every write.
 * @param {any} r @param {any} s @returns {any}
 */
function applyScene(r, s) {
  const { scene, lightsNode, lights } = s;
  let outer = null;
  for (const k of SCENE_KEYS) if (scene[k] !== s[k]) { outer ??= sceneOf(scene, lightsNode); scene[k] = s[k]; }
  const now = lightsNode?.getLights?.();
  if (lights && now && (now.length !== lights.length || now.some((l, i) => l !== lights[i]))) { outer ??= sceneOf(scene, lightsNode); lightsNode.setLights(lights); }
  r._nodes.callHashCache.delete([scene, lightsNode]);
  return outer;
}
/** @param {any} r */
const stateOf = r => ({ target: r.getRenderTarget(), face: r.getActiveCubeFace(), mip: r.getActiveMipmapLevel(), mrt: r.getMRT(), ctx: r.contextNode });
/** @param {any} r @param {any} s */
const putBack = (r, s) => { r.setRenderTarget(s.target, s.face, s.mip); r.setMRT(s.mrt); r.contextNode = s.ctx; };
function patchItems(r) {
  if (broken) return false;
  if (PATCHED.has(r)) return true;
  const queue = r._createObjectPipeline, begin = r._beginPreCompile, finish = r._finishPreCompile;
  if (typeof queue !== 'function' || typeof begin !== 'function' || typeof finish !== 'function' || !('_compilationPromises' in r) || !('_precompilationState' in r) || r.contextNode?.isContextNode !== true) {
    return off('renderer compileAsync no longer queues items through _createObjectPipeline / _beginPreCompile / _finishPreCompile');
  }
  // the scene side of an item (sceneOf / applyScene): the node manager's per-call key cache over (scene, LightsNode); the LightsNode is checked per item
  if (typeof r._nodes.callHashCache?.delete !== 'function') return off("the node manager's per-call key cache (callHashCache) changed shape");
  PATCHED.add(r);
  r._createObjectPipeline = function (...a) {
    const list = this._compilationPromises, n = list?.length ?? 0;
    queue.apply(this, a);
    if (!list || list.length === n) return;   // the draw path, or nothing queued
    const s = list[n].precompilationState;
    if (!s || typeof s !== 'object') { off('a compileAsync work item no longer has a precompilationState'); return; }
    if (a[1] === a[2]?.overrideMaterial && a[1]?.isNodeMaterial) s[ITEM_OVERRIDE] = overrideOf(a[1], this._currentSourceMaterial);
    if (s.renderContext) s[ITEM_TARGET] = targetOf(s.renderContext);
    // a[2] is the scene the render list was taken for, a[4] its LightsNode; the list is copied: three's render list refills its array in place
    const scene = a[2], lightsNode = a[4];
    if (!scene?.isScene) return;
    if (typeof lightsNode?.getLights !== 'function' || typeof lightsNode.setLights !== 'function' || !Array.isArray(lightsNode.getLights())) { off("a work item's LightsNode no longer has a settable light list"); return; }
    const st = sceneOf(scene, lightsNode); st.lights = st.lights.slice(); s[ITEM_SCENE] = st;
  };
  r._beginPreCompile = function (state) {
    begin.call(this, state);
    const outer = !broken && state.item;
    const own = outer && state[ITEM_TARGET], c = state.renderContext;
    if (own && c) { state[TARGET_OUTER] = targetOf(c); Object.assign(c, own); }
    if (outer && state[ITEM_OVERRIDE]) { state[OUTER_OVERRIDE] = overrideOf(outer.material); Object.assign(outer.material, state[ITEM_OVERRIDE]); }
    if (outer && state[ITEM_SCENE]) state[SCENE_OUTER] = applyScene(this, state[ITEM_SCENE]);
  };
  r._finishPreCompile = function () {
    const s = this._precompilationState, collected = s?.item === null && this[CALLER];
    if (s?.[OUTER_OVERRIDE]) Object.assign(s.item.material, s[OUTER_OVERRIDE]);
    if (s?.[TARGET_OUTER]) { Object.assign(s.renderContext, s[TARGET_OUTER]); s[TARGET_OUTER] = null; }   // the shared context as the item found it
    if (s?.[SCENE_OUTER]) { applyScene(this, s[SCENE_OUTER]); s[SCENE_OUTER] = null; }   // the scene as the item found it
    finish.call(this);
    if (collected) endCollection(this);
  };
  return true;
}

/** @param {string} why @returns {false} */
function off(why) {
  broken = true;
  warnOnce(coded('compile-items-unread', `compiling for the post chain scene pass turned off: ${why}. Content prepared after start compiles for the canvas, and its first draw with a post chain builds its shaders`));
  return false;
}
