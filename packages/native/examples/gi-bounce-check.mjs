#!/usr/bin/env node
// GI 反弹段（engine/render/gi.js）每一遍都读得到上一遍：一间只从窗口进天光的封闭小屋（反照率 0.5），一个体积，烘两遍反弹段（passLimit 2、refineK 1）。
// 第 2 遍的采集里墙面多了第 1 遍的反弹光，所以体积均值必须上升、change 必须到 CONVERGED 以上。
// 为什么要这条：采集读烘焙池的那盏灯如果拿不到烘焙池（例如烘焙索引写了没上传：three 不刷新只被灯读的贴图，giPool.js writeIndex），
// 第 2 遍起的采集与第 1 遍逐位相同（change 0、均值不动），收敛路径停在纯第一跳，gi-room-check --check 才发现（几分钟）；这里一间屋、一档、两遍，几十秒。
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';

const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const engine = createEngine({ tools: true, title: 'gi-bounce-check', name: 'gi-bounce-check', width: 64, height: 64, headless: true, lights: false, quality: { preset: 'low', rt: false, exposure: { ev100: exposureToEv100(1) } } });
await engine.start();
const scene = engine.scene;

// 4 x 2.5 x 4 m 的屋子，厚 0.2 m 的盒子拼成（封闭实体，没有从背面看见的面），-z 墙上一个 2 x 1.2 m 的窗洞
const mat = new THREE.MeshStandardMaterial({ color: new THREE.Color(0.5, 0.5, 0.5), roughness: 1, metalness: 0 });
const room = new THREE.Group();
const box = (x0, x1, y0, y1, z0, z1) => { const m = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), mat); m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2); room.add(m); };
const T = 0.2;
box(-2 - T, 2 + T, -T, 0, -T, 4 + T); box(-2 - T, 2 + T, 2.5, 2.5 + T, -T, 4 + T);
box(-2 - T, -2, 0, 2.5, -T, 4 + T); box(2, 2 + T, 0, 2.5, -T, 4 + T); box(-2, 2, 0, 2.5, 4, 4 + T);
box(-2, -1, 0, 2.5, -T, 0); box(1, 2, 0, 2.5, -T, 0); box(-1, 1, 0, 0.9, -T, 0); box(-1, 1, 2.1, 2.5, -T, 0);
scene.add(room);
// 均匀天空：没有光追时天光只经 scene.environment 照到面上（同 gi-room-check 的 sky）
scene.background = new THREE.Color(1, 1, 1);
const env = new THREE.DataTexture(new Float32Array(4 * 4 * 2).fill(1), 4, 2, THREE.RGBAFormat, THREE.FloatType);
env.mapping = THREE.EquirectangularReflectionMapping; env.needsUpdate = true; scene.environment = env;
engine.camera.position.set(0, 1.2, 3.5); engine.camera.lookAt(0, 1.2, 0);

const gi = engine.gfx.gi;
gi.passLimit = 2; gi.refineK = 1;
const vol = gi.add({ kind: 'volume', name: 'room', fit: room });
for (let f = 0; f < 4000 && vol.info().bakes < 2; f++) await engine.dev.step(1 / 60);
const passes = vol.info().passes;
console.log('passes', JSON.stringify(passes));
const ok = passes.length >= 2 && passes[1].change >= 0.02 && passes[1].mean > passes[0].mean;
console.log(`${ok ? 'ok  ' : 'FAIL'} 反弹第 2 遍读到第 1 遍：均值 ${passes[0]?.mean} -> ${passes[1]?.mean}，change ${passes[1]?.change}（要 >= 0.02 且均值上升）`);
engine.stop?.();
process.exit(ok ? 0 : 1);
