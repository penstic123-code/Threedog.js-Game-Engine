#!/usr/bin/env node
// GI 分层图的环形窗口（engine/render/giCover.js CoverRing、giPool.js writeCover）在 native 上：窗口按条走若干步（直走、斜走、跨环形接缝、条还在回读时再走一步、跳过半窗、走回），
// 只画新露出的条；走完后从偏移池回读的环形块 = CPU 的环形数组 = 在终点整图重画的另一份池的块，逐纹素。与浏览器两后端同一段代码（engine/tests/gi-volume/coverRingCheck.js）。
// 为什么在 native 里也测：矩形正交相机（渲染目标的 viewport）与整图在同一纹素取到同一高度、条的行序、跨接缝的 copyRegion，三个后端各自可能坏。
await import('../src/register.js');
const THREE = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { coverRingCheck } = await import('../../engine/tests/gi-volume/coverRingCheck.js');

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const renderer = await new NativeRenderer({ width: 8, height: 8 }).init();
// 一间盒子房（屋顶、地板、四面墙）加一块斜屋顶：纹素中心落在斜面上时，矩形相机与整图的插值高度也得一样
const scene = new THREE.Scene(), mat = new THREE.MeshBasicMaterial();
const box = (sx, sy, sz, x, y, z, rx = 0) => { const m = new THREE.Mesh(new THREE.BoxGeometry(sx, sy, sz), mat); m.position.set(x, y, z); m.rotation.x = rx; m.castShadow = true; scene.add(m); };
box(8.4, 0.2, 6.4, 0, -0.1, 0); box(8.4, 0.2, 6.4, 0, 3.1, 0); box(0.2, 3, 6.4, -4.1, 1.5, 0); box(0.2, 3, 6.4, 4.1, 1.5, 0); box(8, 3, 0.2, 0, 1.5, -3.1); box(8, 3, 0.2, 0, 1.5, 3.1);
box(5, 0.2, 5, 8, 2.5, 6, 0.4);
scene.updateMatrixWorld(true);
const r = await coverRingCheck(renderer, scene);
console.log(JSON.stringify(r));
check(r.gpuVsCpu === 0 && r.roofed > 0, `GPU 环形块 = CPU 环形数组（${r.steps} 步，最大差 ${r.gpuVsCpu}，接缝偏移 ${r.seam}，屋顶下 ${r.roofed} 纹素）`);
check(r.ringVsWhole <= 1e-4 && r.wholeGpu <= 1e-4, `走过的环 = 终点整图重画：高度 CPU ${r.ringVsWhole}、GPU 块 ${r.wholeGpu}`);
check(r.skyVsWhole <= 1e-4 && r.bandOver <= 1e-6, `遮天比例：带外 = 整图（${r.skyVsWhole}），离窗口边 SKY_REACH 以内的带里不高于整图（${r.bandOver}）`);
console.log(`     越一格落地 ${r.stripMs} ms、上传 ${r.stripKB} KB；整图 ${r.wholeMs} ms、${r.wholeKB} KB（窗口 128 纹素）`);
renderer.dispose();
if (failed) { console.error('FAIL cover ring'); process.exit(1); }
console.log('ok   cover ring');
process.exit(0);
