// Automatic batching, engine.gfx.batching: the same static model placed many times is drawn as one THREE.InstancedMesh per (cell, geometry, material),
// with no work from the game. It batches only what the engine itself places through its content paths: world record views (props, templates, grid
// items, world.define(kind, { present })), stream builds and level files (the thing registry owners 'world' / 'stream' / 'level', see CONTENT below).
//   A game's own objects (scene.add(mesh), engine.add(mesh), engine.rigid.add(mesh)) are never touched by default: three.js must stay directly
//   writable without surprises (your own Raycaster, scene walks, material swaps see exactly the meshes you made). Opt in per object with
//   obj.userData.batch = true on the root you add to the scene. Dev: when many identical game meshes are outside placement batches, stats.hint (describe().perf.batching)
//   and one console line say so with that opt-in.
//   Rule: once at least minCount meshes with the same geometry, material and shadow flags sit in one cell (cell meters, default four engine.stream cells),
//   they become instances of one InstancedMesh; below that they stay plain meshes. A batch dissolves when it drops under half of minCount.
//   The placed object stays in the scene as it was (its userData, record, colliders, interactions are untouched): only its meshes are hidden and marked
//   moved to layer 31 (BATCH_LAYER: not drawn, not in shadows; visible stays the game's). engine.rays.cast / pick / photo still hit the original and
//   return it, never an instance index (engine.rays tests layer 31 too). Your own THREE.Raycaster: batching.item(hit.object, hit.instanceId).
//   Moving / hiding / removing the object updates its instance next frame (checked each frame on the object's own transform); recolor with tint().
//   Ownership with BundleGroup: a mesh under a three BundleGroup is the bundle's. Batching leaves it alone, so each mesh has one owner; userData.batch = true on such a root warns once.
//   Never batched: skinned / instanced / morphing meshes, the parts a model's clips move (root.animations: the rest of the model still batches), multi-material, transparent, ShaderMaterial, NodeMaterial, custom renderOrder /
//   layers / onBeforeRender, meshes with children, anything hlod registered (userData.hlod), and anything marked userData.batch = false (itself or a
//   parent; a world record says batch: false).
//   Roots are checked each frame. A bounded sweep checks nested parts (256 meshes/frame): an edited part draws independently, siblings keep batching.
//   Call refresh(root) after editing a static model for the next update. Keep continuously animated branches out with userData.static = false.
//   Ownership with hlod: batching owns repeated things that are near enough to be built (props, views, stream entries) while they are near; in a far cell, where
//   hlod draws their stand-ins, hlod holds them away (render/occlusion.js holdFar) and batching reads that hold as hidden (isHeldFar: the root's instances leave the
//   batch, and come back when the hold ends), so a far cell never draws a stand-in and an instance of the same thing. hlod owns the level geometry it was given
//   and swaps it for merged proxies far away; a mesh of that marks userData.hlod and batching skips it.
//   createEngine({ batching: false }) turns it off (nothing is watched, zero cost); engine.gfx.batching.enabled = false at runtime dissolves every batch.
/** @import { BatchingOptions, BatchingStats } from '../../types/core' */
import * as THREE from 'three/webgpu';
import { warnOnce, DEV, note, fmt } from '../base/validate.js';
import { BATCH_LAYER, instancePose, build, join, leave, dissolve, color, localTint, baseMaterial, bounds, snap, same, stored, inBundle, writeST } from './batchGroups.js';
import { ST_ATTRIBUTE, isPlaced, placeOf } from '../../render/lightmapPlace.js';
import { isUnder, isShown } from '../base/util.js';
import { codedError, coded } from '../base/errorHints.js';
import { FROZEN, drawRoots, ownsWorldWalk, perObjectDraw, sharedDraw, individualDraw, hasInstanceInputs } from '../../render/staticGeometry.js';
import { isHeldFar } from '../../render/occlusion.js';
import { notePatch, patchOn } from '../scene/threePatches.js';
import { engineOwned } from '../scene/things.js';

const OPTS = ['minCount', 'cell'];
// Thing-registry owners whose roots are engine-placed content (things.js add). Engine modules' own helpers ('engine:grid' tiles, 'engine:rigid'
// bodies...) are left out on purpose: a rigid body is the game's mesh handed to an engine verb, and the game must still find it as it made it.
const CONTENT = new Set(['world', 'stream', 'level']);
// Round-robin visits in a row that found an unbatched root moved: it is moving, not placed, and stops being a batch candidate until it rests
const MOVING = 3;
// Default batch cell, in stream cells. Why wider than one stream cell: a root lands in one batch cell, so a cell no wider than a streamed block batches nothing across
// blocks. A model used a few times per block (six facades over 16 buildings) never reached minCount and every copy drew alone. Measured on the city run: 64 m 18.9 ms a frame,
// 256 m 9.9 ms. The price is coarser culling, about 13-25% more triangles drawn there; a game with heavy props and little CPU load can set a smaller cell.
const CELL_SPAN = 4;
// A model's own repeats (markRepeats) are celled by each part's world position, in cells of this.cell / PART_CELL_DIV (default 16 m). Why: with the root's position one
// apartment of 1907 planks fell into one 256 m cell, one InstancedMesh with a box as big as the flat: no culling of what is behind the camera, no near-to-far order,
// more overdraw (medium HallToBedroom 10.2 -> 16.2 ms GPU). 16 m is about a room and its neighbour, small enough that a box excludes the other side of a floor and big enough
// that a room's own repeat count still reaches minCount. It follows the cell option, so a game that sets a coarse or fine cell moves both.
const PART_CELL_DIV = 16;
const VERIFY_MESHES = 256;   // entries the round robin looks at per frame; a root with more entries is checked in slices (info.vcur remembers where), so one huge model costs the same per frame as many small ones
const PATCH = 'batching-draw-walk';
notePatch(PATCH, "batching draw walk (core/stream/Batching.js): filter batched originals during the host draw without changing children. Restore on exit", () => {},
  { scope: 'objects in the scene', lost: 'three walks every batched original twice a frame again; a district of blocks pays about a third of its frame for meshes that do not draw' });
