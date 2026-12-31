// Page for tests/specs/optimized.mjs: loads a model made by `threedog assets optimize` (Meshopt geometry, KTX2 textures: color map ETC1S / sRGB, normal map UASTC / linear)
// and reports what each renderer made of it. ?r=gpu runs WebGPURenderer (forceWebGL: true in ordinary runs, real WebGPU through packages/tools/real-webgpu.mjs).
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { createEngine } from '../../index.js';

const gpu = location.search.includes('r=gpu'), canvas = document.getElementById('view');
const renderer = gpu ? new TG.WebGPURenderer({ canvas, antialias: false, forceWebGL: true }) : new THREE.WebGLRenderer({ canvas, antialias: false, preserveDrawingBuffer: true });
const engine = window.engine = createEngine({ renderer, pixelRatio: 1, adaptiveResolution: false, autoExposure: false, ui: { loading: false }, saveKey: 'test-optimized', urlState: false });
engine.scene.background = new THREE.Color(0x203040);
engine.scene.add(new THREE.AmbientLight(0xffffff, 2.5));

await engine.start();
engine.dev.halt();

/** Load the model, draw it, and report the textures plus the average color of the middle of the picture */
window.optimizedRun = async () => {
  const model = await engine.assets.model(new URL('../fixtures/optimized-crate.glb', import.meta.url).href);
  engine.scene.add(model);
  model.position.set(-0.5, -0.5, 0);
  engine.camera.position.set(0, 0, 1.6); engine.camera.lookAt(0, 0, 0);
  engine.gfx.renderOnce(); await new Promise(r => requestAnimationFrame(r)); engine.gfx.renderOnce();
  const mesh = model.getObjectByProperty('isMesh', true), mat = mesh.material;
  const tex = t => t && { compressed: !!t.isCompressedTexture, colorSpace: t.colorSpace, mips: t.mipmaps?.length ?? 0, w: t.image?.width ?? t.mipmaps?.[0]?.width, h: t.image?.height ?? t.mipmaps?.[0]?.height, format: t.format };
  const c2 = document.createElement('canvas'); c2.width = canvas.width; c2.height = canvas.height;
  const cx = c2.getContext('2d', { willReadFrequently: true });
  const sample = (dx = 0, dy = 0) => {
    cx.drawImage(canvas, 0, 0);
    const px = cx.getImageData(canvas.width / 2 - 8 + dx, canvas.height / 2 - 8 + dy, 16, 16).data;
    const sum = [0, 0, 0];
    for (let i = 0; i < px.length; i += 4) for (let k = 0; k < 3; k++) sum[k] += px[i + k];
    return sum.map(v => Math.round(v / 256));
  };
  const result = { ktx2Loader: !!engine.assets.ktx2, map: tex(mat.map), normalMap: tex(mat.normalMap), mean: sample(),
    size: [canvas.width, canvas.height], tone: renderer.toneMapping, exposure: renderer.toneMappingExposure,
    environment: engine.scene.environmentIntensity, metalness: mat.metalness, roughness: mat.roughness };
  // Same source gradients as makeModel in packages/tools/tests/assets-optimize.mjs.
  const source = color => {
    const bytes = new Uint8Array(128 * 128 * 4);
    for (let y = 0; y < 128; y++) for (let x = 0; x < 128; x++) {
      bytes.set(color ? [2*x, 2*y, 120, 255] : [120+x%16, 120+y%16, 255, 255], 4 * (y * 128 + x));
    }
    const t = new THREE.DataTexture(bytes, 128, 128);
    t.wrapS = t.wrapT = THREE.RepeatWrapping;
    t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter;
    t.generateMipmaps = true;
    if (color) t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  };
  const map = mat.map, normalMap = mat.normalMap, raw = source(true), normal = source(false);
  const basic = new THREE.MeshBasicMaterial({ map, toneMapped: false, fog: false });
  try {
    mat.map = raw; mat.normalMap = normal; mat.needsUpdate = true;
    engine.gfx.renderOnce(); await new Promise(r => requestAnimationFrame(r)); engine.gfx.renderOnce();
    result.uncompressed = sample();
    mesh.material = basic;
    renderer.render(engine.scene, engine.camera);
    const d = Math.floor(Math.min(canvas.width, canvas.height) * .1);
    result.direct = [sample(), sample(-d), sample(d), sample(0, -d), sample(0, d)];
  } finally {
    mesh.material = mat; mat.map = map; mat.normalMap = normalMap; mat.needsUpdate = true;
    raw.dispose(); normal.dispose(); basic.dispose();
  }
  return result;
};
window.ready = true;
