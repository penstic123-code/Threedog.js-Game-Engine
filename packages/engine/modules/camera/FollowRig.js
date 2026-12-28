// Third-person follow rig: drag (or pointer lock) to rotate, wheel to zoom, stays out of the terrain, smooth follow,
// optional shoulder offset and lock-on framing.
//   const h = engine.cameras.add(followRig({ distance: 4 }));   h.rig.setView({ yaw: 1 });   h.remove();
// It follows the body of the handle's player (or opts.target). yaw is which side of the focus the camera sits on: camera = focus + (sin yaw, cos yaw) * distance,
// so it looks along -(sin yaw, cos yaw). To see a character facing angle f from behind, yaw = f + PI.
// Ground (option `ground`): 'raise' lifts a camera that would sink below the ground (the view direction changes: you cannot look up from flat ground);
//   'shorten' pulls the camera along the arm toward the target instead (the view direction stays, so a negative minPitch really looks up); 'none' leaves it;
//   a function (facts) => position | null decides. Default: 'shorten' when minPitch < 0, else 'raise' (what older games were tuned for).
// Game-driven view: setView({ yaw, pitch, distance }) / getView(); mouseLook: false stops the built-in mouse / stick look so the game owns yaw and pitch.
// Axes (option `follow`): { x, y, z } booleans, default all true. A false axis keeps the value the body had when the rig took it (a side-scroller that follows only x, a camera that does not bob with the ground);
//   the rig reads the body as drawn this frame (blended between fixed steps), so a held-axis camera is as smooth as a full one at any frame rate. The held values are part of the rig's save.
// Floors overhead (layered ground: a cellar, a room with a storey above, under a bridge): the arm is pulled in like by a wall, so the camera stays ceilingClearance
//   below the walk surface of any floor above the player's own. The ground knows walk surfaces only, not how thick a floor is: ceilingClearance covers the slab and the near plane.
// Close-up: when the camera ends up nearer than hideTargetNear to the look point (wall, ground), the followed object is hidden from the camera (shadow stays).
// Other rigs: firstPersonRig, fixedRig, topDownRig, shotRig. Several can be added; the highest priority is live (engine.cameras).
import * as THREE from 'three/webgpu';
import { RigBase, HIDE_RIG, clickToLock, releaseLock, inRange, lookGain } from './common.js';
import { fitOrtho, perspectiveFor } from '../../core/scene/view.js';
import { rigPixelSnap, checkPixelView } from './pixelSnap.js';
import { codedError } from '../../core/base/errorHints.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { wrapAngle } from '../../core/base/math.js';

const GROUND = ['raise', 'shorten', 'none'];
// Samples along the arm (ground: 'shorten', floors overhead). 0.2 m: narrower than this the ground height rarely has a feature that blocks the view (posts and walls are colliders,
// handled by the occlusion pull-in). 160 samples (one or two surface() each, every frame) keep full spacing up to a 32 m arm.
const ARM_STEP = 0.2, ARM_MAX = 160;
const AXES = ['x', 'y', 'z'];
/** The follow option as { x, y, z } booleans: null = all; a key that is not an axis throws */
function followAxes(f) {
  if (f == null) return { x: true, y: true, z: true };
  const bad = Object.keys(f).filter(k => !AXES.includes(k));
  if (bad.length) throw codedError('camera-option', `followRig({ follow }): unknown axis ${bad.map(k => `'${k}'`).join(', ')}; use { x, y, z } booleans`);
  return { x: f.x ?? true, y: f.y ?? true, z: f.z ?? true };
}
const DISTANCE = ['minDistance', 'maxDistance'], PITCH = ['minPitch', 'maxPitch'];

