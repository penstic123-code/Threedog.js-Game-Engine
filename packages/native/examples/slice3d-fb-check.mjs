#!/usr/bin/env node
// 画进 3D 渲染目标某一层的 pass，隔了很多帧再画同一层，必须落到那一层（不悄悄变成 0 或旧内容）。
// 为什么：native 画 3D 目标的一层是先画进一张 2D 临时 RT，pass 结束再拷进那一层（NVRHI 的 3D 子资源没法当附件，commands.cpp BeginPass）。
// 临时 RT 120 帧没人要就放掉（resources.cpp evictScratch2D），帧缓冲却按「3D 贴图 id + 层」缓存着、还指着旧的临时 RT：
// 画进旧的、拷的是新的（全 0），three LightProbeGrid 的 SH 图集（3D 目标逐层写）重烘就读回精确的 0（GI 第二遍起全黑，不报错）。
//   1) 全屏 pass 写一层，隔 130 帧再写另一个值，读回要是新值；
//   2) 引擎的探针采集（render/probeCapture.js，SH 图集是 3D 目标逐层写）烘一遍，隔 130 帧、天空亮度减半再烘，L0 要跟着减半。
await import('../src/register.js');
const THREE = await import('three/webgpu');
const { uniform, vec4 } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { readGrid } = await import('../../engine/render/probes.js');
const { captureSteps, makeCaptureTarget } = await import('../../engine/render/probeCapture.js');
const { freshFrame, readLayer, borrowRenderer } = await import('../../engine/render/backend.js');

let failed = false;
const check = (ok, msg) => { if (!ok) failed = true; console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); };
const IDLE = 130;   // 比临时 RT 的闲置上限（120 帧）多
const renderer = await new NativeRenderer({ width: 8, height: 8 }).init();
const idle = () => { for (let f = 0; f < IDLE; f++) freshFrame(renderer); };

// 1) 全屏 pass 写 3D 目标的第 1 层
{
  const rt = new THREE.RenderTarget3D(5, 5, 3, { type: THREE.HalfFloatType, depthBuffer: false });
  const value = uniform(0), mat = new THREE.NodeMaterial();
  mat.outputNode = vec4(value, value, value, 1);
  const quad = new THREE.QuadMesh(mat);
  const draw = async v => {
    value.value = v;
    freshFrame(renderer);
    borrowRenderer(renderer, () => { renderer.setRenderTarget(rt, 1); quad.render(renderer); });
    const px = await readLayer(renderer, rt, 5, 5, 1);
    return THREE.DataUtils.fromHalfFloat(px[0]);
  };
  const a = await draw(0.25);
  check(Math.abs(a - 0.25) < 1e-3, `3D 目标第 1 层第一次写 0.25，读回 ${a}`);
  idle();
  const b = await draw(0.75);
  check(Math.abs(b - 0.75) < 1e-3, `隔 ${IDLE} 帧再写 0.75，读回 ${b}`);
  rt.dispose(); mat.dispose();
}

// 2) 探针采集重烘：SH 图集是 3D 目标，逐层写
{
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(1, 1, 1);
  const floor = new THREE.Mesh(new THREE.BoxGeometry(6, 0.2, 6), new THREE.MeshStandardMaterial({ color: 0x808080 }));
  floor.position.y = -0.1; scene.add(floor);
  scene.updateMatrixWorld(true);
  const N = 3, target = makeCaptureTarget([N, N, N]), e = { renderer, scene, camera: new THREE.PerspectiveCamera(60, 1, 0.05, 50) };
  const bake = async () => {
    for (const _ of captureSteps(e, { counts: [N, N, N], target, resolution: 8, near: 0.05, far: 50, position: (ix, iy, iz, out) => out.set(-0.6667 + ix * 0.6667, 0.5333 + iy * 0.6667, -0.6667 + iz * 0.6667), rotation: null }));
    const sh = await readGrid(renderer, target.atlas, [N, N, N]);
    let s = 0; for (let p = 0; p < N * N * N; p++) s += sh[p * 27];
    return s / (N * N * N);
  };
  const first = await bake();
  idle();
  scene.background = new THREE.Color(0.5, 0.5, 0.5);
  const second = await bake();
  const ratio = second / first;
  check(first > 0 && Math.abs(ratio - 0.5) < 0.02, `隔 ${IDLE} 帧、天空减半重烘：L0 均值 ${first.toFixed(4)} -> ${second.toFixed(4)}（比 ${ratio.toFixed(3)}，应为 0.5）`);
  target.dispose();
}

renderer.dispose?.();
if (failed) { console.error('slice3d-fb-check: FAIL'); process.exit(1); }
console.log('slice3d-fb-check: ok');
