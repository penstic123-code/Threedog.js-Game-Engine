// Sky dome and sky fog on both renderers (tests/specs/sky-tsl.mjs): the real engine sky (engine.use(sky())) drives one set of uniforms; the dome
// is built from them twice with the real makeDome, once for WebGLRenderer (ShaderMaterial) and once for WebGPURenderer on its WebGL2 backend
// (render/fx/sky.tsl.js node material), then both are drawn from the same camera at the same moment.
// Why compare means, not pixels: the two backends compile different shader text, so sin-hash noise can land a cloud edge one pixel apart;
// the pictures must agree in mean brightness and per-pixel on average.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { createEngine } from '../../index.js';
import { sky } from '@threedog/kits/open-world';
import { bindUniforms } from '../../render/engineUniforms.js';
import { makeDome, makeSkyUniforms } from '../../modules/sky/shader.js';
import { cloudUniforms } from '../../modules/sky/clouds.js';
import { renderOnce } from '../../render/backend.js';
import { advancePhases } from '../../render/effects.js';

const W = 200, H = 150;
// colored keyframes (the neutral ones are grey): a warm sunrise horizon and a blue noon, so a hue mistake shows in the mean
const KF = [[0, 0x101830, 0x203050, 0x8090c0, 0.3], [0.2, 0x101830, 0x203050, 0x8090c0, 0.3], [0.25, 0x4060a0, 0xf0a070, 0xffc080, 0.6],
  [0.5, 0x3a78d8, 0xb8d8f0, 0xffffff, 1], [0.75, 0x4060a0, 0xf0a070, 0xffc080, 0.6], [0.8, 0x101830, 0x203050, 0x8090c0, 0.3], [1, 0x101830, 0x203050, 0x8090c0, 0.3]];
const engine = window.engine = createEngine({ canvas: document.getElementById('view'), pixelRatio: 1, adaptiveResolution: false,
  ui: { loading: false }, saveKey: 'test-sky-tsl', urlState: false });
engine.use(sky({ time: 0.27, clouds: { coverage: 1 } }));
engine.gfx.sky.override({ name: 'rows', keyframes: KF });
await engine.start();
engine.dev.halt();
engine.gfx.uniforms.uWeatherCloud.value = 0.55;   // weather's cloud amount (no weather module here): clouds on

const canvas = () => Object.assign(document.createElement('canvas'), { width: W, height: H });
const gpu = new TG.WebGPURenderer({ canvas: canvas(), antialias: false, forceWebGL: true });
gpu.setPixelRatio(1); gpu.setSize(W, H, false); gpu.toneMapping = THREE.NoToneMapping;
await gpu.init();
bindUniforms(gpu, engine.gfx.uniforms);
const gpuRT = new TG.RenderTarget(W, H, { colorSpace: THREE.SRGBColorSpace });

const S = engine.gfx.sky;
const gpuHost = { renderer: gpu, gfx: { uniforms: engine.gfx.uniforms } };
const st = { clouds: { coverage: 1 } };
const sceneOf = o => { const s = new THREE.Scene(); s.add(o); return s; };
const PLANE = sceneOf(makeDome(S.uniforms, st, null, gpuHost));
// cumulus: the same sky uniforms with the cumulus defaults for the cloud shape ones
const UC = { ...S.uniforms, ...cloudUniforms({ kind: 'cumulus' }, 'cumulus') };
const CUMULUS = sceneOf(makeDome(UC, { clouds: { kind: 'cumulus', coverage: 1 } }, null, gpuHost));

// camera towards the sunrise azimuth, a little above the horizon: horizon band, sun disc and clouds are all in frame
S.fixedTime = 0.27; S.update(engine.view.focus);
const az = Math.atan2(S.sunDir.x, S.sunDir.z);
const cam = new THREE.PerspectiveCamera(80, W / H, 0.1, 500); cam.position.set(0, 2, 0);
cam.lookAt(Math.sin(az) * 10, 2 + 10 * Math.tan(0.35), Math.cos(az) * 10); cam.updateMatrixWorld();

const shot = async (scene, c = cam) => {
  gpu.setRenderTarget(gpuRT); gpu.setClearColor(0, 1); gpu.render(scene, c);
  const b = new Uint8Array(await gpu.readRenderTargetPixelsAsync(gpuRT, 0, 0, W, H)); gpu.setRenderTarget(null); return b;
};
const mean = b => { let s = 0; for (let i = 0; i < b.length; i += 4) s += (b[i] + b[i + 1] + b[i + 2]) / 3; return s / (W * H); };
/** mean absolute difference between two shots, % of 255 */
const change = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) if (i % 4 !== 3) s += Math.abs(a[i] - b[i]); return +(100 * s / (W * H * 3 * 255)).toFixed(3); };

const TIMES = [0.25, 0.28, 0.33, 0.42, 0.5];   // sunrise (06:00) to noon

