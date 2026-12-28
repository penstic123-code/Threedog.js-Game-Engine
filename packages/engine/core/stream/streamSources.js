// Stream sources (internal half of engine.stream): the places the world must be loaded around (the streaming-source idea of Unreal World Partition).
// Every distance-based loader reads this list and nothing else: stream entries, world models (present), terrain chunks and rigid-body terrain colliders (hlod is drawing, not loading: it follows the render camera, core/assets/assetLod.js viewDistance).
// Who adds them: a player with a body (core/ops/players.js: physics + simulate) and the live camera of each player (core/scene/cameras.js: its display centre
// with the ground the view covers, no physics unless the player has no body). A game adds its own: a base to simulate around, a far view.
//   const s = engine.stream.addSource([800, 0, 300], { radius: 64 }); await s.whenReady; ... s.remove();
//   await engine.stream.teleport([800, 0, 300], { move: p => camera.position.fromArray(p) });
// Display, physics and world data are three separate things: a source decides what is shown and what has colliders; world records are never deleted by unloading,
// and near / far simulation follows the sources with simulate: true (recipe 16). Readiness is per source: each loader registers a check with addReadyCheck.
import { xzOf } from '../base/math.js';
import { codedError } from '../base/errorHints.js';
import { fmt } from '../base/validate.js';

function reachMeters(m, name) {
  if (name === 'radius' && m === null) return null;
  if (!(m >= 0 && Number.isFinite(m))) throw codedError('stream-option', fmt(SOURCE_STRINGS[name], { got: String(m) }));
  return m;
}

const removedError = s => codedError('stream-removed', fmt(SOURCE_STRINGS.removed, { name: s.name }));

export const SOURCE_KEYS = ['radius', 'detail', 'physics', 'simulate', 'cover', 'until', 'name'];
export const SOURCE_STRINGS = {
  detail: 'stream.addSource(): detail must be \'full\' (models, stream entries, physics) or \'simple\' (terrain only), got {got}',
  cover: 'stream.addSource(): cover is a number of meters >= 0, got {got}',
  radius: 'stream.addSource(): radius is null or a finite number of meters >= 0, got {got}',
  removed: 'stream source "{name}" was removed before it was ready (remove(), its until, or engine.dispose()); nothing waits for it any more',
  abandoned: 'stream.teleport(): the scene or active state changed before the trip to ({x}, {z}) could commit',
  timeout: 'stream.teleport(): the destination ({x}, {z}) was not ready after {t} s; still waiting on: {checks}. The move callback was not called',
};

/** One stream source (returned by engine.stream.addSource) @internal */
export class Source {
  constructor(stream, position, o) {
    /** @internal */ this.stream = stream;
    /** @internal */ this.pos = position;
    /** Label shown in describe and errors @type {string} */ this.name = o.name ?? 'source';
    /** @internal */ this._radius = reachMeters(o.radius ?? null, 'radius');
    /** 'full' or 'simple' @type {'full' | 'simple'} */ this.detail = o.detail ?? 'full';
    /** Whether colliders are built around it @type {boolean} */ this.physics = o.physics ?? this.detail === 'full';
    /** Whether the world's near / far simulation is measured from it (a player's body, a base); the world simulates around every such source @type {boolean} */ this.simulate = o.simulate ?? false;
    /** @internal */ this._cover = reachMeters(o.cover ?? 0, 'cover');
    /** Current horizontal position (refreshed by every list call) @type {number} */ this.x = 0;
    /** @type {number} */ this.z = 0;
    /** @internal */ this.age = 0;
    /** @internal */ this._ready = false;
    /** @internal */ this._waiters = [];
    /** @internal */ this.removed = false;
    this.until = o.until ?? null;
    if (typeof this.until?.then === 'function') this.until.then(() => this.remove(), () => this.remove());
    this.sync();
  }
  /** A finite cap on each loader's range, null to use its own range. @type {number | null} */
  get radius() { return this._radius; }
  set radius(m) { if (m !== this._radius) { this._radius = reachMeters(m, 'radius'); this._invalidate(); } }
  /** @internal A stationary source with a changed footprint still needs a new loading pass. */
  _invalidate() { this._ready = false; this.stream._version++; this.stream._dirty = true; }
  /** Meters of ground the source must show, from its position: every loader's range is at least this (a camera source: the ground its view covers); radius still caps it. Changing it makes the loaders look again @type {number} */
  get cover() { return this._cover; }
  set cover(m) { if (m !== this._cover) { this._cover = reachMeters(m, 'cover'); this._invalidate(); } }
  /** @internal Read the live position (an Object3D / Vector3 that moves, or a function) */
  sync() { const p = typeof this.pos === 'function' ? this.pos() : this.pos; [this.x, this.z] = xzOf(p); return this; }
  /** Everything this source asks for is loaded (checked once per frame, at the end of the frame) @type {boolean} */
  get ready() { return this._ready; }
  /** Promise that resolves when ready becomes true @type {Promise<void>} */
  get whenReady() {
    if (this.removed) return Promise.reject(removedError(this));
    if (this._ready) return Promise.resolve();
    return new Promise((res, rej) => { this._waiters.push({ res, rej }); });
  }
  /** @internal settle every waiter: resolve, or reject with err */
  _settle(err) { for (const w of this._waiters.splice(0)) if (err) w.rej(err); else w.res(); }
  /**
   * Move the source (a live Object3D / Vector3, a function returning a position, or a fixed one); ready is checked again
   * @example photoSource.at(photoCamera)
   * @param {any} position
   * @returns {this}
   */
  at(position) {
    if (this.removed) throw removedError(this);
    const [x, z] = xzOf(typeof position === 'function' ? position() : position);
    this.pos = position; this.x = x; this.z = z; this.age = 0; this._invalidate();
    return this;
  }
  /** A loader's range for this source: the loader's own range or the cover when that is larger, capped by the source radius @param {number} range @returns {number} */
  reach(range) { const r = Math.max(range, this._cover); return this.radius == null ? r : Math.min(this.radius, r); }
  /** Stop loading for this source (what nobody else asks for unloads) @returns {void} */
  remove() {
    if (this.removed) return;
    this.removed = true; this._ready = false; this.stream.engine._runtime.release(this); this.stream._sources.delete(this); this.stream._version++;
    this._settle(removedError(this));   // an await on whenReady never hangs
  }
}
