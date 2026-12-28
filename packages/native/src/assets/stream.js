// Texture streamer: every baked texture starts with its smallest levels (bakedLoader.js); this raises the top level of the SAME CompressedTexture object
// in place (mipmaps array + image size + needsUpdate; NativeBackend.updateTexture makes the new GPU texture and rebuilds bind groups) when the model is
// big on screen, and drops far / unseen textures back to the small levels when the video memory budget is exceeded.
// Reads are `fs.promises` byte ranges (libuv thread pool, the main thread never waits); uploads are capped per frame (design: 16 MB).
import { lensScale, projectedDiameter } from '../../../engine/core/assets/assetLod.js';
import { Frustum, Sphere } from 'three';
import { isShown } from '../../../engine/core/base/util.js';
import { cameraFrustum } from '../../../engine/core/base/math.js';
import { FIRST_MAX, levelFor, readLevels, residentBytes } from './bakedLoader.js';

const _frustum = new Frustum(), _sphere = new Sphere();
const TEXEL_BIAS = 2;       // wanted texels per screen pixel along the longest side: UV tiling and oblique views want more than 1:1 (we do not measure UV density)
const MAX_READS = 4;        // reads in flight

export const needsLevel = e => e.want != null && e.want < e.top;
export const streamBusy = e => e.pending || (needsLevel(e) && !e.limited && !e.failed);

export class Streamer {
  /**
   * @param {{ budgetBytes: number, perFrameBytes?: number, every?: number }} o
   *   budgetBytes: resident streamed texture bytes allowed; perFrameBytes: upload cap per frame; every: re-evaluate wants every N frames
   */
  constructor({ budgetBytes, perFrameBytes = 16 * 1048576, every = 8 }) {
    this.budgetBytes = budgetBytes; this.perFrameBytes = perFrameBytes; this.every = every;
    this.entries = new Map();     // texture -> { texture, path, info, top, first, want, pending, meshes: Set, seen: frame }
    this.ready = [];              // completed reads waiting for upload budget: { entry, top, mips }
    this.frame = 0;
    this.reading = 0;
    this.uploadedLastFrame = 0;
    this.completeFrame = null;    // frame number at which nothing was left to stream (null = still working)
    this._dirty = true;
  }

  /** Tracks a texture the loader plugin made (called from BakedTextures.onTexture) */
  add(texture, { path, info, top }) {
    this.entries.set(texture, { texture, path, info, top, first: top, want: top, pending: false, meshes: new Set(), seen: this.frame });
    this.completeFrame = null; this._dirty = true;
  }

  /** Links the meshes under `root` to the textures they show (their screen size decides the wanted level) */
  track(root) {
    const links = [];
    root.traverse(o => {
      if (!o.isMesh) return;
      for (const mat of Array.isArray(o.material) ? o.material : [o.material]) {
        if (!mat) continue;
        for (const v of Object.values(mat)) { const e = v?.isTexture && this.entries.get(v); if (e && !e.meshes.has(o)) { e.meshes.add(o); links.push([e, o]); } }
      }
    });
    this.completeFrame = null; this._dirty = true;
    // Detach the original links even if the game has changed materials or removed meshes.
    return () => {
      for (const [entry, mesh] of links) entry.meshes.delete(mesh);
      links.length = 0;
      this.completeFrame = null; this._dirty = true;
    };
  }

  remove(texture) {
    if (!this.entries.delete(texture)) return;
    if (this.ready.length) this.ready = this.ready.filter(r => r.entry.texture !== texture);
    this._dirty = true;
  }

  residentBytes() { let n = 0; for (const e of this.entries.values()) n += residentBytes(e.info, e.top); return n; }

  /** Wanted top level for an entry from the screen size of the meshes that show it; seen = any mesh in the frustum */
  _want(e, camera, viewH, scale) {
    let px = 0;
    for (const mesh of e.meshes) {
      if (!mesh.geometry || !isShown(mesh)) continue;
      const g = mesh.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      _sphere.copy(g.boundingSphere).applyMatrix4(mesh.matrixWorld);
      if (!_frustum.intersectsSphere(_sphere)) continue;
      e.seen = this.frame;
      px = Math.max(px, projectedDiameter(camera, _sphere, viewH, scale));
    }
    return px > 0 ? levelFor(e.info, Math.max(FIRST_MAX / 4, px * TEXEL_BIAS)) : null;   // null = not visible: keep what it has
  }

