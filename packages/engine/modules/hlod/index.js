// HLOD: far buildings as a few proxy meshes.
// Merges far-away buildings into proxy meshes and shows the originals when near: fewer draw calls.
//   engine.use(level({ url }), hlod());              // default: handles the level automatically (on level:loaded)
//   engine.gfx.hlod.add(group, { cell: 64, near: 160 }); // or register manually (near: default engine.stream.standIns.near, the one switch distance of every far version)
// Two jobs. (1) Level geometry a game loaded (add(), below). (2) The far versions the engine itself placed: hlod claims the member table engine.stream.standIns
// at install and draws it, one merged proxy per table cell (cells.js: world props and stream entries written with a standIn); no module is needed for the
// table to exist, but without this one nothing draws the entries' far versions (world records of a model form are then drawn one by one by the world layer).
// Which geometry a far version is made of, first that applies: (1) a hand-made xxx_LOD1 node of the level; (2) the level the one level table
// (core/assets/assetLod.js) picks at `near` for the model the mesh is a copy of (assets.lod's default distances, `assets optimize --lod` / bake wrote the files);
// (3) the mesh's own geometry (a model with no levels: under MIN_TRIANGLES, or never optimized; a level the game built itself).
// How, for (1): split into cells of `cell` meters (default = engine.stream cell size); per cell, meshes sharing a material are baked to world space and merged into one proxy mesh;
// a node named xxx_LOD1 is a simplified xxx and is preferred when merging (it stays hidden itself). Merging runs in engine.jobs, spread over frames, so startup does not hitch.
// Every SWITCH_PERIOD, switch by how far the cell looks from the render camera (viewDistance of core/assets/assetLod.js, the measure every LOD shares: meters on the
// default 50° lens, scaled by the camera's lens): a cell center beyond `near` shows the proxy and hides the originals, and comes back under near minus NEAR_HYSTERESIS (so a camera
// resting on the line does not flip it every check). The camera, not the player or a stream source: what decides is how big the cell is on screen,
// so a camera high above, or zoomed in, gets what its picture needs.
// Merges, never simplifies: engine.assets.lod is the one that lowers one model's triangles (core/assets/assetLod.js says how the neighbours split the work).
// Owns far: batching (engine.gfx.batching) owns repeated near props; a mesh hlod registers is marked userData.hlod and batching skips it, and a mesh already
// batched (userData.batched) is skipped here, so the two never fight. Skips vegetation (it has its own instancing and LOD); no mesh simplification; proxies are not raycast (rays only hit originals): originals hidden when far sit on the batch layer, which rays see,
// so engine.rays.cast still hits far buildings (see core/scene/Rays.js).
// The game's visible stays the game's: a far original moves to the batch layer (RESERVED_LAYERS.batched: not drawn, no shadows, rays hit it), the same way engine.gfx.batching
// hides what it draws, so nothing here sits between the game and three.js. A building the game hides (near or far) stays hidden after the switch and is not hit by rays.
// Skips meshes whose material moves vertices (wind and other shadow: true patches): that code reads object space (height above the
// model origin, phase from the origin), so a world-space proxy would sway far more on high ground and every merged object in lockstep.
// Those meshes stay as they are (always drawn) and keep their own sway. Mirrored meshes (negative scale) stay out of the proxies the same way.
// After install, engine.gfx.hlod: add() returns a handle { cells, ready (boolean: all proxies merged), whenReady (Promise), remove() }; each cell is { key, proxy, originals, center, far }.
import * as THREE from 'three/webgpu';
import { mergeCommon, cloneTransformedGeometry } from '../../render/mergeCommon.js';

import { readParams, keysSchema } from '../../core/base/params.js';
import { warnOnce } from '../../core/base/validate.js';
import { authoredLayerMask, holdFar, releaseFar, noRaycast } from '../../render/occlusion.js';
import { individualDraw, hasInstanceInputs } from '../../render/staticGeometry.js';
import { viewDistance, lensScale, farGeometry, levelAttributes, sameLevelAttributes } from '../../core/assets/assetLod.js';
import { NEAR_HYSTERESIS } from '../../core/stream/standInTable.js';
import { StandInCells, bakeableMaterial } from './cells.js';
/** @import { ModuleDef } from '../../types/core' */
/** @import { Hlod, HlodOptions } from '../../types/world' */

