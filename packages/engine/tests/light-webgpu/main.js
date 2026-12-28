// Real-time light page (tests/specs/light-webgpu.mjs): a corner of two walls and a floor for the antialiasing and reflections checks. forceWebGL: true is what ordinary runs get; packages/tools/real-webgpu.mjs rewrites it to real WebGPU.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { autoExposure } from 'threedog';
import { createEngine } from '../../index.js';
import { backendName } from '../../render/backend.js';
import { threePatches } from '../../core/scene/threePatches.js';
import { PostFX } from '../../render/PostFX.js';
import { temporalAA, reflections } from '@threedog/post-effects';
import { bloom } from '@threedog/post-effects';

const W = 320, H = 240;
const renderer = new TG.WebGPURenderer({ canvas: document.getElementById('view'), antialias: false, forceWebGL: true });
renderer.shadowMap.enabled = true;
const engine = window.engine = createEngine({ renderer, autoExposure: false, pixelRatio: 1, adaptiveResolution: false, lights: false, ui: { loading: false }, saveKey: 'test-light-webgpu', urlState: false });

const wall = (color, w, h) => new THREE.Mesh(new THREE.PlaneGeometry(w, h), new THREE.MeshStandardMaterial({ color, roughness: 1, side: THREE.DoubleSide }));
const red = wall(0xff0000, 8, 6), white = wall(0xffffff, 8, 6), floor = wall(0x808080, 8, 8);
red.position.set(-4, 3, 0); red.rotation.y = Math.PI / 2;          // x = -4, faces +x
white.position.set(0, 3, -4);                                     // z = -4, faces +z
floor.rotation.x = -Math.PI / 2; floor.position.set(0, 0, 0);
for (const m of [red, white, floor]) { m.castShadow = m.receiveShadow = true; engine.scene.add(m); }
// the sun hits the red wall square on and only grazes the white one
const sun = new THREE.DirectionalLight(0xffffff, 6);
sun.position.set(10, 4, -3.9); sun.target.position.set(0, 2, -4); sun.castShadow = true;
Object.assign(sun.shadow.camera, { left: -10, right: 10, top: 10, bottom: -10, near: 0.1, far: 40 });
engine.scene.add(sun, sun.target, new THREE.AmbientLight(0xffffff, 0.15));

await engine.start();
const demo = new URLSearchParams(location.search).get('demo');
if (!demo) engine.dev.halt();
const cam = engine.camera;
cam.position.set(1.5, 3, 5); cam.lookAt(-2, 2.5, -4); cam.aspect = W / H; cam.updateProjectionMatrix(); cam.updateMatrixWorld();
const rt = new TG.RenderTarget(W, H);
// the chain stays on through every on / off pair: without any effect the render into rt skips the output stage, and linear next to sRGB reads as a brightness change
engine.gfx.post.add({ name: 'chain', node: input => input });

/** Median ms from submit to the GPU finishing one frame; a real-device number, so only real-WebGPU runs read it */
async function cost(n = 40) {
  const t = [], device = renderer.backend.device;
  for (let i = 0; i < n; i++) {
    const a = performance.now(); engine.gfx.renderOnce(rt); await device?.queue.onSubmittedWorkDone(); t.push(performance.now() - a);
  }
  return +t.sort((x, y) => x - y)[n >> 1].toFixed(2);
}
const passOf = () => engine.gfx.post._pipe;

