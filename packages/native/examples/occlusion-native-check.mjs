#!/usr/bin/env node
// Occlusion culling on the native renderer (engine/render/occlusion.js). Native's Quality draws the picture from a camera of its own (kept equal to the game's), so
// the box proxies' queries and the hidden meshes' layers test must follow the camera the frame pass draws with, not engine.camera. A mesh behind a wall is hidden;
// moved out from behind it, it is drawn again (no frame left without it).
//   node examples/occlusion-native-check.mjs
import '../src/register.js';
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');

let failed = false;
const check = (ok, msg) => { if (!ok) failed = true; console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

const flat = c => new THREE.MeshBasicMaterial({ color: c, toneMapped: false });
/** A grey wall with a 1 m red box, seen from 6 m in front of the wall. Fixed exposure: the comparison below turns a light on, and under auto exposure the
 *  picture eases toward it for well over a hundred frames, so two frames 30 apart would differ everywhere whatever the boxes do. rt: false forces the raster path */
function scene(quality = {}) {
  const engine = createEngine({ title: 'occlusion-native', name: 'occlusion-native', width: 320, height: 180, headless: true, lights: false, autoExposure: false,
    quality: { log: false, exposure: { ev100: exposureToEv100(1) }, ...quality } });
  const wall = new THREE.Mesh(new THREE.BoxGeometry(8, 4, 0.5), flat(0x808080)); wall.position.set(0, 1.5, 0);
  const target = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), flat(0xff0000)); target.position.set(0, 1.5, -3);
  engine.scene.add(wall, target);
  engine.camera.position.set(0, 1.5, 6); engine.camera.lookAt(0, 1.5, 0); engine.camera.updateMatrixWorld();
  return { engine, wall, target };
}

{
  const { engine, target } = scene();
  /** pixels where red clearly wins: the target's, in a frame of grey and the background */
  const redPixels = () => { const p = engine.renderer.readPixels(); let n = 0; for (let i = 0; i < p.length; i += 4) if (p[i] > 60 && p[i] > 1.8 * p[i + 1] && p[i] > 1.8 * p[i + 2]) n++; return n; };
  try {
    await engine.start();
    const occ = engine.gfx.occlusion;
    occ.watch([target], () => new THREE.Box3().setFromObject(target));
    occ.enabled = true;
    await runFrames(engine, 60);
    check(occ.stats.watched === 1 && occ.stats.hidden === 1, `behind the wall the watched mesh is hidden (${JSON.stringify(occ.stats)})`);
    check(redPixels() === 0, 'no red pixel while it is behind the wall');
    target.position.set(6, 1.5, -3);   // out from behind the wall, still in view
    await runFrames(engine, 60);
    check(occ.stats.hidden === 0, `moved out from behind the wall it is shown again (${JSON.stringify(occ.stats)})`);
    const n = redPixels();
    check(n > 50, `and drawn: ${n} red pixels`);
    occ.enabled = false;
    await runFrames(engine, 10);
    check(redPixels() > 50 && occ.stats.hidden === 0, 'occlusion off: nothing stays hidden');
  } finally { await engine.dispose(); }
}

// The test boxes belong to the scene pass's queries alone: the picture must not change when they are on. A lit target stands in front of a lit wall, frame with
// occlusion on vs off, on each path: raster, where a box in the AO prepass depth (aoCore.js extraPass hides it) would put a false bump around the target and GTAO
// would darken it; rays (on a card that has them), where a box in the ray scene (raySceneRules.js isRayMesh: the box is drawOnly) wraps the target, so its
// GI, shadow and reflection rays start inside the box and come back occluded.
for (const path of ['raster', 'rays']) {
  const { engine, wall, target } = scene({ rt: path === 'rays' });
  try {
    await engine.start();
    const got = engine.quality.caps.path;
    if (path === 'rays' && got !== 'rays') { console.log(`skip rays: this card takes the ${got} path`); continue; }
    const occ = engine.gfx.occlusion;
    occ.watch([target], () => new THREE.Box3().setFromObject(target));
    engine.scene.add(new THREE.HemisphereLight(0xffffff, 0x404040, 2));
    wall.material = new THREE.MeshStandardMaterial({ color: 0x808080 }); target.material = new THREE.MeshStandardMaterial({ color: 0xff0000 });
    target.position.set(1.5, 1.5, 1);
    const lumas = () => { const p = engine.renderer.readPixels(), out = new Float32Array(p.length / 4); for (let i = 0; i < out.length; i++) out[i] = 0.3 * p[4 * i] + 0.59 * p[4 * i + 1] + 0.11 * p[4 * i + 2]; return out; };
    occ.enabled = false; await runFrames(engine, 30);
    const off = lumas();
    occ.enabled = true; await runFrames(engine, 30);
    const on = lumas();
    let differ = 0; for (let i = 0; i < on.length; i++) if (Math.abs(on[i] - off[i]) > 6) differ++;
    check(occ.stats.hidden === 0 && differ < on.length * 0.002, `${path}: the picture is the same with the occlusion boxes on (${differ} of ${on.length} pixels differ)`);
  } finally { await engine.dispose(); }
}
process.exit(failed ? 1 : 0);
