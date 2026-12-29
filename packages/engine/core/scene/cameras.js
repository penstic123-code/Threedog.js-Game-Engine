// engine.cameras: virtual cameras with priority (design 2026-12-08-camera-design.md §3-§4, §7).
//   const h = engine.cameras.add(followRig({ distance: 4 }), { priority: 0 });  h.set({ priority: 10 });  h.rig;  h.remove()
// One entry per handle on the shared 'camera' stack (core/ops/holds.js, kind 'top', one stack per player): the highest priority is live, the latest among equals.
// The service writes the live rig's pose into the output camera (engine.camera) once per frame, blending from the camera that was live before.
// With no handle at all the service never touches engine.camera (a plain three.js game keeps it).
// Per frame, per player, in this order: the live rig's update (inside the pose-draw window of the object it follows), its pixelSnap, the display centre (view.focus),
// then the pose is written to the output camera. A game that writes engine.camera itself (with a handle present) becomes a manual camera of priority Infinity:
// the service leaves the camera alone and says so once (core/ops/owned.js); the same stack entry is what engine.view.manual('camera') makes.
// Frame order (core/engine/loop.js): the service runs after the onFrame callbacks and _animate and before the module frame hooks, so what reads the camera
// (prompts, markers, culling) sees this frame's pose. A cutscene must therefore move its shot from an onFrame callback, not from a module hook that runs later.
// Display centre and stream sources (design §6): each player's live camera is a stream source at its focus, with `cover` = the ground its view reaches (viewCover below), so what the
// picture shows is loaded; while a blend runs the camera that is leaving keeps its own source too, so the edge of the picture never empties. The local player's source sits at
// view.focus (also with no camera handle at all: a plain three.js game sets view.focus itself). A player without a body (a strategy view, no player at all) has its camera
// source simulate and carry colliders too: nothing else stands for it.
// A rig is a plain object { camera, update(dt, ctx), focus?(out), listener?(out) (where it hears from: out.position, out.quaternion; default the camera), heading?() (a held walking direction that overrides the camera's own), getView?() / setView?(v) (the view a switch carries:
// { yaw } is handed from the rig that leaves to the one that enters), enter?(), exit?(), save?(), load?(d) }; a rig factory (followRig(...)) returns a recipe
// { make(engine) } so a new playthrough can build a fresh rig from the same handle.
import * as THREE from 'three/webgpu';
import { codedError, coded } from '../base/errorHints.js';
import { reportError } from '../base/errors.js';
import { warnOnce } from '../base/validate.js';
import { ease as easing } from '../base/easing.js';
import { ownerArgs } from '../ops/sharedPoint.js';
import { defineOwned } from '../ops/owned.js';
import { cameraFocus, screenToGround } from './screenToGround.js';
import { viewCover } from './viewCoverage.js';
import { DEFAULT_PLAYER_ID, PRIORITY } from './viewDefaults.js';

/**
 * The priorities the engine's own cameras use (the everyday camera is 0, a game's aim camera or chase view picks its own above it): the one table recipe 07 prints.
 * Photo mode and a cutscene are shot rigs; pose is engine.dev.pose, above everything the game does
 */
export { PRIORITY };

const DEFAULT_BLEND = 0.5;   // seconds; the engine default when neither the handle nor cameras.blend says otherwise
const _q = new THREE.Quaternion(), _v = new THREE.Vector3(), _f = new THREE.Vector3(), _d = new THREE.Vector3();
const _earFrom = { position: new THREE.Vector3(), quaternion: new THREE.Quaternion() };
const LEVELS = { manual: "const h = engine.cameras.add(shotRig({ position, lookAt }), { priority: 100 }) (h.remove() gives it back)", back: "engine.view.manual('camera', false)",
  set: 'for a shake or offset, add it inside engine.onRender and put the saved pose back in engine.onRender(fn, { when: \'after\' }) (recipe 07 "Screen shake")' };

/**
 * A camera's view direction on the XZ plane, unit length: the one definition of "forward" (engine.cameras.forward / right). A camera looking almost straight down
 * uses its up vector for screen-up; fallback when even that is flat
 * @param {THREE.Camera} camera @param {{ x: number, z: number }} [fallback]
 */
