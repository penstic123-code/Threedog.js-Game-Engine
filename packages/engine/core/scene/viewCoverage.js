import { Vector3 } from 'three/webgpu';

const _v = new Vector3(), _d = new Vector3(), _o = new Vector3(), _t = new Vector3();
const CORNERS = [[-1, -1], [1, -1], [1, 1], [-1, 1]], COVER_STEP = 8;

/**
 * How far from the focus the ground in view reaches (meters, horizontal): the four corner rays of the camera's frustum against the horizontal plane through the focus,
 * a ray that does not come down ignored (sky), the result capped at the view's far. Pure plane intersections, no raycast; three's projection matrices already hold the frustum
 * @param {import('three/webgpu').Camera} camera @param {{ x: number, y: number, z: number }} focus @param {number} far
 */
export function viewCover(camera, focus, far) {
  camera.updateWorldMatrix(true, false);
  let best = 0;
  for (const [x, y] of CORNERS) {
    // origin and direction as Raycaster.setFromCamera builds them, not "near point to far point": which NDC z is near depends on the coordinate system and on a reversed
    // depth buffer, and an orthographic far-minus-near taken the wrong way round points up and drops every ray
    if (camera.isOrthographicCamera) {
      _v.setFromMatrixPosition(camera.matrixWorld); _t.set(0, 0, -1).transformDirection(camera.matrixWorld);
      _o.set(x, y, 0).unproject(camera); _o.addScaledVector(_t, -_d.copy(_o).sub(_v).dot(_t));   // a point on the corner ray, slid back to the camera's plane
    } else { _o.setFromMatrixPosition(camera.matrixWorld); _t.set(x, y, 0.5).unproject(camera).sub(_o); }
    const k = _t.y < -1e-6 ? (focus.y - _o.y) / _t.y : -1;   // where the ray meets the plane (negative: it goes up or never comes down)
    if (k > 0) best = Math.max(best, Math.hypot(_o.x + _t.x * k - focus.x, _o.z + _t.z * k - focus.z));   // a ray that misses the ground sees sky: it adds nothing
  }
  return Math.min(far, Math.ceil(best / COVER_STEP) * COVER_STEP);
}

