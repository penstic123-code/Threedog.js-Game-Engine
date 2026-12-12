#!/usr/bin/env node
// GI brick 池（engine/render/giPool.js）在 native 上的三种拷贝都落在对的槽、对的层，回读逐位对得上：
//   显示池：CPU 的 SH 写进暂存小纹理（Data3DTexture），每 brick 7 次 3D 子区域拷贝进池（upload）；
//   烘焙池：采集网格的 7 子体图集（两端各一层 padding）按子体 3D 子区域拷贝进池（copyBake），padding 层不进池；
//   可见性：距离矩块 2D 子区域拷贝进 2D 池（copyDepth），CPU 偏移（含分层 w）经暂存小纹理拷进偏移池（writeOffsets）。
// 每个探针每个数都是不同的值（槽、探针、分量编码进去），拷错一层、一行、一个槽都会对不上。槽选在不同的行与层（sz > 1），
// 所以 z 方向的子区域起点不是 0。为什么在 native 里测：设计 §10-20 要核 native 的 3D 子区域 copyTextureToTexture，浏览器那边由 gi-volume 的读回测试管。
await import('../src/register.js');
const THREE = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { GIPool, slotPlace } = await import('../../engine/render/giPool.js');
const { readLayer } = await import('../../engine/render/backend.js');
const { DEPTH_TILE } = await import('../../engine/render/probeGridRead.tsl.js');

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };
const N = 5, NP = N * N * N, SH = 27, SUB = 7;
const { toHalfFloat, fromHalfFloat } = THREE.DataUtils, toHalf = v => fromHalfFloat(toHalfFloat(v));

const renderer = await new NativeRenderer({ width: 8, height: 8 }).init();
// 容量 40：布局按设备限制算出 sz（每格 z 上几个槽）与 2D 块阵；取最后一个槽与中间一个，起点在 x、y、z 都不为 0
const pool = new GIPool(renderer, { capacity: 40, spacing: 1, window: [4, 4, 4], cover: { size: 64 } });
const L = pool.layout, slots = [L.capacity - 1, Math.floor(L.capacity / 2)];
// brick 的存储跟池一起按布局分配（giPool.js 构造说为什么不按需）：建好就是满尺寸，拿槽不换纹理
const sized = [pool.sh.show.width, pool.sh.show.height, pool.sh.show.depth, pool.depth.width, pool.depth.height].join();
const taken = []; for (let s; (s = pool.take()) >= 0;) taken.push(s);
check(sized === [L.sx * 5, L.sy * 5, 7 * L.sz * 5, L.cols * 25 * DEPTH_TILE, L.rows * 5 * DEPTH_TILE].join() && taken.includes(slots[0]) && taken.includes(slots[1]),
  `池建好就是满尺寸（${pool.sh.show.width} x ${pool.sh.show.height} x ${pool.sh.show.depth}，距离矩 ${pool.depth.width} x ${pool.depth.height}）`);
console.log(`layout ${JSON.stringify(L)}, slots ${slots} at ${JSON.stringify(slots.map(s => slotPlace(L, s)))}`);
check(slots.some(s => slotPlace(L, s).z > 0), '测试槽里有 z 起点不为 0 的（3D 子区域的 z 偏移真被用到）');

// 每个数可辨认、在 half 里精确：(槽 % 5) x 7 + 探针 % 11 + 分量 / 32（探针差 1、一行 5、一层 25 都改变值；half 在 32..64 的步长正好 1/32）
const value = (slot, p, k) => toHalf(((slot % 5) * 7 + (p % 11)) + k / 32);
const zSub = N * L.sz;
/** 一个池（RenderTarget3D）里槽 slot 的 SH，按 syncFaces 的探针序 ((iz * 5 + iy) * 5 + ix) x 27 */
async function readSlot(rt, slot) {
  const at = slotPlace(L, slot), out = new Float32Array(NP * SH);
  for (let t = 0; t < SUB; t++) for (let iz = 0; iz < N; iz++) {
    const px = await readLayer(renderer, rt, N, N, t * zSub + at.z + iz, at.x, at.y), stride = px.length / N;
    for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++) for (let c = 0; c < 4; c++) {
      const k = t * 4 + c;
      if (k < SH) out[((iz * N + iy) * N + ix) * SH + k] = fromHalfFloat(px[iy * stride + ix * 4 + c]);
    }
  }
  return out;
}
const worst = (a, slot) => { let w = 0; for (let p = 0; p < NP; p++) for (let k = 0; k < SH; k++) w = Math.max(w, Math.abs(a[p * SH + k] - value(slot, p, k))); return w; };

// 1) 显示池：upload
pool.upload(slots.map(slot => { const sh = new Float32Array(NP * SH); for (let p = 0; p < NP; p++) for (let k = 0; k < SH; k++) sh[p * SH + k] = value(slot, p, k); return { slot, sh }; }));
for (const slot of slots) { const w = worst(await readSlot(pool.sh.show, slot), slot); check(w === 0, `显示池槽 ${slot}：暂存 -> 池 7 次 3D 子区域拷贝，回读最大差 ${w}`); }