export function viewForward(camera, fallback = { x: 0, z: -1 }) {
  camera.getWorldDirection(_d);
  if (Math.hypot(_d.x, _d.z) < 0.05) _d.set(0, 1, 0).applyQuaternion(camera.getWorldQuaternion(_q));
  const l = Math.hypot(_d.x, _d.z);
  return l < 1e-4 ? { x: fallback.x, z: fallback.z } : { x: _d.x / l, z: _d.z / l };
}

/** The fov of the perspective view: while a rig's orthographic camera is the output, that is the perspective camera it stands in for @param {any} e @returns {number | undefined} */
export { lensFov } from './view.js';

/** Hand everything a camera carries that its class does not decide to the next one, and make it engine.camera @param {any} e @param {any} to */
function swapCamera(e, to) {
  const from = e.camera;
  // Pose, up and zoom belong to the destination. An orthographic rig is itself the output.
  to.near = from.near; to.far = from.far; to.layers.mask = from.layers.mask;
  to.updateProjectionMatrix();
  if (from.parent) { from.parent.add(to); from.removeFromParent(); }
  if (from.children.length) to.add(...from.children);   // what a game hung on the camera stays on the view
  e.camera = to;
}

/** One virtual camera. Created by cameras.add; the stack entry's value is this object */
class Handle {
  constructor(svc, id, recipe, rig, o) {
    // the service, the recipe, the rig and the stack entry are not data: hidden from enumeration so describe().shared (the stack holds the handle as its value), JSON and walkers
    // see only id, name, player, priority, blend and never reach the engine through them
    const hidden = v => ({ value: v, writable: true, enumerable: false, configurable: true });
    Object.defineProperties(this, { _svc: hidden(svc), _recipe: hidden(recipe), rig: hidden(rig), _h: hidden(null) });   // _h: the stack entry's handle
    this.id = id; this.name = o.name ?? null; this.player = o.player; this.priority = o.priority ?? 0; this.blend = o.blend ?? null;
  }
  /** Change the priority (or the blend seconds) without removing the camera: { priority?, blend? } */
  set(o) {
    if (!this._svc._all.has(this)) return this;
    // Only a priority asks for a place on the stack: a blend change must not reorder equals.
    const { priority, blend } = this;
    if (o.blend !== undefined) this.blend = o.blend;
    if (o.priority !== undefined) {
      this.priority = o.priority;
      try { this._svc._push(this); }
      catch (err) { this.priority = priority; this.blend = blend; throw err; }
    }
    return this;
  }
  /** Take the camera out; the next one on the stack becomes live (with its own blend) */
  remove() { this._svc._remove(this); }
}

export class Cameras {
  /** @param {any} engine */
  constructor(engine) {
    /** @internal */ this.engine = engine;
    /** Default blend seconds of a camera that becomes live (a handle's own `blend` wins) */
    this.blend = DEFAULT_BLEND;
    this._n = 0; this._fovAsked = null; this._all = new Set(); this._owned = null; this._home = null; this._fresh = true; this._manual = null;
    this._live = new Map();   // player -> { handle, from?: blend record { pos, quat, fov, t, dur, ease, k, rig, focus, src } }
    this._srcs = new Map();   // another player's (not the local one's) live-camera source: player -> { src, focus }
    this._part = engine.saves?.define('cameras', {
      scope: 'local',
      notAtomic: 'the view is output: no game rule reads it, and a rollback must not move the camera',
      save: () => Object.fromEntries([...this._all].filter(h => h.name && h.rig.save).map(h => [h.name, h.rig.save()])),
      load: d => {
        for (const [n, s] of Object.entries(d ?? {})) {
          const h = [...this._all].find(x => x.name === n);
          if (h?.rig.load) h.rig.load(s);
          else warnOnce(coded('camera-save-name', `cameras: the save has a view for '${n}', but no camera with that name was added, so it is ignored`), `camera-save:${n}`);
        }
      },
    });
  }
  /** @internal The ordinary output source is also used when a rig drives the local view. */
  _startSources(source) { this._view = source; }
  _stack() { return this.engine.mod.get('camera'); }
  _pid(p) { return p ?? this.engine.players?.localId ?? DEFAULT_PLAYER_ID; }