class FollowRig extends RigBase {
  /** yaw/pitch initial angles (yaw: see the top of this file); distance (min/max zoom range); height how high on the character to look; smoothing follow smoothness;
   *  minPitch/maxPitch pitch range; zoomStep zoom ratio per wheel notch; groundClearance lowest camera height above the ground;
   *  ceilingClearance how far the camera stays below the walk surface of a floor above the player's own (that floor's thickness plus room for the near plane);
   *  shoulder meters to the right of the target the camera aims (over-the-shoulder; negative = left shoulder, 0 = centered);
   *  pointerLock click locks the mouse (no dragging; the press that locks is swallowed, swallowLockClick: false delivers it);
   *  size world units of view height: given, the camera is orthographic (the wheel then changes size, clamped to the min/max distance ratio); target an object (or () => object) to follow instead of the player's body;
   *  fov the field of view (left out: the scene's base view);
   *  ground 'raise' | 'shorten' | 'none' | fn (see the top of this file); mouseLook false = the game drives yaw / pitch (setView);
   *  follow { x, y, z } which axes of the body the camera follows (default all; a false one stays where the body was when the rig took it, the held values are saved with the view);
   *  hideTargetNear hide the followed object when the camera is closer than this (m, 0 = never); hideLayer layer used for hiding;
   *  pixelSnap { pixelsPerMeter, bounds } art-pixel rounding: the camera is orthographic and pixelSnap decides the view height (pixelSnap.js) */
  constructor(engine, { yaw = 0.8, pitch = 0.42, distance = 13, minDistance = 4, maxDistance = 45, height = 1.4, smoothing = 10,
    minPitch = 0.05, maxPitch = 1.35, zoomStep = 0.1, groundClearance = 1.2, ceilingClearance = 0.5, shoulder = 0, pointerLock = false, swallowLockClick = true, size = null,
    ground = null, mouseLook = true, hideTargetNear = 0.9, hideLayer = 30, pixelSnap = null, fov = null, player = null, target = null, lockPitch = false, follow = null } = {}) {
    const axes = followAxes(follow);
    if (ground != null && typeof ground !== 'function' && !GROUND.includes(ground)) throw codedError('camera-option', `followRig({ ground: '${ground}' }): use ${GROUND.map(g => `'${g}'`).join(' | ')} or a function (facts) => position`);
    if (pixelSnap) checkPixelView('followRig', { size });
    const ortho = !!pixelSnap || size != null;   // the rig's camera decides the projection: a view height asks for an orthographic one
    super(engine, ortho ? new THREE.OrthographicCamera() : perspectiveFor(engine, fov), { player, target, fov: ortho ? null : fov });
    if (ortho) fitOrtho(this.camera, size ?? 20, engine.camera.aspect);
    /** Art-pixel rounding (.grid, .error, .agrees) or null */
    this.pixelSnap = rigPixelSnap(engine, this.camera, pixelSnap, 'followRig');
    this.size = size ?? 20; this.size0 = this.size; this.distance0 = distance; this.lockPitch = lockPitch;   // orthographic: size = world units of view height
    Object.assign(this, { yaw, pitch, distance, minDistance, maxDistance, height, smoothing, minPitch, maxPitch, zoomStep, groundClearance, ceilingClearance });
    Object.assign(this, { shoulder, pointerLock, swallowLockClick, ground, mouseLook, hideTargetNear, hideLayer });
    // a start outside the range stays as given (the first wheel notch or drag pulls it in), and says so
    inRange(this, 'followRig', 'followRig()', 'distance', distance, DISTANCE, true); inRange(this, 'followRig', 'followRig()', 'pitch', pitch, PITCH, true);
    this._hidden = new Map();
    /** Arm length used last frame (after walls and ground), meters */
    this.arm = distance;
    /** Lock-on framing set by frame(): { target, strength } or null */
    this.framing = null;
    this._at = new THREE.Vector3();
    /** Which axes of the body the camera follows */ this.follow = axes;
    /** Value of each held axis (what the body had when the rig took it, or what a load put back) */ this._hold = new THREE.Vector3();
    // _held: _hold holds a real value (a body was taken, or a load applied); _loaded: a load's held values waiting for the body
    this._held = false;
    this._loaded = null;
  }
  /** @internal the followed object changed (see RigBase._resolve): the body shows again, the focus goes to the new one */
  _follow(obj) {
    this._unhide();
    this.target = obj;
    if (!obj) return;
    this._point(this._at); this._hold.copy(this._at); this._held = true;
    this._holdLoaded();
  }
  /** @internal held values from a load override the body's own, once the body is known */
  _holdLoaded() {
    const l = this._loaded; if (!l) return;
    for (const a of AXES) if (!this.follow[a] && Number.isFinite(l[a])) this._hold[a] = this._at[a] = l[a];
    this._loaded = null;
  }

