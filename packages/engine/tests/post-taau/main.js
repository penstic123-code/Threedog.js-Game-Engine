// TAAU page (tests/specs/post-taau.mjs): temporalAA is one algorithm at every render scale. Part 1 compares three's TAAUNode at 1:1 (scene drawn at the buffer size) with
// TRAANode on one scene and the same frames, so the spec says TAAU is usable where the old code switched to TRAA. Part 2 runs the real temporalAA effect across scale 1.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { traa } from 'three/addons/tsl/display/TRAANode.js';
import { createEngine } from '../../index.js';
import { temporalAA } from '@threedog/post-effects';

const W = 160, H = 120;
const renderer = new TG.WebGPURenderer({ canvas: document.getElementById('view'), antialias: false, forceWebGL: true });
const engine = window.engine = createEngine({ renderer, pixelRatio: 1, adaptiveResolution: false, lights: false, autoExposure: false, ao: false, ui: { loading: false }, saveKey: 'test-post-taau', urlState: false });
const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshBasicMaterial({ color: 0xffffff }));
const bar = new THREE.Mesh(new THREE.BoxGeometry(0.15, 3, 0.15), new THREE.MeshBasicMaterial({ color: 0xffffff }));
bar.position.set(1.7, 0, 0.5);
engine.scene.background = new THREE.Color(0x000000);
engine.scene.add(box, bar);
await engine.start();
engine.dev.halt();
const cam = engine.camera;
cam.position.set(0, 0.3, 6); cam.lookAt(0, 0, 0); cam.aspect = W / H; cam.updateProjectionMatrix(); cam.updateMatrixWorld();
box.rotation.set(0.5, 0.6, 0.2);
const rt = new TG.RenderTarget(W, H);

let mode = 'traa';
engine.gfx.post.add({ name: 'cmp', slot: 'hdr', order: 900, needsBuffers: ['velocity'],
  node: (input, { scenePass, camera, display }) => {
    const beauty = display.texture(input), depth = scenePass.getTextureNode('depth'), vel = scenePass.getTextureNode('velocity');
    return mode === 'traa' ? display.own(traa(beauty, depth, vel, camera)) : display.taau(beauty, depth, vel, camera);
  } });

// luma of a pixel list, then: how many pixels sit strictly between black and white (an antialiased edge) and the mean absolute difference between two frames
const luma = p => { const o = new Float32Array(W * H); for (let i = 0; i < W * H; i++) o[i] = (p[i * 4] + p[i * 4 + 1] + p[i * 4 + 2]) / 765; return o; };
const grey = l => { let n = 0, e = 0; for (const v of l) { if (v > 0.03 && v < 0.97) n++; if (v > 0.03) e++; } return { grey: n, lit: e }; };
const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i++) s += Math.abs(a[i] - b[i]); return s / a.length; };

window.run = async () => {
  const out = {};
  // chain rebuilds between modes: remove and re-add the effect so the node is built for the mode
  const result = {};
  for (const m of ['traa', 'taau']) {
    mode = m;
    const h = engine.gfx.post.get('cmp'); h.enabled = false; h.enabled = true;
    for (let i = 0; i < 24; i++) { engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); }
    const still = luma(new Uint8Array(await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H)));
    for (let i = 0; i < 24; i++) { box.rotation.y = 0.6 + i * 0.01; engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); }
    const moving = luma(new Uint8Array(await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H)));
    box.rotation.y = 0.6;
    result[m] = { still, moving };
    out[m] = { still: grey(still), moving: grey(moving) };
  }
  out.diffStill = diff(result.traa.still, result.taau.still);
  out.diffMoving = diff(result.traa.moving, result.taau.moving);
  out.meanLuma = { traa: result.traa.still.reduce((a, b) => a + b, 0) / (W * H), taau: result.taau.still.reduce((a, b) => a + b, 0) / (W * H) };
  return out;
};

// the real temporalAA effect while the scene scale crosses 1: one algorithm, so its built stage stays and the picture keeps being drawn
window.cross = async () => {
  const post = engine.gfx.post;
  post.get('cmp').enabled = false;
  const taa = post.add(temporalAA());
  for (let i = 0; i < 4; i++) { engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); }
  const impl = taa._impl, out = { built: !!impl };
  post.setSceneScale(0.75);
  for (let i = 0; i < 4; i++) { engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); }
  out.keptBelow = taa._impl === impl;
  post.setSceneScale(1);
  for (let i = 0; i < 4; i++) { engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); }
  out.keptBack = taa._impl === impl;
  // a game's own effect that asks for velocity (motion blur) and stands before temporalAA does not decide who upscales
  const mb = post.add({ name: 'motionProbe', slot: 'hdr', order: 100, needsBuffers: ['velocity'], node: input => input });
  out.how = post._upscaleHow(); mb.remove();
  out.lit = grey(luma(new Uint8Array(await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H)))).lit;
  return out;
};
window.ready = true;