  /**
   * Add a camera. rig: an object following the rig contract, or what a rig factory returns (followRig(...)). Returns a handle { rig, set(), remove() }.
   * @param {any} rig @param {{ priority?: number, player?: string, blend?: number | { seconds?: number, ease?: any }, name?: string }} [opts]
   */
  add(rig, opts = {}) {
    const h = this.addOwn(rig, opts);
    this.engine._runtime.adopt(h);   // a camera the game added in play leaves with the playthrough; one added in boot is set-up (session.js scope)
    return h;
  }
  /** @internal add() for the engine's own cameras (photo, ride, cutscene, pose): they end with their owner, not with the playthrough */
  addOwn(rig, opts = {}) {
    const o = ownerArgs(opts, undefined).opts;
    if (!rig || (!rig.make && !rig.camera)) throw codedError('camera-option', `engine.cameras.add(rig): rig is an object with a three camera ({ camera, update }) or a rig factory's result such as followRig({ ... }), got ${rig}`);
    this._stack()._priority(o.priority);
    const recipe = rig.make ? rig : null, built = recipe ? recipe.make(this.engine) : rig;
    if (!built?.camera?.isCamera) throw codedError('camera-option', 'engine.cameras.add(rig): rig.camera must be a THREE.PerspectiveCamera or THREE.OrthographicCamera');
    const pid = this._pid(o.player), h = new Handle(this, `cam${++this._n}`, recipe, built, { ...o, player: pid });
    this._all.add(h);
    try { this._own(); this._push(h); }
    catch (err) { this._all.delete(h); if (recipe) this._exit(built); throw err; }
    return h;
  }
  /** @internal The output camera's ownership record, made with the first handle: a pure three.js game has none, so engine.camera is never checked there */
  _own() {
    if (this._owned) return;
    const e = this.engine, cam = e.camera;
    this._home = cam.isPerspectiveCamera ? cam : null;
    this._owned = defineOwned(e, { id: 'camera', part: 'view', key: 'camera', levels: LEVELS, scope: 'always', objects: [cam, cam.position, cam.quaternion],   // a pose written onto the camera has no handle: the playthrough that ends hands it back, a title's too
      read: () => { const { position: p, quaternion: q } = e.camera; return [p.x, p.y, p.z, q.x, q.y, q.z, q.w]; },
      // a direct write or manual('camera') is one stack entry of priority Infinity (the world keeps loading where the camera looks, _frame), so describe().cameras sees every takeover alike
      onChange: o => {
        if (o.mode === 'engine') { this._manual?.remove(); this._manual = null; }
        else if (!this._manual) this._manual = this._stack().take({ owner: `manual:${o.by}`, id: this._pid(), priority: Infinity, value: { owner: `manual:${o.by}` } });
      } });
  }
  /** @internal (re)take the stack entry: the same owner again replaces its entry and becomes the newest among equals */
  _push(h) {
    h._h = this._stack().take({ owner: h.id, id: h.player, priority: h.priority, value: h });
  }
  /** @internal */
  _remove(h) {
    if (!this._all.delete(h)) return;
    this.engine._runtime.release(h);
    h._h?.remove(); h._h = null;   // a live rig's exit() is _switch's, on the next frame (one exit per leave, blended or not)
  }

