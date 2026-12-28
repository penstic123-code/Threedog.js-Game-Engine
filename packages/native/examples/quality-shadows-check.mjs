#!/usr/bin/env node
import { raySkipReason } from './ray-path.mjs';
// 阴影总开关 shadows.enabled 在 native 上跟设置走：玩家（settings 层）或游戏关它，光栅路径不画阴影图、光追路径不追阴影光线，再开恢复；
// 切渲染路径（重建 Quality）后开关仍然有效（Quality 不拥有这个开关）。用法：node examples/quality-shadows-check.mjs
import '../src/register.js';
const { runFrames } = await import('../src/scripted.js');
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const W = 320, H = 180;
const engine = createEngine({ title: 'quality-shadows', name: 'quality-shadows', width: W, height: H, headless: true, lights: false, quality: { preset: 'high', rt: true, log: false } });
const frames = async n => { for (let i = 0; i < n; i++) await runFrames(engine, 1); };
const settled = async () => { for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) await runFrames(engine, 1); };
const point = engine.mod.get('shadows.enabled');
const ask = v => point.take({ owner: 'shadows-check', layer: 'settings', set: v });
try {
  await engine.start();
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xcccccc }));
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xaa5533 }));
  box.position.y = 1; box.castShadow = true; ground.receiveShadow = true;
  const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(8, 6, 0); sun.castShadow = true;
  engine.scene.add(ground, box, sun);
  engine.camera.position.set(0, 14, 0.5); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld(true);
  await settled(); await frames(8);
  // 地面上盒子的影子里一点，对一个同样受光的亮点：比值低 = 影子画出来了
  const px = p => { const v = p.clone().project(engine.camera); return [Math.round((v.x + 1) / 2 * (W - 1)), Math.round((1 - v.y) / 2 * (H - 1))]; };
  const lum = p => {
    const data = engine.renderer.readPixels(), [x, y] = px(p); let s = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const i = ((y + dy) * W + x + dx) * 4; s += data[i] + data[i + 1] + data[i + 2]; }
    return s / 9;
  };
  const ratio = () => lum(new THREE.Vector3(-2.5, 0, 0)) / Math.max(1, lum(new THREE.Vector3(6, 0, 6)));
  const cycle = async label => {
    const on0 = ratio();
    check(on0 < 0.7, `${label}: shadows on, the shadow is drawn (shadow/lit ${on0.toFixed(2)})`);
    ask(false); await frames(12);
    check(engine.gfx.shadows.enabled === false && !engine.renderer.shadowMap.enabled, `${label}: the settings layer switched shadows off`);
    const off = ratio();
    check(off > 0.9, `${label}: shadows off, no shadow in the picture (${off.toFixed(2)})`);
    point.release('shadows-check'); await frames(12);
    const on1 = ratio();
    check(engine.gfx.shadows.enabled === true && on1 < 0.7, `${label}: shadows back on, the shadow is back (${on1.toFixed(2)})`);
  };
  // DLSS-RR must be requested at startup, before switching to raster.
  const reason = raySkipReason(engine.renderer);
  if (reason) console.log('skip: cross-path shadows: ' + reason);
  else {
    check(engine.quality.caps.path === 'rays', 'started on rays');
    await cycle('rays path');
    ask(false); await frames(4);
    engine.mod.get('render.rayTracing').take({ owner: 'shadows-check', layer: 'settings', set: false });
    await settled(); await frames(12);
    check(!engine.renderer.shadowMap.enabled && ratio() > 0.9, `shadows off across a path switch: still off (${ratio().toFixed(2)})`);
    point.release('shadows-check'); await frames(12);
  }
  check(engine.quality.caps.path === 'raster', 'raster path active');
  await cycle('raster path');

  // the game's own write is the same switch
  engine.gfx.shadows.enabled = false; await frames(2);
  check(!engine.renderer.shadowMap.enabled, 'engine.gfx.shadows.enabled = false works on native');
  engine.gfx.shadows.enabled = true;
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
