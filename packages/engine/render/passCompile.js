// Compile content for the scene pass the frame really draws through (startup and engine.gfx.prepare), so the frame that first draws it builds nothing.
// With a post chain the scene is never drawn to the canvas: the chain's scene pass draws it into its own target, with its MRT and its context node
// (the ao effect's builtinAOContext merged with the renderer's). A pipeline is keyed by all three, so renderer.compileAsync(obj, camera, scene)
// under the canvas state built programs no frame uses. The owner of the frame's scene pass names it once (setFramePass); compileForFrame then
// compiles under that pass's state. Why only that pass and not every extra pass (the ao normal prepass, outline's views): an override pass's
// program depends on each drawn object's own material (three copies positionNode / alphaTest / alphaMap / transparent onto the shared override
// material per object and restores it right after), which a queued compile cannot reproduce at build time; those passes mostly share one
// program across objects; a material that changes them (alpha-tested leaves, wind) and an InstancedMesh or BatchedMesh (its own vertex stage)
// compile their override variant in their first frame.
// shortcut: override passes are not compiled ahead; compile them too once three's work items keep the source material's state.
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
import { nodeFrameOf, startRendererAnimation } from './threeCompat.js';

let broken = false;                 // page-wide: three's code shape is one per page, so one failed shape check turns every patched renderer back into three's own
const FRAME_PASS = new WeakMap();   // renderer -> the PassNode the frame draws the scene through
const PATCHED = new WeakSet();      // renderers whose compile items keep their context node
const SWITCH = 'compile-item-state';
notePatch(SWITCH, "_createObjectPipeline / _beginPreCompile / _finishPreCompile / render / compute of engine.renderer (that one instance): each compileAsync work item builds under the renderer.contextNode, the render context attachments (textures, depth texture) and the scene state (fog, fogNode, environment, environmentNode, background, backgroundNode, the light set of its LightsNode) of the call that queued it and puts back the renderer and scene state it found, not the one of that call; render / compute called by other code while an item is mid-build take the item state off around the draw, keeping what their caller set since the item began (render/passCompile.js)",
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
 * then carries it. Not wrapped in borrowRenderer, and the caller must not touch renderer state right after the call: when it returns, the first
 * work item has begun and is halfway through its node build (it reads target, MRT and context node until its first yield), so a synchronous put-back
 * there would build that item for the caller's target and cache it under the pass's key.
 * @param {any} r @param {any} obj @param {any} camera @param {any} scene @returns {Promise<void>}
 */
export function compileForFrame(r, obj, camera, scene) {
  startAnimation(r);
  const pass = FRAME_PASS.get(r);
  if (!pass || !patchOn(SWITCH) || !patchItems(r)) return r.compileAsync(obj, camera, scene);
  return compileUnder(r, obj, pass.camera, scene, () => {
    r.setRenderTarget(pass.renderTarget); r.setMRT(pass.getMRT());
    // the merged node the pass draws under (PassNode.updateBefore makes the same one): its id is in every render object's cache key
    if (pass.contextNode !== null) r.contextNode = pass._getContextNode(r);
  }, null, 'the post chain scene pass', 'this content compiled for the canvas');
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
  startAnimation(r);
  if (!patchOn(SWITCH) || !patchItems(r)) return Promise.resolve();
  return compileUnder(r, scene, camera, scene, () => { state.enter(); r.setRenderTarget(target); }, () => state.exit(), 'a capture target', 'nothing was compiled for it');
}

/**
 * three's first render() starts its animation tick, and starting it runs one tick at once (nodeFrame.frameId + 1). Left to the first render, that tick lands inside
 * the first item's tail: an AO map (a FRAME-update node) already updated in this frame id by the scene object is updated again by its own prepass's draw, its quad
 * rendered inside its own render (backend.js advanceFrame starts it the same way before a draw) @param {any} r
 */
function startAnimation(r) { if (nodeFrameOf(r)) startRendererAnimation(r); }

/**
 * compileAsync under a state set only while three collects the work items: set() changes the renderer (and leave() undoes what set() did outside the
 * renderer fields stateOf keeps). The collection's end puts both back (patchItems), so when compileAsync returns, the first item is mid-build under its own
 * state and the caller must not touch renderer or scene state right after the call.
 * @param {any} r @param {any} obj @param {any} camera @param {any} scene @param {() => void} set @param {(() => void) | null} leave
 * @param {string} what @param {string} lost @returns {Promise<void>}
 */
function compileUnder(r, obj, camera, scene, set, leave, what, lost) {
  r[CALLER] = { state: stateOf(r), leave };
  try { set(); return r.compileAsync(obj, camera, scene); } finally {
    // compileAsync put the caller's state back when its collection ended (patchItems). Still set: it returned before collecting (lost device, an
    // init or a drawing pipeline's prepare to await), or set() threw, so nothing was compiled under the state
    if (r[CALLER]) { endCollection(r); if (!r._isDeviceLost) warnOnce(coded('compile-items-unread', `compiling for ${what}: renderer.compileAsync awaited before collecting its work items, so ${lost}`)); }
  }
}

const CALLER = Symbol('threedog.compileCaller');   // { state, leave }: what to put back once the collection of a compileUnder call ends
const ITEM_OUTER = Symbol('threedog.itemOuter');   // on an item's precompilation state while it builds: the renderer state it found
const ITEM_SET = Symbol('threedog.itemSet');       // on an item's precompilation state while it builds: the renderer state it set (stateOf)
const IN_TAIL = Symbol('threedog.itemTail');       // the item's synchronous tail runs (updateBefore .. updateAfter): a draw there is the item's own
const ITEM_TARGET = Symbol('threedog.itemTarget'); // on an item's precompilation state: its render context's attachments when it was queued
const TARGET_OUTER = Symbol('threedog.targetOuter'); // on an item's precompilation state while it builds: the attachments the shared context held
const ITEM_SCENE = Symbol('threedog.itemScene');   // on an item's precompilation state: the scene state when it was queued (sceneOf)
const SCENE_OUTER = Symbol('threedog.sceneOuter'); // on an item's precompilation state while it builds: the scene state it found
/** what a pipeline is built from (formats, sample count, depth / stencil state); three writes them into the render context on every render @param {any} c */
const targetOf = c => ({ textures: c.textures, depthTexture: c.depthTexture, depth: c.depth, stencil: c.stencil });

/** @param {any} r */
const endCollection = r => { const c = r[CALLER]; r[CALLER] = null; putBack(r, c.state); c.leave?.(); };

/**
 * Every scene field three 0.187 reads while it builds a work item's nodes and keys (NodeManager getEnvironmentNode / getFogNode / getCacheKey), plus the
 * background pair, which only the collection reads (Background.update) and is kept so an item never sees a half-restored scene. Read at draw time as
 * uniforms, so not kept: environmentIntensity / environmentRotation, backgroundIntensity / backgroundRotation / backgroundBlurriness. Not kept either:
 * overrideMaterial (override passes are not compiled ahead, the shortcut at the top).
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
/**
 * The state of a draw that lands while an item is applied: what its caller changed since the item began (now against set: a setRenderTarget(t) right
 * before render() in the task that started the compile, the first item mid-build) is the draw's own; the rest is the item's, so it is what the item found.
 * shortcut: MRT and context node go back to the item's after the draw (the item builds under them), so a second draw with no new setMRT / contextNode
 * draws under what the item found; upgrade if a game draws twice after one such set in a gap
 * @param {any} outer @param {any} set @param {any} now
 */
const drawState = (outer, set, now) => {
  const t = now.target !== set.target || now.face !== set.face || now.mip !== set.mip ? now : outer;
  return { target: t.target, face: t.face, mip: t.mip, mrt: now.mrt !== set.mrt ? now.mrt : outer.mrt, ctx: now.ctx !== set.ctx ? now.ctx : outer.ctx };
};

/**
 * three 0.187's compileAsync queues work items synchronously and builds them later, across awaits. An item keeps the target, MRT and render context
 * it was queued under, but the node build reads renderer.contextNode then, long after the caller put it back; and the item's end puts back the
 * target and MRT of the compileAsync call, which for a caller that set a pass's target around the call is the pass's (later frames would draw into it).
 * Here an item also keeps the context node, and its end puts back what it found (renderer and scene). Checked against three's shape on first use: a change turns this off
 * with one coded warning (compileForFrame then compiles for the canvas only).
 * A draw that lands while an item is applied is not the item's: three builds an item's nodes across awaits (NodeBuilder.buildAsync awaits its yield
 * function after each stage, a bare microtask hop when no yield is due), and three only takes the item state off around a real yield. Code another
 * promise chain resumes in such a hop (a game's `await load(); renderer.render()`, a test step) would draw under the item's target, MRT and context:
 * with the post chain that is the scene pass's own target, so the pipeline's last quad samples the texture it draws into (a WebGPU validation error,
 * the frame dropped). render and compute here take the item state off around such a draw and put it back after, as three's own yield does; what the
 * draw's caller set after the item began stays the draw's (drawState). The item's
 * own draws (a node's updateBefore rendering a mirror, in the tail after the build) run under the item state, as in three.
 * An item also keeps the attachments of its render context (color textures, depth texture, depth, stencil). three shares one RenderContext object between
 * every target of the same attachment kind (format, type, samples, depth, stencil) at the same call depth, and each render writes that target's textures
 * into it. A draw between an item's queueing and its build (a GI bake into a half-float target with depth, like the post chain's) left the item building
 * its pipeline against that other target's depth texture, freed by then: "depthStencil format undefined" and no pipeline for the object.
 * And an item keeps the scene state of its queueing (SCENE_KEYS and the light list of its LightsNode, sceneOf): a draw that sets the scene up around
 * itself (a GI capture's stand-in sun, fog off) can be compiled ahead with that state set only during the collection (compileForTarget), and its items
 * build those programs while the scene is back as the frame draws it. For an ordinary compile the state at the build equals the queued one: nothing is written, only the per-call key recomputed.
 * @param {any} r @returns {boolean} whether the patch is on this renderer
 */
function patchItems(r) {
  if (broken) return false;
  if (PATCHED.has(r)) return true;
  const queue = r._createObjectPipeline, begin = r._beginPreCompile, finish = r._finishPreCompile;
  if (typeof queue !== 'function' || typeof begin !== 'function' || typeof finish !== 'function' || typeof r.render !== 'function' || typeof r.compute !== 'function' || typeof r._nodes?.updateBefore !== 'function' || !('_compilationPromises' in r) || !('_precompilationState' in r) || r.contextNode?.isContextNode !== true) {
    return off('renderer compileAsync no longer queues items through _createObjectPipeline / _beginPreCompile / _finishPreCompile');
  }
  // the scene side of an item (sceneOf / applyScene): the node manager's per-call key cache over (scene, LightsNode); the LightsNode is checked per item
  if (typeof r._nodes.callHashCache?.delete !== 'function') return off("the node manager's per-call key cache (callHashCache) changed shape");
  PATCHED.add(r);
  const nodes = r._nodes, updateBefore = nodes.updateBefore;
  nodes.updateBefore = function (...a) {
    if (r._precompilationState?.item) r[IN_TAIL] = true;   // the build is done: from here to the item's end every draw is the item's own
    return updateBefore.apply(this, a);
  };
  for (const name of ['render', 'compute']) {
    const draw = r[name];
    r[name] = function (...a) {
      const s = this._precompilationState;
      if (broken || !s?.item || this[IN_TAIL]) return draw.apply(this, a);
      const outer = s[ITEM_OUTER], set = s[ITEM_SET], now = stateOf(this);
      this._finishPreCompile();
      const own = drawState(outer, set, now);
      putBack(this, own);
      // what the item found goes back before it begins again: the caller's own state of this draw must not become the state the item's end puts back.
      // A target the caller set stays set over the item, as three leaves it after a draw: a second draw after one setRenderTarget goes there too, and a
      // restore of a value read in the gap (the item's own) still reads as no change. The item's end puts back what it found
      try { return draw.apply(this, a); } finally {
        putBack(this, outer); this._beginPreCompile(s);
        if (own.target !== outer.target || own.face !== outer.face || own.mip !== outer.mip) this.setRenderTarget(own.target, own.face, own.mip);
      }
    };
  }
  r._createObjectPipeline = function (...a) {
    const list = this._compilationPromises, n = list?.length ?? 0;
    queue.apply(this, a);
    if (!list || list.length === n) return;   // the draw path, or nothing queued
    const s = list[n].precompilationState;
    if (!s || typeof s !== 'object') { off('a compileAsync work item no longer has a precompilationState'); return; }
    s.contextNode = this.contextNode;
    if (s.renderContext) s[ITEM_TARGET] = targetOf(s.renderContext);
    // a[2] is the scene the render list was taken for, a[4] its LightsNode; the list is copied: three's render list refills its array in place
    const scene = a[2], lightsNode = a[4];
    if (!scene?.isScene) return;
    if (typeof lightsNode?.getLights !== 'function' || typeof lightsNode.setLights !== 'function' || !Array.isArray(lightsNode.getLights())) { off("a work item's LightsNode no longer has a settable light list"); return; }
    const st = sceneOf(scene, lightsNode); st.lights = st.lights.slice(); s[ITEM_SCENE] = st;
  };
  r._beginPreCompile = function (state) {
    // an item (not the collection itself): remember what to put back, then build under the context node it was queued with
    const outer = !broken && state.item ? stateOf(this) : null;
    begin.call(this, state);
    if (outer) { state[ITEM_OUTER] = outer; if (state.contextNode?.isContextNode) this.contextNode = state.contextNode; }
    const own = outer && state[ITEM_TARGET], c = state.renderContext;
    if (own && c) { state[TARGET_OUTER] = targetOf(c); Object.assign(c, own); }
    if (outer && state[ITEM_SCENE]) state[SCENE_OUTER] = applyScene(this, state[ITEM_SCENE]);
    if (outer) state[ITEM_SET] = stateOf(this);
  };
  r._finishPreCompile = function () {
    const s = this._precompilationState, outer = s?.[ITEM_OUTER], collected = s?.item === null && this[CALLER];
    if (s?.[TARGET_OUTER]) { Object.assign(s.renderContext, s[TARGET_OUTER]); s[TARGET_OUTER] = null; }   // the shared context as the item found it
    if (s?.[SCENE_OUTER]) { applyScene(this, s[SCENE_OUTER]); s[SCENE_OUTER] = null; }   // the scene as the item found it
    finish.call(this);
    this[IN_TAIL] = false;
    if (outer) { s[ITEM_OUTER] = null; putBack(this, outer); }
    else if (collected) endCollection(this);   // the collection of a compileUnder call ended: the first item begins next, under the caller's state
  };
  return true;
}

/** @param {string} why @returns {false} */
function off(why) {
  broken = true;
  warnOnce(coded('compile-items-unread', `compiling for the post chain scene pass turned off: ${why}. Content prepared after start compiles for the canvas, and its first draw with a post chain builds its shaders`));
  return false;
}