  /** Is this three.js camera one a rig owns (the output camera may be one: its far stays the view range's, view.js) @param {any} camera */
  isRigCamera(camera) { for (const h of this._all) if (h.rig.camera === camera) return true; return false; }
  /** Is this rig the live camera of some player (a rig asks before it locks the mouse) */
  isLive(rig) { for (const L of this._live.values()) if (L.handle?.rig === rig) return true; return false; }
  /** @internal A rig placed the output camera outside its update: the engine's own write, not a game's (modules/camera/common.js rigPlaced) */
  placed(rig) { if (rig.camera === this.engine.camera) this._owned?.mark(); }   // only the output camera itself: a rig that is not live writes nothing the game could mistake
  /** Unit direction (x, z) the player's screen points up, from the output camera: what walking and aiming read. Default the local player */
  forward(player) { return this.live(player)?.rig?.heading?.() ?? viewForward(this._cameraOf(player)); }
  /** Unit direction (x, z) the player's screen points right */
  right(player) { const f = this.forward(player); return { x: -f.z, z: f.x }; }
  /** The ground point under a screen point (ndc -1..1) of the player's output camera, or null */
  screenToGround(ndcX, ndcY, player) { return screenToGround(this.engine, ndcX, ndcY, { camera: this._cameraOf(player) }); }
  /** The camera a player looks through: the output camera for the local one, the live rig's own camera for another player, engine.camera when that player has none */
  _cameraOf(player) { return this.output(player) ?? this.live(player)?.rig.camera ?? this.engine.camera; }
  /** The handle live for a player (the target while blending); default the local player. null when none */
  live(player) { return this._stack().value(this._pid(player)) ?? null; }
  /** The player's output camera: the one the picture shows. Single screen for now: engine.camera */
  output(player) { return this._pid(player) === this._pid() ? this.engine.camera : null; }
  /** Every camera on a stack: [{ name, player, priority, live, blending }] */
  list() {
    return [...this._all].map(h => { const L = this._live.get(h.player);
      return { name: h.name ?? h.id, player: h.player, priority: h.priority, live: L?.handle === h, blending: L?.handle === h && !!L.from }; });
  }

  /**
   * @internal The listeners the audio places positional voices against: each live player's rig declares one (rig.listener(out) fills { position, quaternion }),
   * else it is that player's camera (the output camera for the local player: engine.camera also when a game moves it or no camera was added). Pooled, valid until the next call
   * @returns {{ position: THREE.Vector3, quaternion: THREE.Quaternion }[]}
   */
  _listeners() {
    const pool = this._earPool ??= [], ears = this._ears ??= [], local = this._pid();
    let n = 0;
    ears.length = 0;
    const next = () => { const ear = pool[n++] ??= { position: new THREE.Vector3(), quaternion: new THREE.Quaternion() }; ears.push(ear); return ear; };
    const fromCamera = (cam, ear) => { cam.updateWorldMatrix(true, false); cam.getWorldPosition(ear.position); cam.getWorldQuaternion(ear.quaternion); };
    const rigEar = (rig, ear) => { if (rig.listener) rig.listener(ear); else fromCamera(rig.camera, ear); };
    for (const [pid, L] of this._live) {
      const ear = next(), rig = L.handle?.rig, b = L.from;
      if (b && (rig?.listener || b.rig.listener)) {   // a declared listener moves with the blend, like the picture (one that is the camera already does, being the output)
        rigEar(rig, ear); rigEar(b.rig, _earFrom);
        ear.position.lerpVectors(_earFrom.position, ear.position, b.k); ear.quaternion.slerpQuaternions(_earFrom.quaternion, ear.quaternion, b.k);
      } else if (rig?.listener) rig.listener(ear); else fromCamera(pid === local ? this.engine.camera : rig?.camera ?? this.engine.camera, ear);
    }
    if (!this._live.has(local)) fromCamera(this.engine.camera, next());
    return ears;
  }

  /**
   * @internal The cameras the picture is drawn from: the output camera (engine.camera) for the local player and each other live player's rig camera
   * (split screen). A distance LOD shared by every view takes the nearest of them, so no player's view gets a coarser level than its own distance asks.
   * Pooled, valid until the next call @returns {THREE.Camera[]}
   */
  renderCameras() {
    const out = this._viewCams ??= [], local = this._pid();
    out.length = 0; out.push(this.engine.camera);
    for (const [pid, L] of this._live) { const cam = L.handle?.rig?.camera; if (pid !== local && cam && !out.includes(cam)) out.push(cam); }
    return out;
  }

