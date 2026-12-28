// Emitter table: which meshes count as lights because they glow, and the two-level table the rays will draw a point on one of them from.
// Level 1, one record per registered mesh (a second LightStore, so the record upload and the alias table over the meshes' power are the lights' own code): the mesh's
// instance index, its run of triangles, its transform slot. Level 2, static: for every mesh one alias table over its triangles' object-space areas, laid end to end in one
// buffer (a mesh's run starts at its record's triBase; entries hold global cells, as _rtPickAlias wants). A third buffer holds each mesh's world matrix (3x4, one slot per
// record), rewritten only for a mesh that moved. The triangles themselves are not copied: a shader reads them through the instance's index and position buffers.
// Owner: raytracing.js syncScene calls begin (choose the set), flagOf (per instance), end (upload) once per frame. Built only while per-pixel GI is compiled in.
import { Triangle } from 'three/src/math/Triangle.js';
import { LightStore, buildAliasTable, packEmitterMesh, ALIAS_STRIDE } from './lightStore.js';
import { raySource, geometryStart, geometryTriCount, isRayMesh, rayMaterialOf as materialOf, emissiveOf, XF_FROM } from './raySceneRules.js';
import { isGlowMaterial } from '../../engine/modules/lights/sources.js';
import { luminance } from '../../engine/render/fxNumbers.js';

export const EMIT_MAX_TRIS = 65536;   // the same on every quality tier: a tier-dependent set would jump in brightness when the tier changes
export const EMIT_FLAG = 32;          // _RTInstance bufs.w bit: this instance's mesh is in the table
const XF_STRIDE = 48;                 // bytes per transform slot: 12 floats
const MAX_LISTED = 32;                // describe() names at most this many skipped meshes
const _tri = new Triangle();
const _em = new Float32Array(3);

// Candidate membership ignores intensity so switching a light off does not rebuild the table.
function emitterLuminance(mat) {
  const e = mat?.userData?.rayEmissive ?? mat?.emissive;
  if (!e) return 0;
  return Array.isArray(e) ? luminance(e[0], e[1], e[2]) : luminance(e.r, e.g, e.b);
}

const hasEmission = mat => emitterLuminance(mat) > 0;

/** Why a mesh is or is not an emitter. 'yes' = it is. '' = it is not a glowing ray mesh at all (rays do not see it, or its emissive colour is black: emissive is
 *  colour x emissiveMap in three, so a black colour glows nowhere whatever the map). Otherwise the reason a glowing ray mesh is left out:
 *  'instanced' (instanced / skinned / morphing meshes: the table holds one transform and rest-pose triangles per mesh, theirs are elsewhere),
 *  'glow stand-in' (the light pool's glowing mesh stands for a light that is already in the light table, counting it again would double it).
 *  Whether the material's emissive is above 0 is not asked: that moves with dusk and flicker, and the set must not. // shortcut: instanced / skinned / morphing emitters are still hit
 *  by rays and count when hit, only the table skips them; upgrade with per-instance runs and areas read from the deformed vertices */
export function emitterVerdict(draw) {
  const mesh = raySource(draw);
  if (mesh === draw && !isRayMesh(mesh)) return '';
  const mat = materialOf(draw, hasEmission);
  if (!mat) return '';
  if (mesh.isInstancedMesh || mesh.isSkinnedMesh || mesh.morphTargetInfluences?.length > 0) return 'instanced';
  if (isGlowMaterial(mat)) return 'glow stand-in';
  return 'yes';
}
/** The one predicate for "this mesh is a registered-emitter candidate" */
export const emitterOf = mesh => emitterVerdict(mesh) === 'yes';

/** |det of the 3x3 part of a world matrix| ^ (2/3): how much a transform scales areas (exact for uniform scale, an estimate for a stretch; only weights use it) */
function areaScale(el) {
  const det = el[0] * (el[5] * el[10] - el[9] * el[6]) - el[4] * (el[1] * el[10] - el[9] * el[2]) + el[8] * (el[1] * el[6] - el[5] * el[2]);
  return Math.cbrt(Math.abs(det)) ** 2;
}

