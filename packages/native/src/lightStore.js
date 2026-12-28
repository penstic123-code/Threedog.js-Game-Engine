// LightStore: every light the rays and ReSTIR see, as ONE contiguous array in the GPU's _RTLight layout (16 floats = 64 B per light), plus the alias table over their power.
// Why an array and not three Light objects: with 10,000 lights, walking / sorting / packing / hashing them every frame cost ~40 ms of JS. Here a light is written when
// it changes (position / colour / intensity), the changed records are marked dirty and only those byte ranges are uploaded, and the alias table is rebuilt only when
// some light's power changed. Nothing is sorted or hashed per frame.
// Two kinds of owner write into it: the lightPool (lightPool.js, thousands of sources, one record each) and ordinary three lights placed in the scene by hand
// (syncHand: a few, re-checked field by field every frame).
import { Vector3 } from 'three/src/math/Vector3.js';

const LIGHT_STRIDE = 64;    // bytes: float4 posType, float4 colorDist, float4 spotDir, float4 misc (matches _RTLight)
export const ALIAS_STRIDE = 16;    // bytes per alias entry (matches _RTAlias in rtNodes.js): float prob (acceptance), uint alias (other light index), float pdf (this light's chance to be picked), float aliasPdf (the alias's pdf)
const LIGHT_POWER_RANGE = 50; // metres: stand-in "reach" for lights without a cutoff distance, only used to weigh power
const F = LIGHT_STRIDE / 4;        // floats per record
const MERGE_GAP = 256;             // dirty records closer than this (in lights) go up as one write: fewer calls, a little re-uploaded
/** A change of a light between two frames that counts as "the lighting jumped" (Quality starts its temporal caches over): a fifth of its colour x intensity. Used for the
 *  sun (quality.js) and for every light in the store (LightStore.steps). A time of day or a dimmer at any watchable speed moves far less per frame; a switch moves all of it. */
export const LIGHT_JUMP = 0.2;
const _v0 = new Vector3(), _v1 = new Vector3(), _v2 = new Vector3();
const _scratch = new Float32Array(F);

/** Power estimate ~ luminance * intensity * reach^2: how much a light can contribute anywhere (dusk and flicker are already folded into intensity). */
export function powerOf(r, g, b, intensity, distance, isDir) {
  const reach = isDir ? LIGHT_POWER_RANGE : (distance > 0 ? distance : LIGHT_POWER_RANGE);
  return (0.2126 * r + 0.7152 * g + 0.0722 * b) * intensity * reach * reach;
}

/** Walker/Vose alias table over weights: pick i uniformly, keep it with probability prob[i], else take alias[i]. Entry i also carries pdf[i] = weights[i] / total, the
 *  chance that i comes out (what RIS divides by), and pdf[alias[i]] again, so a GPU draw reads one entry whichever way it goes. Returned as the raw bytes (ALIAS_STRIDE per light). */
export function buildAliasTable(weights) {
  const n = weights.length, out = new ArrayBuffer(Math.max(1, n) * ALIAS_STRIDE);
  const f32 = new Float32Array(out), u32 = new Uint32Array(out);
  let total = 0;
  for (let i = 0; i < n; i++) total += weights[i];
  const p = new Float64Array(n), small = [], large = [], pr = new Float64Array(n), al = new Uint32Array(n);
  for (let i = 0; i < n; i++) { p[i] = total > 0 ? weights[i] * n / total : 1; (p[i] < 1 ? small : large).push(i); al[i] = i; }
  while (small.length && large.length) {
    const s = small.pop(), l = large.pop();
    pr[s] = p[s]; al[s] = l;
    p[l] = p[l] + p[s] - 1;
    (p[l] < 1 ? small : large).push(l);
  }
  for (const i of large) pr[i] = 1;
  for (const i of small) pr[i] = 1;
  const k = ALIAS_STRIDE / 4;
  for (let i = 0; i < n; i++) { f32[i * k] = pr[i]; u32[i * k + 1] = al[i]; f32[i * k + 2] = total > 0 ? weights[i] / total : 1 / n; }
  for (let i = 0; i < n; i++) f32[i * k + 3] = f32[al[i] * k + 2];
  return new Uint8Array(out, 0, n * ALIAS_STRIDE);
}

/** One of the two places that know a 16-float record layout (the other is packEmitterMesh below): the _RTLight layout, write `f` into `out[o..o+16)`. Fields: type (0 directional, 1 point, 2 spot), x y z (directional: the direction towards
 *  the light), r g b (colour x intensity), range (cutoff distance), dx dy dz (spot axis, the way the light travels), cosOuter, decay, cosInner, shadowRadius, castShadow.
 *  Callers keep one scratch `f` and refill it, so a thousand moving lights make no garbage. */
