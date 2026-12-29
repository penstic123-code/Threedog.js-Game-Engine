// engine.dev.inspect.hdr({ width, height }) / threedog shot --hdr: the frame the engine camera sees as linear scene radiance, before the tone curve and the output color
// space, as RGBA float32 (row 0 = top). The numbers a lighting readout compares as ratios (exposure cancels): the window against the shade, the lamp against the wall.
// It is the scene drawn into a float render target the way gfx.renderOnce(target, camera) documents for another camera: no post chain (no bloom, AO, grade), no tone mapping,
// everything the scene itself draws (sky, fog, lights, shadows, probes, GI volumes). Not the player's picture: that one is tone mapped and post processed.
import * as THREE from 'three/webgpu';
import { codedError } from '../base/errorHints.js';
import { readPixels } from '../../render/backend.js';

/**
 * @param {any} e the engine @param {{ width?: number, height?: number }} [o] default: the canvas size
 * @returns {Promise<{ width: number, height: number, data: Float32Array }>}
 */
export async function inspectHdr(e, o = {}) {
  if (!e.renderer) throw codedError('inspect-hdr-no-renderer', 'engine.dev.inspect.hdr(): no renderer (headless without a canvas)');
  const sync = e.gfx.gi.windowSync();
  if (!sync.synced) throw codedError('inspect-gi-window-stale', `engine.dev.inspect.hdr(): ${sync.why}`);   // the GI window moves in the frame hook, not here
  const c = e.renderer.domElement, width = o.width ?? c.width, height = o.height ?? c.height;
  const rt = new THREE.RenderTarget(width, height, { type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false });
  const cam = e.camera.clone(false);   // a detached copy of the lens, without the rig's children
  if (cam.isPerspectiveCamera) { cam.aspect = width / height; cam.updateProjectionMatrix(); }
  try {
    e.camera.updateWorldMatrix(true, false);
    // Cloning copies the local transform. The detached camera must draw from the original world pose.
    cam.matrixAutoUpdate = false;
    cam.matrix.copy(e.camera.matrixWorld);
    cam.matrix.decompose(cam.position, cam.quaternion, cam.scale);
    cam.updateMatrixWorld(true);
    e.gfx.renderOnce(rt, cam);
    return { width, height, data: (await readPixels(e.renderer, rt)).data };   // row 0 = top and rows packed on WebGPU and WebGL2 alike
  } finally { rt.dispose(); }
}
