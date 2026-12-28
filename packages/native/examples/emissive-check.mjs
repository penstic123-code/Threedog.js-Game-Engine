#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// 发光面 NEE 的 GPU 测量（docs/plans/done/2026-12-05-r4b-emissive-design.md 第 5 节第 0 步第 3、5 条；第 3 步用同一个脚本判「NEE 开」）。
// 场景是 scene/emissive.js，「视图 A / B 的接收点」是它导出的 REGIONS（地面矩形）：像素中心的相机光线打到 y = 0 平面、落在矩形里的像素，
// 跟 CPU 预测（examples/emissive-nee-predict.mjs）说的是同一批点。亮度一律是线性亮度 0.2126 r + 0.7152 g + 0.0722 b。
// 所有亮度和噪点测量里发光条不动（不调 step）：参考图画的是 x = -3 处的发光条，实时画面要跟它是同一个场景。
//
// 量（--only 选一部分，逗号分开；默认全跑）：
//   ref     1024 spp 参考（src/pathtrace.js），两个种子：路径追踪器的随机数按帧号（第 0..spp-1 帧）取，没有种子参数，所以第二个种子是
//           「第 spp..2spp-1 帧」：另建一个追踪器画 2·spp，区域均值 m2 = 2·m(2spp) − m(spp)（每像素样本数相同，逐像素也成立）。ρ = |m1 − m2| / m1。
//   b0      high 档、固定曝光、--frames 帧（默认 120），读放大器输出（显示分辨率、曝光之前的线性 HDR），B0 = |mean_high − m1| / m1。
//           B0 本身含模型差：参考用 _rtBrdfCos，光栅走 three 的能量分配。
//   sigma   同样的设置再跑一次，帧数 --frames + 40（实时画面的随机数按帧号取，换帧窗就是换种子），σ = |mean_1 − mean_2| / mean_1。
//   noise   N0：rtGI 的 bounces uniform 设成 1、3 盏点光强度设成 0（只在本脚本里改），预热 --warm 帧（默认 32，探针网格和渲染图别名先稳定），
//           再连续 16 帧（--noise-frames）读渲染分辨率的「场景 pass output + restir.radiance（没挂 ReSTIR 时为 0）」。
//           N0 = 区域内逐像素跨帧方差（K−1 归一）的均值 / 区域内逐像素均值的均值²。另报 gateGI = 0（rtGI 整个不跑）时同一个量：
//           除 rtGI 以外的跨帧抖动（相机抖动、AO 等）的底，NEE 改不掉它；它要是接近门槛，门槛就达不到。
//   walk    切档没有尖峰（第 3 步第 4 条）：high 站稳后改 settings 源往下走到 medium、再走回 high，每帧读 RR 之前的画面
//           （output + restir.radiance）的区域平均亮度；每次换档那一帧的值必须落在前 3 帧和后 3 帧的 [最小, 最大] 范围内，两端各放宽 1 %。
//           只抓单帧尖峰或凹陷，不比两档稳态亮度（两档的 GI 本来就不同）。
//   timing  视图 A、发光条在动，high 档跑 --timing 帧（默认 120），后 60 帧取 describe().frame 的整帧 GPU 毫秒和 'scene' pass（rtGI 在它的
//           光照模型里）毫秒的中位数；再在 gateGI = 0 下跑一遍，两者之差是 rtGI 本身的毫秒。
//   far     远处的发光体（scene/emissive.js 之外的小场景，就在本脚本里）：地面、一堵墙、150 m 高处一块朝下的 400 x 400 m 发光板，没有别的光。
//           相机看墙，墙上的光全靠「余弦光线打到地面 → 读地面格子的辐射缓存」，地面格子的光全靠更新路径对发光板的 NEE（命中发光表网格不计自发光）。
//           RR 之前、预热 --warm 帧后连读 8 帧的整图均值，emitNee 开对关（关 = 命中计数，光线 1e4 m 都算）相差 <= 10 %、且关时大于 0：
//           NEE 的距离上限比更新路径的光线短时，100 m 外的发光体两边都不算，开时整图是黑的。
//   night   nightlights 的发光强度动画：裸 NativeRenderer 开光追，每帧给全部发光材质改 emissiveIntensity（黄昏渐亮那种全部一起变），
//           给 updateRaytracingScene 计时（refreshMaterial 在它里面、对每个用到的材质每帧都跑），跟不动时比；再给 121 条权重的
//           buildAliasTable 计时，这是第 2 步「发光强度在动就每帧重建网格级 alias」要多花的。
//
// 噪点门槛（第 0 步定死，之后不改）：视图 A relVar_on ≤ N0(A) × R_A × 1.5 = N0(A) × 0.072，视图 B relVar_on ≤ 1.05 × N0(B)，
// 写在下面 THRESHOLD 里。noise 一节每次都拿本次的数跟它比（第 3 步 NEE 开时就是验收；NEE 关时视图 A 必然不过，只打印）。
//
// 每组在一个子进程里跑（不同视图、不同管线设置互不影响），子进程打印一行 JSON，父进程汇总。
// 用法：node examples/emissive-check.mjs [--only ref,b0,sigma,noise,far,walk,timing,night] [--frames 120] [--spp 1024] [--views A,B] [--emit-nee 0|1]
// --emit-nee 0 把 rtGI 的 emitNee uniform 设成 0（NEE 和第 0 跳跳过都关，就是第 3 步之前的算法），是第 3 步第 1、2 条的对照；默认 1。
import { spawnSync } from 'node:child_process';
import { exposureToEv100 } from '../../engine/render/units.js';
import { fileURLToPath } from 'node:url';