const STRINGS = {
  evicted: '[batching] "{name}" now draws independently ({why}). Use userData.static = false for dynamic parts. After a static edit, refresh the root with engine.gfx.batching.refresh(root).',
  noST: '[batching] "{name}" has a baked lightmap but sits in a batch built before it was loaded, which carries no placements: it is lit by the probes. Call engine.gfx.lightmap.load() before the first frame (or build the level after it)',
  opts: 'createEngine({ batching }) takes false or { minCount, cell }; unknown key "{key}"',
  // Batching is silent by design, but it moves the engine's content meshes to layer 31 and draws an InstancedMesh instead: code that walks the scene
  // or uses its own THREE.Raycaster sees that and is surprised. So the first batch says so once (dev only) and describe().batching keeps the same line.
  note: 'repeated static meshes the engine placed (world records, stream builds, level files) are drawn as InstancedMesh batches (originals stay in the ' +
    'scene on layer 31; your own scene.add meshes only with userData.batch = true). Your own THREE.Raycaster: engine.gfx.batching.item(hit.object, hit.instanceId); ' +
    'keep a model as plain meshes: batch: false on its record (userData.batch = false on the object); off: createEngine({ batching: false })',
  bundled: '[batching] userData.batch = true on "{name}" has no effect: it is a BundleGroup, which draws its own meshes. Keep one: a BundleGroup, or a plain Group with batching',
  // Game meshes are not batched by default (see the header); when that costs many draw calls the game should hear the one-line way in.
  native: 'Native may merge compatible draws after culling. ',
  hint: '{n} copies of "{name}" are outside placement batches. {native}If they stay static, set ' +
    'obj.userData.batch = true on each before adding it to batch them as one InstancedMesh per cell',
};
const proto = THREE.Object3D.prototype;

// Three owns the transform calculation. Keep children intact even inside
// render hooks. Only the matrix walk and Native collection use the shorter list.
function updateDrawnWorld(force) {
  const s = drawRoots.get(this);
  if (!s) return proto.updateMatrixWorld.call(this, force);
  const dirty = this.updateWorldMatrix(false, false, force);
  const moved = !s.world.equals(this.matrixWorld);
  if (moved) s.world.copy(this.matrixWorld);
  const children = moved || (force && !this.parent) ? this.children : s.drawn;
  for (let i = 0, n = children.length; i < n; i++) children[i].updateMatrixWorld(dirty);
}

function useDrawRoots(s, ownWalk) {
  const o = s.parent;
  drawRoots.set(o, s);
  if (ownWalk) return;
  if (o.updateMatrixWorld === proto.updateMatrixWorld && o.updateWorldMatrix === proto.updateWorldMatrix
      && o.updateMatrix === proto.updateMatrix && !Object.hasOwn(o, 'updateMatrixWorld') && Object.isExtensible(o))
    o.updateMatrixWorld = updateDrawnWorld;
}

function restoreDrawRoots(o) {
  if (o.updateMatrixWorld === updateDrawnWorld) delete o.updateMatrixWorld;
  drawRoots.delete(o);
}
function drawKey(m, mat) {
  return `${m.geometry.id}|${mat.id}|${+m.castShadow}${+m.receiveShadow}`;
}
// Also used when returning from a hidden branch and when a waiting cell first batches.
function independentBranch(p) {
  // instancePose composes local matrices. A manually supplied world matrix
  // anywhere in the placement overrides that chain for its descendants.
  return !p.matrixWorldAutoUpdate || p.userData.batch === false || p.userData.static === false || p.isClippingGroup || p.isBundleGroup ||
    (p.isGroup && p.renderOrder !== 0);
}
function staticBranch(m, root) {
  for (let p = m; p; p = p.parent) {
    if (independentBranch(p)) return false;
    if (p === root) return true;
  }
  return false;
}
function entryChange(batching, m, g) {
  if (m.layers.mask !== HIDDEN) return 'layers';
  if (m.material !== g.material) return 'material';
  if (m.geometry !== g.geometry) return 'geometry';
  if (g.checkedTick !== batching._tickSeq) {
    if (!sharedDraw(m.material)) return 'material';
    if (hasInstanceInputs(m.geometry)) return 'geometry';
    g.checkedTick = batching._tickSeq;
  }
  if (m.children.length) return 'children';
  if (m.castShadow !== g.cast || m.receiveShadow !== g.receive) return 'shadow flags';
  if (m.userData.batch === false || m.userData.static === false || m.userData.hlod ||
      individualDraw(batching.engine, m) || !m.matrixWorldAutoUpdate) return 'per-object drawing';
  return '';
}
const PART_AT = new THREE.Vector3();
/** A root that draws nothing for now: the game hid it, or something holds it away (a far cell draws its stand-in; render/occlusion.js isHeldFar) */
const away = r => !r.visible || isHeldFar(r);
const WHOLE = new Set(), NONE = new Set();
/**
 * The parts of a root its clips (root.animations, three's place for them) move, found the way three's AnimationMixer binds a track (PropertyBinding.findNode).
 * Why per part and not the whole model: an imported room (a glTF of hundreds of floor planks with one swinging pendulum) would otherwise draw every plank alone
 * because of the pendulum. WHOLE: a track moves the root itself or names a part this copy does not have, so nothing in it is known to stay still.
 * @param {THREE.Object3D} root @returns {Set<THREE.Object3D>}
 */
function animatedParts(root) {
  if (!root.animations?.length) return NONE;
  const out = new Set();
  for (const clip of root.animations) for (const t of clip.tracks) {
    const node = THREE.PropertyBinding.findNode(root, THREE.PropertyBinding.parseTrackName(t.name).nodeName);
    if (!node || node === root) return WHOLE;
    out.add(node);
  }
  return out;
}
const HIDDEN = (1 << BATCH_LAYER) >>> 0;   // three keeps layer masks unsigned

