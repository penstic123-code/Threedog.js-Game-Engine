// Still shot rig: a camera at a position looking at a point. What a cutscene, photo mode or a dev pose adds at a high priority (PRIORITY in cameras.js: cutscene 100, photo 200, dev.pose 1000)
// and removes to give the view back. A moving shot calls rig.set({ position, lookAt, fov }) each frame (a tween writes through it), so the service sees one writer.
//   const h = engine.cameras.add(shotRig({ position: [0, 5, 10], lookAt: [0, 1, 0], fov: 40 }), { priority: 100 });   // ... h.rig.set({ position }) ... h.remove();
import * as THREE from 'three/webgpu';
import { vec3 } from '../base/math.js';
import { fitOrtho, lensOf, perspectiveFor } from './view.js';
import { readParams, keysSchema } from '../base/params.js';
import { codedError } from '../base/errorHints.js';

const KEYS = keysSchema(['position', 'lookAt', 'fov', 'size']);

class ShotRig {
  /** position, lookAt: Vector3 | [x, y, z] | { x, y, z }; fov (perspective; left out: the scene's base view); size: world units of view height, given: orthographic */
  constructor(engine, { position, lookAt = null, fov = null, size = null }) {
    if (position == null) throw codedError('camera-option', 'shotRig({ position }): position is where the camera stands, a Vector3 or [x, y, z]');
    if (size != null && !(size > 0)) throw codedError('camera-option', `shotRig({ size: ${size} }): size is world units of view height, above 0`);
    this.engine = engine;
    /** The fov this shot asks for (null: the scene's base view); the service puts it on the shared base fov while the shot is live */ this.fov = fov;
    const c = engine.camera;
    this.camera = size != null ? new THREE.OrthographicCamera() : perspectiveFor(engine, fov);
    if (size != null) fitOrtho(this.camera, size, c.aspect);
    this._look = new THREE.Vector3(); this._pos = new THREE.Vector3();
    /** Where the world loads around, when not what the shot looks at (set by a camera path) @type {THREE.Vector3 | null} */ this.focusAt = null;
    this.set({ position }); this._look.copy(this._pos).z -= 1;   // no lookAt: straight ahead, down -z
    this.set({ lookAt });
  }
  /** Move the shot: any of position, lookAt, fov */
  set({ position, lookAt, fov } = {}) {
    if (position != null) vec3(position, this._pos);
    if (lookAt != null) vec3(lookAt, this._look);
    if (fov != null) { this.fov = fov; lensOf(this.camera, fov); }   // an orthographic camera has none
    this.update();
    return this;
  }
  /** Put the shot's pose back on its camera each frame: an orthographic rig's camera becomes engine.camera itself, and the swap hands it the old view's pose */
  update() { this.camera.position.copy(this._pos); this.camera.lookAt(this._look); }
  /** What describe().camera shows of the live rig */
  describe() { return { type: 'shot' }; }
  /** The display centre: rig.focusAt when set (a path moves the world's centre with the camera), else what the shot looks at */
  focus(out) { return out.copy(this.focusAt ?? this._look); }
}

/** A still shot: engine.cameras.add(shotRig({ position, lookAt, fov }), { priority: 100 }) */
export function shotRig(opts) {
  readParams('shotRig()', KEYS, opts);
  return { make: engine => new ShotRig(engine, opts) };
}
