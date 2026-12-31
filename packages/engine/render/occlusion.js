// Occlusion culling for the engine's own big things (hlod cells, engine.gfx.batching's instanced groups), on both renderers. Off by default: it pays only when what hides is heavy;
// on a scene of many small objects the queries cost more CPU than the draws they save.
// three reports occlusion and leaves the rest to the caller, so this file is that rest: one cheap box per item drawn after the opaque objects, colorless and writing no depth,
// whose query says whether any of it was seen. WebGPURenderer: object.occlusionTest + renderer.isOccluded (readable only during the render, hence onBeforeRender). WebGLRenderer has no such
// property, so the box wraps its draw in a WebGL2 query.
// Results arrive frames late, so nothing may wait for them to appear:
//   - the box grows by the distance the camera covers in that delay, so it peeks out before the object does;
//   - a box that was not drawn (off screen) or a camera that outran the box's growth or was swapped means "show it": the frustum still culls it for free;
//   - answers asked before such a moment say nothing about the view after it, so they are thrown away, also those still on their way (DELAY frames);
//   - hiding takes HIDE_AFTER results in a row, showing takes one.
// A query measures one camera, so hiding holds for that camera alone. No layer mask can say so: three shows an object when any bit is shared, and a mesh hidden from the view camera
// would need every other camera (a minimap, a mirror, a probe, shadows, the light grid's capture) to hold a bit the game never gave it. Both renderers ask object.layers.test(camera.layers), so a hidden
// mesh's Layers gets its own test that says no to the view camera's layers object and is three's test for any other. visible and the mask stay the game's; a Raycaster passes as any other camera.
// The boxes are for the scene render alone: any other render of the same camera would draw them through its override material. The chains see to it: WebGL takes the layer off the camera
// once the scene is drawn (_sceneDrawn), every display.pass on WebGPU renders without it.
import * as THREE from 'three/webgpu';
import { sceneLights } from './backend.js';
import { wrapOcclusionReadback } from './threeCompat.js';
import { framePassOf } from './passCompile.js';
import { codedError } from '../core/base/errorHints.js';
import { engineOwned } from '../core/scene/things.js';
import { drawOnly } from '../core/scene/drawOnly.js';
import { notePatch } from '../core/scene/threePatches.js';
import { RESERVED_LAYERS } from './layers.js';

/** The camera the main picture is drawn with: the frame pass's (native's Quality draws from a camera of its own, kept equal to the game's), else the engine's @param {any} engine */
const viewCamera = engine => framePassOf(engine.renderer)?.camera ?? engine.camera;

notePatch('occlusion-layers-test', "layers.test on the Layers of a mesh occlusion culling hides (own property, gone when it shows): false for engine.camera's layers, three's test for any other camera", null,
  { scope: 'objects in the scene', lost: 'cannot be switched off alone: engine.gfx.occlusion.enabled = false takes it off every mesh' });

const { occlusionHidden: HIDDEN_LAYER, occlusionBox: BOX_LAYER } = RESERVED_LAYERS;
const HIDE_AFTER = 2;
const DELAY = 3;                  // frames between a box being drawn and its result being read, at worst

/** The mask bit of the batch layer, where a far original waits (hlod, assets.lod, world stand-ins); three keeps layer masks unsigned */
const FAR_BIT = (1 << RESERVED_LAYERS.batched) >>> 0;
/** For the raycast slot of an object rays must pass through: a batch, a proxy, an occlusion box */
export const noRaycast = () => {};

/**
 * The mask a mesh goes back to after the engine hid it on one layer. A game's write while hidden stands (hard rule 4): layers.set took the hidden layer
 * away, so the mask is the game's; layers.enable added to it, so the game's bit joins what was there before.
 * @param {number} now the mask now @param {number} bit the hiding layer's bit @param {number} before the mask before hiding @returns {number}
 */
function unhideMask(now, bit, before) {
  if (now === bit) return before;
  return now & bit ? ((now & ~bit) | before) >>> 0 : now;
}

// Far hiding: a far full model waits on the batch layer (not drawn, no shadows, engine.rays still hit it, visible stays the game's). Several owners can want
// the same object away at once (a prop with lod: true that is also a world record with a stand-in: assets.lod hides its level 0, the stand-in layer hides
// the whole model), so the mask before the first hold is kept once and given back only when the last holder lets go. With one Map per owner instead, the
// second owner would save the batch-layer mask as "before" (the model never comes back), or the first to let go would bring it back while the other
// still draws its far level (both levels on screen).
const farHolds = new WeakMap();   // Object3D -> { before: its mask when first held, by: Set of holders }
const farHoldCount = new Int32Array(1);   // O(1) active-hold guard beside farHolds WeakMap (avoids WeakMap lookup when 0 holds)