/** engine.gfx.batching: draws repeated static models as InstancedMesh batches (see the top of core/stream/Batching.js). */
export class Batching {
  /** @internal @param {any} engine @param {BatchingOptions | false} [opts] */
  constructor(engine, opts = {}) {
    for (const k of Object.keys(opts || {})) if (!OPTS.includes(k)) throw codedError('batching-option', fmt(STRINGS.opts, { key: k }));
    if (opts && opts.minCount != null && !(Number.isInteger(opts.minCount) && opts.minCount > 0)) throw codedError('batching-option', 'batching.minCount must be a positive integer');
    if (opts && opts.cell != null && !(Number.isFinite(opts.cell) && opts.cell > 0)) throw codedError('batching-option', 'batching.cell must be finite and positive');
    /** @internal */ this.engine = engine;
    /** Same model at least this many times in one cell becomes a batch (default 8) @type {number} @experimental @internal */
    this.minCount = (opts && opts.minCount) || 8;
    /** @internal */ this._cell = (opts && opts.cell) || null;
    /** @internal key -> group */ this.groups = new Map();
    /** @internal root -> info */ this.roots = new Map();
    /** @internal roots with at least one batched mesh (checked every frame) */ this.live = new Set();
    /** @internal frozen static roots with batched meshes (fast visibility/thaw check; mutations swept in bounded _verify) */ this.frozenLive = new Set();
    /** @internal */ this.list = [];
    /** @internal */ this.cursor = 0;
    /** @internal roots added since the last update */ this.incoming = new Set();
    /** @internal mesh -> base material and owned tint clone */ this.local = new WeakMap();
    /** @internal mesh -> tint color */ this.tints = new WeakMap();
    /** @internal loaded scene -> how often its most repeated geometry + material pair occurs (markRepeats) */ this.repeats = new WeakMap();
    /** @internal individual meshes evicted after local edits */ this.banned = new WeakSet();
    /** @internal batch InstancedMesh -> group */ this.byMesh = new WeakMap();
    /** Geometries and materials a live batch draws (engine.remove does not dispose these) @type {Map<any, number>} @experimental */ this.held = new Map();
    /** @internal Listeners for 0->1 and 1->0 aggregate hold edges (e.g. native asset lease registry). */ this._holdListeners = new Set();
    /** Parent of every batch InstancedMesh (in the scene) @type {THREE.Group} */
    this.root = engineOwned('batching', new THREE.Group());   // the registry is up by now: unmarked, scene.add would adopt it as a game object
    this.root.name = 'batching'; this.root.matrixAutoUpdate = false; this.root.userData.batch = false;
    /** @internal dev: 'geometry.id|material.id' -> how many unbatched game meshes draw it (the opt-in hint) */ this.plain = new Map();
    /** @internal dev: game root -> the plain keys it counted (taken back when it leaves the scene) */ this.counted = new Map();
    /** @internal dev: the key the hint is about (null until some key reached minCount) */ this._hintKey = null; /** @internal the hint console line was printed */ this._hinted = false;
    /** @internal parent -> { parent, world, drawn }: parents whose batched children skip the draw walk */ this.skips = new Map();
    /** @internal parents with a join, leave or child change since skips was listed */ this.skipsStale = new Set();
    /** @internal Changes to the raster projection, independent of per-pass skip/unskip. */
    this.projectionRevision = 0;
    /** @internal the filtered draw lists are active */ this.skipping = false;
    /** @internal */ this._on = false;
    /** @internal */ this._childrenChanged = ev => this._staleSkip(ev.target);
    /** @internal */ this._add = ev => { if (ev.child !== this.root) this.incoming.add(ev.child); };
    /** @internal */ this._rem = ev => { this.incoming.delete(ev.child); this._untrack(ev.child); this._uncount(ev.child); };
    if (opts !== false) this.enabled = true;
  }

  /** Global switch: false dissolves every batch and stops watching; true starts again (scans what is already in the scene) @type {boolean} */
  get enabled() { return this._on; }
  set enabled(on) {
    if (on === this._on) return;
    const s = this.engine.scene;
    this._on = on;
    if (on) {
      s.addEventListener('childadded', this._add); s.addEventListener('childremoved', this._rem);
      for (const c of s.children) if (c !== this.root) this.incoming.add(c);
    } else {
      this.unskip();
      s.removeEventListener('childadded', this._add); s.removeEventListener('childremoved', this._rem);
      for (const r of [...this.roots.keys()]) this._untrack(r);
      for (const parent of this.skips.keys()) this._dropSkip(parent);
      this.skipsStale.clear();
      this.incoming.clear(); this.root.removeFromParent();
      this.plain.clear(); this.counted.clear(); this._hintKey = null;   // switching on again recounts every root
    }
  }
  /** Cell edge in meters (default four engine.stream cells, 256 m) @type {number} @internal */
  get cell() { return this._cell ?? (this.engine.stream?.cellSize ?? 32) * CELL_SPAN; }
  /** @internal */
  set cell(v) { this._cell = v; this._rescan(); }

