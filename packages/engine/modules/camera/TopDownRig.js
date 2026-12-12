// Top-down rig (strategy / oblique 45 degree isometric feel): the camera looks at a point on the ground (the centre, rig.center), and the player moves that point.
//   - Arrow keys / WASD pan (screen-relative), hold the mouse to drag-pan (grab the ground), mouse at the screen edge pans (edgePan)
//   - Wheel zooms (changes camera height); the actions rotateLeft / rotateRight turn it (no keys of its own: presets.bindings.rtsRotate binds Q / R)
//   - The focus always sticks to the ground (engine.ground.height); bounds limits the range
//   - Follow: with a player body (or opts.target) the focus tracks it and WASD goes to the character; manual drag/edge pan drops the follow (unless followLock: true).
//     A game with no body (the player is a god view) pans with WASD
//
//   const h = engine.cameras.add(topDownRig({ height: 30, pitch: 0.95, panSpeed: 1, edgePan: true, bounds: { minX: -100, maxX: 100, minZ: -100, maxZ: 100 } }));
//   const p = engine.cameras.screenToGround(engine.input.pointer.ndcX, engine.input.pointer.ndcY);
//   h.rig.moveTo(position);   // move the view somewhere; { instant: true } skips smoothing
import * as THREE from 'three/webgpu';
import { RigBase, CAMERA_STRINGS, rigPlaced, inRange, screenToGround } from './common.js';
import { xzOf } from '../../core/base/math.js';
import { perspectiveFor } from '../../core/scene/view.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { surfaceOr } from '../../core/scene/ground.js';
import { viewForward } from '../../core/scene/cameras.js';
import { REF_DISTANCE } from '../../core/audio/audioVoice.js';

const UP = new THREE.Vector3(0, 1, 0);

class TopDownRig extends RigBase {
  /**
   * height camera height above the focus (zoom changes this); minHeight/maxHeight zoom range; pitch pitch-down angle (radians, pi/2 = straight down);
   * yaw initial horizontal facing; panSpeed pan speed multiplier (actual speed scales with height); dragPan drag-to-pan with the mouse;
   * edgePan pan at screen edges; edgeSize edge width (fraction of the screen); bounds { minX, maxX, minZ, maxZ } focus range;
   * rotate false: no turning (default true: the rig declares the actions rotateLeft / rotateRight while it is live, which the game binds); rotateSpeed rotation speed (radians/second);
   * zoomStep zoom ratio per wheel notch; smoothing smoothness; fov field of view (left out: the scene's base view); player / target which body to follow; followLock disallow manual pan while following; start initial focus (position)
   */
  constructor(engine, { height = 30, minHeight = 8, maxHeight = 90, pitch = 0.95, yaw = 0, panSpeed = 1, dragPan = true, edgePan = false, edgeSize = 0.02,
    bounds = null, rotate = true, rotateSpeed = 1.8, zoomStep = 0.12, smoothing = 10, fov = null,
    followLock = false, start = null, player = null, target = null } = {}) {
    super(engine, perspectiveFor(engine, fov), { player, target, fov });
    Object.assign(this, { height, minHeight, maxHeight, pitch, yaw, panSpeed, dragPan, edgePan, edgeSize, bounds, rotateSpeed, zoomStep, smoothing, followLock });
    inRange(this, 'topDownRig', 'topDownRig()', 'height', height, ['minHeight', 'maxHeight'], true);   // a start outside the zoom range stays; the first wheel notch pulls it in
    this.following = false;
    const [sx, sz] = start ? xzOf(start) : [0, 0];
    this.center = new THREE.Vector3(sx, 0, sz);
    this.center.y = surfaceOr(engine, this.center.x, this.center.z);   // a start beyond the island keeps y = 0 instead of -Infinity
    this._f = this.center.clone();                // smoothed focus
    this._h = height; this._yaw = yaw;
    this._drag = null;
    this._finePointer = engine.host.surface.media('(pointer: fine)') ?? { matches: false };   // edge pan is for mice only: query once, read .matches per frame
    this.rotate = !!rotate;
    this._place();
  }

  /** Became live: declares the rotate actions (read only while this rig is live) and lands on a player placed somewhere else at once */
  enter() {
    this._watchPlaced();
    if (!this.rotate) return;
    const i = this.engine.input; this.engine.i18n.set(CAMERA_STRINGS);
    this._actions = [i.define('rotateLeft', { label: 'camera.rotateLeft', optional: true, owner: 'cameras' }), i.define('rotateRight', { label: 'camera.rotateRight', optional: true, owner: 'cameras' })];
  }
  exit() { super.exit(); for (const a of this._actions ?? []) a.remove(); this._actions = null; }
  _snap() { if (this.target) this.moveTo(this.target, { instant: true }); }
  /** @internal the followed object changed (see RigBase._resolve). While following, WASD moves the character; manual drag/edge pan drops the follow (not with followLock) */
  _follow(obj) { this.target = obj; this.following = !!obj; if (obj) this.moveTo(obj); }
  /** Move the view somewhere; with instant true there is no smoothing */
  moveTo(position, { instant = false } = {}) { const [x, z] = xzOf(position); this.center.set(x, 0, z); this._clamp(); if (instant) { this._f.copy(this.center); this._place(); } }
  /** The display centre: the focus on the ground */
  focus(out) { return out.copy(this._f); }
  /** The listener: REF_DISTANCE above the ground focus, turned like the camera on the horizontal plane (from 90 m up the ground would be silent; this hears the middle of the picture) */
  listener(out) {
    const f = viewForward(this.camera);
    out.position.copy(this._f).y += REF_DISTANCE;
    out.quaternion.setFromAxisAngle(UP, Math.atan2(-f.x, -f.z));
  }

