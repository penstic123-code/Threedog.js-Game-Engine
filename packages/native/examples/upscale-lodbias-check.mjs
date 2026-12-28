#!/usr/bin/env node
// 放大器的纹理 LOD 偏置跟着档位走：UpscaleNode 以 -log2(ratio) - 1 写 backend.textureLodBias，材质贴图的采样器带上它（NativeBackend.updateSampler）。
// 换到另一个比例的档（setQuality）后，偏置要换成新比例的值，而且材质的绑定组下一帧就用上带新偏置的采样器
// （three 只在贴图版本变时重问采样器，所以由后端在偏置变化时让绑定组重挑）。
// 查：quality 档 -> performance 档 -> 回到 quality 档，每次换档后画一帧，
//   1. backend.textureLodBias 等于当前比例的值；
//   2. 材质贴图那个采样器绑定的键带着这个偏置，它的绑定组 ids 里放的正是这个键对应的原生采样器。
// 用法：node examples/upscale-lodbias-check.mjs [--warp]（需要 FSR 3；适配器没有时跳过）
import '../src/register.js';
import assert from 'node:assert/strict';

const warp = process.argv.includes('--warp');
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { RenderPipeline } = await import('three/webgpu');
const { pass } = await import('three/tsl');
const { upscale, upscaleMRT, QUALITY_RATIOS } = await import('../src/upscale/UpscaleNode.js');

// Exercise overlapping pipelines even on machines without the vendor SDK.
const stub = { setResolutionScale() {}, getMRT: () => ({}), getTextureNode: () => ({ build() {} }) };
for (const invalid of ['constructor', '__proto__', 'toString']) {
  assert.throws(() => upscale(stub, { quality: invalid }), { code: 'native-upscale-quality' });
  assert.throws(() => upscale(stub, { prebuild: [invalid] }), { code: 'native-upscale-quality' });
}
for (const reverse of [false, true]) {
  const probes = [];
  const backend = { isNativeBackend: true, textureLodBias: .25, upscaleInfo: { fsr3: 'unknown' },
    probeUpscale(opts) { probes.push(opts); return { fsr3: false }; } };
  const builder = { renderer: { backend }, context: {} };
  const a = upscale(stub), b = upscale(stub, { quality: 'performance' });
  a.setup(builder);
  b.setup(builder);
  a.setup(builder);
  a.setQuality('native');
  assert.throws(() => a.setQuality('constructor'), { code: 'native-upscale-quality' });
  assert.equal(backend.textureLodBias, -2);
  assert.throws(() => b.updateBefore(builder), { code: 'native-fsr3-unsupported' });
  assert.deepEqual(probes, [{ fsr3: true }]);
  const [first, last] = reverse ? [b, a] : [a, b];
  first.dispose();
  first.dispose();
  assert.equal(backend.textureLodBias, reverse ? -1 : -2);
  last.dispose();
  const bad = upscale({ ...stub, getMRT: () => null });
  assert.throws(() => bad.setup(builder), { code: 'native-upscale-mrt' });
  assert.equal(backend.textureLodBias, .25);
  bad.dispose();
}

const W = 320, H = 180;
const renderer = await new NativeRenderer({ width: W, height: H, warp }).init();
const supported = renderer.backend.probeUpscale({ fsr3: true }).fsr3;
if (supported !== true) {
  await renderer.dispose();
  if (supported !== false) throw new Error('Unresolved FSR 3 capability');
  console.log(`skip: no FSR 3 on this adapter (${renderer.info.upscale.reason || renderer.backend.adapter})`);
  process.exit(0);
}
const backend = renderer.backend;

// 带 mip 的贴图（线性 mip 过滤）：只有这种采样器带偏置
const N = 64, data = new Uint8Array(N * N * 4);
for (let i = 0; i < N * N; i++) { const c = ((i % N) >> 3 ^ (i / N) >> 3) & 1 ? 230 : 30; data.set([c, c, c, 255], i * 4); }
const tex = new THREE.DataTexture(data, N, N);
tex.generateMipmaps = true; tex.minFilter = THREE.LinearMipmapLinearFilter; tex.magFilter = THREE.LinearFilter; tex.needsUpdate = true;
const scene = new THREE.Scene();
scene.add(new THREE.Mesh(new THREE.PlaneGeometry(4, 4), new THREE.MeshBasicMaterial({ map: tex })));
const camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 100);
camera.position.set(0, 0, 3);

// 记下材质贴图的采样器绑定（最后一次 updateSampler 给它的键）和放它的绑定组
let texBinding = null;
const updateSampler = backend.updateSampler.bind(backend);
backend.updateSampler = b => { const key = updateSampler(b); if (b.texture === tex) texBinding = b; return key; };
const groups = new Set();
const build = backend._buildBindGroup.bind(backend);
backend._buildBindGroup = g => { if (texBinding && g.bindings.includes(texBinding)) groups.add(g); return build(g); };

const pipeline = new RenderPipeline(renderer);
const scenePass = pass(scene, camera);
scenePass.setMRT(upscaleMRT('fsr3'));
const node = upscale(scenePass, { mode: 'fsr3', quality: 'quality' });
pipeline.outputNode = node;
const frame = () => { renderer.beginFrame(); pipeline.render(); };

let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

frame(); frame();
for (const q of ['quality', 'performance', 'quality']) {
  node.setQuality(q);
  frame();
  const want = -Math.log2(QUALITY_RATIOS[q]) - 1;
  check(backend.textureLodBias === want, `${q}: backend.textureLodBias ${backend.textureLodBias.toFixed(3)} = ${want.toFixed(3)}`);
  const key = texBinding?.samplerKey ?? '';
  check(key.endsWith(`,${want}`), `${q}: material sampler key carries the bias (${key})`);
  const id = backend._samplers.get(key);
  const used = [...groups].some(g => { const gd = backend.get(g); return gd.reallocGen === backend._texReallocGen && gd.ids && [...gd.ids].includes(id); });
  check(id !== undefined && used, `${q}: the material's bind group holds that sampler (id ${id})`);
}

pipeline.dispose();
await renderer.dispose();
if (failed) { console.error(`${failed} check(s) failed`); process.exit(1); }
console.log('upscale-lodbias-check passed');