const ADD_KEYS = ['cell', 'near', 'castShadow', 'include'];
const LOD_RE = /_LOD1$/;
// Names in a placed model are local to that copy. Prefer unique siblings.
// Preserve the older cross-branch pairing only for globally unique names.
function namedLevels(roots) {
  const names = new Map(), levels = [], byRoot = new Map();
  function find(o) {
    if (o.isLOD || o.isBundleGroup) return;
    if (LOD_RE.test(o.name)) {
      const name = o.name.replace(LOD_RE, '');
      let entry = names.get(name);
      if (!entry) names.set(name, entry = { far: [], near: [] });
      const level = { node: o, used: false };
      levels.push(level);
      entry.far.push(level);
      return;
    }
    for (const child of o.children) find(child);
  }
  roots.forEach(find);
  if (levels.length) {
    function collect(o) {
      if (o.isLOD || o.isBundleGroup || LOD_RE.test(o.name)) return;
      names.get(o.name)?.near.push(o);
      for (const child of o.children) collect(child);
    }
    roots.forEach(collect);
    for (const { near, far } of names.values()) {
      if (near.length === 1 && far.length === 1) { byRoot.set(near[0], far[0]); continue; }
      const siblings = new Map();
      for (const l of far) {
        const parent = l.node.parent;
        siblings.set(parent, siblings.has(parent) ? null : l);
      }
      for (const n of near) {
        const l = siblings.get(n.parent);
        if (!l) continue;
        if (l.match) { byRoot.delete(l.match); siblings.delete(n.parent); }
        else { l.match = n; byRoot.set(n, l); }
      }
    }
  }
  return { levels, byRoot };
}

// A proxy bakes world-space geometry and retains a material reference.
// A different input cannot reuse it, even if the new mesh is also eligible.
function snapshot(streams, m, level = null) {
  const g = m.geometry;
  if (!streams.has(g)) streams.set(g, levelAttributes(g));
  return { m, level, parent: m.parent, material: m.material, g, streams: streams.get(g), world: m.matrixWorld.clone() };
}
function sameInput(s) {
  const { m, g } = s;
  return (m.parent === s.parent || (!s.parent && m.parent?.isScene)) &&
    m.material === s.material && m.geometry === g && sameLevelAttributes(g, s.streams) &&
    s.world.equals(m.matrixWorld);
}
function validSource(e, s, substituted) {
  const { m, level } = s;
  if (!sameInput(s) || !canMerge(e, m, !level, substituted || !!level)) return false;
  if (!level) return true;
  if (level.visible) return false;
  for (let p = m; p; p = p.parent) {
    if (p === e.scene) return true;
    if (p !== level && !p.visible) return false;
  }
  return false;
}
// A merged proxy draws one complete geometry on the default layer. Recheck
// mutable settings at the same cadence as the existing visibility check.
function canMerge(e, m, inScene = false, substitute = false) {
  const g = m.geometry, mat = m.material;
  if (!g?.attributes.position || m.isInstancedMesh || m.isSkinnedMesh || m.isBatchedMesh ||
      m.morphTargetInfluences || !bakeableMaterial(mat) || authoredLayerMask(m) !== 1 ||
      (substitute && (!mat.visible || (e.renderer?.backend?.isNativeBackend && mat.userData.raytrace != null))) ||
      individualDraw(e, m) || hasInstanceInputs(g) || g.drawRange.start !== 0 ||
      g.drawRange.count < (g.index ?? g.attributes.position).count) return false;
  for (let p = m; p; p = p.parent) {
    if (inScene && !p.visible) return false;
    if (p.isLOD || p.isClippingGroup || p.isBundleGroup || p.userData.static === false || (p.isGroup && p.renderOrder !== 0)) return false;
    if (p === e.scene) return true;
  }
  return !inScene;
}
/**
 * Seconds between two near / far decisions. A cell flips when the camera's look-distance crosses `near`; a camera walking or running (10 m/s) covers 2.5 m in a
 * period, far inside the NEAR_HYSTERESIS band (16 m at the default near), so it never lands in a visibly wrong state; a camera flying faster may be a pass late
 * (a cell shows its stand-in or its originals one period past the line), which costs a frame of the other level, never a hole (both stay valid until swapped).
 */