  update(dt, ctx) {
    this._resolve(ctx);
    const input = ctx.input, on = input.enabled;
    if (on) {
      const speed = this.panSpeed * (6 + this._h * 0.9);      // higher = faster pan
      let px = 0, pz = 0;
      // WASD: goes to the character while following; pans the camera otherwise
      if (!this.following) { const a = input.axis; px += a.x; pz += a.y; }
      // Edge pan (only while the mouse is inside the view)
      if (this.edgePan && !this._drag && this._finePointer.matches) {
        const e = this.edgeSize * 2, p = input.pointer;
        if (p.ndcX < -1 + e) px -= 1; else if (p.ndcX > 1 - e) px += 1;
        if (p.ndcY > 1 - e) pz += 1; else if (p.ndcY < -1 + e) pz -= 1;
      }
      if ((px || pz) && !(this.followLock && this.following)) {
        const f = { x: -Math.sin(this.yaw), z: -Math.cos(this.yaw) }, r = { x: Math.cos(this.yaw), z: -Math.sin(this.yaw) };   // screen-up and screen-right on the ground
        this.center.x += (f.x * pz + r.x * px) * speed * dt;
        this.center.z += (f.z * pz + r.z * px) * speed * dt;
        this.following = false;                       // manual pan ends the follow
      }
      // Drag pan: remember the grabbed ground point on press, then keep it under the mouse
      if (this.dragPan && input.pointer.down && (!this.followLock || !this.following)) {
        const g = screenToGround(this.engine, input.pointer.ndcX, input.pointer.ndcY, { camera: this.camera });   // through this rig's own camera: the output shows last frame's
        if (!this._drag) this._drag = g ? { grab: g, moved: false } : { grab: null };
        else if (g && this._drag.grab && (input.look.dx || input.look.dy || this._drag.moved)) {
          const dx = this._drag.grab.x - g.x, dz = this._drag.grab.z - g.z;
          if (Math.hypot(dx, dz) > 0.01) { this._drag.moved = true; this.following = false; }
          this.center.x += dx; this.center.z += dz; this._f.x += dx; this._f.z += dz;
          this._place();
        }
      } else this._drag = null;
      // Zoom, rotate
      if (input.look.zoom) this.height = Math.min(this.maxHeight, Math.max(this.minHeight, this.height * (1 + input.look.zoom * this.zoomStep)));
      if (this.rotate) {
        if (input.down('rotateLeft')) this.yaw += this.rotateSpeed * dt;
        if (input.down('rotateRight')) this.yaw -= this.rotateSpeed * dt;
      }
    }
    if (this.following && this.target) { this.center.x = this.target.position.x; this.center.z = this.target.position.z; }
    this._clamp();
    const k = 1 - Math.exp(-this.smoothing * dt);
    this._f.x += (this.center.x - this._f.x) * k; this._f.z += (this.center.z - this._f.z) * k;
    this._h += (this.height - this._h) * k;
    this._yaw += (this.yaw - this._yaw) * k;
    this._place();
  }

  _clamp() {
    const b = this.bounds;
    if (b) { this.center.x = Math.min(b.maxX ?? Infinity, Math.max(b.minX ?? -Infinity, this.center.x)); this.center.z = Math.min(b.maxZ ?? Infinity, Math.max(b.minZ ?? -Infinity, this.center.z)); }
  }
  _place() {
    const cam = this.camera, f = this._f;
    const g = this.engine.ground.height(f.x, f.z);
    if (g > -Infinity) f.y = g;                    // focus sticks to the ground; over the void of terrain({ shape }) it keeps its last height
    const a = Math.min(Math.PI / 2 - 1e-3, Math.max(0.05, this.pitch));
    const back = this._h / Math.tan(a);             // horizontal back-off distance
    cam.position.set(f.x + Math.sin(this._yaw) * back, f.y + this._h, f.z + Math.cos(this._yaw) * back);
    cam.lookAt(f);
    rigPlaced(this);   // moveTo({ instant }) between frames is the engine's own write when this camera is the output (common.js)
  }
}

/** The view a switch carries to the next rig: heading (the rig that enters turns to face the same way) */
TopDownRig.prototype.getView = function () { return { yaw: this.yaw }; };
TopDownRig.prototype.setView = function ({ yaw } = {}) { if (yaw != null) this.yaw = yaw; return this; };

/** The view a save keeps: heading and zoom */
TopDownRig.prototype.save = function () { return { yaw: this.yaw, height: this.height }; };
TopDownRig.prototype.load = function (d) {
  if (Number.isFinite(d?.yaw)) this.yaw = this._yaw = d.yaw;
  if (Number.isFinite(d?.height)) this.height = this._h = d.height;
};

TopDownRig.prototype.kind = 'topDown';   // describe().camera.type

const KEYS = keysSchema(['height', 'minHeight', 'maxHeight', 'pitch', 'yaw', 'panSpeed', 'dragPan', 'edgePan', 'edgeSize', 'bounds', 'rotate',
  'rotateSpeed', 'zoomStep', 'smoothing', 'fov', 'followLock', 'start', 'player', 'target']);

/**
 * Top-down rig: engine.cameras.add(topDownRig({ height: 30, pitch: 0.95, panSpeed: 1, edgePan: true, bounds })) + createEngine({ bindings: { ...presets.bindings.rtsRotate } })
 * Actions: rotateLeft / rotateRight (no keys of their own)
 */
export function topDownRig(opts = {}) {
  readParams('topDownRig()', KEYS, opts);
  return { make: engine => new TopDownRig(engine, opts) };
}