  /** @internal Every batch: { mesh: InstancedMesh, cell, count, items } (items[i] is the placed object drawn by instance i); stats gives the counts, of(obj) one object's instances */
  get _batches() {
    const out = [];
    for (const g of this.groups.values()) if (g.mesh) out.push({ mesh: g.mesh, cell: g.cell, count: g.items.length, items: g.items.map(e => e.info.root) });
    return out;
  }
  /** @internal the first batch of this engine: one dev console line naming the model and the ways out (STRINGS.note) */
  _notice(g) {
    if (this._told || !DEV) return;
    this._told = true;
    note(`batching: ${g.members.size} copies of "${g.geometry.name || g.material.name || 'a mesh'}": ${STRINGS.note}`);
  }
  /**
   * batches: InstancedMesh count, instances: meshes drawn through them, saved: draw calls saved per pass (instances - batches); note while anything
   * is batched; hint (dev) while many identical game meshes are outside placement batches
   * @returns {BatchingStats}
   */
  get stats() {
    let batches = 0, instances = 0;
    for (const g of this.groups.values()) if (g.mesh) { batches++; instances += g.items.length; }
    const hint = this._hint();
    return { batches, instances, saved: instances - batches, ...(batches ? { note: STRINGS.note } : {}), ...(hint ? { hint } : {}) };
  }
  /** @internal dev: the opt-in line while the most repeated unbatched game mesh still has at least minCount copies in the scene */
  _hint() {
    const k = this._hintKey, n = k ? this.plain.get(k)?.n ?? 0 : 0;
    return n >= this.minCount ? fmt(STRINGS.hint, { n, name: this.plain.get(k).name, native: this.engine.renderer?.backend?.isNativeBackend ? STRINGS.native : '' }) : null;
  }
  /**
   * Where an object is drawn: [{ mesh, index }] for each of its meshes that is batched ([] when drawn on its own).
   * @param {THREE.Object3D} obj placed object (or one of its meshes)
   * @returns {{ mesh: THREE.InstancedMesh, index: number }[]}
   */
  of(obj) {
    const info = this._infoOf(obj), out = [];
    if (info) for (const e of info.entries) if (e.slot >= 0 && (obj === info.root || e.mesh === obj)) out.push({ mesh: e.group.mesh, index: e.slot });
    return out;
  }
  /**
   * The placed object drawn by instance `index` of a batch mesh (for a three.js Raycaster you run yourself; engine.rays.cast already returns the original).
   * @param {THREE.Object3D} mesh batch InstancedMesh
   * @param {number} index instanceId
   * @returns {THREE.Object3D | null}
   * @internal
   */
  item(mesh, index) { return this.byMesh.get(mesh)?.items[index]?.info.root ?? null; }
  /** @internal A draw hit needs the exact source part, even when the placed root is a large group. */
  sourcePart(mesh, index) { return this.byMesh.get(mesh)?.items[index]?.mesh ?? mesh; }
  /**
   * Recolor one placed object: its color is multiplied by `color` (instance color when batched, a cloned material otherwise); null restores it.
   * @param {THREE.Object3D} obj
   * @param {THREE.ColorRepresentation | null} c
   * @example engine.gfx.batching.tint(engine.world.view('crate_3'), 0xff8080)
   */
  tint(obj, c) {
    obj.traverse(m => {
      if (!m.isMesh) return;
      const e = this._entryOf(m), next = c == null ? null : new THREE.Color(c);
      const batched = e && e.slot >= 0;
      if (batched && (next ? this.tints.get(m)?.equals(next) : !this.tints.has(m))) return;
      if (next) this.tints.set(m, next); else this.tints.delete(m);
      if (batched) { color(this, e); this.projectionRevision++; }
      else localTint(this, m);
    });
  }
  /**
   * @internal For the model loaders (core assets.model, native's baked assets): a model that repeats a part inside itself, some geometry + material at least minCount
   * times (an imported room: hundreds of the same plank, tile, leaf), gets root.userData.batch = true, so those parts draw as InstancedMeshes instead of one draw each
   * (on native also far fewer ray instances to refit). The repeat belongs to the asset, not to how the game places it, which is why this is the one case a game's own
   * scene.add is batched without the game asking. `source` is the loaded scene the copy came from: counted once, the copies share its parts.
   * @param {THREE.Object3D} root @param {THREE.Object3D} [source]
   */
  markRepeats(root, source = root) {
    let most = this.repeats.get(source);
    if (most === undefined) {
      const n = new Map();
      source.traverse(o => { if (o.isMesh && !Array.isArray(o.material)) { const k = `${o.geometry.id}|${o.material.id}`; n.set(k, (n.get(k) ?? 0) + 1); } });
      most = Math.max(0, ...n.values());
      this.repeats.set(source, most);
    }
    if (most >= this.minCount && root.userData.batch === undefined) root.userData.batch = true;   // a model marked batch: false (or true) by its maker keeps that
    // The repeats of one model sit inside it, so the model's root position says nothing about where they are: they are celled by their own world place (see PART_CELL_DIV)
    if (most >= this.minCount && root.userData.batchParts === undefined) root.userData.batchParts = true;
  }
  /** Re-check one object now (after you changed its parts by hand, or set userData.batch on a root already in the scene); normally automatic @param {THREE.Object3D} obj */
  refresh(obj) { this._refresh(obj, true); }
  /** @internal Rebind only the affected placements after a temporary visibility or material edit.
   * Root edits and changes to batch eligibility need the normal tracking pass, preserving prior evictions. */
  _refreshOverride(obj) {
    if (!this._on || obj === this.engine.scene) return;
    const info = this._infoOf(obj);
    if (!info || info.root === obj) { this._refresh(obj, false); return; }
    if (away(info.root) || info.moving) return;
    for (const entry of info.entries) {
      const m = entry.mesh;
      if (!isUnder(m, obj) || (!entry.group && !info.hidden?.has(entry))) continue;
      this._detachEntry(entry);
      info.hidden?.delete(entry);
      m.updateWorldMatrix(true, false);
      if (!staticBranch(m, info.root) || !this._eligible(m)) { this._refresh(obj, false); return; }
      this._attachEntry(entry);
    }
  }
  /** @internal */
  _refresh(obj, reconsider) {
    // a part of a placed object: the object is what goes round again. Untracked (none of its meshes qualified, all hlod's, say): the scene child holding the part
    const info = this._infoOf(obj);
    let root = info?.root ?? obj;
    while (!info && root.parent && root.parent !== this.engine.scene) root = root.parent;
    if (info) this._untrack(root);
    if (reconsider) obj.traverse(o => this.banned.delete(o));
    this._uncount(root);
    if (this._on && root.parent === this.engine.scene) this.incoming.add(root);
  }