const arg = (name, def) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : def; };
const FRAMES = +arg('--frames', '120');
const SPP = +arg('--spp', '1024');
const WARM = +arg('--warm', '32');
const NOISE_FRAMES = +arg('--noise-frames', '16');
const TIMING_FRAMES = +arg('--timing', '120');
const EMIT_NEE = +arg('--emit-nee', '1');   // rtGI's emitNee uniform for the high-tier runs: 0 = the old hit-counting algorithm (the control), 1 = NEE
const EXPOSURE = 1;   // 固定曝光：读的是曝光之前的线性图，固定掉只是不让自动曝光（按墙钟收敛）让两次运行的管线状态不同
// 第 0 步按本脚本实测的 N0 算出、定死的门槛（relVar，同样的测量配置：bounces = 1、点光关、16 帧；2026-12-06 RTX 5060 Laptop 实测
// N0(A) = 32.58、N0(B) = 14.62，两次运行逐位相同：rtGI 的方向用确定的 R3 序列）。
// 视图 A：规则不变（relVar_on <= N0(A) × 0.072），基数按现行 GI 算法重量。GI 换了算法（每跳全 BSDF、辐射缓存）、发光面改成只按材质的那一面发光
// （rtNodes.js _rtEmitsFrom，以前两面都发、闭合发光体被 NEE 数两遍，均值偏高 5 %）之后，同样配置 NEE 关的 N0(A) 重量为 49.47
// （2026-12-10，RTX 5060 Laptop，--emit-nee 0），49.47 × 0.072 = 3.562。
const THRESHOLD = { A: 3.562, B: 15.35 };

const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;
function halfToFloat(h) {
  const s = h & 0x8000 ? -1 : 1, e = (h >> 10) & 0x1f, m = h & 0x3ff;
  if (e === 0) return s * m * 2 ** -24;
  if (e === 31) return m ? NaN : s * Infinity;
  return s * (1 + m / 1024) * 2 ** (e - 15);
}
/** 回读的 RGBA（half 或 float）→ 每像素线性亮度 */
function lumOf(px, n) {
  if (!n || px.length !== n * 4) throw Error('invalid RGBA readback');
  const half = px instanceof Uint16Array, out = new Float32Array(n);
  const v = half ? (k) => halfToFloat(px[k]) : (k) => px[k];
  for (let i = 0; i < n; i++) out[i] = lum(v(i * 4), v(i * 4 + 1), v(i * 4 + 2));
  return out;
}

