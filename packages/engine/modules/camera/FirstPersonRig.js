// First-person rig: sits at the character's eye height; the mouse looks around.
//   - Desktop: with pointerLock true, one click locks the mouse (Esc exits), then moving the mouse turns the head; otherwise hold and drag to turn
//   - Mobile: drag to turn
//   - Slight vertical bob while walking (headBob), can be turned off
//   - hideTarget: hide the followed character from the camera (no seeing inside your own body); the shadow stays
//
//   const h = engine.cameras.add(firstPersonRig({ height: 1.6, fov: 70, headBob: 0.04, pointerLock: true }), { priority: 10 });
//   h.rig.yaw = Math.PI;       // set facing directly
//   h.rig.lookAt(position);    // turn toward a point (Vector3 / object / [x, y, z])
//   h.remove();                // back to the next camera (the mouse lock releases, the body shows again)
import * as THREE from 'three/webgpu';
import { RigBase, HIDE_RIG, clickToLock, releaseLock, inRange, lookGain } from './common.js';
import { vec3 } from '../../core/base/math.js';
import { perspectiveFor } from '../../core/scene/view.js';
import { readParams, keysSchema } from '../../core/base/params.js';

class FirstPersonRig extends RigBase {
  /**
   * height eye height above the feet; fov field of view (left out: the scene's base view); player / target which body to sit in (see RigBase);
   * headBob walking bob amplitude (m, default 0 = off); bobFrequency bobs per meter (default 0.4); hideTarget hide the character itself; hideLayer layer number used for hiding (0-31, must not clash with other uses);
   * pointerLock lock the mouse on click (the press that locks is swallowed: not Mouse0, not a click; swallowLockClick: false delivers it); yaw/pitch initial facing; minPitch/maxPitch look-down/look-up limits (radians);
   * yawLimits [min, max] limits left-right turning (e.g. seated in a car), unlimited by default; smoothing how smoothly the camera follows the body
   * (mouse sensitivity and flipped vertical look are the shared values look.sensitivity and look.invertY)
   */
  constructor(engine, { height = 1.6, fov = null, headBob = 0, bobFrequency = 0.4, hideTarget = true, hideLayer = 30,
    pointerLock = true, yaw = 0, pitch = 0, minPitch = -1.45, maxPitch = 1.45, yawLimits = null, smoothing = 30, swallowLockClick = true, player = null, target = null } = {}) {
    super(engine, perspectiveFor(engine, fov), { player, target, fov });
    Object.assign(this, { swallowLockClick, height, headBob, bobFrequency, hideTarget, hideLayer, pointerLock, yaw, pitch, minPitch, maxPitch, yawLimits, smoothing });
    inRange(this, 'firstPersonRig', 'firstPersonRig()', 'pitch', pitch, ['minPitch', 'maxPitch']);   // update keeps pitch in range from the first frame
    this.eye = new THREE.Vector3();
    this._bob = 0; this._bobAmp = 0; this._last = null; this._hidden = [];
  }

  /** Became live: click-to-lock, and the shadow cameras see the hidden layer (or the character's shadow vanishes) */
  enter() { this._shadowLayers(); clickToLock(this); this._watchPlaced(); this._follow(this.target); }
  /** No longer live: release the mouse lock and show the body again */
  exit() { super.exit(); releaseLock(this); this._follow(null); }   // body shows again; stop watching newly loaded models
  _snap() { if (this.target) this._follow(this.target); }

  /** @internal the followed body changed: hide it, put the eye on it */
  _follow(obj) {
    this._unhide();
    this._onChild && this.target?.removeEventListener('childadded', this._onChild);
    this.target = obj; this._last = null;
    if (obj) {
      this.eye.copy(obj.position); this.eye.y += this.height; this._hide();
      // The model may load later (attached under the character): hide children as they are added, no periodic traversal
      this._onChild ??= () => this._hide();
      obj.addEventListener('childadded', this._onChild);
    }
  }
  /**
   * Turn toward a world position (Vector3 / object / [x, y, z] / { x, y, z }).
   * The angle is computed from where the head is NOW (the followed body's current position + eye height), not from the last drawn frame,
   * so teleport-then-lookAt works in one go: `await engine.stream.teleport(p); handle.rig.lookAt(target);`. The eye is also snapped there
   * (no easing up from the old height after a teleport). Call lookAt after the move, not before: yaw/pitch are angles, they do not follow later moves.
   * @example await engine.stream.teleport([10, 0, 4]); handle.rig.lookAt([10, 1.5, -6]);
   * @param {any} position
   */
  lookAt(position) {
    const t = this.target?.position;
    if (t) this.eye.set(t.x, t.y + this.height, t.z);   // teleport moved the body; update() would only catch up on the next frame
    const { x, y, z } = vec3(position, this._look ??= new THREE.Vector3()), dx = x - this.eye.x, dy = y - this.eye.y, dz = z - this.eye.z;
    this.yaw = Math.atan2(-dx, -dz);
    this.pitch = Math.atan2(dy, Math.hypot(dx, dz));
  }