export function packRecord(out, o, f) {
  out[o] = f.x; out[o + 1] = f.y; out[o + 2] = f.z; out[o + 3] = f.type;
  out[o + 4] = f.r; out[o + 5] = f.g; out[o + 6] = f.b; out[o + 7] = f.range;
  out[o + 8] = f.dx; out[o + 9] = f.dy; out[o + 10] = f.dz; out[o + 11] = f.cosOuter;
  out[o + 12] = f.decay; out[o + 13] = f.cosInner; out[o + 14] = f.shadowRadius; out[o + 15] = f.castShadow ? 1 : 0;
}

/** The other record layout, one emitter mesh (emitters.js; the second LightStore holds these, 16 floats each, all numbers as floats): float4 0 = instance index, first triangle's cell in the
 *  triangle alias table, triangle count, type 3 (not a light type); float4 1 = x: the mesh's transform slot in the emitter transform buffer; the rest 0.
 *  What a mesh emits is not here: the shader reads it through the instance and its material record, the same data a ray hit reads. */
export function packEmitterMesh(out, o, f) {
  out[o] = f.inst; out[o + 1] = f.triBase; out[o + 2] = f.triCount; out[o + 3] = 3;
  out[o + 4] = f.slot;
  for (let i = 5; i < F; i++) out[o + i] = 0;
}

/** A scratch light record with every field packRecord reads (callers fill it and pack it, one per module so nothing allocates per light) */
export const lightRecord = () => ({ type: 0, x: 0, y: 0, z: 0, r: 0, g: 0, b: 0, range: 0, dx: 0, dy: 0, dz: 0, cosOuter: 0, decay: 0, cosInner: 0, shadowRadius: 0, castShadow: false });
const _f = lightRecord();

/** Pack one three light (point / spot / directional) into a record at `out[o..o+16)`; returns its power. Directional: position holds the direction towards the light. */
function packThreeLight(L, out, o = 0) {
  const dir = !!L.isDirectionalLight, spot = !!L.isSpotLight, type = dir ? 0 : spot ? 2 : 1;
  _v0.setFromMatrixPosition(L.matrixWorld);
  if (dir) { _v1.setFromMatrixPosition(L.target.matrixWorld); _v0.sub(_v1).normalize(); }
  // spot axis: from the light towards its target (the shader needs the direction light travels)
  if (spot) _v2.setFromMatrixPosition(L.target.matrixWorld).sub(_v1.setFromMatrixPosition(L.matrixWorld)).normalize(); else _v2.set(0, 0, 0);
  const f = _f;
  f.type = type; f.x = _v0.x; f.y = _v0.y; f.z = _v0.z;
  f.r = L.color.r * L.intensity; f.g = L.color.g * L.intensity; f.b = L.color.b * L.intensity; f.range = type ? L.distance : 0;
  f.dx = _v2.x; f.dy = _v2.y; f.dz = _v2.z; f.cosOuter = spot ? Math.cos(L.angle) : 0;
  f.decay = type ? L.decay : 0; f.cosInner = spot ? Math.cos(L.angle * (1 - L.penumbra)) : 0; f.shadowRadius = L.shadow?.radius || 0; f.castShadow = L.castShadow;
  packRecord(out, o, f);
  return powerOf(L.color.r, L.color.g, L.color.b, L.intensity, L.distance, dir);
}