// ---------------------------------------------------------------- 子进程
if (process.argv.includes('--child')) {
  await measure();
  process.exit(0);
}
async function measure() {
  const what = arg('--child'), view = arg('--view', 'A');
  await import('../src/register.js');
  const THREE = await import('three/webgpu');

  /** 视图 view 的接收点像素：row 0 在上，像素中心的相机光线打到 y = 0、落在 REGIONS[view] 里 */
  const regionMask = (mod, camera, w, h) => {
    const R = mod.REGIONS[view], mask = new Uint8Array(w * h), o = new THREE.Vector3(), d = new THREE.Vector3();
    camera.updateMatrixWorld();
    o.setFromMatrixPosition(camera.matrixWorld);
    let n = 0;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      d.set((2 * (x + 0.5)) / w - 1, 1 - (2 * (y + 0.5)) / h, 0.5).unproject(camera).sub(o);
      if (d.y >= 0) continue;
      const t = -o.y / d.y, px = o.x + t * d.x, pz = o.z + t * d.z;
      if (px >= R.x[0] && px <= R.x[1] && pz >= R.z[0] && pz <= R.z[1]) { mask[y * w + x] = 1; n++; }
    }
    if (n === 0) throw new Error(`emissive-check: view ${view} sees no pixel of its region`);
    return mask;
  };
  const regionMean = (L, mask) => { let s = 0, n = 0; for (let i = 0; i < L.length; i++) if (mask[i]) { s += L[i]; n++; } return s / n; };

  const mod = await import('../scene/emissive.js');
  const { width, height } = mod.SIZE;
  const out = {};

  if (what === 'ref') {
    // 参考：照 bin/shot.mjs --reference 的设置，裸 NativeRenderer、没有 Quality
    const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
    const { createPathTracer } = await import('../src/pathtrace.js');
    const renderer = await new NativeRenderer({ width, height }).init();
    try {
      if (renderer.backend.raytracingSupported === false) { console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`); return; }
      const { scene, camera } = mod.build({ view });
      renderer.raytracing = { shadows: true, reflections: false, sunAngularSize: 0 };
      const mask = regionMask(mod, camera, width, height);
      const t0 = performance.now();
      const tracer = createPathTracer(renderer, scene, camera, { width, height });
      let L1, L12;
      try {
        L1 = lumOf(await tracer.render(SPP), width * height);
        L12 = lumOf(await tracer.render(2 * SPP), width * height);
      } finally { tracer.dispose(); }
      const m1 = regionMean(L1, mask), m12 = regionMean(L12, mask);
      Object.assign(out, { view, spp: SPP, m1, m2: 2 * m12 - m1, seconds: (performance.now() - t0) / 1000 });
    } finally { await renderer.dispose(); }
  } else if (what === 'night') {
    const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
    const { updateRaytracingScene } = await import('../src/raytracing.js');
    const { buildAliasTable } = await import('../src/lightStore.js');
    const { build } = await import('../scene/nightlights.js');
    const renderer = await new NativeRenderer({ width: 640, height: 360 }).init();
    try {
      if (renderer.backend.raytracingSupported === false) { console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`); return; }
      renderer.raytracing = { shadows: true, reflections: true, sunAngularSize: 0 };
      const { scene, camera } = build();
      const mats = new Map();   // 发光材质 → 原强度；网格数按材质数
      let meshes = 0;
      scene.traverse(o => {
        const m = o.isMesh && o.material;
        if (!m?.emissive || (m.emissive.r === 0 && m.emissive.g === 0 && m.emissive.b === 0)) return;
        meshes++;
        if (!mats.has(m)) mats.set(m, m.emissiveIntensity);
      });
      const N = 300, SKIP = 60;
      const run = (animate) => {
        const ms = [];
        for (let f = 0; f < N; f++) {
          renderer.beginFrame();
          let k = 0;
          if (animate) for (const [m, base] of mats) m.emissiveIntensity = base * (0.55 + 0.45 * Math.sin(f * 0.05 + k++));
          const t = performance.now();
          updateRaytracingScene(renderer, scene, { camera });
          if (f >= SKIP) ms.push(performance.now() - t);
          renderer.render(scene, camera);
        }
        for (const [m, base] of mats) m.emissiveIntensity = base;
        return median(ms);
      };
      const still = run(false), moving = run(true), still2 = run(false);
      // 第 2 步网格级 alias 的重建：每个发光网格一条权重（功率），条数等于网格数
      const w = Float64Array.from({ length: meshes }, (_, i) => 1 + (i % 7));
      const at = [];
      for (let r = 0; r < 2000; r++) { const t = performance.now(); buildAliasTable(w); if (r >= 200) at.push(performance.now() - t); }
      Object.assign(out, { emissiveMaterials: mats.size, emissiveMeshes: meshes, syncStillMs: Math.min(still, still2), syncMovingMs: moving, aliasBuildMs: median(at) });
    } finally { await renderer.dispose(); }
  } else {
    // b0 / sigma / noise / timing：high 档的实时管线
    const { createEngine } = await import('../src/engine.js');
    const { presetSettings } = await import('../src/quality.js');
    const { runFrames } = await import('../src/scripted.js');
    const { getRTUniforms } = await import('../src/rtNodes.js');
    const far = what === 'far';
    const engine = createEngine({ headless: true, lights: false, width, height, quality: { preset: 'high', rt: true, exposure: { ev100: exposureToEv100(EXPOSURE) } } });
    try {
      if (!await startRays(engine)) return;
      const { scene, camera, step } = far ? farScene(THREE) : mod.build({ view });
      engine.scene = scene; engine.camera = camera;
      const q = engine.quality;
      const noise = what === 'noise' || what === 'noise-nogi';
      if (noise && (!Number.isSafeInteger(NOISE_FRAMES) || NOISE_FRAMES < 2)) throw Error('--noise-frames must be an integer >= 2');
      if (noise) scene.traverse(o => { if (o.isPointLight) o.intensity = 0; });
      await q.prepare(scene, camera);
      const gi = engine.renderer.engineGI?.perPixel;
      if (!gi) throw Error('per-pixel RT GI missing on ray path');
      if (noise) gi.params.bounces.value = 1;
      getRTUniforms().emitNee.value = EMIT_NEE;
      const gateGI = what === 'noise-nogi' || what === 'timing-nogi' ? 0 : 1;
      const backend = engine.renderer.backend;
      const info = { view, levels: q.describe().levels, upscale: q.upscaleMode, restir: q.restirActive ? 'on' : `off (${q.restirWhy})` };
      // 每帧画之前把 gateGI 写回：Quality 换档时会写它，这里不能只写一次
      const tick = (f) => { getRTUniforms().gateGI.value = gateGI; if (what.startsWith('timing')) step(f); };

      if (far) {
        const tex = q.scenePass.renderTarget.textures[0];
        const read = async () => {
          const w = q.scenePass.renderTarget.width, h = q.scenePass.renderTarget.height;
          const L = lumOf(await backend.copyTextureToBuffer(tex, 0, 0, w, h), w * h);
          let s = 0;
          for (let i = 0; i < L.length; i++) s += L[i];
          return s / L.length;
        };
        let f = 0;
        await runFrames(engine, 1, { update: () => tick(f++) });
        await read();   // 先钉住回读的贴图（同 noise）
        await runFrames(engine, WARM, { update: () => tick(f++) });
        let sum = 0;
        for (let k = 0; k < 8; k++) { await runFrames(engine, 1, { update: () => tick(f++) }); sum += await read(); }
        Object.assign(out, info, { mean: sum / 8 });
      } else if (what === 'b0') {
        let f = 0;
        await runFrames(engine, FRAMES, { update: () => tick(f++) });
        // 放大器输出：显示分辨率、曝光之前的线性 HDR（Quality 的 outputNode 在它之后才乘曝光）
        const target = q._upscale?._outputTarget;
        if (!target) throw new Error('emissive-check: high tier without an upscaler output to read');
        const px = await backend.copyTextureToBuffer(target.texture, 0, 0, target.width, target.height);
        const mask = regionMask(mod, camera, target.width, target.height);
        Object.assign(out, info, { frames: FRAMES, mean: regionMean(lumOf(px, target.width * target.height), mask), size: [target.width, target.height] });
      } else if (what === 'walk') {
        // 区域平均亮度，RR 之前；换档会换渲染分辨率，所以每帧按当时的 scenePass 读、按当时的尺寸算区域
        const mean = async () => {
          const rt = q.scenePass.renderTarget, w = rt.width, h = rt.height;
          const L = lumOf(await backend.copyTextureToBuffer(rt.textures[0], 0, 0, w, h), w * h);
          if (q.restirActive) {
            const R = lumOf(await backend.copyTextureToBuffer(q.restir.radiance, 0, 0, w, h), w * h);
            for (let i = 0; i < L.length; i++) L[i] += R[i];
          }
          return regionMean(L, regionMask(mod, camera, w, h));
        };
        const series = [], switches = [], tiers = [];
        let cur = 'high';
        let f = 0;
        const frame = async () => { await runFrames(engine, 1, { update: () => tick(f++) }); series.push(await mean()); tiers.push(cur); };
        await frame();   // 回读过的贴图被钉住，不再参与渲染图别名；之后读到的才是本帧内容（同 noise）
        for (let k = 0; k < WARM; k++) await frame();
        const move = async (name) => {
          const before = gi.cache.describe();
          q.settingsSource = () => presetSettings(name);
          q._apply();
          cur = q.describe().levels.gi;
          switches.push(series.length);
          await frame();
          const after = gi.cache.describe();
          if (cur !== name || before.down === after.down) throw Error('GI budget did not switch to ' + name);
          if (before.rebuilds !== after.rebuilds) throw Error('GI cache rebuilt on tier change');
          for (let k = 0; k < 5; k++) await frame();
        };
        for (let k = 0; k < 6; k++) await frame();
        const start = cur;
        await move('medium');
        const low = cur;
        await move(start);
        for (let k = 0; k < 6; k++) await frame();
        Object.assign(out, info, { from: start, via: low, series, switches, tiers });
      } else if (noise) {
        const tex = q.scenePass.renderTarget.textures[0];   // MRT 第 0 张是 output
        const read = async () => {
          const w = q.scenePass.renderTarget.width, h = q.scenePass.renderTarget.height;
          const L = lumOf(await backend.copyTextureToBuffer(tex, 0, 0, w, h), w * h);
          if (q.restirActive) {
            const [rw, rh] = q.restir.describe().renderSize;
            if (rw !== w || rh !== h) throw new Error(`emissive-check: restir.radiance ${rw}x${rh} != scene pass ${w}x${h}`);
            const R = lumOf(await backend.copyTextureToBuffer(q.restir.radiance, 0, 0, w, h), w * h);
            for (let i = 0; i < L.length; i++) L[i] += R[i];
          }
          return { L, w, h };
        };
        let f = 0;
        await runFrames(engine, 1, { update: () => tick(f++) });
        await read();   // 先回读一次：回读过的贴图被钉住，不再参与渲染图的临时别名（addon/graph_alias.cpp），之后读到的才是本帧的内容
        await runFrames(engine, WARM, { update: () => tick(f++) });
        const frames = [];
        let size;
        for (let k = 0; k < NOISE_FRAMES; k++) {
          await runFrames(engine, 1, { update: () => tick(f++) });
          const r = await read();
          frames.push(r.L); size = [r.w, r.h];
        }
        const [w, h] = size, mask = regionMask(mod, camera, w, h), all = new Uint8Array(w * h).fill(1);
        Object.assign(out, info, { gateGI, frames: NOISE_FRAMES, size, region: relVar(frames, mask), image: relVar(frames, all) });
      } else {
        // timing / timing-nogi：GPU 时间戳晚约 2 帧，每帧采一次，取后一半的中位数
        const frameMs = [], sceneMs = [];
        let f = 0;
        await runFrames(engine, TIMING_FRAMES, { update: () => {
          tick(f);
          if (f >= TIMING_FRAMES / 2) {
            const d = engine.renderer.frame.describe();
            if (d.gpuMs) frameMs.push(d.gpuMs);
            const s = (d.passes || []).find(p => p.name === 'scene');
            if (s?.gpuMs) sceneMs.push(s.gpuMs);
          }
          f++;
        } });
        Object.assign(out, info, { gateGI, frameGpuMs: median(frameMs), sceneMs: median(sceneMs), samples: frameMs.length });
      }
    } finally { await engine.dispose(); }
  }
  console.log(JSON.stringify(out));
}