/** A glowing mesh's power as the alias over the meshes weighs it: luminance of emissive x intensity, times world area, times pi (the radiant exitance of a Lambert-like emitter) */
function powerOf(mat, worldArea) {
  emissiveOf(mat, _em, 0);
  return luminance(_em[0], _em[1], _em[2]) * worldArea * Math.PI;
}

const positionVersion = pos => pos.data?.version ?? pos.version;

/** Object-space area of each triangle (what the level-2 alias weighs; a degenerate one gets 0 and is never drawn) */
function objectAreas(geom, n) {
  const pos = geom.attributes.position, idx = geom.index, a = new Float32Array(n), first = geometryStart(geom);
  for (let t = 0; t < n; t++) {
    const k = first + t * 3;
    _tri.setFromAttributeAndIndices(pos, idx ? idx.getX(k) : k, idx ? idx.getX(k + 1) : k + 1, idx ? idx.getX(k + 2) : k + 2);
    a[t] = _tri.getArea();
  }
  return a;
}

export class EmitterTable {
  /** `maxTris` is a parameter only so a test can reach the cap with a few meshes; the engine always uses EMIT_MAX_TRIS */
  constructor(maxTris = EMIT_MAX_TRIS) {
    this.maxTris = maxTris;
    this.store = new LightStore();   // level 1: one record per selected mesh, alias over their power
    this.meshGpu = { lightBufId: 0, aliasBufId: 0, cap: 0, store: null };
    this.table = { count: 0, capacity: 0, version: 0, dirCount: 0 };   // what the store's upload last returned
    this.triBufId = 0; this.triCap = 0;      // level 2: alias entries over all selected triangles
    this.xfBufId = 0; this.xfCap = 0; this.xf = new Float32Array(0); this.xfViews = [];   // transform slots (a record's slot = its store id)
    this.cand = new Map();                   // glowing meshes seen: mesh -> candidate (selected or not); the set only changes when meshes come or go
    this.selected = [];                      // the candidates in the table, in selection order (their triangle runs follow this order)
    this.dropped = [];                       // over-cap candidates, as { name, tris, reason, key } (describe)
    this.skipName = []; this.skipReason = []; this.skipTris = []; this.skipCount = 0;   // this frame's glowing ray meshes the verdict left out
    this.powerTotal = 0; this.totalTris = 0;
    this.triDirty = true; this.xfAll = true;
    this.selections = 0;                     // how many times the set was chosen (describe, tests: a still set must not rechoose)
  }

  /** Start of a frame: see whether the set of emitter candidates changed (a mesh came, went, or its geometry changed) and choose again if so. `meshes[0..count)` = the
   *  ray scene's meshes this frame. Nothing is allocated while the set holds still. */
  begin(meshes, count) {
    let n = 0, changed = false;
    this.skipCount = 0;
    for (let i = 0; i < count; i++) {
      const mesh = meshes[i], v = emitterVerdict(mesh);
      if (v === 'yes') {
        n++;
        const c = this.cand.get(mesh);
        if (!c || c.material !== materialOf(mesh) || this._geometryChanged(c, mesh.geometry)) changed = true;
      } else if (v) {
        const k = this.skipCount++;
        if (k < MAX_LISTED) { this.skipName[k] = raySource(mesh).name || raySource(mesh).type; this.skipReason[k] = v; this.skipTris[k] = geometryTriCount(mesh.geometry); }
      }
    }
    if (n !== this.cand.size) changed = true;
    if (changed) this._choose(meshes, count);
  }

  /** The _RTInstance flag bits for instance `inst`, which is `mesh`: EMIT_FLAG when it is in the table (also notes the index for its record), else 0 */
  flagOf(mesh, inst) {
    if (this.selected.length === 0) return 0;
    const c = this.cand.get(mesh);
    if (!c || !c.selected) return 0;
    c.inst = inst;
    return EMIT_FLAG;
  }