window.lightGI = async () => {
  const backend = backendName(renderer), out = { backend };
  const taa = engine.gfx.post.add(temporalAA());
  engine.gfx.post.antialias = 'msaa';
  out.antialias = engine.describe().render.antialias;
  out.aaText = /temporalAA in place of MSAA/.test(engine.describe().render.text);
  taa.enabled = false;
  engine.gfx.post.antialias = 'fxaa'; out.fxaa = engine.describe().render.antialias;   // the FXAA method: no samples
  engine.gfx.post.antialias = 'msaa';
  out.msaa = engine.describe().render.antialias;
  out.msaaText = /\+ MSAA x4/.test(engine.describe().render.text);
  engine.gfx.post.antialias = 'off';
  taa.remove();
  return out;
};
// Why an effect is held, with no GPU behind it: a fake effect that declares everything, against each kind of renderer (the swap is read where
// runsHere reads it, engine.gfx.post._fellBack). What the real effects do on a WebGLRenderer the game chose is real below
window.lightHeld = async () => {
  const fake = { name: 'fake', node: i => i, backend: 'webgpu' };
  const held = (renderer, { fellBack = false, on = true } = {}) => PostFX.prototype._held.call({ engine: { renderer, post: { _fellBack: fellBack } } }, { name: 'fake', _def: fake, _on: () => on });
  const gpu = { isWebGPURenderer: true, backend: { isWebGPUBackend: true } }, gl2 = { isWebGPURenderer: true, backend: {} }, forced = { isWebGPURenderer: true, backend: { parameters: { ['force' + 'WebGL']: true } } }, webgl = {};   // spelled in two: real-webgpu.mjs rewrites the plain text
  const warn = console.warn, notes = [];
  console.warn = (...a) => { notes.push(a.join(' ')); };
  const cases = { runs: held(gpu), gl2Off: held(gl2, { on: false }), webgl2: held(gl2), swapped: held(webgl, { fellBack: true }), chose: held(webgl), forced: held(forced) };
  held(gl2);
  console.warn = warn;
  const c = Object.assign(document.createElement('canvas'), { width: W, height: H }); document.body.appendChild(c);
  const e = createEngine({ canvas: c, lights: false, pixelRatio: 1, adaptiveResolution: false, autoExposure: false /* adds autoExposure() itself below */, ui: { loading: false }, saveKey: 'test-light-held', urlState: false });
  await e.start(); e.dev.halt();
  const errors = [fake, temporalAA(), reflections(), autoExposure()].map(fx => { try { e.gfx.post.add(fx); return null; } catch (err) { return err.message; } });
  e.dispose();
  return { cases, lowNotes: notes.filter(n => /fake' held off: .*this device has none/.test(n)).length, errors };
};
// More scene targets than the device takes: a named throw and nothing added, never three's validation error. ao off: the chain must not be built at start, the device's room is read once at the first build and the fake below comes after. Only the WebGL2 backend's count can be faked; real WebGPU's limits are read-only
window.lightRoom = async () => {
  const c = Object.assign(document.createElement('canvas'), { width: W, height: H }); document.body.appendChild(c);
  const e = createEngine({ renderer: new TG.WebGPURenderer({ canvas: c, forceWebGL: true }), lights: false, autoExposure: false, ao: false, pixelRatio: 1, ui: { loading: false }, saveKey: 'test-light-room', urlState: false });
  await e.start(); e.dev.halt(); const gl = e.renderer.backend.gl, get = gl?.getParameter.bind(gl);
  if (gl) gl.getParameter = k => (k === gl.MAX_DRAW_BUFFERS ? 3 : get(k));
  const msg = (() => { try { e.gfx.post.add({ name: 'many', node: i => i, needsBuffers: ['normal', 'diffuse', 'metalRough'] }); return null; } catch (err) { return err.message; } })(), kept = !!e.gfx.post.get('many');
  e.dispose();
  return { backend: backendName(e.renderer), msg, kept };
};
// The WGSL a depth-compare sample is written as, asked of three's builder itself: no GPU and no backend needed, so every run checks it (render/fx/compareLevel.tsl.js)
window.compareSnippets = () => {
  const write = texture => TG.WGSLNodeBuilder.prototype.generateTextureCompare.call({ shaderStage: 'fragment' }, texture, 'map', 'uv', 'ref', null, null, 'fragment');
  const on = { shadowMap: write({ isDepthTexture: true }), array: write({ isDepthTexture: true, isArrayTexture: true }), mipmapped: write({ isDepthTexture: true, generateMipmaps: true }) };
  threePatches.off('compare-sample-level');
  return { on, off: write({ isDepthTexture: true }), listed: threePatches.list().some(p => p.id === 'compare-sample-level' && p.offable) };
};
/** Renders a few frames and reads the target back */
async function bright() {
  for (let i = 0; i < 12; i++) { engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); }
  return new Uint8Array(await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H));
}
const delta = (on, off, x0, x1, y0, y1) => { let s = 0, n = 0; for (let y = y0 * H | 0; y < y1 * H; y++) for (let x = x0 * W | 0; x < x1 * W; x++) { const i = (y * W + x) * 4; s += on[i] - off[i]; n++; } return +(s / n).toFixed(1); };

