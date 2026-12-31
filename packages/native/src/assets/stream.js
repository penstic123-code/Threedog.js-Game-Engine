// Texture streamer: every baked texture starts with its smallest levels (bakedLoader.js); this raises the top level of the SAME CompressedTexture object
// in place (mipmaps array + image size + needsUpdate; NativeBackend.updateTexture makes the new GPU texture and rebuilds bind groups) when the model is
// big on screen, and drops far / unseen textures back to the small levels when the video memory budget is exceeded.
// Reads are `fs.promises` byte ranges. Uploads share a 16 MiB/frame allowance across whole mip chains.
import { lensScale, projectedDiameter } from '../../../engine/core/assets/assetLod.js';
import { Frustum, Sphere } from 'three';
import { isShown } from '../../../engine/core/base/util.js';
import { cameraFrustum } from '../../../engine/core/base/math.js';
import { FIRST_MAX, levelFor, readLevels, residentBytes } from './bakedLoader.js';
import { READS as MAX_READS } from '../workBudget.js';

const _frustum = new Frustum(), _sphere = new Sphere();
const TEXEL_BIAS = 2;       // wanted texels per screen pixel along the longest side: UV tiling and oblique views want more than 1:1 (we do not measure UV density)

export const needsLevel = e => e.want != null && e.want < e.top;
export const streamBusy = e => e.pending || (needsLevel(e) && !e.limited && !e.failed);

export class Streamer {
  /**
   * @param {{ budgetBytes: number, perFrameBytes?: number, every?: number }} o
   *   budgetBytes: resident streamed texture bytes allowed; perFrameBytes: upload allowance per frame; every: re-evaluate wants every N frames
   */
  constructor({ budgetBytes, perFrameBytes = 16 * 1048576, every = 8 }) {
    this.budgetBytes = budgetBytes; this.perFrameBytes = perFrameBytes; this.every = every;
    this.entries = new Map();     // texture -> { texture, path, info, top, first, want, pending, meshes: Set, seen: frame }
    this.ready = [];              // completed reads waiting for upload budget: { entry, top, mips }
    this.frame = 0;
    this.reading = 0;
    this.uploadedLastFrame = 0;
    this.uploadDebtBytes = 0;
    this.work = { started: 0, completed: 0, failed: 0, cancelled: 0, discarded: 0,
      published: 0, publishedBytes: 0, applied: 0, appliedBytes: 0, maxPublishFrames: 0, maxApplyFrames: 0 };
    this.completeFrame = null;    // frame number at which nothing was left to stream (null = still working)
    this._dirty = true;
  }