/**
 * @internal Hide o on the batch layer for holder (any key: a LOD object, an hlod cell, the stand-in layer). Holding twice is one hold. Per object, not its
 * children: three's layers are not inherited, so a caller hiding a model walks it
 * @param {import('three').Object3D} o @param {object} holder
 */
export function holdFar(o, holder) {
  let h = farHolds.get(o);
  if (!h) { farHolds.set(o, h = { before: o.layers.mask, by: new Set() }); farHoldCount[0]++; o.layers.set(RESERVED_LAYERS.batched); }
  h.by.add(holder);
}
/** @internal Is o held away on the batch layer by anyone (hlod's far cell, a world stand-in, assets.lod)? engine.gfx.batching reads it: a held object draws nothing, so its instances must not either */
export const isHeldFar = o => farHoldCount[0] > 0 && farHolds.has(o);
/** @internal Return o's true authored layer mask even while held on the batch layer by LOD/HLOD/stand-in. */
export function authoredLayerMask(o) {
  const h = farHoldCount[0] > 0 ? farHolds.get(o) : undefined;
  return h ? unhideMask(o.layers.mask, FAR_BIT, h.before) : o.layers.mask;
}
/** @internal Is the entire frozen tree behind a resident HLOD proxy? @param {any} root @param {any[]} parts */
export function heldTree(root, parts) {
  const hold = farHoldCount[0] > 0 ? farHolds.get(root) : undefined;
  if (hold) for (const owner of hold.by) if (owner.fixed?.get?.(root) === parts) return true;
  return false;
}
/**
 * @internal Someone else just took o off the batch layer (batching gave a mesh up: layers.set(0)) while it is still held: the hold stays and gives back `mask` when the
 * last holder lets go, instead of the mask it had when the hold began (batched: the batch layer, which would leave it hidden for good). The mesh stays on the batch layer now
 * @param {import('three').Object3D} o @param {number} mask
 */
export function rebaseFar(o, mask) { const h = farHoldCount[0] > 0 ? farHolds.get(o) : undefined; if (h) h.before = mask; }
/** @internal holder lets o go; the last holder to let go gives back the mask (with a game's write in between kept, see unhideMask) @param {import('three').Object3D} o @param {object} holder */
export function releaseFar(o, holder) {
  if (farHoldCount[0] === 0) return;
  const h = farHolds.get(o);
  if (!h || !h.by.delete(holder) || h.by.size) return;
  farHolds.delete(o);
  farHoldCount[0]--;
  o.layers.mask = unhideMask(o.layers.mask, FAR_BIT, h.before);
}

notePatch('occlusion-readback', 'resolveOccludedAsync of a browser WebGPU backend while attached: an AbortError from a buffer destroyed with the renderer is dropped', null,
  { scope: 'the renderer in use', lost: 'disposing an engine while occlusion answers are on their way reports an unhandled rejection' });
/** three starts this readback without keeping its promise, so a renderer disposed while one is on its way rejects with nobody to catch it, and the page reports an error for a game that did nothing wrong */
function quietReadback(engine) {
  const b = engine.renderer.backend;
  if (b?.isWebGPUBackend && !b.isNativeBackend) wrapOcclusionReadback(b, err => err?.name === 'AbortError', engine.signal);
}

const unitBox = new THREE.BoxGeometry(1, 1, 1);
const size = new THREE.Vector3(), center = new THREE.Vector3(), here = new THREE.Vector3(), grown = new THREE.Box3();
const trianglesOf = m => (m.geometry.index?.count ?? m.geometry.attributes.position.count) / 3 * (m.isInstancedMesh ? m.count : 1);