export class LightStore {
  constructor() {
    this.n = 0; this.cap = 0;
    this.raw = new Float32Array(0);        // records, position order
    this.power = new Float32Array(0);      // per position
    this.isDir = new Uint8Array(0);        // per position: directional lights stay on the raster path (weight 0 in the alias table)
    this.idAt = new Int32Array(0);         // position -> id
    this.posOf = new Int32Array(0);        // id -> position (ids are stable handles; positions move when a light is removed or swapped across the directional front)
    this.dirty = new Uint8Array(0); this.dirtyList = new Int32Array(0); this.nDirty = 0;
    this.nextId = 0; this.freeIds = [];
    this.allDirty = true; this.powerDirty = true;
    this.version = 0;                      // changes when light indices mean something else (remove / swap): ReSTIR drops its history then
    this.hand = new Map();                 // three light -> { id, gen }
    this._gen = 0;
    this.cpuMs = 0;                        // JS time spent on lights (pool update + hand sync + upload), summed; the owner resets it
    this.uploads = { records: 0, writes: 0, alias: 0 };   // last upload, for describe(); one object, rewritten each upload
    this.dirCount = 0;                     // records [0, dirCount) are the directional lights, all of them (_fixDirFront keeps it so)
    this._revision = 0;                   // last published contents; another backend may still have an older copy
    this._bytes = null;                    // byte view of raw (made again if raw was reallocated)
    // Steps: a light whose colour x intensity jumped (by more than LIGHT_JUMP of itself) after holding still, and then holds still again for one upload: a lamp switched,
    // dimmed or recoloured at once. Counted per id, compared at upload with the colour last uploaded. Lights that change every frame (flicker, a fade, dusk) never count:
    // a change is only confirmed one upload later if nothing changed in between, so each fade or flicker frame cancels the one before. Cost: the dirty records only.
    this.steps = 0;                        // confirmed steps so far (Quality compares it with the last frame's)
    this._up = 0;                          // upload count
    this._shown = new Float32Array(0);     // per id: r g b last uploaded
    this._known = new Uint8Array(0);       // per id: _shown holds this light's colour (0 for a new light: its first upload sets it and is not a step)
    this._changedAt = new Int32Array(0);   // per id: upload in which its colour last changed
    this._stepAt = new Int32Array(0);      // per id: upload of a step waiting for its confirmation (-1: none)
    this._pending = [];                    // ids with a step waiting
  }

  _grow(need) {
    if (need <= this.cap) return;
    const cap = Math.max(64, this.cap * 2, need);
    const grow = (A, old, k = 1) => { const a = new A(cap * k); a.set(old); return a; };
    this.raw = grow(Float32Array, this.raw, F); this.power = grow(Float32Array, this.power); this.isDir = grow(Uint8Array, this.isDir);
    this.idAt = grow(Int32Array, this.idAt); this.posOf = grow(Int32Array, this.posOf); this.dirty = grow(Uint8Array, this.dirty); this.dirtyList = grow(Int32Array, this.dirtyList);
    this._shown = grow(Float32Array, this._shown, 3); this._known = grow(Uint8Array, this._known); this._changedAt = grow(Int32Array, this._changedAt); this._stepAt = grow(Int32Array, this._stepAt);   // ids < cap: an id is never larger than the most lights held at once
    this.cap = cap;
  }

  _mark(p) { if (!this.dirty[p]) { this.dirty[p] = 1; this.dirtyList[this.nDirty++] = p; } }

  /** New light: returns its id. Fill it with record(id) then touch(id, power). */
  add() {
    this._grow(this.n + 1);
    const id = this.freeIds.length ? this.freeIds.pop() : this.nextId++, p = this.n++;
    this.idAt[p] = id; this.posOf[id] = p; this.power[p] = 0; this.isDir[p] = 0;
    this._known[id] = 0; this._stepAt[id] = -1;
    this.raw.fill(0, p * F, p * F + F);
    this._mark(p); this.powerDirty = true;
    return id;
  }

  remove(id) {
    const p = this.posOf[id], last = --this.n;
    if (p !== last) {
      this.raw.copyWithin(p * F, last * F, last * F + F);
      this.power[p] = this.power[last]; this.isDir[p] = this.isDir[last]; this.idAt[p] = this.idAt[last]; this.posOf[this.idAt[p]] = p;
      this._mark(p);
    }
    this.version++;   // even removing the last light can replace its index before the next upload
    this._known[id] = 0; this._stepAt[id] = -1;   // a step it had waiting goes with it (the light count changed anyway)
    this.freeIds.push(id); this.powerDirty = true;
  }

  /** The 16-float record of light `id`: write fields in place, then call touch(). */
  record(id) { const o = this.posOf[id] * F; return this.raw.subarray(o, o + F); }

  /** The record of `id` changed: mark it for upload. `power` = its new power; the alias table is rebuilt only if it differs from the old one. */
  touch(id, power, isDir = false) {
    const p = this.posOf[id];
    power = Math.fround(power);   // the array holds float32: compare like with like, or every touch would look like a change
    if (this.power[p] !== power || this.isDir[p] !== +isDir) { this.power[p] = power; this.isDir[p] = +isDir; this.powerDirty = true; }
    this._mark(p);
  }

  _swap(i, j) {
    const t = _scratch, a = i * F, b = j * F, raw = this.raw;
    t.set(raw.subarray(a, a + F)); raw.copyWithin(a, b, b + F); raw.set(t, b);
    [this.power[i], this.power[j]] = [this.power[j], this.power[i]];
    [this.isDir[i], this.isDir[j]] = [this.isDir[j], this.isDir[i]];
    [this.idAt[i], this.idAt[j]] = [this.idAt[j], this.idAt[i]];
    this.posOf[this.idAt[i]] = i; this.posOf[this.idAt[j]] = j;
    this._mark(i); this._mark(j); this.version++;
  }