  /** @internal Called by the engine each frame after frame hooks / stream / jobs, before rendering */
  update() {
    if (!this._on) return;
    // Updating one placement's ancestors can consume a pending scene
    // transform. The next world walk must still propagate it to siblings.
    const scene = this.engine.scene, pendingScene = scene.matrixWorldNeedsUpdate;
    if (this.incoming.size) { for (const r of this.incoming) if (r.parent === this.engine.scene) this._track(r); this.incoming.clear(); }
    this._tickSeq = (this._tickSeq ?? 0) + 1;
    for (const info of this.live) this._check(info);
    // thawContent restores matrixAutoUpdate. Keep the common frozen leaf on the
    // bounded verification sweep unless an explicit update left it dirty.
    if (this.frozenLive.size) {
      for (const info of this.frozenLive) {
        const r = info.root;
        if (away(r)) { snap(r, info.snap); this._detach(info); continue; }
        if (r.matrixAutoUpdate) {
          info.frozen = false;
          this.frozenLive.delete(info);
          this.live.add(info);
          this._check(info);
        } else if (r.matrixWorldNeedsUpdate || r.children.length || !r.matrixWorldAutoUpdate) {
          // _verify checks individual parts against a stationary root. A group
          // can move as a whole even after a pick consumed its dirty flag.
          this._check(info);
        }
      }
    }
    // round robin: look for parts changed behind our back. Bounded in meshes, not roots: a streamed city block is one root with hundreds of meshes,
    // and 256 roots a frame checked every mesh of a district every frame (a quarter of the frame in the city stress run)
    const L = this.list;
    for (let seen = 0, left = VERIFY_MESHES; seen < L.length && left > 0; seen++) {
      if (this.cursor >= L.length) this.cursor = 0;
      // a slice that ran out of budget leaves the cursor on its root, so the next frame goes on from info.vcur
      const info = L[this.cursor]; left -= this._verify(info, left);
      if (!info.vcur) this.cursor++;
    }
    for (const g of this.groups.values()) if (g.dirty) {
      g.dirty = false;
      if (!g.mesh) continue;
      // A removal can already have been projected between updates.
      const s = g.mesh.boundingSphere;
      const x = s?.center.x, y = s?.center.y, z = s?.center.z, radius = s?.radius;
      bounds(g);
      if (!s || x !== s.center.x || y !== s.center.y || z !== s.center.z || radius !== s.radius) this.projectionRevision++;
    }
    if (pendingScene) scene.matrixWorldNeedsUpdate = true;
  }
  /** @internal Limit filtering to the host draw. Keep the public scene intact. */
  skip() {
    if (!this._on || this.skipping || !patchOn(PATCH)) return;
    if (this.skipsStale.size) this._listSkips();
    // A second updateMatrixWorld adapter would turn a standard hierarchy
    // into a custom one, disabling native transforms for the entire scene.
    const ownWalk = this.skips.size && this.engine.renderer?.drawingPipeline?.[ownsWorldWalk]?.(this.engine.scene);
    for (const s of this.skips.values()) useDrawRoots(s, ownWalk);
    this.skipping = true;
  }

  /** @internal Restore the project hierarchy when the draw returns, including on failure. */
  unskip() {
    if (!this.skipping) return;
    this.skipping = false;
    for (const parent of this.skips.keys()) restoreDrawRoots(parent);
  }

  _skipChanged(e) {
    // Every join and leave (including growth and dissolution) changes
    // instance membership and source masks, even outside update().
    this.projectionRevision++;
    // A mesh can be reparented before the verification lap reaches it.
    const parent = e.slot < 0 ? e.filteredParent : e.mesh.parent;
    e.filteredParent = e.slot < 0 ? null : parent;
    if (parent) this._staleSkip(parent);
  }

  /** @internal A nested draw may see the full list until filtering resumes. */
  _staleSkip(parent) {
    const active = this.skipping && drawRoots.get(parent);
    if (active) {
      active.interrupted = true;
      restoreDrawRoots(parent);
      this.projectionRevision++;
    }
    this.skipsStale.add(parent);
  }

  _dropSkip(parent) {
    if (!this.skips.delete(parent)) return;
    this.projectionRevision++;
    parent.removeEventListener('childadded', this._childrenChanged);
    parent.removeEventListener('childremoved', this._childrenChanged);
  }

  _listSkips() {
    for (const parent of this.skipsStale) {
      if (!isUnder(parent, this.engine.scene)) { this._dropSkip(parent); continue; }
      const previous = this.skips.get(parent), old = previous?.drawn;
      let changed = !old || previous.interrupted, index = 0;
      const drawn = parent.children.filter(c => {
        if (c.userData.batched && !c.children.length) return false;
        if (!changed && old[index++] !== c) changed = true;
        return true;
      });
      if (drawn.length === parent.children.length) { this._dropSkip(parent); continue; }
      if (!changed && old.length === drawn.length) continue;
      this.projectionRevision++;
      if (!old) {
        parent.addEventListener('childadded', this._childrenChanged);
        parent.addEventListener('childremoved', this._childrenChanged);
      }
      this.skips.set(parent, { parent, world: parent.matrixWorld.clone(), drawn });
    }
    this.skipsStale.clear();
  }

  /** @internal Subscribe to aggregate hold edges (0->1 held=true, 1->0 held=false) for batched geometries/materials. */
  onHoldEdge(fn) {
    this._holdListeners.add(fn);
    return { remove: () => { this._holdListeners.delete(fn); } };
  }
  /** @internal */
  _emitHoldEdge(resource, held) {
    for (const fn of [...this._holdListeners]) {
      try { fn(resource, held); } catch { /* listener failure must not break batching */ }
    }
  }
  /** @internal Unwrap any temporary per-mesh tint clone to its underlying authored material. */
  baseMaterialOf(m) { return baseMaterial(this, m); }

  /** @internal Release the draw groups when the owner shuts down. */
  dispose() { this.enabled = false; this.groups.clear(); this._holdListeners.clear(); }