  /**
   * Lock-on framing: each frame turn yaw toward "behind the followed object, looking at target" (the output camera turns with it, so camera-relative movement strafes around the target).
   * Mouse / stick yaw is ignored while framing; frame(null) hands yaw back. strength: how fast it turns (1/s). Set it once when the lock starts, not every frame
   * @example handle.rig.frame(enemy.root); player.faceMode = 'target'; player.faceTarget = enemy.root;
   */
  frame(target, { strength = 6 } = {}) { this.framing = target ? { target, strength } : null; }
  /**
   * Set the view from game code (scripted look, your own input scheme): any of yaw / pitch (clamped to minPitch..maxPitch) / distance (clamped to the zoom range;
   * a value past the range warns once in dev, naming the option to widen).
   * Pair with mouseLook: false to own the view every frame. Returns the rig
   * @example handle.rig.setView({ pitch: -0.6 })   // look up (negative pitch = camera below the look point)
   */
  setView({ yaw, pitch, distance } = {}) {
    if (yaw != null) this.yaw = yaw;
    if (pitch != null) this.pitch = inRange(this, 'followRig', 'rig.setView()', 'pitch', pitch, PITCH);
    if (distance != null) this.distance = inRange(this, 'followRig', 'rig.setView()', 'distance', distance, DISTANCE);
    return this;
  }
  /** The current view: yaw, pitch, distance (wanted), arm (actual after walls / ground, m), lookPoint and look (unit 3D view direction of the camera) */
  getView() {
    const look = this.camera.getWorldDirection(new THREE.Vector3()), p = this._pivot ?? this._at;
    return { yaw: this.yaw, pitch: this.pitch, distance: this.distance, arm: this.arm, lookPoint: { x: p.x, y: p.y, z: p.z }, look: { x: look.x, y: look.y, z: look.z } };
  }
  enter() { clickToLock(this); this.pixelSnap?.enter(); this._shadowLayers(); this._watchPlaced(); }
  exit() { super.exit(); releaseLock(this); this._unhide(); }
  _snap() {
    if (!this.target) return;
    const p = this._point();
    for (const a of AXES) if (this.follow[a]) this._at[a] = p[a];
  }