  /** @internal Per frame: the live camera of each player updates and its pose is written into the output camera, blended from the previous one */
  _frame(dt) {
    if (this._view) this._body(this._view, this._pid());   // before the early return: a game with no camera handle still has its view source
    if (!this._all.size && !this._live.size) return;   // no handle and nothing left to hand back
    const e = this.engine, stack = this._stack(), local = this._pid();
    if (this._local !== local) {
      this._srcs.get(local)?.src.remove(); this._srcs.delete(local);
      if (this._local != null) {
        const old = this._live.get(this._local);
        if (old?.from) this._blend(old, null);
        this._cover(local); this._askFov(null);
        if (this._manual) {
          const owner = this._manual.owner;
          this._manual.remove();
          this._manual = stack.take({ owner, id: local, priority: Infinity, value: { owner } });
        }
      }
      this._local = local;
    }
    if (!this._fresh) this._owned.check();   // a write since the last frame: the game took the camera (manual entry below)
    for (const pid of new Set([...this._all].map(h => h.player).concat([...this._live.keys()]))) {   // a player whose last camera was just removed is still here: its fov goes back
      const top = stack.value(pid) ?? null, h = top?.rig ? top : null, L = this._live.get(pid) ?? { handle: null, from: null };
      if (h !== L.handle && !this._switch(pid, L, h)) continue;
      if (!h) {   // held by someone else (a manual camera): nothing of ours is written, and it is re-recorded when it ends
        if (pid === local) { this._fresh = true; if (top) e.view.focus.copy(this._focusOf(e.camera, _f)); }   // the camera the game moves: the world loads where it looks, every frame
        continue;
      }
      // An orthographic rig doubles as output. Start its next update from the target, not the previous interpolation.
      if (L.from?.target && !this._manual) this._restoreRig(L);
      if (!this._run(h, dt, pid) || (pid !== local && !this._view)) continue;
      const d = pid === local ? null : this._display(pid);
      this._focusRig(h.rig, d?.focus ?? e.view.focus);   // where the view loads (terrain, models); the simulation centres are the players' bodies
      if (this._view) (d?.src ?? this._view).cover = viewCover(h.rig.camera, d?.focus ?? e.view.focus, e.camera.far);
      if (d) this._body(d.src, pid);
      if (L.from?.src) this._tickFrom(L.from, pid);
      if (pid !== local) continue;
      this._write(h, L, dt);
      this._owned.mark(); this._fresh = false;
    }
  }
  /** A rig's display centre into out: its own focus(out), else where the screen centre meets the ground */
  _focusRig(rig, out) { if (rig.focus) rig.focus(out); else this._focusOf(rig.camera, out); return out; }
  /** Another player's camera source, made with its first live camera (the local one is this._view) */
  _display(pid) {
    let d = this._srcs.get(pid);
    if (!d) { const focus = new THREE.Vector3(); this._srcs.set(pid, d = { focus, src: this.engine.stream._addSource(focus, { name: `camera:${pid}`, physics: false }) }); }
    return d;
  }
  /** A camera source stands for a player with no body: it then simulates and has colliders, the only thing that does (a player with a body has its own source) */
  _body(src, pid) {
    const none = this.engine.players?.get(pid)?.body == null;
    if (src.simulate !== none) { src.simulate = src.physics = none; this.engine.stream._version++; }
  }
  /** The leaving camera's source, kept for the length of a blend: focus and cover from its own rig */
  _tickFrom(b, pid) {
    this._focusRig(b.rig, b.focus);
    b.src.cover = viewCover(b.rig.camera, b.focus, this.engine.camera.far);
    this._body(b.src, pid);
  }
  /** No live camera: the source asks for nothing beyond its loaders' own ranges, and another player's source goes */
  _cover(pid) {
    if (!this._view) return;
    if (pid === this._pid()) this._view.cover = 0;
    else { this._srcs.get(pid)?.src.remove(); this._srcs.delete(pid); }
  }
  /** @internal Set a blend record (null ends it): its camera source goes with it */
  _blend(L, b) {
    if (L.from?.target && !this._manual) this._restoreRig(L);
    L.from?.src?.remove(); L.from = b;
  }
  _restoreRig(L) {
    const target = L.from.target, cam = target.camera;
    cam.position.copy(target.pos); cam.quaternion.copy(target.quat);
  }
  /** Where the screen centre meets the ground (the rig declared no focus): the camera's own position when it looks away from the ground */
  _focusOf(camera, out) { return cameraFocus(this.engine, camera, out); }
  /** @returns {boolean} false when the rig threw and was removed */
  _run(h, dt, pid) {
    const e = this.engine, rig = h.rig;
    e.characters?.carryRiders?.();   // a platform moved this frame: the rider goes with it first, so no rig reads last frame's position
    try {
      e._poses.around(rig.target ?? null, () => rig.update?.(dt, { input: e.players?.get(pid)?.input ?? e.input, player: pid, engine: e }));   // the rig follows what is drawn this frame
      rig.pixelSnap?.apply();   // rounds what the rig decided, whichever rig it is
      return true;
    } catch (err) {   // a rig that throws is dropped: the next camera takes over (no black screen, no stuck frame)
      warnOnce(coded('camera-rig-failed', `cameras: the camera '${h.name ?? h.id}' threw in update and was removed: ${err?.message ?? err}`), `camera-throw:${h.id}`);
      h.remove();
      return false;
    }
  }
  /** @internal live camera changed: exit the old, enter the new, start a blend from what the output camera shows now */
  _switch(pid, L, h) {
    const out = this.output(pid);
    let yaw;
    if (L.handle) {
      try { yaw = L.handle.rig.getView?.()?.yaw; }
      catch (err) { reportError(this.engine, err, 'camera.getView', { soft: true }); }
      this._exit(L.handle.rig);
    }
    if (h && !this._enter(h, yaw)) {
      this._clearLive(pid, L);
      return false;
    }
    const secs = !h ? 0 : typeof h.blend === 'object' && h.blend ? h.blend.seconds ?? this.blend : h.blend ?? this.blend;
    // a perspective <-> orthographic change has no meaningful in-between: a cut
    const same = L.handle && h && L.handle.rig.camera.isOrthographicCamera === h.rig.camera.isOrthographicCamera;
    const rig = L.handle?.rig;
    this._blend(L, out && rig && same && secs > 0 ? { pos: out.position.clone(), quat: out.quaternion.clone(), fov: out.fov, t: 0, k: 0, dur: secs, ease: typeof h.blend === 'object' && h.blend?.ease ? h.blend.ease : 'inOutCubic',
      rig, focus: new THREE.Vector3(), src: null } : null);
    if (L.from && this.engine.stream) { L.from.src = this.engine.stream._addSource(L.from.focus, { name: 'camera:from', physics: false }); this._tickFrom(L.from, pid); }
    L.handle = h; this._live.set(pid, L);
    if (!h) this._clearLive(pid, L);
    else if (pid === this._pid()) this._fovAsked = undefined;
    return true;
  }
  _clearLive(pid, L) {
    this._blend(L, null); this._live.delete(pid); this._cover(pid);
    if (this.output(pid)) this._askFov(null);
  }
  _enter(h, yaw) {
    try {
      if (typeof yaw === 'number') h.rig.setView?.({ yaw });
      h.rig.enter?.();
      return true;
    } catch (err) {
      this._exit(h.rig); h.remove();
      reportError(this.engine, err, 'camera.enter', { soft: true });
      return false;
    }
  }
  /** The live rig's own fov as one engine-layer entry of the shared base fov (the player's slider and the game's entries sit above it); null gives it back. Only a change is written */
  _askFov(v) {
    if (v === this._fovAsked) return;
    this._fovAsked = v;
    if (v == null) this.engine.mod.get('view.fov.base').release('camera');
    else this.engine.mod('view.fov.base', { owner: 'camera', layer: 'engine', set: v });
  }
  _write(h, L, dt) {
    const e = this.engine, src = h.rig.camera;
    // an orthographic rig's own camera is the output (there is no way to blend into a perspective one); a perspective rig draws through the engine's own camera
    const want = src.isOrthographicCamera ? src : e.camera.isPerspectiveCamera ? e.camera : this._home ??= new THREE.PerspectiveCamera(src.fov, e.camera.aspect, e.camera.near, e.camera.far);
    const swapped = want !== e.camera;
    if (swapped) swapCamera(e, want);
    const dst = e.camera;
    src.updateMatrixWorld(true);
    // the fov the rig asks for goes through the shared base fov (a slider or a game entry can sit above it); the output shows that value, blended on a switch
    if (!dst.isOrthographicCamera) this._askFov(h.rig.fov ?? null);
    if (dst !== src) { dst.position.copy(src.position); dst.quaternion.copy(src.quaternion); }   // near / far / aspect stay the view's (view.far.base, the canvas)
    const fov = dst.isOrthographicCamera ? null : e.mod.get('view.fov.base').value();
    if (swapped && fov != null) e._oFov.drive(fov);   // the perspective camera coming back shows the base fov, not the one it left with
    const b = L.from;
    if (b) {
      if (src === dst) {
        const target = b.target ??= { camera: src, pos: new THREE.Vector3(), quat: new THREE.Quaternion() };
        target.pos.copy(src.position); target.quat.copy(src.quaternion);
      }
      b.t += dt; const k = b.k = easing(b.ease)(Math.min(1, b.t / b.dur));
      dst.position.lerpVectors(b.pos, _v.copy(src.position), k);
      dst.quaternion.slerpQuaternions(b.quat, _q.copy(src.quaternion), k);
      if (b.t >= b.dur) this._blend(L, null);
      if (b.fov != null && fov != null) e._oFov.drive(b.fov + (fov - b.fov) * k);
    }
    dst.updateMatrixWorld(true);
  }