  /** Directional lights first, then strongest first, once, when the whole array goes up for the first time (or after a regrow): the order is then the stable
   *  "by power" one. Never run per frame; later changes only fix the directional front (below). */
  _sortByPower() {
    const n = this.n, pw = this.power, dir = this.isDir;
    const order = Array.from({ length: n }, (_, i) => i).sort((a, b) => dir[b] - dir[a] || pw[b] - pw[a] || a - b);
    if (order.every((o, i) => o === i)) return;
    const raw = this.raw.slice(0, n * F), power = pw.slice(0, n), isDir = this.isDir.slice(0, n), idAt = this.idAt.slice(0, n);
    for (let i = 0; i < n; i++) {
      const o = order[i];
      this.raw.set(raw.subarray(o * F, o * F + F), i * F); pw[i] = power[o]; this.isDir[i] = isDir[o]; this.idAt[i] = idAt[o]; this.posOf[idAt[o]] = i;
    }
    this.version++;
  }

  /** Keep every directional light in [0, dirCount) and none after it. Hit shading adds the directional lights one by one and resamples only the local ones after
   *  them (rtNodes.js _rtDirectRadiance), so this must hold after every add (appends at the end), remove (moves the last record into the hole) and touch (may
   *  change the type). Runs whenever a power or type changed: one O(n) scan, swapping only misplaced pairs, so lights already in place never move. */
  _fixDirFront() {
    const n = this.n, dir = this.isDir;
    let k = 0;
    for (let i = 0; i < n; i++) k += dir[i];
    this.dirCount = k;
    let j = k;
    for (let i = 0; i < k; i++) {
      if (dir[i]) continue;
      while (!dir[j]) j++;   // a directional light sits past the front for every local one inside it
      this._swap(i, j++);
    }
  }

  /** Three lights placed in the scene by hand (not pool sources): one record each, rewritten only when a field differs. `lights` = this frame's list. */
  syncHand(lights) {
    const gen = ++this._gen, hand = this.hand;
    for (const L of lights) {
      let e = hand.get(L);
      if (!e) { e = { id: this.add(), gen }; hand.set(L, e); }
      e.gen = gen;
      const o = this.posOf[e.id] * F, raw = this.raw;
      const power = packThreeLight(L, _scratch, 0);
      let same = true;
      for (let i = 0; i < F; i++) if (raw[o + i] !== _scratch[i]) { same = false; break; }
      if (!same) { raw.set(_scratch, o); this.touch(e.id, power, !!L.isDirectionalLight); }
    }
    if (hand.size !== lights.length) for (const [L, e] of hand) if (e.gen !== gen) { this.remove(e.id); hand.delete(L); }
  }

  /** Grow the two buffers as a pair. No live handle or heap entry changes if either allocation fails. */
  _allocate(native, gpu, heap) {
    const { lightBufId, aliasBufId, cap = 0 } = gpu;
    const capacity = Math.max(16, this.n > cap ? cap * 2 : cap, this.n);
    const light = native.createBuffer(capacity * LIGHT_STRIDE, 'structured', LIGHT_STRIDE);
    let alias;
    try { alias = native.createBuffer(capacity * ALIAS_STRIDE, 'structured', ALIAS_STRIDE); }
    catch (error) { native.release(light); throw error; }
    gpu.lightBufId = light; gpu.aliasBufId = alias; gpu.cap = capacity; gpu.store = null;
    if (lightBufId) { heap?.delete(lightBufId); native.release(lightBufId); }
    if (aliasBufId) { heap?.delete(aliasBufId); native.release(aliasBufId); }
    if (this.powerDirty) this.allDirty = true; // sort the first upload and regrows, not every change of scene
  }

