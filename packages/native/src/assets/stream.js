// Texture streamer: every baked texture starts with its smallest levels (bakedLoader.js); this raises the top level of the SAME CompressedTexture object
// in place (mipmaps array + image size + needsUpdate; NativeBackend.updateTexture makes the new GPU texture and rebuilds bind groups) when the model is
// big on screen, and drops far / unseen textures back to the small levels when the video memory budget is exceeded.
// Reads are `fs.promises` byte ranges (libuv thread pool, the main thread never waits); uploads are capped per frame (design: 16 MB).
import { Frustum, Sphere, Vector3 } from 'three';
import { cameraFrustum } from '../../../engine/core/base/math.js';
import { FIRST_MAX, levelFor, readLevels, residentBytes } from './bakedLoader.js';

const _frustum = new Frustum(), _sphere = new Sphere(), _v = new Vector3();
const TEXEL_BIAS = 2;       // wanted texels per screen pixel along the longest side: UV tiling and oblique views want more than 1:1 (we do not measure UV density)
const MAX_READS = 4;        // reads in flight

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
    root.traverse(o => {
      if (!o.isMesh) return;
      for (const mat of Array.isArray(o.material) ? o.material : [o.material]) {
        for (const v of Object.values(mat)) { const e = v?.isTexture && this.entries.get(v); if (e) e.meshes.add(o); }
      }
    });
    this.completeFrame = null; this._dirty = true;
  }

  remove(texture) { this.entries.delete(texture); }

  residentBytes() { let n = 0; for (const e of this.entries.values()) n += residentBytes(e.info, e.top); return n; }

  /** Wanted top level for an entry from the screen size of the meshes that show it; seen = any mesh in the frustum */
  _want(e, camera, viewH, tanHalf) {
    let px = 0;
    for (const mesh of e.meshes) {
      if (!mesh.visible || !mesh.geometry) continue;
      const g = mesh.geometry;
      if (!g.boundingSphere) g.computeBoundingSphere();
      _sphere.copy(g.boundingSphere).applyMatrix4(mesh.matrixWorld);
      if (!_frustum.intersectsSphere(_sphere)) continue;
      e.seen = this.frame;
      const d = Math.max(_v.setFromMatrixPosition(camera.matrixWorld).distanceTo(_sphere.center), _sphere.radius);   // inside the sphere (a room): treated as touching it
      px = Math.max(px, viewH * _sphere.radius / (d * tanHalf));   // pixel diameter of the bounding sphere
    }
    return px > 0 ? levelFor(e.info, Math.max(FIRST_MAX / 4, px * TEXEL_BIAS)) : null;   // null = not visible: keep what it has
  }

  /** Once per frame before rendering: uploads finished reads (<= perFrameBytes), re-evaluates wants every N frames, starts reads */
  update(camera, viewH = 720) {
    this.frame++;
    // 1. upload: hand finished levels to three (the actual GPU write happens when the frame renders)
    let used = 0;
    while (this.ready.length && (used === 0 || used + this.ready[0].bytes <= this.perFrameBytes)) {
      const r = this.ready.shift(), e = r.entry, t = e.texture;
      if (!this.entries.has(t)) continue;   // released while reading
      t.mipmaps = r.mips; t.image.width = r.mips[0].width; t.image.height = r.mips[0].height;
      t.onUpdate = () => { for (const m of r.mips) m.data = null; };   // after the GPU has the bytes the JS copy is dead weight (an in-place change re-reads the file)
      t.needsUpdate = true; e.top = r.top; used += r.bytes;
    }
    this.uploadedLastFrame = used;
    if (this.frame % this.every !== 0 && !this._dirty && this.ready.length === 0) return;
    this._dirty = false;
    // 2. wants
    cameraFrustum(camera, _frustum);   // the one camera frustum (engine core/base/math.js): it follows the camera's reversed depth, which native draws with
    const tanHalf = Math.tan((camera.fov ?? 50) * Math.PI / 360);
    let resident = this.residentBytes() + this.ready.reduce((s, r) => s + r.bytes, 0);
    const todo = [];
    for (const e of this.entries.values()) {
      const w = this._want(e, camera, viewH, tanHalf);
      if (w !== null) e.want = w;
      if (w !== null && w < e.top && !e.pending) todo.push({ e, gain: (e.top - w) * e.info.width });   // levels missing x texture size
    }
    // 3. over budget: unseen the longest first, back to the first small levels (a real read of a few KB, same path as an upgrade)
    if (resident > this.budgetBytes) {
      const victims = [...this.entries.values()].filter(e => e.top < e.first && !e.pending && e.seen < this.frame - this.every).sort((a, b) => a.seen - b.seen);
      for (const e of victims) {
        if (resident <= this.budgetBytes * 0.9) break;
        resident -= residentBytes(e.info, e.top) - residentBytes(e.info, e.first);
        this._read(e, e.first);
      }
    }
    // 4. start reads for the biggest gaps first, within the budget
    todo.sort((a, b) => b.gain - a.gain);
    let inFlight = [...this.entries.values()].filter(e => e.pending).length;
    for (const { e } of todo) {
      if (inFlight >= MAX_READS) break;
      const extra = residentBytes(e.info, e.want) - residentBytes(e.info, e.top);
      if (resident + extra > this.budgetBytes) continue;
      resident += extra; inFlight++;
      this._read(e, e.want);
    }
    if (this.completeFrame === null && this.ready.length === 0 && ![...this.entries.values()].some(e => e.pending || (e.want < e.top))) this.completeFrame = this.frame;
  }

  _read(e, top) {
    e.pending = true;
    readLevels(e.path, e.info, top).then(mips => {
      e.pending = false;
      this.ready.push({ entry: e, top, mips, bytes: mips.reduce((s, m) => s + m.data.byteLength, 0) });
    }, err => { e.pending = false; e.failed = err.message; });
  }

  /** Counts for describe: textures still below their wanted level, in flight, and the resident / full bytes */
  stats() {
    let pending = 0, short = 0, full = 0, resident = this.residentBytes();
    for (const e of this.entries.values()) { if (e.pending) pending++; if (e.want < e.top) short++; full += residentBytes(e.info, 0); }
    return { textures: this.entries.size, pending: pending + this.ready.length, lowOnly: short, residentBytes: resident, fullBytes: full, uploadedLastFrame: this.uploadedLastFrame, completeFrame: this.completeFrame };
  }
}
