// Screen point -> ground point. What clicking the ground means for click-to-move, the rts camera and grid placement. In core because several modules use it.
import * as THREE from 'three/webgpu';

const _ray = new THREE.Raycaster(), _ndc = new THREE.Vector2();

// A view without an explicit focus follows the ground or, above the horizon, the camera in world space.
export function cameraFocus(engine, camera, out) {
  const ground = screenToGround(engine, 0, 0, { camera });
  return ground ? out.copy(ground) : camera.getWorldPosition(out);
}

/**
 * Screen coordinates -> point on the ground (for click-to-move). Samples engine.ground.height along the ray, then bisects once it crosses the ground.
 * ndcX/ndcY are screen coordinates in -1..1 (input.pointer.ndcX/ndcY). Returns null if the ray points up or the ground is too far.
 * @param {any} e engine
 * @param {number} ndcX
 * @param {number} ndcY
 * @param {{ maxDistance?: number, camera?: THREE.Camera }} [opts] camera: look through this one instead of engine.camera (a rig that has just moved its own).
 *   maxDistance left out is the camera's far: what is drawn can be clicked, and the far plane already follows the view range (view.far.base)
 * @returns {THREE.Vector3 | null}
 */
export function screenToGround(e, ndcX, ndcY, { camera = e.camera, maxDistance = /** @type {any} */ (camera).far } = {}) {
  if (!Number.isFinite(maxDistance) || maxDistance < 0) return null;
  const cam = camera;
  cam.updateWorldMatrix(true, false);
  _ray.setFromCamera(_ndc.set(ndcX, ndcY), cam);
  const o = _ray.ray.origin, d = _ray.ray.direction;
  const above = t => o.y + d.y * t - e.ground.height(o.x + d.x * t, o.z + d.z * t);
  let t0 = 0, h0 = above(0);
  if (h0 < 0) return new THREE.Vector3(o.x, e.ground.height(o.x, o.z), o.z);   // camera is underground
  let t = 0;
  while (t < maxDistance) {
    // Step size: faster the higher above ground (estimated from descent rate), but at most 8 m and at least 0.25 m
    const step = d.y < -1e-3 ? Math.min(8, Math.max(0.25, h0 / -d.y * 0.5)) : 8;
    t = Math.min(t0 + step, maxDistance);
    const h = above(t);
    if (h <= 0) {
      let a = t0, b = t;
      for (let i = 0; i < 14; i++) { const m = (a + b) / 2; if (above(m) > 0) a = m; else b = m; }
      const x = o.x + d.x * b, z = o.z + d.z * b;
      return new THREE.Vector3(x, e.ground.height(x, z), z);
    }
    t0 = t; h0 = h;
    if (d.y >= 0 && h0 > 2000) break;
  }
  return null;
}