  // ---------- tracking ----------
  /** @internal */
  _track(root) {
    if (this.roots.has(root)) return;
    // Engine content (CONTENT owners) or a game root that opted in; everything else stays exactly as the game made it
    const u = root.userData, owner = this.engine._things?.byObj.get(root)?.owner, mine = u.batch === true || FROZEN.has(root) || CONTENT.has(owner);
    // the opt-in hint counts only the game's own roots: an engine module's helpers ('engine:grid' tiles, 'engine:rigid' bodies) are not the game's to mark
    // a refused root is never counted either: the hint told the game to mark skinned / instanced / animated copies, which then stayed unbatched
    const refused = this._refused(root);
    if (!mine || u.batch === false || u.static === false || refused) { this._plain(root, DEV && !refused && !mine && u.batch !== false && (owner == null || owner === 'game')); return; }
    if (u.batch === true && root.isBundleGroup) warnOnce(fmt(STRINGS.bundled, { name: root.name || 'a group' }));
    const meshes = [], animated = animatedParts(root);
    root.updateMatrixWorld(true);   // _eligible reads the world matrix
    const walk = (o, top) => {
      const u = o.userData;
      if (u.batched) { if (o.layers.mask === HIDDEN) { o.layers.set(0); this.projectionRevision++; } delete u.batched; }   // a clone of a batched mesh: draw it again
      if (animated.has(o)) return;   // a part a clip moves (and everything under it) draws on its own; the model's still parts batch
      if (independentBranch(o) || (!top && !o.visible)) return;   // a hidden root is tracked anyway (it joins when shown)
      if (o.isMesh && this._eligible(o)) meshes.push(o);
      for (const c of o.children) walk(c, false);
    };
    walk(root, true);
    if (!meshes.length) return;
    const info = { root, instances: 0, entries: [], snap: [], cell: null, parts: u.batchParts === true, idx: this.list.length, moves: 0, moving: false, frozen: FROZEN.has(root) && !root.matrixAutoUpdate };
    for (const mesh of meshes) info.entries.push({ mesh, info, group: null, slot: -1 });
    this.roots.set(root, info); this.list.push(info);
    snap(root, info.snap);
    if (!away(root)) this._attach(info);
  }
  /** @internal A root batching never takes, whatever it is marked (header "Never batched"): a clip that moves the root itself or names a part it cannot find, or a skinned / instanced / batched mesh where _track walks */
  _refused(root) {
    const animated = animatedParts(root);
    const walk = (o, top) => o.isSkinnedMesh || o.isInstancedMesh || o.isBatchedMesh || o.isScene || o.isLOD
      || ((top || (o.userData.batch !== false && o.visible)) && !animated.has(o) && o.children.some(c => walk(c, false)));
    return animated === WHOLE || walk(root, true);
  }
  /** @internal Compile the draw forms of a detached static placement, before it enters the scene.
   * Decline the entire tree if an author hook, animation, pass or per-instance input could change it. */
  warmup(root) {
    if (!this._on || root.parent || !root.children.length || root.userData.batchParts || this.engine.scene.overrideMaterial) return null;
    const groups = new Map();
    let repeated = false;
    const collect = o => {
      if (!o.visible || o.animations.length || independentBranch(o) || o.layers.mask !== 1 || perObjectDraw(o)) return false;
      if (o.constructor === THREE.Group || o.constructor === THREE.Object3D) return o.children.every(collect);
      if (o.constructor !== THREE.Mesh || !this._eligible(o) || this.local.has(o) || this.tints.has(o) || o.material.lightMap ||
          o.material.customProgramCacheKey !== THREE.Material.prototype.customProgramCacheKey) return false;
      const key = drawKey(o, o.material);
      let g = groups.get(key);
      if (!g) groups.set(key, g = { mesh: o, count: 0 });
      if (++g.count >= this.minCount) repeated = true;
      return true;
    };
    if (!collect(root) || !repeated) return null;
    const shapes = new THREE.Group();
    for (const { mesh: m, count } of groups.values()) {
      const add = shape => {
        shape.castShadow = m.castShadow;
        shape.receiveShadow = m.receiveShadow;
        shapes.add(shape);
      };
      // Keep the ordinary variant ready too. The source can leave its batch on the next edit.
      add(new THREE.Mesh(m.geometry, m.material));
      if (count >= this.minCount) add(new THREE.InstancedMesh(m.geometry, m.material, 1));
    }
    return shapes;
  }

