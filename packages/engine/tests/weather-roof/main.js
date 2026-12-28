// Weather under a roof (tests/specs/appearance-water.mjs): rain and snow stop at the first static surface overhead (modules/weather/overhead.js).
// A roof slab 4 m up covers every x < 0 (and far in z); the camera stands at x = 0 under its edge, looking along -z, so with a perspective camera every particle
// with x < 0 lands in the picture's left half and every one with x > 0 in its right half. On a black scene the lit pixels are the particles: the left half must
// hold none (under the roof, or above it and hidden by it), the right half as many as with the roof taken away.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { createEngine } from '../../index.js';
import { weather } from '@threedog/kits/open-world';
import { readLayer } from '../../render/backend.js';

const W = 256, H = 192;
const engine = window.engine = createEngine({ canvas: document.getElementById('view'), pixelRatio: 1, adaptiveResolution: false, lights: false, autoExposure: false, ui: { loading: false }, saveKey: 'test-weather-roof', urlState: false });
engine.use(weather({ types: { wet: { rain: 1 }, snowy: { snow: 1 } }, start: 'wet', particles: 6000, rain: { color: 0xffffff, opacity: 1 }, snow: { color: 0xffffff, opacity: 1 } }));
await engine.start();
engine.dev.halt();
engine.scene.background = new THREE.Color(0x000000);

const black = new THREE.MeshBasicMaterial({ color: 0x000000 });
const caster = geo => { const m = new THREE.Mesh(geo, black); m.castShadow = true; return m; };
const roof = caster(new THREE.BoxGeometry(200, 0.3, 200)); roof.position.set(-100, 4, 0);
const ground = caster(new THREE.PlaneGeometry(400, 400).rotateX(-Math.PI / 2));
engine.scene.add(roof, ground);
const cam = engine.camera;
cam.position.set(0, 1.5, 0); cam.rotation.set(0, 0, 0); cam.fov = 70; cam.aspect = W / H; cam.near = 0.1; cam.far = 200; cam.updateProjectionMatrix(); cam.updateMatrixWorld();

const rt = new TG.RenderTarget(W, H);
/** Lit pixels (any channel over 40 of 255) in the left and right 45% of the picture: the middle tenth is left out, where the texel at x = 0 rounds either way */
const count = async () => {
  engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame);
  const px = new Uint8Array(await readLayer(engine.renderer, rt, W, H, 0)), side = { left: 0, right: 0 };
  for (let j = 0; j < H; j++) for (let i = 0; i < W; i++) {
    const k = (j * W + i) * 4;
    if (Math.max(px[k], px[k + 1], px[k + 2]) <= 40) continue;
    if (i < W * 0.45) side.left++; else if (i >= W * 0.55) side.right++;
  }
  return side;
};
/** Bring one weather type in and let it fall for a moment (frames run the weather drawing, which draws the overhead map) */
const show = name => { engine.weather.set(name, { seconds: 0.01 }); engine.dev.step(0.5, { render: false }); };

window.weatherRoofRun = async () => {
  const out = {};
  for (const name of ['wet', 'snowy']) {
    show(name);
    const roofed = await count(), drawn = engine.gfx.weather._over.info();
    // the roof leaves the scene: the map is drawn again (a static caster left inside it) and the rain falls on the left too
    engine.scene.remove(roof); engine.dev.step(0.1, { render: false });
    const open = await count();
    engine.scene.add(roof); engine.dev.step(0.1, { render: false });
    out[name] = { roofed, open, drawn, after: engine.gfx.weather._over.info() };
  }
  return out;
};
window.ready = true;