export class Occlusion {
  /** @param {any} engine @internal */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    /** @internal */ this._on = false;
    /** @internal */ this._items = new Set();
    /** @internal */ this._frameNo = 0;
    /** @internal */ this._last = /** @type {THREE.Vector3 | null} */ (null);
    /** @internal the camera of the last frame */ this._cam = null;
    /** @internal */ this._root = null;
    /** @internal */ this._hook = null;
    /** @internal the layer bits this added to each shadow camera, taken back when culling goes off */ this._shadowBits = new Map();
    /** @internal reused Set for _shadowCameras */ this._seen = new Set();
    this._hiddenLayers = new WeakMap();
    // Only rebind after publication. A rejected swap must leave the old view intact.
    this._sceneSwap = engine._viewSwap?.onSceneSwap({ notify: scene => {
      if (!this._on) return;
      this._resetView();
      scene.add(this._root);
    } });
    this._cameraSwap = engine._viewSwap?.onCameraSwap({ notify: () => { if (this._on) this._resetView(); } });
    const test = THREE.Layers.prototype.test;
    /** @internal layers.test of a hidden mesh; `this` is its Layers @this {THREE.Layers} @param {THREE.Layers} layers */ this._unseen = function (layers) { return layers !== viewCamera(engine).layers && test.call(this, layers); };
    // a restored context holds none of the old queries: each item starts over and shows until new answers say otherwise
    /** @internal */ this._restored = engine.events.on('page:contextrestored', () => { for (const it of this._items) it.runs = 0; });
  }
  /** Occlusion culling of hlod cells and batched groups; describe().render.occlusion says what it saved @returns {boolean} */
  get enabled() { return this._on; }
  set enabled(v) {
    if (typeof v !== 'boolean') throw codedError('engine-misuse', `engine.gfx.occlusion.enabled is true or false, got ${JSON.stringify(v)}`);
    // An explicit off also vetoes Native's automatic same-view culling.
    this._manual = true;
    if (v === this._on) return;
    this._on = v;
    if (v) {
      this._root ??= engineOwned('occlusion', Object.assign(new THREE.Group(), { name: 'occlusion boxes' }));
      this.engine.scene.add(this._root);
      this._material ??= new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, side: THREE.DoubleSide });
      for (const it of this._items) this._box(it);
      this._hook = this.engine.onBeforeDraw(() => this._frame());
    } else {
      this._hook?.remove(); this._hook = null;
      for (const it of this._items) this._unbox(it);
      this._root?.removeFromParent();
      this._resetView();
    }
  }
  _resetView() {
    this._sceneDrawn();
    for (const [c, bits] of this._shadowBits) c.layers.mask &= ~bits;
    this._shadowBits.clear();
    this._seen.clear();
    this._last = null; this._cam = null;
    for (const it of this._items) {
      this._show(it);
      it.runs = 0; it.drawn = -1;
    }
  }
  /** What it does now: { watched, hidden, trianglesSkipped } (items, items hidden this frame, triangles not drawn this frame) */
  get stats() {
    let hidden = 0, trianglesSkipped = 0;
    for (const it of this._items) if (it.hidden) { hidden++; for (const m of it.meshes) if (m.visible) trianglesSkipped += trianglesOf(m); }
    return { watched: this._items.size, hidden, trianglesSkipped: Math.round(trianglesSkipped) };
  }
  /**
   * For the engine's own big things only (a game's ordinary objects are not worth a query each). Watch meshes as one item. box: the world box around them, or a function giving it when it changes (default: read once from the meshes, when culling first needs it: while off, watching costs nothing).
   * @param {any[]} meshes @param {THREE.Box3 | (() => THREE.Box3)} [box] @returns {{ remove(): void }} @internal
   */
  watch(meshes, box) {
    const read = typeof box === 'function' ? box : null;
    const it = { meshes, read, box: read ? null : box ?? null, hidden: false, runs: 0, drawn: -1, wait: 0, pad: 0, proxy: null };
    this._items.add(it);
    if (this._on) this._box(it);
    return { remove: () => { this._unbox(it); this._items.delete(it); } };
  }
  /** The item's box mesh, its occlusionTest hook on WebGPURenderer */
  _box(it) {
    if (!it.read) it.box ??= it.meshes.reduce((b, m) => b.expandByObject(m), new THREE.Box3());
    // drawOnly: the box is a query for the scene pass, not a thing in the world; native's ray scene (and any scene copier) must not see it as an occluder
    const p = it.proxy = drawOnly(new THREE.Mesh(unitBox, this._material));
    p.name = 'occlusion box'; p.layers.set(BOX_LAYER); p.renderOrder = Number.MAX_SAFE_INTEGER; p.matrixAutoUpdate = false; p.raycast = noRaycast;
    p.userData.batch = false;
    quietReadback(this.engine);
    p.occlusionTest = true;
    p.onBeforeRender = (r, s, camera) => {
      if (camera !== viewCamera(this.engine)) return;
      it.drawn = this._frameNo;
      it.runs = r.isOccluded(p) ? it.runs + 1 : 0;
    };
    this._root.add(p);
  }
  /** Back to plain meshes: shown, no box */
  _unbox(it) {
    this._show(it);
    it.proxy?.removeFromParent(); it.proxy = null;
    it.runs = 0; it.drawn = -1;
  }
  _hide(it) {
    if (it.hidden) return;
    it.hidden = true;
    for (const { layers } of it.meshes) {
      const held = this._hiddenLayers.get(layers);
      if (held) { held.count++; continue; }
      const before = layers.test, engine = this.engine;
      const test = before === THREE.Layers.prototype.test ? this._unseen : function (other) {
        return other !== viewCamera(engine).layers && before.call(this, other);
      };
      this._hiddenLayers.set(layers, { before, test, own: Object.hasOwn(layers, 'test'), count: 1 });
      layers.test = test;
    }
  }
  _show(it) {
    if (!it.hidden) return;
    for (const { layers } of it.meshes) {
      const held = this._hiddenLayers.get(layers);
      if (!held || --held.count) continue;
      this._hiddenLayers.delete(layers);
      if (layers.test !== held.test) continue;
      if (held.own) layers.test = held.before;
      else delete layers.test;
    }
    it.hidden = false;
  }
  /**
   * Shadow cameras see what the view camera sees, the boxes apart, plus HIDDEN_LAYER, which nothing sits on: a shadow camera with layer 0 alone is read through the view camera's layers
   * by both renderers, and then the boxes would cast and WebGL would drop what is hidden. A cascade's own lights hang off its shadow node, not the scene
   */
  _shadowCameras(cam) {
    const want = (cam.layers.mask & ~(1 << BOX_LAYER)) | (1 << HIDDEN_LAYER);
    const seen = this._seen;
    seen.clear();
    // OR, never a plain write: a shadow camera can hold layers of its own (a first-person body on the camera's hide layer). Only what was added is noted, so off takes back no more
    const add = l => {
      const c = l.shadow?.camera;
      if (!c) return;
      seen.add(c);
      const base = c.layers.mask & ~(this._shadowBits.get(c) ?? 0);
      const bits = want & ~base;
      c.layers.mask = base | want;
      if (bits) this._shadowBits.set(c, bits);
      else this._shadowBits.delete(c);
    };
    for (const o of sceneLights(this.engine.scene)) {
      if (o.shadow && o.castShadow) { add(o); o.shadow?.shadowNode?.lights?.forEach(add); }
    }
    for (const [c, bits] of this._shadowBits) if (!seen.has(c)) { c.layers.mask &= ~bits; this._shadowBits.delete(c); }
  }
  /** Once a frame, before the render: read what the last frames saw, decide who is drawn, place the boxes @internal */
  _frame() {
    const cam = this.engine.camera, n = ++this._frameNo;
    if (this._cam && this._cam !== cam) this._cam.layers.disable(BOX_LAYER);
    cam.layers.enable(BOX_LAYER);
    cam.getWorldPosition(here);
    const moved = this._last && cam === this._cam ? here.distanceTo(this._last) : Infinity;
    (this._last ??= new THREE.Vector3()).copy(here); this._cam = cam;
    for (const it of this._items) {
      if (it.read) it.box = it.read();
      if (it.box.isEmpty()) { this._show(it); it.proxy.visible = false; continue; }
      it.proxy.visible = true;
      it.box.getCenter(center); it.box.getSize(size);
      const pad = Math.max(size.length() * 0.02, Number.isFinite(moved) ? moved * DELAY : 0);
      grown.copy(it.box).expandByScalar(pad);
      // standing on its ground (the camera over its x/z footprint, a batch's 256 m cell, an hlod cell): what is around the camera is drawn whatever stands in front, so its
      // box costs a draw call (filling the screen from inside) and a query that never hides it. Not tested at all: no box, no query, shown. Skipping a test only culls less
      const inside = grown.distanceToPoint(here) <= cam.near * 2 || (here.x >= grown.min.x && here.x <= grown.max.x && here.z >= grown.min.z && here.z <= grown.max.z);
      if (inside) { this._show(it); it.proxy.visible = false; it.runs = 0; it.pad = pad; continue; }
      const seenLast = n - it.drawn <= 1;
      // an answer covers a camera move as far as the growth its box had when asked; a cut beyond that is a different view, however big the item is
      if (moved * DELAY > it.pad) it.wait = n + DELAY;
      it.pad = pad;
      if (n <= it.wait || !seenLast) it.runs = 0;
      const hide = seenLast && it.runs >= HIDE_AFTER;
      if (hide && !it.hidden) this._hide(it); else if (!hide) this._show(it);
      grown.getSize(size);
      it.proxy.matrix.makeScale(size.x, size.y, size.z).setPosition(center);
      it.proxy.matrixWorldNeedsUpdate = true;
    }
    this._shadowCameras(cam);
  }
  /** Called right after the scene pass draws: takes BOX_LAYER off the view camera so later post passes skip the boxes @internal */
  _sceneDrawn() { this._cam?.layers.disable(BOX_LAYER); }
  /** @internal */
  dispose() { this.enabled = false; this._sceneSwap?.remove(); this._cameraSwap?.remove(); this._restored.remove(); this._items.clear(); this._material?.dispose(); }
}
