// The per-frame step of engine.gfx.gi (render/gi.js): window move, batch start / advance, wind-down, the first-pass wait and the light-change wake-up. Mixed into Gi.prototype
// (gi.js), so `this` is the Gi.
import { GIPoolLight } from './giPoolNode.tsl.js';
import { GIPool } from './giPool.js';
import { TEXELS_PER_SPACING } from './giCover.js';
import { cameraFrustum } from '../core/base/math.js';
import { N, MAX_PASSES, brickBox, lightSignature, lightWakes, Brick } from './giBricks.js';
import { startBatch, advanceBatch, pickBatch } from './giBake.js';
import { resetExposure } from './exposureCore.js';

/** loading waits for the auto-placed bricks within this distance of the camera inside the view frustum (meters, same for every tier) to finish their first bake; bricks outside the frustum and farther ones are baked after play starts, on the per-frame budget (design §3) */
const LOAD_R = 24;

export const giFrameMethods = {
  _frame() {
    if (!this.e.renderer || !this._hostSettled) return;
    // the indirect light changed owner (a native path switch, or the first meshes brought the per-pixel GI): the auto bricks go or come with the next rebuild, which _windDown runs only when dirty
    if (this.autoLive !== this._autoWas) { this._autoWas = this.autoLive; this.dirty = true; }
    // No pool and nothing that needs one (no volume; auto off, held off by the ray path, or with no static caster to lay under yet, _needsPool): nothing to bake, so loading does not wait on gi:auto
    if (!this._needsPool()) {
      this._sync();
      this._autoReady?.();
      if (!this.autoOn) { this._hook?.remove(); this._hook = null; }   // auto on: wait here for the first caster or the switch back from the ray path
      return;
    }
    // No demand (no volume, auto not running) and no batch left to finish: wind down once (bricks and bake targets freed) and then do nothing. The pool and its light stay,
    // so the scene's light set does not change; the row (if the ray path just took auto away) goes with the one _sync.
    if (!this.list.length && !this.autoLive && !this.job) {
      if (this._row) this._sync();
      if (this.pool) {
        const p = /** @type {GIPool} */ (this.pool);
        this._windDown(p);
        // wound down for good (nothing left to rebuild, free or write): the frame hook goes too; a volume added later takes it back in _sync
        if (!this.dirty && p.empty && !this.indexDirty && !this.autoOn) { this._hook?.remove(); this._hook = null; }
      }
      return;
    }
    this._sync();
    if (!this._ensurePool()) return;
    const on = !(this._row && !this._row.on.value());
    /** @type {GIPoolLight} */ (this.light).dark = on && this.autoLive ? 1 : 0;   // covered empty-cell darkening runs only when auto-lay is live and gi.enabled is on
    this._statics?.sync();   // static casters that entered or left since the last frame: their bounds go to the cover's pending redraw (giLayout.js _watchStatics)
    const p = /** @type {GIPool} */ (this.pool);
    // Switched off: no window, no bake. The one rebuild after the switch (bounce back to zero in the display index) and the index write still run; on again, the
    // window is where the camera is by then and moveTo draws it as after a teleport.
    if (!on) {
      if (this.dirty) this._rebuild();
      if (this.indexDirty) this._writeIndex();
      this._resolveReady(p, true);
      return;
    }
    // auto placement just turned on (or ray tracing turned off): the buried counts were not drawn, so redraw the whole window once; nothing is drawn while it is off
    if (this._counting !== this.autoLive) { this._counting = this.autoLive; if (this._counting) p.cover.recount(); }
    const cam = this._cameraPosition(), origin = this._windowOrigin(p, cam);
    if (!origin.equals(p.window.origin)) { p.window.origin.copy(origin); this.dirty = true; }
    if (this.dirty) {
      const budget = this.e.time.stepping ? Infinity : (!this.e.ready || (this.autoLive && this._autoReady) ? 16 : Math.max(2, this.tierInfo.budgetMs));
      this._rebuild(budget, cam);
    }
    // the last brick is gone and no batch is running: release the bake target, the next batch builds it again (brick storage follows the pool, giPool.js says why)
    if (p.empty && !this.job && this._targets.length) this._freeBake();
    // window left edge = origin cell probe - half a texel = world texel 16·cell; first row of the buried counts = world row number of the lowest probe row of the origin cell
    p.cover.moveTo(p.window.origin.x * (N - 1) * TEXELS_PER_SPACING, p.window.origin.z * (N - 1) * TEXELS_PER_SPACING, p.window.origin.y * (N - 1));
    // one account for the frame's GI drawing (giBake.js Pace, credited by the frame hook): the cover's passes first (layering gates placement and snapping), then the capture.
    // Before ready the streaming still builds the world: static casters arriving then merge into one cover redraw that starts at ready (a streamed town drew its whole window dozens of times during its load otherwise)
    const account = this._pace;
    p.cover.advance(account, !this.e.ready);
    this._uploads();
    if (this.indexDirty) this._writeIndex();
    const seen = this._resolveReady(p, undefined, cam);
    if (p.cover.failed || this._compiling) return;   // the startup compile is still building the capture's programs (_compileCapture)
    if (this.job) { advanceBatch(this, account); return; }
    const sig = lightSignature(this.e.scene, this._sig, this.e.gfx.areas);
    this._relight(sig);
    const next = pickBatch(this, seen, cam);
    if (next) startBatch(this, next.bricks, structuredClone(sig), next.refine, account);   // a batch keeps its signature: its bricks compare against it later, so it is a copy, not the buffer
  },
  /** The frame with no demand (_frame): the one rebuild after the last volume left frees the bricks, then the index and the storage follow. @param {GIPool} p */
  _windDown(p) {
    this._counting = false;
    /** @type {GIPoolLight} */ (this.light).dark = 0;
    if (this.dirty) this._rebuild();
    if (p.empty && this._targets.length) this._freeBake();
    if (this.indexDirty) this._writeIndex();
    this._autoReady?.();   // nothing will lay auto bricks: the load does not wait for them
  },
  /** The volumes' ready promises, and the loading wait on the auto bricks (gi:auto): analysis landed and the rasterisation made with it (not dirty), the bricks in the first frame's view have their first pass.
   *  @param {GIPool} p @returns {(b: Brick) => boolean} the first-frame visibility test (_seenTest) */
  _resolveReady(p, unavailable = !!p.cover.failed, position = undefined) {
    if (unavailable) {
      for (const v of this.list) if (!v.isReady) v._ready();
      this._autoReady?.();
      return this._seenTest(position);
    }
    for (const v of this.list) if (!v.isReady && [...v.bricks].every(b => b.slot < 0 || b.onGpu || b.failed)) v._ready();
    const seen = this._seenTest(position);
    // the cover work queued up to ready must have landed (held invalidations included: the bricks they lay are part of the first view); taken once at ready, so streaming after it cannot postpone the wait
    const cover = this.e.ready ? (this._coverMark ??= p.cover.seq) : p.cover.seq;
    if (this._autoReady && (!this.autoLive || p.cover.at && !p.cover.pendingUpTo(cover) && !this.dirty && [...this.bricks.values()].every(b => b.owner || b.slot < 0 || b.onGpu || b.failed || !seen(b)))) {
      if (this.autoLive) resetExposure(this.e);
      this._autoReady();
    }
    return seen;
  },
  /**
   * bricks visible on the first frame: box inside the camera frustum and no farther than LOAD_R from the camera. Loading waits only for their first pass; bricks outside the frustum (behind, the room next door) are not shown on the first frame,
   * they are baked after play starts on the per-frame budget, and cells not baked yet before the view turns to them use the fallback for cells without a brick (occluded L0 x sky-visibility ratio: darker, no light leaks), faded in once baked.
   * the frustum does not cull bricks hidden behind a wall: a room within LOAD_R behind a wall is still waited for, better to wait too long than to miss one. @returns {(b: Brick) => boolean}
   */
  _seenTest(position = this._cameraPosition()) {
    const cam = this.e.camera, f = cameraFrustum(cam, this._frustum);
    return b => { const box = brickBox(b); return box.distanceToPoint(position) <= LOAD_R && f.intersectsBox(box); };
  },
  /** @internal Wake the baked bricks a light change reaches since their last bounce pass (lightWakes): the pass count starts again and one more refine is allowed under the new light.
   *  A brick already waiting keeps its place in the queue (served is not touched) @param {Map<number | string, any>} sig */
  _relight(sig) { for (const b of this.bricks.values()) if (b.baked && lightWakes(b.baked.sig, sig, b)) { b.pending = MAX_PASSES; b.sigPasses = 0; b.refinedSig = false; } },
  /** bake b at least k more passes, not beyond the passes this signature has left (design §11.4-3: each brick gets at most MAX_PASSES passes per signature, extending each other until used up) @param {Brick} b @param {number} k */
  _wake(b, k) { b.pending = Math.max(b.pending, Math.min(k, MAX_PASSES - b.sigPasses)); },
};
