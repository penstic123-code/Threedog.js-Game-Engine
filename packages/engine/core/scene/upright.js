// How an orthographic view at a pitch shows something standing up, and the one place that factor is worked out. A camera looking down at pitch p shows a
// vertical length at cos(p) of itself, so whatever must keep its art height on screen (pixelSprite, an upright tile layer, a standing image backdrop) is drawn
// 1 / cos(p) taller. It is read from the camera each time, never stored with the thing: the pitch belongs to the camera alone.
import { Vector3 } from 'three/webgpu';

// a view looking almost straight down would stretch a vertical quad without limit; one that tall is already unreadable
const MIN_COS_PITCH = 0.05;
const _f = new Vector3();

/** 1 / cos(pitch) of the camera now, capped near straight down @param {import('three/webgpu').Camera} camera @returns {number} @internal */
export function uprightStretch(camera) {
  camera.getWorldDirection(_f);
  return 1 / Math.max(MIN_COS_PITCH, Math.hypot(_f.x, _f.z));
}

/** Unit vector from the scene toward the camera (-forward): a layer moved along it changes depth, never its place on screen @internal */
export function towardCamera(camera, out = new Vector3()) {
  return camera.getWorldDirection(out).negate();
}