/** far 一节的场景：地面、墙、150 m 高处朝下的大发光板（单面，castShadow = false），黑背景、没有别的光 */
function farScene(THREE) {
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.05, 1000);
  camera.position.set(0, 1.6, 4);
  camera.lookAt(0, 1.6, -4);
  camera.updateMatrixWorld();
  const grey = new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 0.9 });
  const add = (geo, mat, y, z, shadow = true) => {
    const m = new THREE.Mesh(geo, mat);
    m.position.set(0, y, z);
    m.castShadow = shadow; m.receiveShadow = true;
    scene.add(m);
    return m;
  };
  add(new THREE.BoxGeometry(40, 0.2, 40), grey, -0.1, 0);
  add(new THREE.BoxGeometry(40, 10, 0.2), grey, 5, -4);
  add(new THREE.PlaneGeometry(400, 400).rotateX(Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x101010, emissive: 0xffffff, emissiveIntensity: 1 }), 150, 0, false).name = 'far panel';
  return { scene, camera, step: () => {} };
}

function median(a) { const s = [...a].sort((x, y) => x - y); return s.length ? s[s.length >> 1] : null; }
/** 逐像素跨帧方差（K−1 归一）的均值 / 逐像素均值的均值²，只算 mask 里的像素 */
function relVar(frames, mask) {
  const K = frames.length;
  if (K < 2 || frames.some(f => f.length !== mask.length)) throw Error('noise needs two or more matching frames');
  let sv = 0, sm = 0, n = 0;
  for (let i = 0; i < mask.length; i++) {
    if (!mask[i]) continue;
    let s = 0, s2 = 0;
    for (let k = 0; k < K; k++) { const v = frames[k][i]; s += v; s2 += v * v; }
    const m = s / K;
    sv += Math.max(0, (s2 - K * m * m) / (K - 1)); sm += m; n++;
  }
  const mean = sm / n;
  // An unlit region can be exactly black. Absolute variance is defined there, relative variance is not.
  if (mean === 0 && sv === 0) return { variance: 0, mean, pixels: n };
  const relVar = sv / n / (mean * mean);
  if (!Number.isFinite(relVar) || !Number.isFinite(mean) || !(mean > 0)) throw Error('invalid noise measurement');
  return { relVar, variance: sv / n, mean, pixels: n };
}

