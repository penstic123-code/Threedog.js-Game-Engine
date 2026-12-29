#!/usr/bin/env node
// CPU 数据纹理改数据后要重新上传：Data3DTexture、DataTexture、DataArrayTexture 各建一张，画一次读像素；
// 改 image.data、needsUpdate = true，再画再读，读到的必须是新值。每种连改三次（红 → 绿 → 蓝），
// 只上传第一次的毛病（第二次起读到的还是红）在第二次就露出来。
// register 先装 three 源码钩子，three 必须在它之后加载（否则 tsl 和 webgpu 是两份 three）
await import('../src/register.js');
const THREE = await import('three/webgpu');
const { texture, texture3D, vec2, vec3, float } = await import('three/tsl');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');
const { default: assert } = await import('node:assert/strict');

const renderer = await new NativeRenderer({ width: 8, height: 8 }).init();
const rt = new THREE.RenderTarget(8, 8, { type: THREE.FloatType });
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 2);
camera.position.z = 1;
let failed = false;

// 每个纹理 2×2（×2 层/深），RGBA32F，整张填同一个颜色，片元在中心采样
function makeCase(kind) {
  const n = 2 * 2 * 2 * 4;
  const half = kind === '3d-half';   // GI 体积的 SH 图集（render/probes.js atlasTexture）：半精度 3D、线性过滤
  const data = half ? new Uint16Array(n) : new Float32Array(kind === '2d' ? n / 2 : n);
  let tex, node;
  if (kind === '3d' || half) { tex = new THREE.Data3DTexture(data, 2, 2, 2); node = texture3D(tex, vec3(0.5)).level(0); }
  else if (kind === 'array') { tex = new THREE.DataArrayTexture(data, 2, 2, 2); node = texture(tex, vec2(0.5)).depth(1).level(0); }
  else { tex = new THREE.DataTexture(data, 2, 2); node = texture(tex, vec2(0.5)).level(0); }
  tex.format = THREE.RGBAFormat; tex.type = half ? THREE.HalfFloatType : THREE.FloatType;
  tex.minFilter = tex.magFilter = half ? THREE.LinearFilter : THREE.NearestFilter;
  const mat = new THREE.MeshBasicNodeMaterial();
  mat.colorNode = vec3(node.x, node.y, node.z).mul(float(1));
  const scene = new THREE.Scene();
  scene.add(new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat));
  const enc = half ? THREE.DataUtils.toHalfFloat : x => x;
  const fill = (r, g, b) => { for (let i = 0; i < data.length; i += 4) data.set([r, g, b, 1].map(enc), i); tex.needsUpdate = true; };
  return { kind, scene, fill, tex };
}

async function grab(scene) {
  renderer.setRenderTarget(rt);
  renderer.render(scene, camera);
  renderer.setRenderTarget(null);
  const px = await renderer.readRenderTargetPixelsAsync(rt, 4, 4, 1, 1);
  return [px[0], px[1], px[2]];
}

// Precompile can sample a version-zero placeholder. The first upload replaces
// that private texture, even though Three never asks to destroy a shared default.
for (const kind of ['2d', 'array']) {
  const before = native.resourceStats().handles;
  const { tex, fill } = makeCase(kind);
  renderer.initTexture(tex);
  const id = renderer.backend.get(tex).id;
  assert.equal(native.resourceStats().handles, before + 1);
  fill(0, 1, 0);
  renderer.initTexture(tex);
  assert.notEqual(renderer.backend.get(tex).id, id);
  assert.equal(native.resourceStats().handles, before + 1, kind + ' default texture leaked after first upload');
  tex.dispose();
  assert.equal(native.resourceStats().handles, before);
}