  update(dt, ctx) {
    this._resolve(ctx);
    const input = ctx.input, cam = this.camera, fr = this.framing;
    const want = this.target && this._point();
    if (fr && want) {
      const t = this._point(this._framePoint ??= new THREE.Vector3(), fr.target);
      this.yaw += wrapAngle(Math.atan2(want.x - t.x, want.z - t.z) - this.yaw) * Math.min(1, dt * fr.strength);
    }
    if (input.enabled && this.mouseLook !== false) {
      const { k, y } = lookGain(this.engine);
      if (!fr) this.yaw -= input.look.dx * k;
      if (!this.lockPitch) this.pitch = Math.min(this.maxPitch, Math.max(this.minPitch, this.pitch + input.look.dy * k * y));
      if (input.look.zoom && this.pixelSnap) { /* the view height is pixelSnap's; the art-pixel zoom is engine.view.setPixelSize */ }
      else if (input.look.zoom && cam.isOrthographicCamera) {
        // distance shows nothing in an orthographic view: zoom `size`, clamped to the same min/max ratio as distance, same wheel feel
        const lo = this.size0 * this.minDistance / this.distance0, hi = this.size0 * this.maxDistance / this.distance0;
        this.size = Math.min(hi, Math.max(lo, this.size * (1 + input.look.zoom * this.zoomStep)));
        fitOrtho(cam, this.size);
      } else if (input.look.zoom) this.distance = Math.min(this.maxDistance, Math.max(this.minDistance, this.distance * (1 + input.look.zoom * this.zoomStep)));
    }
    if (!want) return;
    const e = this.engine;
    const k = 1 - Math.exp(-this.smoothing * dt), fl = this.follow;
    for (const a of AXES) this._at[a] = fl[a] ? this._at[a] + (want[a] - this._at[a]) * k : this._hold[a];
    // shoulder: shift the aim point (and so the camera) sideways along right()
    const sh = this.shoulder, fx = this._at.x + Math.cos(this.yaw) * sh, fy = this._at.y + this.height, fz = this._at.z - Math.sin(this.yaw) * sh, cp = Math.cos(this.pitch);
    const ux = Math.sin(this.yaw) * cp, uy = Math.sin(this.pitch), uz = Math.cos(this.yaw) * cp;   // unit arm direction, look point -> camera
    const place = d => cam.position.set(fx + ux * d, fy + uy * d, fz + uz * d);
    place(this.distance);
    // Occlusion: pull in when a trunk or house blocks the view, or a floor above the player's own is in the way (at once); ease back out when clear
    const pivot = this._pivot ??= new THREE.Vector3(); pivot.set(fx, fy, fz);
    const surf = (x, z) => e.ground.height(x, z, fy);   // the layer the player is on: a floor above must not lift the camera out of a cellar
    let allowed = this.distance;
    if (this.avoidOcclusion !== false) {
      if (e.colliders) allowed = e.colliders.cameraDistance(pivot, cam.position, allowed);
      allowed = this._underFloors(fx, fy, fz, ux, uy, uz, allowed, surf);
    }
    this._d = this._d ?? this.distance;
    this._d = allowed < this._d ? allowed : this._d + (allowed - this._d) * (1 - Math.exp(-3 * dt));
    let arm = this._d;
    // Ground: see the top of this file
    const mode = this.ground ?? (this.minPitch < 0 ? 'shorten' : 'raise');
    const clear = this.groundClearance;
    if (mode === 'shorten') arm = this._shorten(fx, fy, fz, ux, uy, uz, arm, surf);
    place(arm);
    if (mode === 'raise') {
      const g = surf(cam.position.x, cam.position.z) + clear;
      if (cam.position.y < g) cam.position.y = g;
    } else if (typeof mode === 'function') {
      const r = mode({ position: cam.position.clone(), lookPoint: pivot.clone(), dir: { x: ux, y: uy, z: uz }, arm, distance: this.distance,
        groundY: surf(cam.position.x, cam.position.z), clearance: clear, surface: surf, rig: this });
      if (r) cam.position.set(r.x, r.y, r.z);
    }
    this.arm = cam.position.distanceTo(pivot);
    if (this.hideTargetNear > 0 && this.arm < this.hideTargetNear) this._hide(); else this._unhide();
    this._carriedLights();   // close-up hides the body too: a torch in hand is then not shadowed by it (common.js HIDE_RIG)
    cam.lookAt(fx, fy, fz);
  }

  /** @internal Longest arm (<= d) from the look point that stays groundClearance above the ground along its whole length (clearance capped at half the look point's own height above ground) */
  _shorten(fx, fy, fz, ux, uy, uz, d, surf) {
    const c = Math.max(0.05, Math.min(this.groundClearance, (fy - surf(fx, fz)) * 0.5));
    return this._reach(d, t => fy + uy * t < surf(fx + ux * t, fz + uz * t) + c);
  }
  /**
   * @internal Longest arm (<= d) from the look point that stays ceilingClearance below every floor above the player's own along its whole length (surf: the player's floor).
   * ground.height(x, z, refY) answers the highest layer not above refY + one step, so asking at (point + clearance - step) finds a floor between the player's and that height.
   * A floor nearer the look point than the clearance (a low passage) caps it at half that gap, as _shorten does with the ground. A ground without layers answers the same
   * height for both, and the arm stays d
   */
  _underFloors(fx, fy, fz, ux, uy, uz, d, surf) {
    const h = this.engine.ground.height, step = this.engine.movement.stepHeight, c0 = this.ceilingClearance;
    const low = h(fx, fz, fy + c0 - step), c = low > surf(fx, fz) ? Math.max(0.05, (low - fy) * 0.5) : c0;
    return this._reach(d, t => { const x = fx + ux * t, z = fz + uz * t; return h(x, z, fy + uy * t + c - step) > surf(x, z); });
  }
  /** @internal Longest arm (<= d) before blocked(t) first holds (t: meters along the arm) */
  _reach(d, blocked) {
    // Samples at most ARM_STEP apart, so a narrow rise between two samples (a ridge, a step, a low wall in the ground height) is not stepped
    // over; a fixed count missed a 0.25 m bump in the middle of an 8 m arm. Very long arms cap the count (cost) and space the samples wider.
    const N = Math.min(ARM_MAX, Math.max(1, Math.ceil(d / ARM_STEP)));
    let lo = 0;
    for (let i = 1; i <= N; i++) {
      const t = d * i / N;
      if (blocked(t)) {
        let hi = t;
        for (let k = 0; k < 8; k++) { const m = (lo + hi) / 2; if (blocked(m)) hi = m; else lo = m; }
        return lo;
      }
      lo = t;
    }
    return d;
  }
  // called every frame during a close-up: traverse only on the frame it starts
  _hide() { if (this.target) this._hideTarget(); }
}