  /** The buffer pair and the history version belong to the backend. Scenes can have identical local versions.
   *  A second backend which missed a dirty upload needs a full copy once, not another allocation. */
  upload(native, gpu, heap) {
    const n = this.n;
    if (!gpu.lightBufId || !gpu.aliasBufId || n > gpu.cap) this._allocate(native, gpu, heap);
    if (this.powerDirty) { if (this.allDirty) this._sortByPower(); this._fixDirFront(); }
    const table = gpu.table ??= { count: 0, capacity: 0, version: 0, dirCount: 0 };
    const switched = gpu.store !== this, full = switched || this.allDirty || gpu.revision !== this._revision;
    const changed = this.allDirty || this.nDirty || this.powerDirty;
    const up = this.uploads;
    up.writes = up.records = up.alias = 0;
    if (!full && !changed) { this._confirmSteps(++this._up); return table; }

    // A write can fail after overwriting part of the previous scene. Publish ownership
    // and consume dirty marks / colour history only after all writes have succeeded.
    gpu.store = null;
    if (full) {
      if (n) this._put(native, gpu, 0, n);
    } else if (this.nDirty) {
      const list = this.dirtyList.subarray(0, this.nDirty).sort();
      let a = -1, b = -1;
      for (const p of list) {
        if (p >= n) continue;   // removed since it was marked
        if (a >= 0 && p - b <= MERGE_GAP) { b = p + 1; continue; }
        if (a >= 0) this._put(native, gpu, a, b);
        a = p; b = p + 1;
      }
      if (a >= 0) this._put(native, gpu, a, b);
    }
    if (n && (full || this.powerDirty)) {
      const w = new Float32Array(n);
      for (let i = 0; i < n; i++) { w[i] = this.isDir[i] ? 0 : this.power[i]; }   // ReSTIR samples local lights only
      native.writeBuffer(gpu.aliasBufId, 0, buildAliasTable(w));
      up.alias = 1;
    }

    const u = ++this._up;
    if (changed) {
      if (this.allDirty) {
        for (let p = 0; p < n; p++) this._noteColor(p, u);
        this.dirty.fill(0);
      } else {
        for (let i = 0; i < this.nDirty; i++) {
          const p = this.dirtyList[i];
          this.dirty[p] = 0;
          if (p < n) this._noteColor(p, u);
        }
      }
      this.nDirty = 0; this.allDirty = this.powerDirty = false;
      this._revision++;
    }
    this._confirmSteps(u);
    if (switched || gpu.layout !== this.version || table.count !== n) table.version++;
    table.count = n; table.capacity = gpu.cap; table.dirCount = this.dirCount;
    gpu.store = this; gpu.revision = this._revision; gpu.layout = this.version;
    return table;
  }

  /** The record at position `p` goes up in upload `u`: compare its colour x intensity with the one last uploaded for its id, and start a step if it jumped after holding still. */
  _noteColor(p, u) {
    const id = this.idAt[p], o = p * F + 4, raw = this.raw, sh = this._shown, k = id * 3;
    const r = raw[o], g = raw[o + 1], b = raw[o + 2];
    if (!this._known[id]) { sh[k] = r; sh[k + 1] = g; sh[k + 2] = b; this._known[id] = 1; this._changedAt[id] = u; return; }
    const dr = r - sh[k], dg = g - sh[k + 1], db = b - sh[k + 2];
    if (dr === 0 && dg === 0 && db === 0) return;   // moved, or a field other than the colour
    const scale = Math.max(Math.hypot(r, g, b), Math.hypot(sh[k], sh[k + 1], sh[k + 2]));
    if (Math.hypot(dr, dg, db) > LIGHT_JUMP * scale && this._changedAt[id] < u - 1) { this._stepAt[id] = u; this._pending.push(id); }
    else this._stepAt[id] = -1;   // a change on the heels of another (a fade, a flicker): cancels the step it may have started
    this._changedAt[id] = u;
    sh[k] = r; sh[k + 1] = g; sh[k + 2] = b;
  }

  /** Steps started in an earlier upload whose light has not changed since (this upload's changes already noted) are confirmed (steps++); the rest are dropped. */
  _confirmSteps(u) {
    const list = this._pending;
    if (!list.length) return;
    let keep = 0;
    for (const id of list) {
      const at = this._stepAt[id];
      if (at < 0) continue;
      if (at === u) { list[keep++] = id; continue; }   // started in this upload: decided at the next
      if (this._changedAt[id] === at) this.steps++;
      this._stepAt[id] = -1;
    }
    list.length = keep;
  }

  /** Write records [a, b) to the light buffer. */
  _put(native, gpu, a, b) {
    if (!this._bytes || this._bytes.buffer !== this.raw.buffer) this._bytes = new Uint8Array(this.raw.buffer);
    native.writeBuffer(gpu.lightBufId, a * LIGHT_STRIDE, this._bytes.subarray(a * LIGHT_STRIDE, b * LIGHT_STRIDE));
    this.uploads.writes++; this.uploads.records += b - a;
  }
}

const _stores = new WeakMap();
/** The one store of a scene (the lightPool and the ray code both find it here). */
export function lightStoreOf(scene) {
  let s = _stores.get(scene);
  if (!s) _stores.set(scene, s = new LightStore());
  return s;
}
