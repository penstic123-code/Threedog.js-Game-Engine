// The sky's two hooks in their tsl form (tests/specs/sky-hooks-tsl.mjs): engine.gfx.sky.clouds(), dome layers
// (engine.gfx.sky.layer('<name>')), each given { glsl, tsl } and drawn by two real engines with one style: a WebGL one
// (the GLSL form) and a WebGPU one on its WebGL2 backend (the tsl form). Per hook: on vs off moves both pictures, and the two agree in mean.
// ctx's "value so far" (clouds) returned unchanged must draw exactly the hook-less picture. A missing form throws by name on each renderer.
// Why means, not pixels: the two backends compile different shader text (see tests/sky-tsl/main.js).
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { createEngine } from '../../index.js';
import { sky } from '@threedog/kits/open-world';
import { renderOnce } from '../../render/backend.js';

const W = 200, H = 150;
const KF = [[0, 0x101830, 0x203050, 0x8090c0, 0.3], [0.2, 0x101830, 0x203050, 0x8090c0, 0.3], [0.25, 0x4060a0, 0xf0a070, 0xffc080, 0.6],
  [0.5, 0x3a78d8, 0xb8d8f0, 0xffffff, 1], [0.75, 0x4060a0, 0xf0a070, 0xffc080, 0.6], [0.8, 0x101830, 0x203050, 0x8090c0, 0.3], [1, 0x101830, 0x203050, 0x8090c0, 0.3]];

// a layer with both forms and a uniform of its own (uBandK 0 = off): a warm band low over the horizon, added
const bandK = 0;
const STYLE_LAYER = { name: 'band', blend: 'add', uniforms: { uBandK: bandK },
  tsl: ({ dir, uniforms, tsl }) => tsl.vec4(0.9, 0.5, 0.2, uniforms.uBandK.mul(tsl.smoothstep(0, 0.4, dir.y.sub(0.15).abs()).oneMinus())) };

const canvas = () => { const c = Object.assign(document.createElement('canvas'), { width: W, height: H }); c.style.cssText = `width:${W}px;height:${H}px`; document.body.appendChild(c); return c; };
async function make() {
  const e = createEngine({ canvas: canvas(), renderer: 'webgpu', pixelRatio: 1, adaptiveResolution: false, ui: { loading: false }, saveKey: 'test-sky-hooks-webgpu', urlState: false });
  e.use(sky({ time: 0.33, clouds: { coverage: 1 } }));
  e.gfx.sky.override({ name: 'rows', keyframes: KF });
  e.scene.fog = new THREE.FogExp2(0xcccccc, 0.01); e.gfx.sky.layer('band', STYLE_LAYER);
  await e.start(); e.dev.halt();
  e.renderer.toneMapping = THREE.NoToneMapping;
  e.gfx.uniforms.uWeatherCloud.value = 0.55; e.gfx.uniforms.uTime.value = 12;
  const m = new TG.MeshBasicNodeMaterial({ color: 0x3a7a3a });
  e.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(800, 800).rotateX(-Math.PI / 2), m));
  return e;
}
// navigator.gpu taken away so the WebGPURenderer runs on its WebGL2 backend on every machine (tests/backend does the same)
Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true });
let gpu;
try { gpu = window.engine = await make(); } finally { delete navigator.gpu; }

const S = gpu.gfx.sky;
S.fixedTime = 0.33; S.update(gpu.focus);
const az = Math.atan2(S.sunDir.x, S.sunDir.z);
const cam = new THREE.PerspectiveCamera(80, W / H, 0.1, 500); cam.position.set(0, 2, 0);
cam.lookAt(Math.sin(az) * 10, 2 + 10 * Math.tan(0.12), Math.cos(az) * 10); cam.updateMatrixWorld();

const shot = async e => {
  e.gfx.sky.fixedTime = 0.33; e.gfx.sky.update(e.view.focus);   // the sky's per-frame work
  const rt = new TG.RenderTarget(W, H, { colorSpace: THREE.SRGBColorSpace });
  renderOnce(e.renderer, e.scene, cam, rt); renderOnce(e.renderer, e.scene, cam, rt);   // a second frame: values read back after the first draw
  const b = new Uint8Array(await e.renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H)); rt.dispose(); return b;
};
/** mean absolute difference between two pictures, % of 255 */
const change = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) if (i % 4 !== 3) s += Math.abs(a[i] - b[i]); return +(100 * s / (W * H * 3 * 255)).toFixed(3); };
const tryIt = fn => { try { fn(); return 'no error'; } catch (err) { return String(err.message); } };

const CLOUDS = { tsl: ({ dir, time, shade, cover, fx, tsl }) => {
  const k = tsl.smoothstep(0.35, 0.65, tsl.mx_noise_float(dir.xz.div(dir.y.add(0.2)).mul(2).add(time.mul(0.01)), 1, 0.5));
  return tsl.vec4(tsl.mix(shade, tsl.vec3(1, 0.35, 0.3), k), k.mul(cover).mul(tsl.smoothstep(0, 0.2, dir.y)));
} };
const LAYER = { blend: 'mix', tsl: ({ dir, tsl }) => tsl.vec4(0.2, 0.9, 0.4, tsl.smoothstep(0.3, 0.8, dir.y).mul(0.6)) };

window.skyHooksTsl = async () => {
  const out = { kind: gpu.gfx.sky.dome.material.type, hooks: {}, same: {}, errors: {} };
  const base = await shot(gpu);

  // a layer with { tsl, uniforms }: its own uniform switches it on
  gpu.gfx.sky.uniforms.uBandK.value = 1;
  out.hooks.styleLayer = { moved: change(base, await shot(gpu)) };
  gpu.gfx.sky.uniforms.uBandK.value = 0;

  // sky.clouds({ tsl })
  gpu.gfx.sky.clouds(CLOUDS);
  out.hooks.clouds = { moved: change(base, await shot(gpu)) };
  gpu.gfx.sky.clouds(null);
  out.same.cloudsBack = change(base, await shot(gpu));
  // ctx.clouds (the built-in kind's result) handed back unchanged = the hook-less dome
  gpu.gfx.sky.clouds({ tsl: c => c.clouds });
  out.same.cloudsSoFar = change(base, await shot(gpu));
  gpu.gfx.sky.clouds(null);

  // engine.gfx.sky.layer(name, { tsl, blend })
  gpu.gfx.sky.layer('aurora', LAYER);
  out.hooks.layer = { moved: change(base, await shot(gpu)) };
  gpu.gfx.sky.layer('aurora', null);
  out.same.layerBack = change(base, await shot(gpu));
  const radiance = gpu.gfx.sky.override({ name: 'clock', radiance: c => c.radiance.add(c.time.mul(0)).add(c.night.mul(0)) });
  await shot(gpu);   // execute the lazy shader body as well as the eager hook check
  radiance.remove();
  out.same.radianceBack = change(base, await shot(gpu));

  // ---- hooks without a tsl function throw by name
  out.errors.cloudsGlslOnGpu = tryIt(() => gpu.gfx.sky.clouds({ tsl: 'vec4(1.0)' }));
  out.errors.layerGlslOnGpu = tryIt(() => gpu.gfx.sky.layer('x', { blend: 'add' }));
  out.errors.badTsl = tryIt(() => gpu.gfx.sky.clouds({ tsl: c => c.nope.mul(2) }));
  // a failed hook leaves the dome as it was
  out.same.afterErrors = change(base, await shot(gpu));
  gpu.gfx.sky.clouds(null);
  return out;
};