  /** Tracks a texture the loader plugin made (called from BakedTextures.onTexture) */
  add(texture, { path, info, top }) {
    if (this.entries.has(texture)) this.remove(texture);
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
    const e = this.entries.get(texture);
    if (!e) return;
    this.entries.delete(texture);
    if (e.pending) this.work.cancelled++;
    if (e.apply && e.apply === texture.onUpdate) texture.onUpdate = e.notify;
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
  update(camera, viewH = 720, budget = null) {
    this.frame++;
    let used = 0;
    // A replacement requires the entire chain. Let the FIFO head borrow
    // against future frames only when this frame still has credit.
    const available = this.perFrameBytes - this.uploadDebtBytes;
    const canUpload = available > 0 || this.perFrameBytes <= 0;   // preserve one-at-a-time mode at zero
    let resident = canUpload && this.ready.length ? this.residentBytes() : 0;
    let scale;
    // Read one pressure snapshot only if there is work to admit. A
    // completed chain retains the same request through deferral and upload.
    const limits = this.ready.length && canUpload ? budget?.streamLimits?.() ?? budget : null;
    let uploads = this.ready.length && canUpload ? limits?.uploadLimit ?? Infinity : 0;
    let remaining = this.ready.length;
    while (uploads && remaining-- && (used === 0 || used + this.ready[0].bytes <= available)) {
      const r = this.ready.shift(), e = r.entry, t = e.texture;
      if (this.entries.get(t) !== e) continue;
      e.pending = false;
      const delta = r.bytes - residentBytes(e.info, e.top);
      if (delta > 0 && resident + delta > this.budgetBytes) { this.work.discarded++; this._dirty = true; continue; }
      // Reads and upload debt can outlast a camera turn in either direction.
      // A mandatory eviction for a reduced resident budget still takes precedence.
      if (delta > 0 || (delta < 0 && resident <= this.budgetBytes)) {
        if (scale === undefined) { cameraFrustum(camera, _frustum); scale = lensScale(camera); }
        e.want = this._want(e, camera, viewH, scale);
        e.checked = this.frame;
        if (delta > 0 && e.want == null) {
          // Yield to visible chains. Keep the original reservation for one
          // retry so alternating views can reuse this read without looping.
          if (!r.deferred) { r.deferred = true; e.pending = true; this.ready.push(r); }
          else this.work.discarded++;
          this._dirty = true;
          continue;
        }
        if (delta < 0 && e.want != null && e.want < r.top) { this.work.discarded++; this._dirty = true; continue; }
      }
      t.mipmaps = r.mips; t.image.width = r.mips[0].width; t.image.height = r.mips[0].height;
      const { mips, bytes, started } = r;
      // Preserve the authored hook across superseding chains. Three also
      // calls onUpdate when source.dataReady prevented the actual write.
      if (!e.apply || e.apply !== t.onUpdate) e.notify = t.onUpdate;
      const apply = () => {
        if (t.onUpdate !== apply || e.apply !== apply || this.entries.get(t) !== e) return;
        const same = t.mipmaps === mips;
        if (same && t.source.dataReady !== true) { e.notify?.call(t, t); return; }
        e.apply = null;
        t.onUpdate = e.notify;
        e.notify = null;
        if (!same) { t.onUpdate?.(t); return; }
        this.work.applied++;
        this.work.appliedBytes += bytes;
        this.work.maxApplyFrames = Math.max(this.work.maxApplyFrames, this.frame - started);
        // Authored hooks can request another upload from the same pixels.
        if (t.onUpdate) t.onUpdate(t);
        else for (const m of mips) m.data = null;
      };
      e.apply = t.onUpdate = apply;
      t.needsUpdate = true; e.top = r.top; used += r.bytes;
      this.work.published++;
      this.work.publishedBytes += bytes;
      this.work.maxPublishFrames = Math.max(this.work.maxPublishFrames, this.frame - started);
      uploads--;
      resident += delta;
      this._dirty = true;
    }
    this.uploadedLastFrame = used;
    this.uploadDebtBytes = this.perFrameBytes > 0 ? Math.max(0, used - available) : 0;
    if (this.frame % this.every !== 0 && !this._dirty) return;
    this._dirty = false;
    if (!this.entries.size) {
      if (this.reading) this.completeFrame = null;
      else this.completeFrame ??= this.frame;
      return;
    }
    if (scale === undefined) { cameraFrustum(camera, _frustum); scale = lensScale(camera); }
    const todo = [];
    resident = 0;
    let demand = 0;
    for (const e of this.entries.values()) {
      resident += residentBytes(e.info, e.pending ? Math.min(e.top, e.requested) : e.top);
      if (e.checked !== this.frame) e.want = this._want(e, camera, viewH, scale);
      e.limited = false;
      if (e.pending || e.failed || !needsLevel(e)) continue;
      demand += residentBytes(e.info, e.want) - residentBytes(e.info, e.top);
      todo.push(e);
    }
    const demandLimit = todo.length || resident > this.budgetBytes ? limits ?? budget?.streamLimits?.() ?? budget : null;
    let slots = Math.min(MAX_READS, demandLimit?.mipLimit ?? MAX_READS) - this.reading - this.ready.length;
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
    const started = this.frame;
    this.work.started++;
    e.pending = true;
    e.requested = top;
    this.reading++;
    readLevels(e.path, e.info, top).then(mips => {
      this.work.completed++;
      if (this.entries.get(e.texture) !== e) { this.work.discarded++; return; }
      this.ready.push({ entry: e, top, mips, started, bytes: mips.reduce((s, m) => s + m.data.byteLength, 0) });
    }, err => {
      if (this.entries.get(e.texture) !== e) { this.work.discarded++; return; }
      this.work.failed++;
      e.pending = false;
      // Preserve the last valid mip. A replacement asset gets a new entry.
      e.failed = err.message;
    }).finally(() => { this.reading--; this._dirty = true; });
  }

  stats() {
    let pending = 0, short = 0, full = 0, failed = 0, limited = 0, resident = 0;
    for (const e of this.entries.values()) {
      if (e.pending) pending++;
      if (needsLevel(e)) short++;
      if (e.failed) failed++;
      if (e.limited) limited++;
      full += residentBytes(e.info, 0);
      resident += residentBytes(e.info, e.top);
    }
    return { textures: this.entries.size, pending, lowOnly: short, failed, limited,
      residentBytes: resident, fullBytes: full, uploadedLastFrame: this.uploadedLastFrame,
      uploadDebtBytes: this.uploadDebtBytes, completeFrame: this.completeFrame, work: { ...this.work } };
  }
}