// ---------------------------------------------------------------- 父进程
const only = new Set((arg('--only', 'ref,b0,sigma,noise,far,walk,timing,night')).split(','));
const views = arg('--views', 'A,B').split(',');
function child(what, extra = []) {
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', what, ...extra, '--frames', String(FRAMES), '--spp', String(SPP), '--warm', String(WARM),
    '--noise-frames', String(NOISE_FRAMES), '--timing', String(TIMING_FRAMES), '--emit-nee', String(EMIT_NEE)], { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) { process.stderr.write(r.stdout + r.stderr); throw new Error(`emissive-check: ${what} ${extra.join(' ')} failed (exit ${r.status})`); }
  const lines = r.stdout.split(/\r?\n/);   // 退出时 DLSS 运行库可能往 stdout 打几行，只认自己那两种行
  const skip = lines.find(l => l.startsWith('skip:'));
  if (skip) { console.log(what + ': ' + skip); throw unsupported; }
  const res = JSON.parse(lines.find(l => l.startsWith('{')));
  if (what.startsWith('noise')) {
    const { region, image } = res;
    const darkControl = res.gateGI === 0 && region?.pixels > 0 && region.mean === 0 && region.variance === 0;
    if (res.frames !== NOISE_FRAMES || !Number.isFinite(image?.relVar) || (!darkControl && !Number.isFinite(region?.relVar))) {
      throw Error('invalid noise samples');
    }
  }
  measured = true;
  res.wall = (performance.now() - t0) / 1000;
  return res;
}
let failed = 0;
function verdict(text, ok) { console.log(`  ${ok ? 'PASS' : 'FAIL'} ${text}`); if (!ok) failed++; }
const f4 = (v) => (v == null ? 'n/a' : Number(v).toPrecision(4));
const pct = (v) => `${(v * 100).toFixed(2)} %`;