// A mirror: a polished metal floor under a bright box, the walls hidden. Without an environment map the metal is dark, so whatever lights it under the box is the reflection
function mirror(metalness = 1) {
  const g = new THREE.Group();
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness, roughness: 0.05 }));
  plane.rotation.x = -Math.PI / 2;
  const box = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 3 }));
  box.position.set(-1, 1.2, -1);
  g.add(plane, box);
  for (const m of [red, white, floor]) m.visible = false;
  engine.scene.add(g);
  cam.lookAt(-1, 0, -1); cam.updateMatrixWorld();   // down at the floor (the corner view barely shows it); lightMirror puts it back
  // where the box's mirror image lands on screen: its center mirrored under the floor, projected
  const at = new THREE.Vector3(-1, -1.2, -1).project(cam);
  const x = (at.x + 1) / 2, y = (at.y + 1) / 2;
  // the rows of a read come bottom first on one backend and top first on the other: the larger of the two places is the image (the box does not move with the effect)
  const win = (on, off, v) => delta(on, off, x - 0.04, x + 0.04, v - 0.04, v + 0.04);
  return { g, plane, box, under: (on, off) => Math.max(win(on, off, y), win(on, off, 1 - y)) };
}
const textures = () => renderer.info.memory.textures;
window.lightMirror = async () => {
  // Ambient lights now produce specular radiance. Isolate the mirror against black
  // as in the original test; environment replacement is checked separately.
  const fill = engine.scene.children.find(o => o.isAmbientLight);
  fill.visible = false;
  const strength = sun.intensity;
  sun.intensity = 0;  // emissive target only, no diffuse saturation in the partial-metal control
  const backend = backendName(renderer), m = mirror();
  engine.gfx.quality.rebase({ preset: 'high' });   // the page's own setting: the headless GPU reads as the low preset, whose reflections run at a quarter-size target
  await bright(); const tex0 = textures();
  // add, draw, remove, draw: what it made (its targets, the merged buffers) goes with it; alone, and with bloom and temporalAA. setup's resolutionScale holds
  const once = engine.gfx.post.add(reflections({ setup: s => { s.resolutionScale = 1; } })); await bright(); const made = textures() - tex0, full = engine.describe().render.post.find(x => x.name === 'reflections').facts;
  once.remove(); await bright(); const leak = { made, left: textures() - tex0, full: full?.target };
  const trio = [reflections(), bloom({ strength: 0.3 }), temporalAA()].map(e => engine.gfx.post.add(e)); await bright();
  // temporalAA after another effect once left two textures per rebuild (traa's own copy of its input)
  for (const h of trio) h.remove(); await bright(); leak.trio = textures() - tex0;
  const fx = engine.gfx.post.add(reflections());
  fx.enabled = false;
  const off = await bright();
  fx.enabled = true;
  const on = await bright();
  const row = () => engine.describe().render.post.find(x => x.name === 'reflections');
  const out = { backend, leak, under: m.under(on, off), buffers: Object.keys(passOf().scenePass.getMRT()?.outputNodes ?? {}), facts: row().facts };
  // a number changes in place (no rebuild: the same pipeline output node), and it really reaches the shader
  const built = passOf().scenePass.contextNode.value.indirectSpecular;
  fx.set({ intensity: 0 });
  out.live = { same: passOf().scenePass.contextNode.value.indirectSpecular === built, under: m.under(await bright(), off) };
  fx.set({ intensity: 1, binaryRefine: true });   // built into the shader: rebuilds
  out.refine = { rebuilt: passOf().scenePass.contextNode.value.indirectSpecular !== built, under: m.under(await bright(), off) };
  // order with the rest of the chain: before bloom and temporalAA
  const glow = engine.gfx.post.add(bloom({ strength: 0.3 })), taa = engine.gfx.post.add(temporalAA());
  await bright();
  out.order = passOf().order.filter(n => ['reflections', 'bloom', 'temporalAA'].includes(n));
  glow.remove();
  // reflections + temporalAA: velocity is the only extra beauty attachment
  out.combo = { under: m.under(await bright(), off), buffers: Object.keys(passOf().scenePass.getMRT()?.outputNodes ?? {}) };
  taa.remove();
  out.ms = { on: await cost() };
  fx.enabled = false; out.ms.off = await cost(); fx.enabled = true;
  // a surface reflects in proportion to its metalness: none at 0, some at 0.3
  const at = async metalness => { m.plane.material.metalness = metalness; const a = await bright(); fx.enabled = false; const b = await bright(); fx.enabled = true; return m.under(a, b); };
  out.stone = await at(0); out.partial = await at(0.3);
  // A black hit has to replace incident light, even when it adds no radiance.
  const ambient = fill.intensity;
  fill.intensity = Math.PI / 8;  // unsaturated reference radiance against black
  const original = m.box.material;
  m.box.material = new THREE.MeshBasicMaterial({ color: 0 });
  fx.set({ binaryRefine: false });
  fill.visible = true;
  m.plane.material.metalness = 1;
  const occluded = await bright();
  fx.set({ intensity: 0 });
  const muted = await bright();
  fx.set({ intensity: 1 });
  fx.enabled = false;
  const uncovered = await bright();
  out.covered = m.under(uncovered, occluded);
  out.muted = Math.max(m.under(uncovered, muted), m.under(muted, uncovered));
  m.plane.geometry.deleteAttribute('uv');
  m.plane.material.needsUpdate = true;
  fx.enabled = true;
  out.noUV = m.under(uncovered, await bright());
  m.box.material.dispose();
  m.box.material = original;
  fill.intensity = ambient;
  fill.visible = false;
  // the low level lowers its quality and target size in place: the effect stays in the chain, nothing is held
  engine.mod('gfx.reflections', { owner: 'test', layer: 'settings', set: 'low' }); engine.dev.step(0.05);
  out.lowLevel = { order: passOf().order.includes('reflections'), held: row().held ?? null, quality: fx.params.quality, scale: fx.params.resolutionScale };
  engine.mod.get('gfx.reflections').release('test');
  fx.remove();
  out.after = { mrt: !!passOf().scenePass.getMRT() };
  m.g.removeFromParent();
  for (const o of [red, white, floor]) o.visible = true;
  fill.visible = true; sun.intensity = strength;
  cam.lookAt(-2, 2.5, -4); cam.updateMatrixWorld();
  return out;
};
// ?demo=mirror leaves the effect on and the loop running, to look at it (real-webgpu.mjs --urls ... --shots=dir)
if (demo === 'mirror') { mirror(); engine.gfx.post.add(reflections()); }
window.ready = true;
