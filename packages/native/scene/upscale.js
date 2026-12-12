// N7b temporal upscaling scene: textured scene (runs on both WARP and hardware) with subtle per-frame camera motion
// so temporal upscalers (FSR 3 / DLSS) accumulate history frames and land on the exact base pose on the final frame.
import { build as buildTextured, SIZE } from './textured.js';

export { SIZE };

export function build() {
  const { scene, camera } = buildTextured();
  const basePos = camera.position.clone();

  function step(frame, total) {
    const t = total > 1 ? (total - 1 - frame) / (total - 1) : 0; // 1 -> 0 so final frame matches base pose
    camera.position.set(basePos.x - 0.35 * t, basePos.y + 0.08 * t, basePos.z + 0.25 * t);
    camera.lookAt(0, 0.8, 0);
    camera.updateMatrixWorld();
  }

  return { scene, camera, step };
}
