#!/usr/bin/env node
// 动态描述符环在 pass 之间按用量换帧（addon device.cpp splitFrameBetweenPasses）。
// 为什么：环满只能在 pass 外换帧；一帧里很多 pass（探针烘焙每批一个 pass、几十次反弹之间没有帧边界）会把 32768 个位置累积填满，
// 满的那一刻恰好开着一个 pass 就报 "per-frame dynamic descriptor ring overflow"（R3 设计 §4，别墅低档无光追烘焙）。
// 两项：
//   many passes  一帧（只 beginFrame 一次）里往渲染目标画很多遍、每遍一个 pass，累计描述符远超 32768：不报错，且确实跨过了一个环的量
//   one pass     一个 pass 里一次画的描述符占用（framestats 的单节点峰值）：报出来，看离一半（16384）还多远，决定要不要拆 pass
await import('../src/register.js');
const THREE = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');

const RING = 32768;
const renderer = await new NativeRenderer({ width: 64, height: 64 }).init();
let failed = false;
const check = (ok, msg) => { if (!ok) failed = true; console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };

// 每个网格自己的材质和物体 uniform：一次 draw 要好几个动态描述符
const scene = new THREE.Scene();
const cam = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
cam.position.set(0, 0, 30);
for (let i = 0; i < 300; i++) {
  const m = new THREE.Mesh(new THREE.BoxGeometry(0.3, 0.3, 0.3), new THREE.MeshBasicMaterial({ color: new THREE.Color().setHSL(i / 300, 0.5, 0.5) }));
  m.position.set((i % 20) - 10, Math.floor(i / 20) - 7, 0);
  scene.add(m);
}
const rt = new THREE.RenderTarget(64, 64);

renderer.beginFrame();
renderer.setRenderTarget(rt);
let err = null, passes = 0;
const total0 = native.frameStats().dynResTotal ?? null;
try {
  for (; passes < 200; passes++) {
    scene.children[passes % 300].position.x += 1e-3;   // 物体 uniform 每遍都变，强制重新上传（同一帧里不变的 uniform 会复用描述符）
    for (const m of scene.children) m.material.color.offsetHSL(1e-4, 0, 0);
    renderer.render(scene, cam);
  }
} catch (e) { err = e; }
renderer.setRenderTarget(null);
const st = native.frameStats();
const total1 = st.dynResTotal ?? null;
const used = total0 != null && total1 != null ? total1 - total0 : null;
check(!err, `many passes: ${passes} passes in one frame, no ring overflow${err ? ` (${err.message})` : ''}`);
check(used != null && used > RING, `many passes: ${used ?? '?'} dynamic descriptors in the frame (more than one ring, ${RING})`);
const peak = { pass: st.dynRes?.peakEverPass, count: st.dynRes?.peakEver };
console.log(`info one pass: peak descriptors of a single pass ${JSON.stringify(peak)} (split a pass only if this nears ${RING / 2})`);
process.exit(failed ? 1 : 0);
