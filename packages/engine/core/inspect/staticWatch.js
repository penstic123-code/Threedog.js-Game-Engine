// Dev-only check (called from loop.js after each render once the engine is ready): static content keeps its matrices (render/staticGeometry.js freezeContent)
// and the engine's scene keeps its own (Engine.js), so a part whose position / rotation / scale code wrote directly does not move. Names the first such object
// once, with the fix. Compares the composed position / quaternion / scale with the kept matrix.
// Cost: PER objects composed per frame, in dev only: a streamed town of 31k parts is gone through in about two seconds; release frames never run it.
import { Matrix4 } from 'three/webgpu';
import { warnOnce } from '../base/validate.js';
import { coded } from '../base/errorHints.js';
import { FROZEN } from '../../render/staticGeometry.js';

const PER = 256;
const m = new Matrix4();

/** Does o's position / rotation / scale still compose to its kept matrix (float noise allowed)? @param {any} o */
function agrees(o) {
  m.compose(o.position, o.quaternion, o.scale);
  const a = m.elements, b = o.matrix.elements;
  for (let i = 0; i < 16; i++) if (Math.abs(a[i] - b[i]) > 1e-5 * Math.max(1, Math.abs(b[i]))) return false;
  return true;
}
/** Once per placed root: the first part found written directly, and the fix @param {any} o @param {any} root */
function say(o, root) {
  const part = root && root !== o ? ` (part of '${root.name || root.type}')` : '';
  warnOnce(coded('static-moved', `'${o.name || o.type}'${part} is static content: it keeps its matrix, so its position / rotation / scale written directly does not move it. ` +
    'It is placed by the engine (a stream build, a gen cell, a level file): change it at its source, or mark it userData.static = false before it is added so it composes its matrix every frame'), `static-moved:${(root ?? o).uuid}`);
}

/** @param {any} e the engine (dev and ready only: the caller checks) */
export function watchStatic(e) {
  const w = e._staticWatch ??= { it: FROZEN.entries(), root: null, list: /** @type {any[] | null} */ (null), j: 0 };
  let left = PER;
  while (left > 0) {
    if (!w.list) {
      const n = w.it.next();
      if (n.done) { w.it = FROZEN.entries(); if (!e.scene.matrixAutoUpdate && !agrees(e.scene)) say(e.scene, null); return; }   // a full round: the scene itself, then again
      [w.root, w.list] = n.value; w.j = 0;
    }
    const list = /** @type {any[]} */ (w.list);
    for (; w.j < list.length && left > 0; w.j++, left--) { const o = list[w.j]; if (!o.matrixAutoUpdate && !agrees(o)) say(o, w.root); }
    if (w.j >= list.length) { w.list = null; w.root = null; }
  }
}
