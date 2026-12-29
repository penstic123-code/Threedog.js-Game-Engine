import { Box3 } from 'three/webgpu';
import { codedError } from '../core/base/errorHints.js';
import { vec3 } from '../core/base/math.js';

// Grid and reflection captures both accept positions or a Box3. vec3 copies
// the input but treats an absent position as zero, so require both corners.
export function probeBounds(bounds, method) {
  if (bounds?.min && bounds?.max) {
    const box = new Box3(vec3(bounds.min), vec3(bounds.max));
    if (!box.isEmpty()) return box;
  }
  throw codedError('probes-option', `engine.gfx.probes.${method}({ bounds }): give a THREE.Box3 or { min: [x, y, z], max: [x, y, z] } with max >= min on every axis.`);
}
