#!/usr/bin/env node
// 光追场景在 onBeforeDraw 回调之后同步：回调里挪动的物体，光线阴影与光栅画出的物体在同一帧是同一个姿态。
// 方法：顶视相机，箱子每帧在 x = -0.9 / +0.9 之间跳（只在 onBeforeDraw 里改位置），读回每帧的图，量红箱的像素重心与地板上阴影的像素重心，
// 两者的水平差（太阳固定，差应是常数）在各帧之间不变；光追场景落后一帧的话差会随跳动方向正负翻转。没有光追硬件的适配器跳过。
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

let failed = false;
const W = 160;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };


let engine;
engine = createEngine({ tools: true, title: 'rt-draw-hook', name: 'rt-draw-hook', width: W, height: W, headless: true, lights: false, draw: (s, c) => engine.renderer.render(s, c) });
const scene = engine.scene;
scene.background = new THREE.Color(0x203040);
const sun = new THREE.DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.position.set(6, 10, 0);
scene.add(sun, new THREE.HemisphereLight(0xbbccff, 0x664422, 0.4));
const floor = new THREE.Mesh(new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9 }));
floor.receiveShadow = true;
const box = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.2, 1.2), new THREE.MeshStandardMaterial({ color: 0xff2020, roughness: 0.6 }));
box.castShadow = true;
box.position.set(0, 1.5, 0);
scene.add(floor, box);
const camera = engine.camera;
camera.position.set(0, 9, 0); camera.up.set(0, 0, -1); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();

await engine.start();
try {
  const renderer = engine.renderer;
  if (!renderer.info.raytracing.supported) { console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`); process.exit(0); }
  renderer.shadowMap.enabled = true;
  renderer.raytracing = { shadows: true, reflections: false, sunAngularSize: 0 };
  // 同样的跳动两种做法：A 在 onBeforeDraw 里改位置；B（对照）在 step 之前改位置，光追同步一定看得到。透视使阴影与箱子的水平差随位置不同，
  // 所以不比各帧之间的差，而比 A 与 B 在同一个姿态上的差。
  let mode = 'hook', n = 0;
  const pose = () => (n++ % 2 ? 0.9 : -0.9);
  engine.onBeforeDraw(() => { if (mode === 'hook') box.position.x = pose(); });
  const run = async m => {
    mode = m; n = 0;
    const byPose = [[], []];
    for (let f = 0; f < 12; f++) {
      if (m === 'before') box.position.x = pose();
      await engine.dev.step(1 / 60);
      if (f < 4) continue;   // 管线热身
      const px = renderer.readPixels();
      let rs = 0, rn = 0, ss = 0, sn = 0;
      for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
        const o = (y * W + x) * 4, r = px[o], g = px[o + 1], b = px[o + 2];
        // Native's default AgX maps the red face to about (212,101,90).
        // Identify it by channel dominance while leaving the real pipeline on.
        if (r > 150 && r > 1.7 * Math.max(g, b)) { rs += x; rn++; }
        // The shadow is a cool grey (60,70,90), on a floor near (177,177,180).
        else if (r + g + b < 270 && Math.abs(r - g) < 25 && Math.abs(r - b) < 45 && x > 3) { ss += x; sn++; }
      }
      if (rn < 100 || sn < 100) throw new Error(`missing box or shadow in ${m} frame ${f}: ${rn}/${sn} px`);
      byPose[f % 2].push(ss / sn - rs / rn);
    }
    return byPose.map(v => v.reduce((a, c) => a + c, 0) / v.length);
  };
  const hook = await run('hook'), before = await run('before');
  check(hook.every(Number.isFinite) && before.every(Number.isFinite), `measured the box and its ray shadow (hook ${hook.map(o => o.toFixed(1))}, before-step ${before.map(o => o.toFixed(1))} px)`);
  // 两次的帧号奇偶对应的姿态相同（n 都从 0 起，f 偶数 = 姿态 0）
  const worst = Math.max(...hook.map((h, i) => Math.abs(h - before[i])));
  check(worst < 1.5, `shadow-to-box offset with the move in onBeforeDraw equals the one with the move before the step (worst difference ${worst.toFixed(2)} px)`);
} finally {
  await engine.dispose?.();
}
process.exit(failed ? 1 : 0);