  _geometryChanged(c, g) {
    const pos = g.attributes.position;
    return c.pos !== pos || c.idx !== g.index || c.first !== geometryStart(g) || c.tris !== geometryTriCount(g) || c.posVersion !== positionVersion(pos) || c.idxVersion !== (g.index ? g.index.version : 0) || c.vertices !== pos.count;
  }

  /** Choose which candidates go in: biggest first by key = world area x emissive colour luminance x intensity (0 counts as 1, so a lamp that is off at this moment
   *  still ranks as what it is), a mesh goes in whole or not at all, one that does not fit is skipped and the next tried. Run when the candidate set changes, never
   *  for an intensity change or a move. // shortcut: ranked by power only, not by distance to the camera; when a far big emitter pushes out a near small one,
   *  rank by power / distance^2 and choose again when the camera has moved far */
  _choose(meshes, count) {
    this.selections++;
    const old = this.cand, next = new Map(), list = [];
    for (let i = 0; i < count; i++) {
      const mesh = meshes[i];
      if (emitterVerdict(mesh) !== 'yes') continue;
      const g = mesh.geometry, pos = g.attributes.position;
      let c = old.get(mesh);
      if (!c || this._geometryChanged(c, g)) {
        const tris = geometryTriCount(g), areas = objectAreas(g, tris);
        let sum = 0;
        for (let t = 0; t < tris; t++) sum += areas[t];
        c = { mesh, id: -1, selected: false, tris, areas, objArea: sum, alias: buildAliasTable(areas), pos, idx: g.index, first: geometryStart(g), posVersion: positionVersion(pos), idxVersion: g.index ? g.index.version : 0, vertices: pos.count,
          base: 0, inst: -1, wInst: -1, wBase: -1, factor: 1, power: -1, key: 0, order: 0 };
      }
      const mat = materialOf(mesh), ei = mat.userData?.rayEmissiveIntensity ?? mat.emissiveIntensity ?? 1;
      c.material = mat;
      c.factor = areaScale(raySource(mesh).matrixWorld.elements);
      c.key = c.objArea * c.factor * emitterLuminance(mat) * (ei > 0 ? ei : 1);
      c.order = i;
      next.set(mesh, c); list.push(c);
    }
    // meshes that were in the table and no longer are: their records go
    for (const [mesh, c] of old) if (c.selected && (!next.has(mesh) || next.get(mesh) !== c)) { this.store.remove(c.id); c.id = -1; }
    list.sort((a, b) => b.key - a.key || a.order - b.order);
    this.selected.length = 0; this.dropped.length = 0;
    let used = 0;
    for (const c of list) {
      if (c.tris > 0 && used + c.tris <= this.maxTris) {
        c.base = used; used += c.tris; c.selected = true;
        if (c.id < 0) c.id = this.store.add();
        this.selected.push(c);
      } else {
        if (c.id >= 0) { this.store.remove(c.id); c.id = -1; }
        c.selected = false;
        this.dropped.push({ name: raySource(c.mesh).name || raySource(c.mesh).type, tris: c.tris, reason: 'over cap', key: c.key });
      }
      c.wInst = c.wBase = -1; c.power = -1;   // the record is written again in end()
    }
    this.cand = next;
    this.totalTris = used;
    this.triDirty = true;
  }