for (const kind of ['3d', '3d-half', '2d', 'array']) {
  const c = makeCase(kind);
  for (const [r, g, b] of [[1, 0, 0], [0, 1, 0], [0, 0, 1]]) {
    c.fill(r, g, b);
    const got = await grab(c.scene);
    const ok = Math.abs(got[0] - r) < 1e-3 && Math.abs(got[1] - g) < 1e-3 && Math.abs(got[2] - b) < 1e-3;
    if (!ok) failed = true;
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${kind} 改成 ${r} ${g} ${b}（version ${c.tex.version}）读到 ${got.map(v => v.toFixed(3)).join(' ')}`);
  }
}
// 贴图只被一盏自定义灯的节点读（材质属性里没有它），同 GI 池灯读索引（giPoolNode.tsl.js）。three 的 NodeMaterialObserver 对材质不带节点属性的
// 渲染对象只看材质属性、几何、矩阵、输出目标和灯的少数参数（SpotLight.map、阴影图尺寸），都没变时 refreshType 不是 FULL，
// Renderer._renderObjectDirect 不调 Bindings.updateForRender，绑定里的贴图不去比 version、也不跟节点 .value 换：改了数据、needsUpdate 也不上传。
// 这是 three 的行为，浏览器后端一样（不是 native 的缺陷）。所以这类贴图由数据的主人写完就 renderer.initTexture 上传（giPool.js writeIndex），
// 节点 .value 也只能在各用各的渲染对象之间换（采集用自己的 ArrayCamera，渲染对象与主画面的不是同一批）。
// 下面两段：不上传时读到旧值（只报，three 哪天开始盯这类贴图就会变绿，那时 writeIndex 的显式上传可以删）；initTexture 后每轮都读到新值（判）。
// 材质上挂任何节点属性（colorNode 之类）都会让它每次 FULL，测不出来，所以用 MeshLambertMaterial。
{
  const { Light, AnalyticLightNode } = THREE;
  class TexLight extends Light { constructor(t) { super(0xffffff, 1); this.node = texture3D(t, vec3(0.5)).level(0); } }
  class TexLightNode extends AnalyticLightNode {
    static get type() { return 'TexLightNode'; }
    setup({ context }) { context.irradiance.addAssign(this.light.node.xyz); }
  }
  TexLight.registerNode(TexLightNode);
  // A 是平时读的，B 只在 ArrayCamera 绘制时换上（同 useBake 换显示 / 烘焙索引）
  const mk = () => { const d = new Float32Array(2 * 2 * 2 * 4); const t = new THREE.Data3DTexture(d, 2, 2, 2);
    Object.assign(t, { format: THREE.RGBAFormat, type: THREE.FloatType, minFilter: THREE.NearestFilter, magFilter: THREE.NearestFilter });
    // Lambert 的间接漫反射 = irradiance x 反照率 / π：数据乘 π，读回来就是原值
    return { t, fill: (r, g, b) => { for (let i = 0; i < d.length; i += 4) d.set([r * Math.PI, g * Math.PI, b * Math.PI, 1], i); t.needsUpdate = true; } }; };
  for (const upload of [false, true]) {
    const A = mk(), B = mk();
    const light = new TexLight(A.t);
    const scene = new THREE.Scene();
    scene.add(light, new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshLambertMaterial({ color: 0xffffff })));
    const sub = [0, 1].map(i => { const c = camera.clone(); c.viewport = new THREE.Vector4(i * 4, 0, 4, 8); c.updateMatrixWorld(); return c; });
    const arr = new THREE.ArrayCamera(sub);
    arr.position.z = 1; arr.updateMatrixWorld();
    let fresh = 0;
    for (const [r, g, b] of [[1, 0, 0], [0, 1, 0], [0, 0, 1], [1, 1, 0]]) {
      A.fill(0.5, 0.5, 0.5); B.fill(r, g, b);
      if (upload) { renderer.initTexture(A.t); renderer.initTexture(B.t); }
      await grab(scene);                       // 普通相机读 A
      light.node.value = B.t;
      renderer.setRenderTarget(rt);
      renderer.render(scene, arr);
      renderer.setRenderTarget(null);
      const px = await renderer.readRenderTargetPixelsAsync(rt, 6, 4, 1, 1);
      light.node.value = A.t;
      const ok = Math.abs(px[0] - r) < 1e-2 && Math.abs(px[1] - g) < 1e-2 && Math.abs(px[2] - b) < 1e-2;
      if (ok) fresh++;
      if (upload && !ok) failed = true;
      if (upload || !ok) console.log(`${ok ? 'ok  ' : upload ? 'FAIL' : 'info'} 灯里的 3D 贴图${upload ? ' + initTexture' : '（不上传）'} 换 value + ArrayCamera 改成 ${r} ${g} ${b}（version ${B.t.version}）读到 ${[px[0], px[1], px[2]].map(v => v.toFixed(3)).join(' ')}`);
    }
    if (!upload) console.log(fresh === 4 ? 'info three 已经盯灯里的贴图了：giPool.js writeIndex 的 initTexture 可以删' : `info 不上传时 4 轮里 ${fresh} 轮读到新值（three 不盯只被灯读的贴图，见上）`);
  }
}
// An omitted source box is the selected mip extent, not the full base image.
{
  const src = new THREE.DataTexture(new Uint8Array(8 * 8 * 4).fill(255), 8, 8);
  src.generateMipmaps = true;
  src.minFilter = THREE.LinearMipmapLinearFilter;
  src.needsUpdate = true;
  const dst = new THREE.RenderTarget(4, 4);
  renderer.initTexture(src);
  renderer.initRenderTarget(dst);
  renderer.copyTextureToTexture(src, dst.texture, null, null, 1);
  const pixels = await renderer.readRenderTargetPixelsAsync(dst, 0, 0, 4, 4);
  const ok = pixels.length === 64 && pixels.every(v => v === 255);
  if (!ok) failed = true;
  console.log(ok ? 'ok   mip 1 copies all 4x4 pixels' : 'FAIL mip 1 copy');
  dst.dispose(); src.dispose();
}
renderer.setRenderTarget(null);
rt.dispose();
await renderer.dispose();
const post = native.gpuValidationReceipt(false);
assert.equal(post.unreleasedAtShutdown.captured, true, 'wait for device shutdown before exiting');
assert.equal(post.unreleasedAtShutdown.total, 0, 'no outstanding handles, pipelines or readbacks at shutdown');
assert.equal(post.liveHandles, 0);
if (failed) { console.error('FAIL data texture update'); process.exit(1); }
console.log('ok   data textures re-upload after needsUpdate');
process.exit(0);