  /** @internal */
  _eligible(m) {
    const mat = baseMaterial(this, m);
    return !m.children.length && !Array.isArray(mat) && sharedDraw(mat) && m.geometry?.attributes.position   // active per-material clipping planes must stay unbatched
      && !m.morphTargetInfluences && !Object.keys(m.geometry.morphAttributes).length && !m.userData.hlod && !this.banned.has(m)
      && m.layers.mask === 1 && !individualDraw(this.engine, m) && !hasInstanceInputs(m.geometry) && !inBundle(m)
      && m.matrixWorldAutoUpdate && instancePose(m).determinant() >= 0;   // mirrored: three picks the winding from the object's matrix, and a batch's is identity, so it would draw inside out
  }
  /** @internal */
  _untrack(root) {
    const info = this.roots.get(root); if (!info) return;
    this._detach(info);
    this.roots.delete(root);
    const last = this.list.pop(); if (last !== info) { this.list[info.idx] = last; last.idx = info.idx; }
  }
  /**
   * @internal A root batching leaves alone. A clone of a batched mesh still carries layer 31 (clone copies layers): draw it again. count (dev):
   * sample eligible meshes for the opt-in hint. Only clone repair needs to reach every descendant.
   */
  _plain(root, count) {
    const keys = count ? [] : null;
    let remaining = VERIFY_MESHES;
    root.traverse(o => {
      const u = o.userData;
      if (u.batched) { if (o.layers.mask === HIDDEN) { o.layers.set(0); this.projectionRevision++; } delete u.batched; }
      if (!keys || !remaining || !o.isMesh) return;
      remaining--;
      // A diagnostic must not poll a game's shadow predicates or count a dynamic flag as a static promise.
      if (typeof Object.getOwnPropertyDescriptor(o, 'castShadow')?.value !== 'boolean' ||
          typeof Object.getOwnPropertyDescriptor(o, 'receiveShadow')?.value !== 'boolean') return;
      if (staticBranch(o, root) && this._eligible(o)) keys.push([drawKey(o, o.material), o.geometry.name || o.name || root.name || 'a mesh']);
    });
    if (!keys?.length || this.counted.has(root)) return;
    this.counted.set(root, keys.map(k => k[0]));
    for (const [k, name] of keys) {
      let c = this.plain.get(k);
      if (!c) this.plain.set(k, c = { n: 0, name });
      // the hint names the most repeated one
      if (++c.n >= this.minCount && c.n > (this.plain.get(this._hintKey)?.n ?? 0)) this._hintKey = k;
    }
    if (this._hintKey && !this._hinted) { this._hinted = true; note(`batching: ${this._hint()}`); }   // the console line once per engine
  }
  /** @internal a game root left the scene: its meshes no longer count toward the hint */
  _uncount(root) {
    const keys = this.counted.get(root); if (!keys) return;
    this.counted.delete(root);
    for (const k of keys) { const c = this.plain.get(k); if (c && --c.n <= 0) this.plain.delete(k); }
    // the named key dropped: name the most repeated one still at minCount (so the hint does not vanish while another key still qualifies)
    if (this._hintKey && keys.includes(this._hintKey)) {
      let best = null, n = this.minCount - 1;
      for (const [k, c] of this.plain) if (c.n > n) { best = k; n = c.n; }
      this._hintKey = best;
    }
  }
  /** @internal A baked mesh's placement changed (its page arrived, or it was taken back): copy it into the batch it is drawn through */
  refreshLightmap(mesh) {
    const e = this._entryOf(mesh);
    if (!(e?.slot >= 0)) return;
    // a batch made before the pool was mounted has no placement attribute: silently the probes would light it, so say so once
    if (DEV && isPlaced(mesh) && !e.group.mesh[ST_ATTRIBUTE]) warnOnce(coded('lightmap-check', fmt(STRINGS.noST, { name: mesh.name || 'a mesh' })));
    const attr = e.group.mesh[ST_ATTRIBUTE];
    if (!attr) return;
    const a = attr.array, st = placeOf(mesh), k = e.slot * 4;
    if (a[k] === st[0] && a[k+1] === st[1] && a[k+2] === st[2] && a[k+3] === st[3]) return;
    writeST(e.group.mesh, e);
    this.projectionRevision++;
  }
  /** @internal */
  _infoOf(obj) { for (let o = obj; o; o = o.parent) { const i = this.roots.get(o); if (i) return i; } return null; }
  /** @internal */
  _entryOf(m) { return this._infoOf(m)?.entries.find(e => e.mesh === m) ?? null; }
  /** @internal */
  _rescan() { if (!this._on) return; this.enabled = false; this.enabled = true; }

  /** @internal put a root's meshes into the groups of its cell */
  _attach(info) {
    info.root.updateMatrixWorld(true);
    info.cell = this._cellOf(info);
    for (const e of info.entries) this._attachEntry(e);
  }
  /** @internal A hidden branch keeps its place in the verification lap, outside the live groups. */
  _attachEntry(e) {
    const info = e.info;
    if (!isShown(e.mesh)) { (info.hidden ??= new Set()).add(e); return; }
    const m = e.mesh, mat = baseMaterial(this, m), cell = info.parts ? e.cell : info.cell;
    const key = `${cell}|${drawKey(m, mat)}`;
    let g = this.groups.get(key);
    if (!g) this.groups.set(key, g = { key, cell, geometry: m.geometry, material: mat, cast: m.castShadow, receive: m.receiveShadow, members: new Set(), items: [], mesh: null, dirty: false, colored: false });
    e.group = g; g.members.add(e);
    if (g.mesh) join(this, e);
    else if (g.members.size >= this.minCount) {
      // Pending originals are freely editable. Revalidate once at promotion, before writing any layers.
      for (const part of g.members) {
        const o = part.mesh, owner = part.info;
        if (!isShown(o) && staticBranch(o, owner.root)) {
          this._detachEntry(part);
          (owner.hidden ??= new Set()).add(part);
          continue;
        }
        o.updateWorldMatrix(true, false);
        if (!staticBranch(o, owner.root) || !this._eligible(o) ||
            o.geometry !== g.geometry || baseMaterial(this, o) !== g.material ||
            o.castShadow !== g.cast || o.receiveShadow !== g.receive) {
          this._evict(owner, 'changed before batching', owner.entries.indexOf(part));
        }
      }
      if (g.members.size >= this.minCount) { build(this, g); this._notice(g); }
    }
  }
  /**
   * @internal The cell key of a root: its position's cell, or (info.parts, a model's own repeats) every part's world cell, stored on the entry (e.cell); the returned key then
   * lists them all so _check sees any part crossing a cell. Needs fresh world matrices.
   */
  _cellOf(info) {
    if (!info.parts) { const p = info.root.position, cs = this.cell; return Math.floor(p.x / cs) + ',' + Math.floor(p.z / cs); }
    const cs = this.cell / PART_CELL_DIV;
    return info.entries.map(e => {
      const g = e.mesh.geometry; if (!g.boundingSphere) g.computeBoundingSphere();
      const c = PART_AT.copy(g.boundingSphere.center).applyMatrix4(e.mesh.matrixWorld);   // the geometry's centre: a baked part may have its origin at the model's
      return e.cell = Math.floor(c.x / cs) + ',' + Math.floor(c.y / cs) + ',' + Math.floor(c.z / cs);
    }).join(';');
  }
  /** @internal take a root's meshes out of their groups (they draw on their own again) */
  _detach(info) {
    for (const e of info.entries) this._detachEntry(e);
    info.hidden?.clear();
    this.live.delete(info);
    this.frozenLive.delete(info);
  }
  /** @internal Retire exactly this placement. Swap removal also repairs the replacement's draw ID. */
  _detachEntry(e) {
    const g = e.group;
    if (!g) return;
    e.group = null; g.members.delete(e);
    if (e.slot >= 0) leave(this, g, e);
    if (g.mesh && g.members.size < Math.ceil(this.minCount / 2)) dissolve(this, g);
    if (!g.members.size) this.groups.delete(g.key);
  }