  /** End of the instance loop: write the changed records (instance index, run), the moved meshes' transforms and the powers, upload what changed.
   *  `native` = the native addon (createBuffer / release / writeBuffer). */
  end(native, heap) {
    const sel = this.selected, store = this.store;
    this._ensureXf(native, store.nextId);
    let total = 0;
    for (const c of sel) {
      const mesh = c.mesh, e = raySource(mesh).matrixWorld.elements, xo = c.id * 12, xf = this.xf;
      let moved = this.xfAll;
      for (let j = 0; j < 12; j++) {
        const v = Math.fround(e[XF_FROM[j]]);
        if (xf[xo + j] !== v) { xf[xo + j] = v; moved = true; }
      }
      if (moved) {
        native.writeBuffer(this.xfBufId, c.id * XF_STRIDE, this.xfViews[c.id]);
        c.factor = areaScale(e);
      }
      const power = Math.fround(powerOf(materialOf(mesh), c.objArea * c.factor));
      let touched = false;
      if (c.inst !== c.wInst || c.base !== c.wBase) {
        packEmitterMesh(store.record(c.id), 0, { inst: c.inst, triBase: c.base, triCount: c.tris, slot: c.id });
        c.wInst = c.inst; c.wBase = c.base; touched = true;
      }
      if (touched || power !== c.power) { c.power = power; store.touch(c.id, power); }
      total += power;
    }
    this.xfAll = false;
    this.powerTotal = total;
    if (this.triDirty) { this._uploadTriangles(native); this.triDirty = false; }
    this.table = store.upload(native, this.meshGpu, heap);
  }

  _ensureXf(native, slots) {
    if (this.xfBufId && slots <= this.xfCap) return;
    if (this.xfBufId) native.release(this.xfBufId);
    this.xfCap = Math.max(16, this.xfCap * 2, slots);
    this.xfBufId = native.createBuffer(this.xfCap * XF_STRIDE, 'structured', XF_STRIDE);
    this.xf = new Float32Array(this.xfCap * 12);
    // Pre-slice per-slot byte views once on growth so transform uploads allocate nothing per frame.
    this.xfViews = new Array(this.xfCap);
    for (let i = 0; i < this.xfCap; i++) this.xfViews[i] = new Uint8Array(this.xf.buffer, i * XF_STRIDE, XF_STRIDE);
    this.xfAll = true;   // the new buffer is empty: every selected mesh writes its transform
  }

  /** Releases all native buffers owned by this emitter table on backend disposal. */
  dispose(native) {
    if (this.meshGpu.lightBufId) { native.release(this.meshGpu.lightBufId); this.meshGpu.lightBufId = 0; }
    if (this.meshGpu.aliasBufId) { native.release(this.meshGpu.aliasBufId); this.meshGpu.aliasBufId = 0; }
    this.meshGpu.cap = 0; this.meshGpu.store = null;
    if (this.triBufId) { native.release(this.triBufId); this.triBufId = 0; }
    if (this.xfBufId) { native.release(this.xfBufId); this.xfBufId = 0; }
  }

  /** The level-2 buffer: each selected mesh's own alias (made once per mesh) copied to its run, its alias cells shifted from local to global */
  _uploadTriangles(native) {
    if (!this.triBufId || this.totalTris > this.triCap) {
      if (this.triBufId) native.release(this.triBufId);
      this.triCap = Math.max(16, this.triCap * 2, this.totalTris);
      this.triBufId = native.createBuffer(this.triCap * ALIAS_STRIDE, 'structured', ALIAS_STRIDE);
    }
    if (!this.totalTris) return;
    const bytes = new Uint8Array(this.totalTris * ALIAS_STRIDE), u32 = new Uint32Array(bytes.buffer), k = ALIAS_STRIDE / 4;
    for (const c of this.selected) {
      bytes.set(c.alias, c.base * ALIAS_STRIDE);
      for (let t = 0; t < c.tris; t++) u32[(c.base + t) * k + 1] += c.base;
    }
    native.writeBuffer(this.triBufId, 0, bytes);
  }

  /** For describe(): the table's size, what was left out and why */
  describe() {
    const dropped = this.dropped.map(({ name, tris, reason }) => ({ name, tris, reason }));
    for (let k = 0; k < Math.min(this.skipCount, MAX_LISTED); k++) dropped.push({ name: this.skipName[k], tris: this.skipTris[k], reason: this.skipReason[k] });
    return { built: true, meshes: this.selected.length, tris: this.totalTris, maxTris: this.maxTris, power: +this.powerTotal.toFixed(4), dropped, skipped: this.skipCount, selections: this.selections };
  }
}