window.skyTsl = async () => {
  const out = { kind: PLANE.children[0].material.type, times: {}, cumulus: {}, errors: {} };
  let prev = null;
  for (const t of TIMES) {
    S.fixedTime = t; S.update(engine.view.focus);   // the real sky writes uTop / uHorizon / uSunColor / engine.gfx.uniforms.uSunDir ...
    const b = await shot(PLANE);
    const r = { mean: +mean(b).toFixed(2) };
    if (prev) r.moved = change(prev, b);   // the time step moved the picture
    out.times[t] = r; prev = b;
  }
  // fog band on, cumulus kind, and 40 s of ambient time passed (uTime + advancePhases): clouds drift
  S.fixedTime = 0.33; S.update(engine.view.focus);
  const base33 = await shot(PLANE);
  out.cumulus.cumulus = { mean: +mean(await shot(CUMULUS)).toFixed(2) };
  S.uniforms.uFogBand.value = 1;
  out.cumulus.fogBand = { mean: +mean(await shot(PLANE)).toFixed(2) };
  S.uniforms.uFogBand.value = 0;
  engine.gfx.uniforms.uTime.value += 40;
  advancePhases(engine);   // cloud drift reads uSkyCloudPhase, which only this per-frame step moves (the engine is halted here)
  const later = await shot(PLANE);
  out.cumulus.later = { mean: +mean(later).toFixed(2), moved: change(base33, later) };

  const tryIt = fn => { try { fn(); return 'no error'; } catch (e) { return String(e.message); } };
  // ---- the engine entry: createEngine() + sky() builds the node dome itself.
  // navigator.gpu taken away so the WebGPURenderer runs on its WebGL2 backend on every machine (tests/backend does the same)
  Object.defineProperty(navigator, 'gpu', { value: undefined, configurable: true });
  try {
    const c2 = Object.assign(document.createElement('canvas'), { width: W, height: H }); c2.style.cssText = `width:${W}px;height:${H}px`; document.body.appendChild(c2);
    const e2 = createEngine({ canvas: c2, pixelRatio: 1, adaptiveResolution: false, ui: { loading: false }, saveKey: 'test-sky-tsl-gpu', urlState: false });
    e2.use(sky({ time: 0.33, clouds: { coverage: 1 } }));
    e2.gfx.sky.override({ name: 'rows', keyframes: KF });
    e2.scene.fog = new THREE.FogExp2(0xcccccc, 0.01);
    await e2.start(); e2.dev.halt();
    e2.gfx.uniforms.uWeatherCloud.value = engine.gfx.uniforms.uWeatherCloud.value; e2.gfx.uniforms.uTime.value = engine.gfx.uniforms.uTime.value;
    S.fixedTime = 0.33; S.update(engine.view.focus); e2.gfx.sky.update(e2.view.focus);
    e2.scene.fog.color.copy(e2.gfx.sky.uniforms.uHorizon.value); e2.gfx.sky.update(e2.view.focus);
    const rt = new TG.RenderTarget(W, H, { colorSpace: THREE.SRGBColorSpace }); renderOnce(e2.renderer, e2.scene, cam, rt);
    const read = async () => { renderOnce(e2.renderer, e2.scene, cam, rt); return new Uint8Array(await e2.renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H)); };
    const b = await read();
    // engine.gfx.sky.uniforms is the dome's own value: a plain .value write moves the picture, and writing it back restores it
    const moved = {};
    for (const [k, v] of [['uSkyCurve', 3], ['uCloudCover', 0], ['uSkyCloudScale', 3]]) {
      const was = e2.gfx.sky.uniforms[k].value; e2.gfx.sky.uniforms[k].value = v; moved[k] = change(b, await read()); e2.gfx.sky.uniforms[k].value = was;
    }
    moved.back = change(b, await read()); rt.dispose();
    // engine.gfx.sky.environment: three/webgpu's PMREMGenerator draws the node dome
    const envH = e2.gfx.sky.addEnvironment({ into: e2.scene }); e2.gfx.sky._envFrame(0); e2.gfx.sky._envCheck(); out.env = { written: !!envH.texture && e2.scene.environment === envH.texture };
    // a rebuild refills the same texture: a new one rebuilt every material reading the environment (a stall at each rebuild, modules/sky/environment.js)
    const envFirst = envH.texture; e2.gfx.sky._envBuild(); out.env.same = envH.texture === envFirst && e2.gfx.sky._env.builds === 2;
    envH.remove(); out.env.off = e2.scene.environment === null;
    // the real hook path on the node dome
    out.errors.cloudsHookGpu = tryIt(() => e2.gfx.sky.clouds('vec4 threedogClouds(vec3 d, float t, vec3 s, float n, vec3 l, vec3 h, float c){ return vec4(1.0); }'));
    out.engine = { isGPU: !!e2.renderer.isWebGPURenderer, dome: e2.gfx.sky.dome.material.type, moved, mean: +mean(b).toFixed(2) };
    e2.dispose();
  } finally { delete navigator.gpu; }

  return out;
};