  update(dt, ctx) {
    this._resolve(ctx);
    const input = ctx.input, cam = this.camera;
    if (input.enabled) {
      const { k, y } = lookGain(this.engine);
      this.yaw -= input.look.dx * k;
      this.pitch -= input.look.dy * k * y;
    }
    if (this.yawLimits) this.yaw = Math.min(this.yawLimits[1], Math.max(this.yawLimits[0], this.yaw));
    this.pitch = Math.min(this.maxPitch, Math.max(this.minPitch, this.pitch));
    if (this.target) {
      const p = this.target.position;
      // Walking bob: advance the phase by how far the character moved this frame
      let speed = 0;
      if (this._last && dt > 0) speed = Math.hypot(p.x - this._last.x, p.z - this._last.z) / dt;
      (this._last ??= new THREE.Vector3()).copy(p);
      const me = this.engine.players.local?.character, ch = me?.root === this.target ? me : null;
      const walking = this.headBob > 0 && (!ch || !['jump', 'fall', 'swim', 'drive'].includes(ch.state));
      if (walking) this._bob += speed * dt * this.bobFrequency * Math.PI * 2;
      const want = walking ? Math.min(1, speed / 4) * this.headBob : 0;
      this._bobAmp += (want - this._bobAmp) * (1 - Math.exp(-8 * dt));
      const k = 1 - Math.exp(-this.smoothing * dt);
      this.eye.x = p.x; this.eye.z = p.z;
      this.eye.y += (p.y + this.height - this.eye.y) * k;
    }
    cam.position.copy(this.eye);
    cam.position.y += Math.sin(this._bob) * this._bobAmp;
    cam.rotation.set(this.pitch, this.yaw, Math.sin(this._bob * 0.5) * this._bobAmp * 0.15, 'YXZ');
    this._carriedLights();   // a lamp the player carries is not shadowed by the hidden body (common.js HIDE_RIG)
  }

  // also on every child added to the target (a held item, a swapped model): hide what is new
  _hide() { if (this.hideTarget && this.target) this._hideTarget(); }
}

Object.assign(FirstPersonRig.prototype, HIDE_RIG);   // _hideTarget / _unhide / _shadowLayers

/** The view a switch carries to the next rig: where the player looked */
FirstPersonRig.prototype.getView = function () { return { yaw: this.yaw, pitch: this.pitch }; };
FirstPersonRig.prototype.setView = function ({ yaw } = {}) { if (yaw != null) this.yaw = yaw; return this; };   // only the heading is carried (pitch means other things in other rigs)

/** The view a save keeps: where the player looked */
FirstPersonRig.prototype.save = function () { return { yaw: this.yaw, pitch: this.pitch }; };
FirstPersonRig.prototype.load = function (d) { for (const k of ['yaw', 'pitch']) if (Number.isFinite(d?.[k])) this[k] = d[k]; };
/** The display centre: the body (the camera's own position when there is none) */
FirstPersonRig.prototype.focus = function (out) { return out.copy(this.target ? this.target.position : this.camera.position); };

FirstPersonRig.prototype.kind = 'firstPerson';   // describe().camera.type

const KEYS = keysSchema(['height', 'fov', 'headBob', 'bobFrequency', 'hideTarget', 'hideLayer', 'pointerLock', 'yaw', 'pitch',
  'minPitch', 'maxPitch', 'yawLimits', 'smoothing', 'swallowLockClick', 'player', 'target']);

/**
 * First-person rig: engine.cameras.add(firstPersonRig(opts), { priority: 10 }) -> handle.
 * firstPersonRig({ height: 1.6, fov: 70, headBob: 0.04, hideTarget: true, pointerLock: true })
 */
export function firstPersonRig(opts = {}) {
  readParams('firstPersonRig()', KEYS, opts);
  return { make: engine => new FirstPersonRig(engine, opts) };
}
