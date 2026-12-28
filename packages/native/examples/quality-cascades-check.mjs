#!/usr/bin/env node
// native 的级联阴影是引擎的太阳策略（engine/render/shadows.js sunPolicy），和浏览器同一份实现（render/cascades.tsl.js 的 CascadeNode）：
// native 默认不放引擎灯，场景里游戏自己的第一盏投影平行光就是那盏太阳，光栅路径上直接挂级联，级数由阴影档位定（low 2 / medium 3 / high 4 / ultra 4），覆盖 min(120 m, camera.far)；
// 光追路径上没有（太阳阴影是光线）；切路径再切回来级联重新挂上；游戏 engine.gfx.shadows.add({ kind: 'cascades' }) 是在这套上叠选项，remove() 还回引擎的；castShadow 关掉级联摘掉。
// 用法：node examples/quality-cascades-check.mjs（没有光追的机器跳过切路径那一段，照实打印）
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const W = 320, H = 180;
const engine = createEngine({ tools: true, title: 'quality-cascades', name: 'quality-cascades', width: W, height: H, headless: true, lights: false, quality: { preset: 'low', log: false } });
await engine.start();
const frames = async n => { for (let i = 0; i < n; i++) await engine.dev.step(1 / 60); };
const settled = async () => { for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) await engine.dev.step(1 / 60); };
const rays = engine.mod.get('render.rayTracing');
const onPath = async wantRays => { rays.take({ owner: 'cascades-check', layer: 'settings', set: wantRays }); await settled(); await frames(8); return engine.quality.caps.path; };
const node = sun => sun.shadow.shadowNode;
try {
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(30, 30).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xcccccc }));
  const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xaa5533 }));
  box.position.y = 1; box.castShadow = true; ground.receiveShadow = true;
  const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(8, 6, 0); sun.castShadow = true;
  engine.scene.add(ground, box, sun, sun.target);
  engine.camera.position.set(0, 14, 0.5); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld(true);
  await settled();
  const raster = await onPath(false);
  check(raster === 'raster', `on the raster path (${raster})`);
  await frames(8);
  // 地面上盒子影子里一点，对一个同样受光的亮点：比值低 = 影子画出来了
  const px = p => { const v = p.clone().project(engine.camera); return [Math.round((v.x + 1) / 2 * (W - 1)), Math.round((1 - v.y) / 2 * (H - 1))]; };
  const lum = p => {
    const data = engine.renderer.readPixels(), [x, y] = px(p); let s = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const i = ((y + dy) * W + x + dx) * 4; s += data[i] + data[i + 1] + data[i + 2]; }
    return s / 9;
  };
  const ratio = () => lum(new THREE.Vector3(-2.5, 0, 0)) / Math.max(1, lum(new THREE.Vector3(6, 0, 6)));
  const mounted = (label, n) => {
    const c = node(sun);
    check(!!c?.isCascadeNode && c.lights.length === n, `${label}: the sun's shadow node is the engine's CascadeNode with ${n} cascades (${c?.constructor?.name}, ${c?.lights?.length})`);
    check(engine.gfx.shadows.csm === c && c.camera === engine.camera, `${label}: engine.gfx.shadows.csm is that node and it splits engine.camera`);
    const r = ratio();
    check(r < 0.7, `${label}: the cascades draw the box's shadow (shadow/lit ${r.toFixed(2)})`);
  };
  mounted('low: the game sun gets the engine policy', 2);
  check(engine.gfx.shadows.csm.maxFar === Math.min(120, engine.camera.far), `reach is min(120 m, camera.far) (${engine.gfx.shadows.csm.maxFar})`);
  const firstEnd = () => node(sun).breaks[0] * node(sun).maxFar;
  const compact = firstEnd();
  check(compact > 15 && compact < 24, 'near map covers the compact caster without wasting half its width (' + compact + ')');
  const split = engine.gfx.shadows.add({ kind: 'cascades', light: sun, split: 'uniform' });
  await frames(3);
  check(firstEnd() >= 60, 'explicit uniform split takes precedence');
  split.remove();
  await frames(4);
  check(Math.abs(firstEnd() - compact) < 0.01, 'automatic near split restored');
  const distant = box.clone();
  distant.position.x = 55;
  engine.scene.add(distant);
  await frames(65);
  check(firstEnd() >= 30 && node(sun).maxFar === 120, 'a distant caster restores practical coverage');
  engine.scene.remove(distant);
  await frames(65);
  check(Math.abs(firstEnd() - compact) < 0.01, 'compact coverage after unloading');
  const level = engine.mod.get('gfx.shadows');
  level.take({ owner: 'cascades-check', layer: 'settings', set: 'high' }); await frames(8);
  mounted('level high', 4);
  const sizes = node(sun).lights.map(l => l.shadow.mapSize.x);
  check(sizes.every(x => x === sizes[0]), `every cascade has the sun's map size (${sizes})`);
  // 游戏的选项叠在引擎那套上，remove() 还回引擎的
  const h = engine.gfx.shadows.add({ kind: 'cascades', light: sun, maxFar: 60 });
  await frames(4);
  check(engine.gfx.shadows.csm.maxFar === 60 && engine.gfx.shadows.csm.cascades === 4, `the game's maxFar goes over the engine's set (${engine.gfx.shadows.csm.maxFar}, ${engine.gfx.shadows.csm.cascades} cascades)`);
  h.remove(); await frames(4);
  check(engine.gfx.shadows.csm.maxFar === Math.min(120, engine.camera.far), 'remove(): the engine\'s own reach is back');
  engine.gfx.shadows.enabled = false; await frames(8);
  check(ratio() > 0.9, `shadows.enabled = false: no shadow (${ratio().toFixed(2)})`);
  engine.gfx.shadows.enabled = true; await frames(8);
  check(ratio() < 0.7, `shadows.enabled = true: the shadow is back (${ratio().toFixed(2)})`);
  level.release('cascades-check'); await frames(8);
  // 切路径会重建 Quality：光追路径上太阳阴影是光线，没有级联；切回光栅后策略重新挂上
  if (await onPath(true) === 'rays') {
    check(!node(sun)?.isCascadeNode && engine.gfx.shadows.csm === null, 'ray path: no cascades (ray shadows cover the sun)');
    await onPath(false);
    mounted('back on the raster path after a ray path', 2);
  } else console.log('skip path switch: this machine has no ray path');
  sun.castShadow = false; await frames(4);
  check(!node(sun)?.isCascadeNode && engine.gfx.shadows.csm === null, 'castShadow = false: the cascades are taken down');
  sun.castShadow = true; await frames(8);
  mounted('castShadow = true again', 2);
  rays.release('cascades-check');
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