  /**
   * @internal A load's parts are in, its afterLoad hooks are next (saveApply.js): say where the view of the loaded state looks before anything builds for it.
   * The world's afterLoad on a halted engine builds now, nearest the stream sources first, and the local camera source sits at view.focus, which only a frame
   * writes; without this it still held the last frame of the game being replaced, so a new game built (and added physics bodies) in another order than a fresh page.
   * whole (session newGame / load / quit): a handle made from a factory gets its new playthrough's rig built here, not switched in (_sessionStart does that once
   * the load succeeded), and that rig gives the focus and cover. A rig that was never placed runs its first update now with dt 0, as a fresh page's first
   * frame does, so its focus is where it will look. Not whole (saves.load): the rigs stay, and the live one gives the focus from the loaded state.
   * Returns { drop() } for a failed load: the prepared rigs let go (exit()), the focus and cover go back.
   * shortcut: the focus comes from the stack's top now, which may be a camera the old playthrough added and the reclaim after afterLoad removes; upgrade when such a game shows a build-order difference
   */
  _prepareSession(whole) {
    const e = this.engine, focus = e.view.focus.clone(), cover = this._view?.cover, next = new Map(), pid = this._pid();
    const drop = () => {
      if (whole && this._next !== next) return;
      if (whole) this._next = null;
      try { for (const r of next.values()) this._exit(r); }
      finally { e.view.focus.copy(focus); if (this._view) this._view.cover = cover; }
    };
    if (whole) this._next = next;
    try {
      if (whole) for (const h of this._all) {
        if (!h._recipe) continue;
        const view = h.name ? h.rig.save?.() : null, rig = h._recipe.make(e);
        next.set(h, rig);   // load or focus can throw, so take responsibility for cleanup first
        if (view != null) rig.load?.(view);
      }
      const top = this.live(pid), rig = top?.rig ? next.get(top) ?? top.rig : null;
      if (rig) {
        if (next.has(top)) {
          try { e._poses.around(rig.target ?? null, () => rig.update?.(0, { input: e.players?.get(pid)?.input ?? e.input, player: pid, engine: e })); }
          catch { /* the frame runs it again and drops the camera if it still throws (_run) */ }
        }
        this._focusRig(rig, e.view.focus);
        if (this._view) this._view.cover = viewCover(rig.camera, e.view.focus, e.camera.far);
      }
      return { drop };
    } catch (err) { drop(); throw err; }
  }
  /** A faulty exit must not strand other cameras or interrupt a state rollback. */
  _exit(rig) {
    try { rig?.exit?.(); }
    catch (err) { reportError(this.engine, err, 'camera.exit', { soft: true }); }
  }
  /** @internal New playthrough: a handle made from a factory switches to the rig _prepareSession built for it (the handle stays); a rig object given directly stays as it is */
  _sessionStart() {
    const next = this._next ?? new Map();
    this._next = null;
    for (const [h, rig] of next) {
      if (!this._all.has(h)) { this._exit(rig); continue; }   // removed while the load ran: its new rig is never used
      const live = this._live.get(h.player)?.handle === h;
      if (live) this._exit(h.rig);
      h.rig = rig;
      if (live && !this._enter(h)) this._clearLive(h.player, this._live.get(h.player));
    }
  }

  /** @internal describe().cameras */
  describe() { return { stack: this.list(), blend: this.blend }; }
  /** @internal describe().camera: what the live rig of the local player says about itself (rig.describe(): its kind, shot, mouse lock, pixel snap) */
  liveState() { return this.live()?.rig?.describe?.() ?? {}; }
}