  /** Apply completed mips before scheduling more work. A ready upload still owns
   * its reservation. Never spend a downgrade until the texture was replaced. */
  update(camera, viewH = 720) {
    this.frame++;
    let used = 0;
    let resident = this.ready.length ? this.residentBytes() : 0;
    while (this.ready.length && (used === 0 || used + this.ready[0].bytes <= this.perFrameBytes)) {
      const r = this.ready.shift(), e = r.entry, t = e.texture;
      if (this.entries.get(t) !== e) continue;
      e.pending = false;
      const delta = r.bytes - residentBytes(e.info, e.top);
      if (delta > 0 && resident + delta > this.budgetBytes) { this._dirty = true; continue; }
      t.mipmaps = r.mips; t.image.width = r.mips[0].width; t.image.height = r.mips[0].height;
      const mips = r.mips;
      t.onUpdate = () => { for (const m of mips) m.data = null; t.onUpdate = null; };
      t.needsUpdate = true; e.top = r.top; used += r.bytes;
      resident += delta;
      this._dirty = true;
    }
    this.uploadedLastFrame = used;
    if (this.frame % this.every !== 0 && !this._dirty) return;
    this._dirty = false;
    cameraFrustum(camera, _frustum);
    const scale = lensScale(camera), todo = [];
    resident = 0;
    let demand = 0;
    for (const e of this.entries.values()) {
      resident += residentBytes(e.info, e.pending ? Math.min(e.top, e.requested) : e.top);
      e.want = this._want(e, camera, viewH, scale);
      e.limited = false;
      if (e.pending || e.failed || !needsLevel(e)) continue;
      demand += residentBytes(e.info, e.want) - residentBytes(e.info, e.top);
      todo.push(e);
    }
    let slots = MAX_READS - this.reading - this.ready.length;
    if (slots > 0 && resident + demand > this.budgetBytes) {
      // Previously the camera could move to a new area and never get any
      // detail there: invisible old textures filled the budget without exceeding it.
      const victims = [...this.entries.values()].filter(e => e.top < e.first && !e.pending && !e.failed &&
        e.seen < this.frame - this.every).sort((a, b) => a.seen - b.seen);
      let projected = resident + demand;
      for (const e of victims) {
        if (!slots || projected <= this.budgetBytes) break;
        projected -= residentBytes(e.info, e.top) - residentBytes(e.info, e.first);
        this._read(e, e.first);
        slots--;
      }
    }
    todo.sort((a, b) => (b.top - b.want) * b.info.width - (a.top - a.want) * a.info.width);
    for (const e of todo) {
      if (slots <= 0) break;
      const current = residentBytes(e.info, e.top);
      let top = e.want;
      while (top < e.top && resident + residentBytes(e.info, top) - current > this.budgetBytes) top++;
      if (top === e.top) { e.limited = true; continue; }
      resident += residentBytes(e.info, top) - current;
      this._read(e, top);
      slots--;
    }
    if (this.reading || this.ready.length || todo.some(streamBusy)) this.completeFrame = null;
    else this.completeFrame ??= this.frame;
  }

  _read(e, top) {
    e.pending = true;
    e.requested = top;
    this.reading++;
    readLevels(e.path, e.info, top).then(mips => {
      if (this.entries.get(e.texture) !== e) return;
      this.ready.push({ entry: e, top, mips, bytes: mips.reduce((s, m) => s + m.data.byteLength, 0) });
    }, err => {
      e.pending = false;
      // Preserve the last valid mip. A replacement asset gets a new entry.
      e.failed = err.message;
    }).finally(() => { this.reading--; this._dirty = true; });
  }

  stats() {
    let pending = 0, short = 0, full = 0, failed = 0, limited = 0;
    for (const e of this.entries.values()) {
      if (e.pending) pending++;
      if (needsLevel(e)) short++;
      if (e.failed) failed++;
      if (e.limited) limited++;
      full += residentBytes(e.info, 0);
    }
    return { textures: this.entries.size, pending, lowOnly: short, failed, limited,
      residentBytes: this.residentBytes(), fullBytes: full, uploadedLastFrame: this.uploadedLastFrame, completeFrame: this.completeFrame };
  }
}
