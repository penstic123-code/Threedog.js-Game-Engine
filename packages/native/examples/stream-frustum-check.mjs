#!/usr/bin/env node
// 贴图流送（src/assets/stream.js）判断「模型在不在视野里」用的视锥要跟着相机的反向深度走：native 用反向深度画，相机的投影矩阵是反向的，
// 原来按 WebGL 坐标、正向深度从它拆视锥，远近平面拆错，远平面外的模型也算看见，白白把贴图升上去占显存。现在走引擎唯一的相机视锥 cameraFrustum（core/base/math.js），
// 它读相机自己的 coordinateSystem 和 reversedDepth。
// 判据：反向深度和正向深度的相机，正前方 10 m 的模型都算看见（seen 更新、want 有值）；背后的、远平面外的模型都算看不见。纯 JS，不用 GPU。
import '../src/register.js';
const THREE = await import('three');
const { BakedLOD } = await import('../src/assets/assets.js');
const { Streamer } = await import('../src/assets/stream.js');

let failed = false;
const check = (ok, what) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}`); if (!ok) failed = true; };

const info = { levels: [2048, 1024, 512, 256, 128].map(s => ({ width: s, height: s, length: s * s })) };
for (const reversed of [true, false]) {
  const cam = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 1000);
  // what the renderer does to the camera it draws with (native: WebGPU coordinates, reversed depth on)
  cam.coordinateSystem = THREE.WebGPUCoordinateSystem; cam._reversedDepth = reversed; cam.updateProjectionMatrix();
  const s = new Streamer({ budgetBytes: 1 << 30, every: 1 });
  const show = z => {
    const tex = new THREE.Texture(), mesh = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial({ map: tex }));
    mesh.position.z = z; mesh.updateMatrixWorld();
    s.add(tex, { path: 'none.ktx2', info, top: 0 });   // top 0: already full, so nothing is read
    s.track(mesh);
    return s.entries.get(tex);
  };
  const shared = new THREE.Texture();
  const pair = [1, 2].map(() => new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial({ map: shared })));
  s.add(shared, { path: 'none.ktx2', info, top: 0 });
  const detach = pair.map(mesh => s.track(mesh));
  pair[0].material.map = null;
  detach[0]();
  const linked = s.entries.get(shared).meshes;
  check(linked.size === 1 && linked.has(pair[1]), 'detaching an edited mesh preserves the other shared user');
  detach[1]();
  s.remove(shared);
  for (const mesh of pair) { mesh.material.dispose(); mesh.geometry.dispose(); }
  shared.dispose();
  const front = show(-10), back = show(10), past = show(-1500);   // the camera looks down -z; far is 1000
  front.want = back.want = past.want = null;
  s.update(cam, 720);
  const tag = reversed ? 'reversed depth' : 'forward depth';
  check(front.seen === s.frame && front.want !== null, `${tag}: the model 10 m in front is seen (want ${front.want})`);
  check(back.seen !== s.frame && back.want === null, `${tag}: the model behind the camera is not seen`);
  check(past.seen !== s.frame && past.want === null, `${tag}: the model past the far plane is not seen`);
  const lod = new BakedLOD();
  lod.addLevel(new THREE.Group(), 0).addLevel(new THREE.Group(), 8);
  lod.position.z = -10;
  const level = camera => { lod.updateMatrixWorld(); lod.update(camera); return lod.getCurrentLevel(); };
  check(level(cam) === 1, tag + ': baked model at reference lens');
  lod.scale.setScalar(2);
  check(level(cam) === 0, tag + ': scaled model keeps detail');
  lod.scale.setScalar(1);
  const normal = front.want;
  cam.zoom = 3; cam.updateProjectionMatrix(); s.update(cam, 720);
  check(front.want < normal, tag + ': zoom requests more detail');
  check(level(cam) === 0, tag + ': zoom selects detailed geometry');
  const zoomed = front.want;
  cam.zoom = 1; cam.setViewOffset(900, 900, 300, 300, 300, 300); s.update(cam, 720);
  check(front.want === zoomed, tag + ': equal lens coverage from a crop');
  check(level(cam) === 0, tag + ': cropped lens selects detailed geometry');
  const ortho = new THREE.OrthographicCamera(-3, 3, 3, -3, .1, 1000);
  ortho.coordinateSystem = THREE.WebGPUCoordinateSystem;
  ortho._reversedDepth = reversed; ortho.updateProjectionMatrix();
  const distant = show(-200);
  s.update(ortho, 720);
  check(distant.want === front.want && distant.want != null, tag + ': parallel projection ignores distance');
  lod.position.z = -200;
  check(level(ortho) === 0, tag + ': ortho geometry ignores range');
  const close = distant.want;
  ortho.zoom = .1; ortho.updateProjectionMatrix(); s.update(ortho, 720);
  check(level(ortho) === 1, tag + ': ortho lens controls geometry');
  check(distant.want > close, tag + ': smaller ortho coverage requests less detail');
}
process.exit(failed ? 1 : 0);