// 2) 烘焙池：copyBake 从 three LightProbeGrid 图集形状的 3D 纹理（5 x 5 x 7·(5 + 2)，每子体两端 padding 层填 -1）拷
for (const slot of slots) {
  const data = new Uint16Array(N * N * SUB * (N + 2) * 4).fill(toHalfFloat(-1));
  for (let t = 0; t < SUB; t++) for (let iz = 0; iz < N; iz++) for (let iy = 0; iy < N; iy++) for (let ix = 0; ix < N; ix++) for (let c = 0; c < 4; c++) {
    const k = t * 4 + c, p = (iz * N + iy) * N + ix;
    data[(((t * (N + 2) + 1 + iz) * N + iy) * N + ix) * 4 + c] = toHalfFloat(k < SH ? value(slot, p, k) : 0);
  }
  const src = new THREE.Data3DTexture(data, N, N, SUB * (N + 2));
  Object.assign(src, { format: THREE.RGBAFormat, type: THREE.HalfFloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false, needsUpdate: true });
  renderer.initTexture(src);
  pool.copyBake(/** @type {any} */ ({ texture: src }), slot);
  const w = worst(await readSlot(pool.sh.bake, slot), slot);
  check(w === 0, `烘焙池槽 ${slot}：图集 7 子体（跳过 padding）-> 池 3D 子区域拷贝，回读最大差 ${w}`);
  src.dispose();
}

// 2b) 烘焙池：copyBake 从真的采集（probeCapture.js captureSteps 画进 makeCaptureTarget().atlas，RenderTarget3D）拷，与 readGrid 读同一图集逐位对上。
// 为什么另测：上面的源是 CPU 上传的 Data3DTexture，GI 反弹段拷的是采集渲染写的 3D 目标；这条路坏了时烘焙池一直是 0，反弹第 2 遍与第 1 遍逐位相同（gi-room-check passes change 0）
{
  const { captureSteps, makeCaptureTarget } = await import('../../engine/render/probeCapture.js');
  const { readGrid } = await import('../../engine/render/probes.js');
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(60, 1, 0.1, 100);
  scene.background = new THREE.Color(0.5, 0.25, 1);   // 均匀天空：每个探针 L0 一样，三通道可辨
  const cap = makeCaptureTarget([N, N, N]), slot = slots[0];
  for (const _ of captureSteps({ renderer, scene, camera }, { counts: [N, N, N], target: cap, resolution: 16, chunk: 1e9, rotation: null, position: (ix, iy, iz, out) => out.set(ix, iy, iz) }));
  pool.copyBake(cap.atlas, slot);
  const want = await readGrid(renderer, cap.atlas, [N, N, N]), got = await readSlot(pool.sh.bake, slot);
  let w = 0; for (let i = 0; i < want.length; i++) w = Math.max(w, Math.abs(got[i] - want[i]));
  check(want[0] > 0.1 && w === 0, `烘焙池槽 ${slot}：采集图集（RenderTarget3D，captureSteps 画的）-> 池，L0 ${want[0].toFixed(3)}，回读最大差 ${w}`);
  cap.dispose();
}

// 3) 可见性：copyDepth 的距离矩块（RG16F）与 writeOffsets 的偏移块（RGBA32F，CPU 是 three bake 的顺序 ix + iz·5 + iy·25，池里块序 (ix + iy·5, iz)）
for (const slot of slots) {
  const dw = N * N * DEPTH_TILE, dh = N * DEPTH_TILE, dv = (x, y) => toHalf((slot % 5) + (x % 17) / 32 + (y % 13) / 512);
  const depth = new Uint16Array(dw * dh * 2), offs = new Float32Array(N * N * N * 4);
  for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) { depth[(y * dw + x) * 2] = toHalfFloat(dv(x, y)); depth[(y * dw + x) * 2 + 1] = toHalfFloat(-dv(x, y)); }
  for (let i = 0; i < offs.length; i++) offs[i] = slot * 1000 + i;
  const tex = (d, w, h, format, type) => { const t = new THREE.DataTexture(d, w, h, format, type); Object.assign(t, { minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter, generateMipmaps: false, needsUpdate: true }); renderer.initTexture(t); return t; };
  const targets = { depth: { texture: tex(depth, dw, dh, THREE.RGFormat, THREE.HalfFloatType) } };
  pool.copyDepth(/** @type {any} */ (targets), slot);
  pool.writeOffsets(offs, slot);
  const at = slotPlace(L, slot);
  const d = await readLayer(renderer, pool.depth, dw, dh, 0, at.bx * dw, at.by * dh), ds = d.length / dh, dc = ds / dw;
  let wd = 0; for (let y = 0; y < dh; y++) for (let x = 0; x < dw; x++) { const v = d[y * ds + x * dc]; wd = Math.max(wd, Math.abs((d instanceof Uint16Array ? fromHalfFloat(v) : v) - dv(x, y))); }
  check(wd === 0, `距离矩池槽 ${slot}：块 (${at.bx}, ${at.by}) 回读最大差 ${wd}`);
  const o = await readLayer(renderer, pool.offset, N * N, N, 0, at.ox * N * N, at.oy * N), os = o.length / N;   // 偏移池的块阵有自己的列数（poolLayout ocols）
  let wo = 0;
  for (let iz = 0; iz < N; iz++) for (let x = 0; x < N * N; x++) for (let c = 0; c < 4; c++) wo = Math.max(wo, Math.abs(o[iz * os + x * 4 + c] - offs[((x % N) + iz * N + Math.floor(x / N) * N * N) * 4 + c]));
  check(wo === 0, `偏移池槽 ${slot}：块 (${at.ox}, ${at.oy}) 回读最大差 ${wo}`);
  targets.depth.texture.dispose();
}

pool.dispose();
renderer.dispose();
if (failed) { console.error('FAIL gi pool'); process.exit(1); }
console.log('ok   gi pool');
process.exit(0);