const SWITCH_PERIOD = 0.25;
const HLOD_PARAMS = keysSchema(['level', ...ADD_KEYS]);

/**
 * HLOD (merge far buildings into a few meshes) -> engine.gfx.hlod
 * @param {HlodOptions} [opts]
 * @returns {ModuleDef<Hlod>}
 * @experimental
 */
export function hlod(opts = {}) {
  readParams('hlod', HLOD_PARAMS, opts);
  const { level: autoLevel = true, ...defaults } = opts;
  let e = null, timer = 0, levelHandle = null, stand = null;
  const handles = new Set();
  const hiddenLevels = new WeakMap();
  const away = new Set();   // far originals this module holds on the batch layer (holdFar counts holders: a world stand-in may hold one too)

  /** Far: the cell center looks farther than near from the render camera; a far cell stays far until it looks nearer than near minus the hysteresis */
  const isFar = (c, near, scale) => viewDistance(e.camera, c.center, scale) >= (c.far ? near * (1 - NEAR_HYSTERESIS) : near);
  function setFar(c, far) {
    if (c.far === far) return;
    c.far = far;
    // occlusion watches what is on screen. Taking the old watch away first shows anything it hid
    c.watch?.remove();
    for (const p of c.proxy) p.visible = far;
    for (const m of c.originals) {
      if (far && !away.has(m)) { away.add(m); holdFar(m, away); }
      else if (!far && away.has(m)) { away.delete(m); releaseFar(m, away); }
    }
    if (c.watch) c.watch = watch(c);
  }
  const watch = c => e.gfx.occlusion.watch(c.far ? c.proxy : c.originals);

  const api = {
    cells: [],
    /** @internal The far versions of the member table (cells.js): `stand.cells` by table cell key, `stand.stats()` */
    get stand() { return stand; },
    /** Register objects (root or array) and merge them per cell into proxies; returns handle { cells, ready, whenReady, remove() } */
    add(target, o = {}) {
      readParams('hlod.add()', keysSchema(ADD_KEYS), o);
      const { cell = e.stream.cellSize, near = e.stream.standIns.near, castShadow = false, include = null } = { ...defaults, ...o };
      const requested = new Set([].concat(target));
      const roots = [...requested].filter(r => {
        for (let p = r.parent; p; p = p.parent) if (p.isLOD || p.isBundleGroup || requested.has(p)) return false;
        return true;
      });
      for (const r of roots) r.updateWorldMatrix(true, true);
      // simplified node xxx_LOD1: record it, hide it
      const { levels, byRoot } = namedLevels(roots);
      // originals: visible plain meshes (skip LOD1 subtrees, skinned, instanced, multi-material)
      const originals = [];
      const walk = n => {
        if (!n.visible || LOD_RE.test(n.name)) return;
        if (n.isLOD) return;   // already swaps its own levels: a proxy of it would fight lod.update over what is shown
        // a bundle replays as recorded, so hlod could never hide its meshes: near and far would both draw
        if (n.isBundleGroup) { warnOnce(`hlod.add(): "${n.name || 'a BundleGroup'}" is left out: a BundleGroup draws its own meshes, hlod cannot swap them. Use a plain Group for what hlod should take`); return; }
        if (n.isMesh && !n.isInstancedMesh && !n.isSkinnedMesh && !n.userData.batched && !n.userData.hlod && !Array.isArray(n.material) && n.geometry && (!include || include(n))) originals.push(n);
        for (const c of n.children) walk(c);
      };
      roots.forEach(walk);
      // swaying meshes keep their own transform (see header); so do mirrored ones (negative scale): baked into a proxy their faces turn inside out, and only a mesh's own matrix flips the winding back
      for (let i = originals.length; i--;) if (!canMerge(e, originals[i]) || originals[i].matrixWorld.determinant() < 0) originals.splice(i, 1);
      for (const m of originals) m.userData.hlod = true;   // engine.gfx.batching leaves hlod's meshes alone (marked after the filter: swaying meshes stay batchable)
      // batching may already track one of them, waiting for copies to reach minCount: re-check it now, or the copies that arrive later
      // would batch it anyway and a far cell would draw both the proxy and the batch instance
      if (e.gfx.batching) for (const m of originals) e.gfx.batching.refresh(m);   // a mesh batching does not track: nothing to re-check
      // the LOD1 copy is only merge material: never drawn, never hit by rays; remove() gives it its visible back
      for (const { node } of levels) {
        const hold = hiddenLevels.get(node);
        if (hold) hold.count++;
        else {
          hiddenLevels.set(node, { count: 1, visible: node.visible });
          node.visible = false;
        }
      }
      // split into cells by bounding-box center; where a LOD1 exists, its meshes join the merge instead (each LOD1 used once)
      const cells = new Map(), streams = new WeakMap(), box = new THREE.Box3(), v = new THREE.Vector3();
      const lodOf = m => { for (let p = m; p; p = p.parent) { const l = byRoot.get(p); if (l) return l; if (requested.has(p)) break; } return null; };
      // A named substitute covers the whole branch. If some parts must stay
      // independent, merge just the selected originals instead.
      if (byRoot.size) {
        const selected = new Set(originals);
        for (const r of roots) r.traverse(m => {
          if (!m.isMesh || selected.has(m)) return;
          const l = lodOf(m);
          if (l) l.partial = true;
        });
        for (const l of byRoot.values()) {
          l.parts = [];
          l.node.traverse(m => {
            if (!m.isMesh) return;
            // Only the LOD root itself was hidden by this registration.
            for (let p = m; p && p !== l.node; p = p.parent) if (!p.visible) return;
            if (canMerge(e, m, false, true) && m.matrixWorld.determinant() >= 0) l.parts.push(m);
            else l.partial = true;
          });
        }
      }
      for (const m of originals) {
        box.setFromObject(m).getCenter(v);
        const key = Math.floor(v.x / cell) + ',' + Math.floor(v.z / cell);
        const c = cells.get(key) || cells.set(key, { key, proxy: [], originals: [], sources: [], center: new THREE.Vector3(), far: false }).get(key);
        c.originals.push(m); c.center.add(v);
        if (byRoot.size) {
          const l = lodOf(m);
          if (l && ((l.cell ??= c) !== c || !canMerge(e, m, false, true))) l.partial = true;
        } else c.sources.push(m);
      }
      // Independent cells cannot switch an entire building atomically.
      if (byRoot.size) for (const c of cells.values()) for (const m of c.originals) {
        const l = lodOf(m);
        if (!l || l.partial || !l.parts.length) c.sources.push(m);
        else {
          (c.substituted ??= new Set()).add(m);
          if (!l.used) {
            l.used = true;
            c.sources.push(...l.parts);
            for (const part of l.parts) (c.replacements ??= []).push(snapshot(streams, part, l.node));
          }
        }
      }
      const group = new THREE.Group();
      group.name = 'hlod'; group.userData.budgetTag = 'hlod'; group.matrixAutoUpdate = false;
      e.add(group, { owner: 'engine:hlod' });
      const list = [...cells.values()];
      for (const c of list) {
        c.center.divideScalar(c.originals.length);
        c.inputs = c.originals.map(m => snapshot(streams, m));
      }
      // the level the table picks for each source mesh that is a copy of a named model (assetLod.farGeometry): asked first, since a level may still have to be fetched
      const held = new Map(), farOf = new Map();   // held: model name → its farParts (given back by remove()); farOf: source mesh → the level geometry to merge instead of its own
      const named = m => { for (let o = m; o; o = o.parent) if (o.userData.modelName) return true; return false; };
      const asking = list.flatMap(c => c.sources).filter(named);   // a mesh of no named model has no level to ask: its job is queued at once, as it always was
      const prep = asking.length ? Promise.all(asking.map(m => farGeometry(e.assets, m, near, held).then(g => { if (g) farOf.set(m, g); }, () => {}))) : Promise.resolve();
      const h = {
        cells: list, near, ready: false, held,
        // one step per cell: merge by material into a proxy (spread over frames, at most engine.jobs.budgetShare of the frame interval per frame)
        whenReady: (go => (asking.length ? prep.then(go) : go()))(() => e.jobs.add(function* () {
          for (const c of list) {
            if (h.removed) return;
            // The job may run many frames after registration. Never publish
            // a different source under the saved identity.
            if (!c.inputs.every(sameInput) || (c.replacements && !c.replacements.every(sameInput))) continue;
            const byMat = new Map();
            for (const m of c.sources) (byMat.get(m.material) || byMat.set(m.material, []).get(m.material)).push(m);
            for (const [mat, ms] of byMat) {
              const p = new THREE.Mesh(mergeCommon(ms.map(m => cloneTransformedGeometry(farOf.get(m) ?? m.geometry, m.matrixWorld))), mat);
              p.name = 'hlod_' + c.key; p.castShadow = castShadow; p.receiveShadow = true;
              p.matrixAutoUpdate = false; p.visible = false; p.raycast = noRaycast;
              group.add(p); c.proxy.push(p);
            }
            delete c.sources;
            c.watch = watch(c);
            api.cells.push(c);
            yield;
          }
          h.ready = true;
          return h;
        })),
        /** Unregister: restore originals, release proxies */
        remove() {
          if (h.removed) return;
          h.removed = true; handles.delete(h);
          prep.then(() => { for (const f of held.values()) f.then(r => r?.release()); held.clear(); });   // the levels it merged from
          for (const c of list) {
            setFar(c, false); c.watch?.remove();
            for (const p of c.proxy) p.geometry.dispose();
            for (const m of c.originals) { delete m.userData.hlod; e.gfx.batching?.refresh(m); }
            delete c.inputs; delete c.replacements; delete c.sources;
          }
          api.cells = api.cells.filter(c => !list.includes(c));
          for (const { node } of levels) {
            const hold = hiddenLevels.get(node);
            if (--hold.count === 0) {
              hiddenLevels.delete(node);
              node.visible = hold.visible;
            }
          }
          group.removeFromParent();   // proxies share the originals' materials and are never ray-registered: geometries were disposed above
        },
      };
      handles.add(h);
      timer = Infinity;   // switch by distance on the next frame
      return h;
    },
    /** @internal Switch by the render camera right now (normally runs automatically every 0.25 s) */
    update() {
      // a cell holding a building the game hid (the mesh or a parent group) stays near: its proxy was merged with that building in it and
      // would draw it far away ("the burnt-down house is back on the horizon"); its other originals draw one by one meanwhile
      e.camera.updateMatrixWorld();
      const scale = lensScale(e.camera);   // once per pass for every cell
      for (const h of handles) for (const c of h.cells) if (c.proxy.length)
        setFar(c, isFar(c, h.near, scale) && c.inputs.every(s => validSource(e, s, c.substituted?.has(s.m))) &&
          (!c.replacements || c.replacements.every(s => validSource(e, s, true))));
      stand.pass(scale);   // the far versions of the member table
    },
  };

  const addLevel = root => { levelHandle?.remove(); levelHandle = root ? api.add(root) : null; };
  return {
    name: 'hlod', requires: ['@streaming'], skipKind: 'none', type: 'picture', mount: 'gfx.hlod', params: HLOD_PARAMS, options: opts, label: 'HLOD', optional: ['level'],
    install(engine, ctx) {
      e = engine;
      stand = new StandInCells(e);
      e.i18n.set({ 'zh-CN': { 'module.hlod': '远景合并' }, en: { 'module.hlod': 'distant merge' } });
      ctx.track(e.events.on('ground:change', box => e.stream.standIns.groundChanged(box)));   // dug or raised ground: the cells whose members stand on it merge again
      if (autoLevel) {
        ctx.track(e.events.on('level:loaded', ({ root }) => addLevel(root)));
        ctx.track(e.events.on('level:unloaded', () => addLevel(null)));
        if (e.level?.ready && e.level.root) addLevel(e.level.root);   // install hlod only after the level is ready
      }
      return api;
    },
    frame(dt) { if ((timer += dt) >= SWITCH_PERIOD) { timer = 0; api.update(); } },
    // unloaded or rolled back: proxies go, far originals come back off the batch layer, the member table is let go
    dispose() { for (const h of [...handles]) h.remove(); stand.dispose(); stand = null; },
    describe() { return { cells: api.cells.length, far: api.cells.filter(c => c.far).length, standIns: stand.stats() }; },
  };
}

export const handRolled = 'none: merging far meshes is plain three.js, used on purpose';