  // ---------- per-frame checks ----------
  /** @internal the object's own transform / visibility changed: move its instances (or regroup when it changed cell) */
  _check(info) {
    const r = info.root;
    if (!r.matrixWorldAutoUpdate) { this._release(info, 'manual world matrix'); return; }
    if (info.entries.length === 1 && info.entries[0].mesh === r && !away(r)) {
      const why = entryChange(this, r, info.entries[0].group);
      if (why) { this._evict(info, why); return; }
    }
    if (same(r, info.snap)) return;
    snap(r, info.snap);
    if (away(r)) { this._detach(info); return; }
    r.updateMatrixWorld(true);
    if (this._cellOf(info) !== info.cell) { this._detach(info); this._rejoin(info); return; }   // the same judgment as any rejoin: a root that is mirrored as it crosses a cell must not upload
    // mirrored now (a scale went negative): _eligible refuses that at tracking, so a live root that turns that way leaves its batch (only itself), not uploaded
    if (info.entries.some(e => e.slot >= 0 && instancePose(e.mesh).determinant() < 0)) { this._release(info, 'mirrored'); return; }
    for (const e of info.entries) if (e.slot >= 0) {
      const im = e.group.mesh, pose = instancePose(e.mesh);
      if (stored(im.instanceMatrix.array, e.slot, pose)) continue;
      im.setMatrixAt(e.slot, pose);
      im.instanceMatrix.needsUpdate = true;
      e.group.dirty = true;
      this.projectionRevision++;
    }
  }
  /**
   * @internal slow round robin: hidden roots coming back, pending roots that moved cell, batched parts changed behind our back.
   * Looks at no more than `budget` entries of a batched root and resumes at info.vcur next time (0 = a lap finished); returns the entries it charged.
   */
  _verify(info, budget = Infinity) {
    const r = info.root;
    const cost = info.entries.length;
    const isLive = this.live.has(info) || this.frozenLive.has(info);
    if (!isLive && (!info.hidden?.size || !same(r, info.snap))) {
      info.vcur = 0;
      // A root that moves on every visit (a floating pickup, a patrolling prop) is not static: regrouping it each visit cost a detach / attach
      // (and a batch build / dissolve at the minCount edge) forever. After MOVING visits in a row it leaves its group; it rejoins once a visit finds it still
      if (same(r, info.snap)) { info.moves = 0; if (info.moving) { info.moving = false; if (!away(r)) this._rejoin(info); } return cost; }
      snap(r, info.snap);
      if (info.moving) return cost;
      this._detach(info);
      if (++info.moves >= MOVING) { info.moving = true; return cost; }
      if (!away(r)) this._rejoin(info);
      return cost;
    }
    // The skipped originals are not walked by three, so their matrixWorld is stale: rebuild it from the parent's. Entries of one model mostly share a parent, so
    // the chain above it is brought up to date once per run of equal parents, not once per entry (that walk was most of this function's cost).
    let i = info.vcur ?? 0, checked = 0, up = null;
    while (i < info.entries.length && checked < budget) {
      const e = info.entries[i++], m = e.mesh, g = e.group;
      checked++;
      if (!g && info.hidden?.has(e)) {
        if (!staticBranch(m, r)) { this._evict(info, 'changed while hidden', --i); continue; }
        if (!isShown(m)) continue;
        info.hidden.delete(e);
        m.updateWorldMatrix(true, false);
        if (this._eligible(m)) this._attachEntry(e);
        else this._evict(info, 'changed while hidden', --i);
        continue;
      }
      if (e.slot < 0) continue;
      if (m.layers.mask === HIDDEN && !isShown(m) && staticBranch(m, r)) {
        this._detachEntry(e);
        (info.hidden ??= new Set()).add(e);
        continue;
      }
      if (m === r) {
        // Non-frozen direct roots were checked in _check(); frozen direct roots verify here in bounded slices.
        if (!info.frozen) continue;
        if (!FROZEN.has(r)) {
          info.frozen = false;
          this.frozenLive.delete(info);
          this.live.add(info);
        }
        const why = entryChange(this, m, g);
        if (why) { this._evict(info, why, --i); continue; }
        if (!same(r, info.snap)) { this._check(info); break; }
        continue;
      }
      let why = entryChange(this, m, g) || (!staticBranch(m, r) ? 're-parented or opted out' : '');
      if (!why) {
        // The root's transform was checked above. Only child-local edits need a second look.
        const p = m.parent;
        if (p !== up) { p.updateWorldMatrix(true, false); up = p; }
        if (m.matrixAutoUpdate) m.updateMatrix();
        m.matrixWorld.multiplyMatrices(p.matrixWorld, m.matrix);
        if (!stored(g.mesh.instanceMatrix.array, e.slot, instancePose(m)) && same(r, info.snap)) why = 'a part moved';
      }
      if (why) this._evict(info, why, --i);
    }
    info.vcur = i >= info.entries.length ? 0 : i;
    return checked;
  }
  /** @internal a root coming back to a batch (shown again, stopped moving, back in a cell) is judged as at first tracking: _eligible, else the usual eviction */
  _rejoin(info) {
    info.root.updateMatrixWorld(true);
    for (let i = info.entries.length - 1; i >= 0; i--) {
      const m = info.entries[i].mesh;
      if (!staticBranch(m, info.root) || !this._eligible(m)) this._evict(info, 'changed while out of its batch', i);
    }
    if (info.entries.length) this._attach(info);
  }
  /** @internal An ineligible root draws on its own. Other copies keep batching. */
  _release(info, why) {
    warnOnce(fmt(STRINGS.evicted, { name: info.root.name || info.entries[0].mesh.name || 'model', why }));
    this._untrack(info.root);
  }
  /** @internal An edited object is now independent. Its shared geometry remains eligible elsewhere. */
  _evict(info, why, i = 0) {
    const entries = info.entries, e = entries[i];
    info.hidden?.delete(e);
    this.banned.add(e.mesh);
    if (entries.length === 1) {
      this._release(info, why);
      entries.pop();
      return;
    }
    this._detachEntry(e);
    entries[i] = entries[entries.length - 1];
    entries.pop();
    warnOnce(fmt(STRINGS.evicted, { name: e.mesh.name || info.root.name || 'part', why }));
  }
}