// close-up hiding: HIDE_RIG
Object.assign(FollowRig.prototype, HIDE_RIG);

/**
 * The view a save keeps: where the player looked from. Held axes only once there is a value to keep: before the rig has a body its zero vector is no position,
 * and a save taken then (the new-game baseline, when the player is made in engine:ready) would pin the camera at 0. A load still waiting for the body is passed on as it is
 */
FollowRig.prototype.save = function () {
  const hold = {}, src = this._loaded ?? (this._held ? this._hold : null);
  if (src) for (const a of AXES) if (!this.follow[a] && Number.isFinite(src[a])) hold[a] = src[a];
  return { yaw: this.yaw, pitch: this.pitch, distance: this.distance, ...(this.camera.isOrthographicCamera && { size: this.size }), ...(Object.keys(hold).length && { hold }) };
};
FollowRig.prototype.load = function (d) {
  for (const k of ['yaw', 'pitch', 'distance']) if (Number.isFinite(d?.[k])) this[k] = d[k];
  if (this.camera.isOrthographicCamera && Number.isFinite(d?.size) && d.size > 0) {
    this.size = d.size;
    fitOrtho(this.camera, this.size);
  }
  if (d?.hold) { this._loaded = d.hold; if (this.target) this._holdLoaded(); }
};
/** The display centre: the body (the camera's own position when there is none) */
FollowRig.prototype.focus = function (out) { return this.target ? this._point(out) : out.copy(this.camera.position); };

/** The listener: at the body's head, turned like the camera. Zooming out to 45 m does not move the ears away from the player's own footsteps; left and right still match the screen */
FollowRig.prototype.listener = function (out) {
  if (this.target) this._point(out.position).y += this.height; else out.position.copy(this.camera.position);
  out.quaternion.copy(this.camera.quaternion);
};

FollowRig.prototype.kind = 'follow';   // describe().camera.type

const KEYS = keysSchema(['yaw', 'pitch', 'distance', 'minDistance', 'maxDistance', 'height', 'smoothing', 'minPitch', 'maxPitch',
  'zoomStep', 'groundClearance', 'ceilingClearance', 'lockPitch', 'shoulder', 'pointerLock', 'swallowLockClick', 'size', 'fov', 'player', 'target',
  'ground', 'mouseLook', 'hideTargetNear', 'hideLayer', 'pixelSnap', 'follow']);

/**
 * Third-person follow rig: engine.cameras.add(followRig(opts)) -> handle; handle.rig.setView / frame / getView.
 * Over the shoulder: followRig({ distance: 3, shoulder: 0.7, pitch: 0.15, pointerLock: true }); lock-on: handle.rig.frame(target)
 * Top-down game: followRig({ pitch: 1.1, distance: 30, minDistance: 15, lockPitch: true })
 * Look up from flat ground (action game): followRig(presets.camera.thirdPersonAction); game-driven view: mouseLook: false + handle.rig.setView({ yaw, pitch })
 */
export function followRig(opts = {}) {
  readParams('followRig()', KEYS, opts);   // a misspelled option throws in dev
  return { make: engine => new FollowRig(engine, opts) };
}