console.log(`emissive-check: scene/emissive.js, views ${views.join(', ')}`);
const unsupported = Symbol('unsupported');
let measured = false;
function group(fn) {
  try { fn(); }
  catch (e) { if (e !== unsupported) throw e; }
}
for (const v of views) group(() => {
  const r = {};
  if (only.has('ref') || only.has('b0')) {
    r.ref = child('ref', ['--view', v]);
    console.log(`  [${v}] reference ${SPP} spp x2 seeds: m1 ${r.ref.m1.toPrecision(6)}, m2 ${r.ref.m2.toPrecision(6)}, rho ${(Math.abs(r.ref.m1 - r.ref.m2) / r.ref.m1).toExponential(2)} (${r.ref.seconds.toFixed(0)} s)`);
  }
  if (only.has('b0')) {
    r.b0 = child('b0', ['--view', v]);
    console.log(`  [${v}] high ${FRAMES} f (${r.b0.upscale}, restir ${r.b0.restir}): mean ${f4(r.b0.mean)}, B0 ${pct(Math.abs(r.b0.mean - r.ref.m1) / r.ref.m1)}, high / ref ${(r.b0.mean / r.ref.m1).toFixed(4)}`);
  }
  if (only.has('b0') && EMIT_NEE === 1) {
    // 第 1 条：同样的帧数，emitNee 关掉就是第 3 步之前的算法，区域平均亮度差 <= max(2 %, 3 sigma)（sigma 来自下面的 sigma 段，没跑它就只用 2 %）
    r.off = child('b0', ['--view', v, '--emit-nee', '0']);
  }
  if (only.has('sigma')) {
    r.s1 = r.b0 ?? child('b0', ['--view', v]);
    r.s2 = child('b0', ['--view', v, '--frames', String(FRAMES + 40)]);
    console.log(`  [${v}] sigma: ${FRAMES} f mean ${f4(r.s1.mean)}, ${FRAMES + 40} f mean ${f4(r.s2.mean)}, sigma ${pct(Math.abs(r.s1.mean - r.s2.mean) / r.s1.mean)}`);
  }
  if (r.off) {
    const diff = Math.abs(r.b0.mean - r.off.mean) / r.off.mean, sigma = r.s2 ? Math.abs(r.s1.mean - r.s2.mean) / r.s1.mean : 0, lim = Math.max(0.02, 3 * sigma);
    verdict(`[${v}] NEE on vs off, same frames: mean ${f4(r.b0.mean)} vs ${f4(r.off.mean)}, diff ${pct(diff)} <= ${pct(lim)}`, diff <= lim);
    // 第 2 条：对参考不比基线（关）差。只打印、不判：高档的 DLSS-RR 对 NEE 之前的稀疏亮点和 NEE 之后的均匀噪点反应不同，RR 之前（noise 段、FULL 配置实测）
    // 开关两边的区域均值相同，RR 之后差零点几个百分点，那部分是降噪器的响应，不是 NEE 的偏差。要不要把它当门槛由协调者定。
    const e0 = Math.abs(r.off.mean - r.ref.m1) / r.ref.m1, rho = Math.abs(r.ref.m1 - r.ref.m2) / r.ref.m1;
    console.log(`  [${v}] vs reference: NEE on ${pct(Math.abs(r.b0.mean - r.ref.m1) / r.ref.m1)}, off ${pct(e0)} (B0 + 2 rho = ${pct(e0 + 2 * rho)}; informational)`);
  }
  if (only.has('noise')) {
    r.n0 = child('noise', ['--view', v]);
    r.nf = child('noise-nogi', ['--view', v]);
    const thr = v === 'A' ? r.n0.region.relVar * 0.072 : r.n0.region.relVar * 1.05;
    console.log(`  [${v}] N0 (bounces 1, point lights 0, ${NOISE_FRAMES} f, ${r.n0.size.join('x')}, restir ${r.n0.restir}): region ${f4(r.n0.region.relVar)} (mean ${f4(r.n0.region.mean)}, ${r.n0.region.pixels} px), whole image ${f4(r.n0.image.relVar)}`);
    if (r.nf.region.mean === 0) console.log(`  [${v}] without rtGI: black region, variance 0, relative variance undefined`);
    else console.log(`  [${v}] without rtGI (gateGI 0): region ${f4(r.nf.region.relVar)} (mean ${f4(r.nf.region.mean)}) = ${pct(r.nf.region.relVar / r.n0.region.relVar)} of N0; threshold from this run ${f4(thr)}`);
    if (EMIT_NEE === 1) {
      // NEE 不改期望值：RR 之前、同样帧窗，emitNee 开 / 关的区域均值要相同。场景里的发光条是 castShadow = false 的闭合细盒子，发光棋盘盒是
      // castShadow = true 的闭合盒子：发光面两面都算时（_rtEmitsFrom 之前）NEE 能抽到盒子朝里的那一半面，而不挡光的网格挡不住自己，视图 A 开比关
      // 亮 4.7 %。门槛 1.5 %：关时 16 帧的区域均值换帧窗只差约 0.1 %，开 / 关两个估计量各自的小偏差（缓存样本的定点上限）在零点几个百分点。
      r.n0off = child('noise', ['--view', v, '--emit-nee', '0']);
      const d = (r.n0.region.mean - r.n0off.region.mean) / r.n0off.region.mean;
      verdict(`[${v}] before RR, NEE on vs off: region mean ${f4(r.n0.region.mean)} vs ${f4(r.n0off.region.mean)}, diff ${pct(d)} within +-1.50 %`, Math.abs(d) <= 0.015);
    }
    if (THRESHOLD[v] != null && EMIT_NEE === 1) verdict(`[${v}] fixed noise threshold ${f4(THRESHOLD[v])}: this run ${f4(r.n0.region.relVar)}`, r.n0.region.relVar <= THRESHOLD[v]);
    else if (THRESHOLD[v] != null) console.log(`  [${v}] fixed threshold ${f4(THRESHOLD[v])}: this run ${f4(r.n0.region.relVar)} (NEE off, not judged)`);
  }
});
if (only.has('far')) group(() => {
  const on = child('far', ['--emit-nee', '1']), off = child('far', ['--emit-nee', '0']);
  const d = (on.mean - off.mean) / off.mean;
  verdict(`emitter 150 m away, before RR: NEE on ${f4(on.mean)} vs off (hits) ${f4(off.mean)}, diff ${pct(d)} within +-10 %`, off.mean > 0 && Math.abs(d) <= 0.1);
});
if (only.has('walk')) group(() => {
  const w = child('walk', ['--view', 'A']), n = w.series.length;
  let bad = 0;
  for (const k of w.switches) {
    const around = [...w.series.slice(Math.max(0, k - 3), k), ...w.series.slice(k + 1, Math.min(n, k + 4))];
    const lo = Math.min(...around) * 0.99, hi = Math.max(...around) * 1.01;
    const ok = w.series[k] >= lo && w.series[k] <= hi;
    bad += ok ? 0 : 1;
    console.log(`  walk switch at frame ${k} (tier ${w.tiers[k - 1]} -> ${w.tiers[k]}): ${f4(w.series[k])} in [${f4(lo)}, ${f4(hi)}] ${ok ? 'ok' : 'SPIKE'}`);
  }
  verdict(`tier walk ${w.from} -> ${w.via} -> ${w.from}: ${w.switches.length} switches, no single-frame spike or dip`, bad === 0 && w.switches.length > 0);
});
if (only.has('timing')) group(() => {
  const on = child('timing', ['--view', 'A']), off = child('timing-nogi', ['--view', 'A']);
  console.log(`  timing (view A, strip moving, ${on.samples} frames): frame GPU ${f4(on.frameGpuMs)} ms, scene pass ${f4(on.sceneMs)} ms; gateGI 0: frame ${f4(off.frameGpuMs)} ms, scene ${f4(off.sceneMs)} ms -> rtGI ~${f4(on.sceneMs - off.sceneMs)} ms`);
});
if (only.has('night')) group(() => {
  const n = child('night');
  console.log(`  nightlights: ${n.emissiveMaterials} emissive materials on ${n.emissiveMeshes} meshes; updateRaytracingScene ${f4(n.syncStillMs)} ms still, ${f4(n.syncMovingMs)} ms with every emissive material changing each frame; buildAliasTable(${n.emissiveMeshes}) ${f4(n.aliasBuildMs * 1000)} us`);
});
if (failed) { console.error(`emissive-check: ${failed} check(s) failed`); process.exit(1); }
if (!measured) process.exitCode = 77;
