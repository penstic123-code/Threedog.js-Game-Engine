// WebGPU post chain page (tests/specs/post-webgpu.mjs): the same PostFX list run by a plain EffectComposer on a WebGLRenderer (the reference) and by
// render/fx/postWebGPU.tsl.js (RenderPipeline on a WebGPURenderer, WebGL2 backend), on one scene with HDR-bright spheres so bloom has work.
// Why hand-made renderers and a PostFX per renderer: the engine has no WebGPURenderer entry yet (plan step 2, core/engine/Engine.js). Each PostFX gets a
// stand-in engine (Object.create of the real one) that swaps in its renderer and keeps its own ownership map, which is what Engine.js will
// hand it once it builds a WebGPURenderer itself.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { bloom, vignette, lut, grain, outline, dof, OUTLINE_OFF_LAYER } from '@threedog/post-effects';
import { chromaticAberration } from 'three/addons/tsl/display/ChromaticAberrationNode.js';
import { vec2 } from 'three/tsl';
import { ShaderPass } from 'three/addons/postprocessing/ShaderPass.js';
import { CopyShader } from 'three/addons/shaders/CopyShader.js';
import { createEngine, ao } from '../../index.js';
import { writeRatio } from '../../core/scene/pixelRatio.js';
import { PostFX } from '../../render/PostFX.js';
import { defineMethodPoints } from '../../render/graphics.js';

const W = 200, H = 150;
const engine = window.engine = createEngine({ canvas: document.getElementById('view'), lights: false, pixelRatio: 1, adaptiveResolution: false,
  ui: { loading: false }, autoExposure: false /* the page compares the chain with and without effects */, saveKey: 'test-post-webgpu', urlState: false });
await engine.start();
engine.dev.halt();

const canvas = () => Object.assign(document.createElement('canvas'), { width: W, height: H });
const look = r => { r.setPixelRatio(1); r.setSize(W, H, false); r.toneMapping = THREE.ACESFilmicToneMapping; r.outputColorSpace = THREE.SRGBColorSpace;
  r.setClearColor(0x000000, 1); return r; };
// the same depth convention as the engine's own renderer (core/engine/browserHost.js reversedDepthBuffer), as a game's renderer made by the engine has it. A plain forward
// renderer next to the engine's reversed one draws fine too (tests/specs/quad-camera.mjs guards that), so this is the convention under test, not a workaround
const gpu = look(new TG.WebGPURenderer({ canvas: canvas(), antialias: false, forceWebGL: true, reversedDepthBuffer: !!engine.renderer.reversedDepthBuffer }));
await gpu.init();

// HDR-bright spheres (values > 1 before tone mapping, so the 0.85 threshold keeps them) in front of a dim backdrop box
const scene = new THREE.Scene();
const room = new THREE.Mesh(new THREE.BoxGeometry(30, 20, 30), new THREE.MeshBasicMaterial({ color: new THREE.Color(0.08, 0.1, 0.14), side: THREE.BackSide }));
scene.add(room);
for (const [x, y, c] of [[-2.5, 0, [4, 2, 0.6]], [0, 0.8, [0.8, 3, 4]], [2.5, -0.4, [3, 3, 3]]]) {
  const s = new THREE.Mesh(new THREE.SphereGeometry(0.7, 24, 16), new THREE.MeshBasicMaterial({ color: new THREE.Color(...c) }));
  s.position.set(x, y, 0); scene.add(s);
}
const camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 100); camera.position.set(0, 0, 7); camera.lookAt(0, 0, 0); camera.updateMatrixWorld();

/**
 * A PostFX on its own renderer: a stand-in engine with that renderer, this scene / camera, its own ownership map and its own shared
 * points: an effect's switch is a shared point, and two PostFX on one registry cleared each other's
 */
function postOn(renderer, effects) {
  const e = Object.create(engine, { renderer: { value: renderer }, scene: { value: scene }, camera: { value: camera },
    _createParams: { value: { ...engine._createParams, ao: false } },   // the engine's default ao stays out: each case adds only the effects it measures
    _owned: { value: new Map(), writable: true }, look: { value: undefined, writable: true }, stacks: { value: null, writable: true } });
  e.mod = new engine.mod.constructor(e);
  defineMethodPoints(e);   // PostFX reads the upscaler method point (render.upscaler), which Engine defines before it
  const post = new PostFX(e, { antialias: 'off' });
  for (const fx of effects) post.add(fx);
  return post;
}
const read = r => { const c = Object.assign(document.createElement('canvas'), { width: W, height: H }), x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(r.domElement, 0, 0); return x.getImageData(0, 0, W, H).data; };
/** draw one frame and read it in the same task (no preserveDrawingBuffer needed) */
const shot = post => { post.render(0.016); return read(post.engine.renderer); };
const mean = a => { let s = 0; for (let i = 0; i < a.length; i += 4) s += a[i] + a[i + 1] + a[i + 2]; return s / (W * H * 3); };
/** relative difference of the two means, in % */
/** mean absolute pixel difference of two shots, in % of 255 */
const change = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return +(100 * s / (W * H * 3 * 255)).toFixed(3); };
const rel = (a, b) => +(100 * Math.abs(a - b) / Math.max(1e-6, b)).toFixed(2);
const thrown = f => { try { f(); return ''; } catch (err) { return String(err?.message ?? err); } };

/** Every node reachable from n (three's Node.traverse) */
const nodesOf = n => { const out = new Set(); n.traverse(x => out.add(x)); return out; };

// tests/specs/plain-three-adoption.mjs and one-post-entry.mjs: post.add, the one way in, on both backends (a Pass on WebGL, a node
// function on WebGPU, an effect { name, create, node } on both)
window.postAddPass = async () => {
  const out = {};
  const pg = postOn(gpu, []), base = mean(shot(pg));
  pg.add((input, { tsl }) => tsl.vec4(input.rgb.mul(0.25), input.a));   // keep alpha: a dimmed alpha reads back unpremultiplied
  const dark = mean(shot(pg));
  out.gpu = { base: +base.toFixed(2), dark: +dark.toFixed(2), list: pg.list().map(e => `${e.name}:${e.slot}`) };
  // the leak (review 2026-11-03): remove() of a node effect must dispose what the engine built for it (bloom's mip targets)
  const glow = pg.add((input, ctx) => input.add(ctx.display.bloom(input)), { name: 'glow' });
  shot(pg);
  let freed = 0; const rec = pg.get('glow')?._impl, d0 = rec?.dispose, nBuilt = rec?.nodes?.length ?? 0;
  if (rec) rec.dispose = () => { freed++; d0.call(rec); };
  glow.remove(); shot(pg);
  out.leak = { built: nBuilt > 0, freed, gone: !pg.get('glow') };
  // one effect: { name, node } darkens the picture and enabled = false gives it back
  const both = () => ({ name: 'dim', slot: 'ldr',
    node: (input, { tsl }) => tsl.vec4(input.rgb.mul(0.25), input.a) });
  out.both = {};
  const q = postOn(gpu, []), b0 = mean(shot(q)); q.add(both()); shot(q); const on = mean(shot(q));
  q.get('dim').enabled = false; shot(q); const off = mean(shot(q));
  out.both.gpu = { base: +b0.toFixed(1), on: +on.toFixed(1), off: +off.toFixed(1) };
  q.dispose();
  pg.dispose();
  return out;
};

window.postWebGPU = async () => {
  const out = {};
  const one = effects => {
    const b = postOn(gpu, effects()), B = shot(b);
    b.dispose();
    return { gpu: +mean(B).toFixed(2), B };
  };
  const ref = one(() => [{ ...vignette({ strength: 0 }) }]);   // a no-op ldr effect: chain on, nothing changing the picture
  const bl = one(() => [bloom({ strength: 0.5, radius: 0.5, threshold: 0.85 })]);
  const vg = one(() => [vignette({ strength: 0.8, start: 0.2 })]);
  // ao darkens indirect light only, and an unlit MeshBasic material has none (render/aoCore.js): its measure needs a lit room, with and without the effect
  const roomLook = scene.children[0], roomMat0 = roomLook.material, hemi = new THREE.HemisphereLight(0xffffff, 0x444444, 1);
  roomLook.material = new THREE.MeshStandardMaterial({ color: 0xbbbbbb, roughness: 1, side: THREE.BackSide }); scene.add(hemi);
  const litRef = one(() => [{ ...vignette({ strength: 0 }) }]), oc = one(() => [ao({ radius: 1.5 })]);
  roomLook.material = roomMat0; scene.remove(hemi);
  const fxOut = r => ({ gpu: r.gpu, effectGPU: change(r.B, ref.B) });
  const white = scene.children[3];   // the white sphere, exempt from the lines through the off layer in the offLayer case
  white.layers.enable(OUTLINE_OFF_LAYER);
  out.outline = {
    depth: fxOut(one(() => [outline({ thickness: 1.5, strength: 1 })])),
    normal: fxOut(one(() => [outline({ mode: 'normal', thickness: 1.5, strength: 1 })])),
    both: fxOut(one(() => [outline({ mode: 'both', thickness: 1.5, strength: 1 })])),
    wobble: fxOut(one(() => [outline({ thickness: 1.5, strength: 1, wobble: 1.5 })])),
    offLayer: fxOut(one(() => [outline({ thickness: 1.5, strength: 1, offLayer: OUTLINE_OFF_LAYER })])),
  };
  white.layers.disable(OUTLINE_OFF_LAYER);
  out.dof = fxOut(one(() => [dof({ focus: 40, range: 1, falloff: 4, maxBlur: 6 })]));
  // a 3D LUT that rotates the channels (r, g, b) -> (g, b, r)
  const N = 8, cube = new Uint8Array(N * N * N * 4);
  for (let b = 0; b < N; b++) for (let g = 0; g < N; g++) for (let r = 0; r < N; r++) {
    const i = 4 * (r + N * (g + N * b)), v = x => Math.round(255 * x / (N - 1));
    cube.set([v(g), v(b), v(r), 255], i);
  }
  const lut3 = new THREE.Data3DTexture(cube, N, N, N);
  lut3.format = THREE.RGBAFormat; lut3.minFilter = lut3.magFilter = THREE.LinearFilter; lut3.unpackAlignment = 1; lut3.needsUpdate = true;
  out.lut = {
    numbers: fxOut(one(() => [lut({ contrast: 1.4, saturation: 0.4, temperature: 0.8 })])),
    texture: fxOut(one(() => [lut({ lut: lut3, amount: 1 })])),
  };
  // a game's own tone curve (Reinhard, then gamma 2.2) replacing renderOutput
  const tone = () => ({ name: 'myTone', slot: 'tone',
    node: (input, { tsl: T }) => T.vec4(T.pow(input.rgb.div(input.rgb.add(1)), T.vec3(1 / 2.2)), input.a) });
  out.tone = {
    alone: fxOut(one(() => [tone()])),
    withLut: fxOut(one(() => [tone(), lut({ lut: lut3, amount: 1 })])),
  };
  lut3.dispose();
  // ---------- no effects: straight to the canvas. A Color background, and the clear color with none, are tone-mapped like the rest ----------
  const direct = (bg, clear) => {
    const b = postOn(gpu, []), was = scene.background;
    scene.background = bg;
    gpu.setClearColor(clear ?? 0x000000, 1);
    const B = shot(b), pick = s => Array.from(s.slice(0, 3));   // a corner pixel: the background
    scene.background = was;
    gpu.setClearColor(0x000000, 1);
    const res = { active: b.active, gpu: +mean(B).toFixed(2), bgGPU: pick(B) };
    b.dispose();
    return res;
  };
  const room = scene.children[0];
  out.direct = { scene: direct(null) };
  room.visible = false;   // only the spheres: the background fills most of the picture
  out.direct.color = direct(new THREE.Color(0.9, 0.55, 0.2));
  out.direct.clear = direct(null, 0x66aaff);
  out.direct.hdrColor = direct(new THREE.Color(3, 1.5, 0.6));   // above 1: only a tone-mapped background keeps its hue roll-off
  room.visible = true;
  out.parity = {
    base: { gpu: ref.gpu },
    bloom: { gpu: bl.gpu, effectGPU: rel(bl.gpu, ref.gpu) },
    vignette: { gpu: vg.gpu, effectGPU: rel(vg.gpu, ref.gpu) },
    ao: { gpu: oc.gpu, darkerGPU: oc.gpu < litRef.gpu },
  };

  // ---------- four slots in order: scene -> hdr -> renderOutput -> ldr -> final ----------
  const tag = (name, slot) => ({ name, slot, node: input => input.mul(1) });
  const p = postOn(gpu, [{ name: 'chromatic', slot: 'ldr', order: 5, node: c => chromaticAberration(c, 0.5, vec2(0.5)) }, grain({ animated: false }), vignette(), lut({ saturation: 1.2 }), bloom(), tag('pixelScene', 'scene'), tag('finalTag', 'final')]);
  p.render(0.016);
  const P = p._pipe, o = p.object();
  out.order = P.order;
  out.object = { pipeline: o?.pipeline === P.pipeline && !!o.pipeline.isRenderPipeline, scenePass: o?.scenePass === P.scenePass && !!o.scenePass.isPassNode,
    manualOutput: o?.pipeline.outputColorTransform === false };
  // the graph itself: bloom's node sits under renderOutput, the ldr effects' uniforms do not (they color the tone-mapped image)
  const all = nodesOf(P.output), ro = [...all].find(n => n.isRenderOutputNode), under = ro ? nodesOf(ro) : new Set();
  const bloomNode = [...all].find(n => n.constructor.name === 'BloomNode' || n.type === 'BloomNode');
  const vigU = p.get('vignette')._u.strength, lutU = p.get('lut')._u.saturation;
  out.graph = { renderOutput: !!ro, bloomUnder: !!bloomNode && under.has(bloomNode), vigInGraph: all.has(vigU), vigAfter: !under.has(vigU), lutAfter: all.has(lutU) && !under.has(lutU) };
  // a number param writes its uniform: no rebuild
  const before = P.output;
  p.get('vignette').set({ strength: 0.7 });
  out.live = { same: p._pipe.output === before, value: vigU.value };
  // a game's three.js Pass (an object with render(), or an effect with only create) on WebGPU fails by name with the node: form
  out.onlyCreate = thrown(() => p.add(new ShaderPass(CopyShader)));
  out.createOnly = thrown(() => p.add({ name: 'myCopy', slot: 'ldr', create: () => new ShaderPass(CopyShader) }));
  out.onlyCreateGone = !p.get('myCopy') && p._pipe.output === before && p.list().every(e => !/Pass/.test(e.name));
  out.glslFuse = thrown(() => p.add({ name: 'tintGL', slot: 'ldr', fuse: { tsl: c => c } }));
  p.dispose();

  // ---------- a param the effect reads as a plain value (ctx.params on WebGPU, a constant baked at create() on WebGL, no update()): set() reaches
  // the picture on both backends, by a rebuild (the uniform alone would reach nothing) ----------
  const tint = () => ({ name: 'tint', slot: 'ldr', params: { amount: 0.25 },
    node: (input, { tsl: T, params }) => T.vec4(input.rgb.mul(params.amount), input.a) });
  const plain = renderer => {
    const q = postOn(renderer, [tint()]);
    shot(q); const dim = mean(shot(q));
    q.get('tint').set({ amount: 0.5 });
    const lit = mean(shot(q));
    q.dispose();
    return { dim: +dim.toFixed(2), lit: +lit.toFixed(2), ratio: +(lit / Math.max(1e-6, dim)).toFixed(3) };
  };
  out.plainParam = { gpu: plain(gpu) };
  // outline's color starts as a number, so its uniform is a float: a Color rebuilds the chain instead of writing into it
  const lined = postOn(gpu, [outline({ thickness: 1.5, strength: 1 })]);
  shot(lined);
  out.colorParam = thrown(() => { lined.get('outline').set({ color: new THREE.Color(0xff0000) }); shot(lined); });
  lined.dispose();
  // a node() that throws while the chain rebuilds: the effects still in the list get a working graph, not the old one whose nodes and scene pass the failed build already disposed
  const kept = postOn(gpu, [vignette()]);
  shot(kept);
  const failed = thrown(() => kept.add({ name: 'bad', slot: 'ldr', needsBuffers: ['normal'], node: () => { throw new Error('bad node'); } }));
  out.rollback = { failed, gone: !kept.get('bad'), built: !!kept.get('vignette')._impl, buffers: kept._pipe.buffers, lit: mean(shot(kept)) > 0 };
  kept.dispose();

  // Force the scale boundary on this isolated renderer without changing the page's canvas.
  const scaled = postOn(gpu, []);
  scaled._upscaleHow = () => 'easu';
  let rejects = true, disposed = 0;
  const reader = scaled.add({ name: 'scaleReader', slot: 'hdr', node(color, ctx) {
    const mode = ctx.upscaled;
    ctx.display.own({ dispose() { disposed++; } });
    if (mode && rejects) throw Error('scale refused');
    return color;
  } });
  const previous = reader._impl, originalMean = mean(shot(scaled));
  let ratio = 1, marked = 1;
  const viewHost = { gfx: { post: scaled }, view: { adaptive: { base: 2 } },
    renderer: { getPixelRatio: () => ratio, setPixelRatio(p) { ratio = p; } },
    _oPixelRatio: { mark() { marked = ratio; } } };
  const scaleError = thrown(() => writeRatio(viewHost, 1.5));
  out.scaleRollback = { scaleError, ratio, marked, same: reader._impl === previous, scale: scaled.sceneScale,
    pass: scaled._pipe.scenePass.getResolutionScale(), disposed, originalMean, recoveredMean: mean(shot(scaled)) };
  rejects = false;
  writeRatio(viewHost, 1.5);
  Object.assign(out.scaleRollback, { resized: ratio === 2 && marked === 2, retry: scaled._pipe.scenePass.getResolutionScale(), afterRetry: disposed,
    rebuilt: !!reader._impl && reader._impl !== previous });
  scaled.dispose();
  out.scaleRollback.afterDispose = disposed;

  // Refusals must leave the next ordinary operation usable on the same handles.
  const q = postOn(gpu, []);
  let reject = false;
  const h = q.add({ name: 'returnProbe', slot: 'ldr', params: { mode: 'full' }, levels: { low: { mode: 'dim' } },
    node(c, { params, tsl }) {
      if (reject || params.mode === 'bad') throw Error('rebuild refused');
      return tsl.vec4(c.rgb.mul(params.mode === 'full' ? 1 : 0.4), c.a);
    } });
  const level = q.engine.mod.get('gfx.returnProbe');
  const select = set => level.take({ owner: 'game', set });
  select('high');
  const base = mean(shot(q));
  const paramError = thrown(() => h.set({ mode: 'bad' }));
  select('low');
  const low = mean(shot(q));
  select('high');
  const high = mean(shot(q));
  const nested = thrown(() => q.add({ name: 'outerProbe', slot: 'ldr', node(c) {
    q.add({ name: 'innerProbe', slot: 'ldr', node: n => n });
    return c;
  } }, { name: 'lastProbe', slot: 'ldr', node: c => c }));
  const clean = ['innerProbe', 'outerProbe', 'lastProbe'].every(name => !q.get(name));
  const owner = () => q.engine._owned.get('post.chain').info().writer;
  const held = q.take();
  reject = true;
  const handbackError = thrown(() => held.remove());
  const failedOwner = owner();
  reject = false;
  held.remove();
  out.recovery = { paramError, low, high, base, mode: h.params.mode, nested, clean, handbackError,
    failedOwner, owner: owner(), retried: mean(shot(q)) };
  let builds = 0, releases = 0;
  const once = q.add({ name: 'onceProbe', slot: 'hdr', node(c, { display, tsl }) {
    if (++builds > 1) throw Error('cannot rebuild original');
    display.own({ dispose() { releases++; } });
    return tsl.vec4(c.rgb.mul(0.25), c.a);
  } });
  const beforeRemove = mean(shot(q)), oldTail = h._impl, oldHead = once._impl;
  reject = true;
  const refusal = thrown(() => once.remove());
  out.removal = { refusal, beforeRemove, restored: mean(shot(q)), builds, releases,
    intact: q.get('onceProbe') === once && once._impl === oldHead && h._impl === oldTail };
  reject = false;
  once.remove();
  Object.assign(out.removal, { gone: !q.get('onceProbe'), releasesOnRetry: releases, retry: mean(shot(q)) });
  h.remove();
  q.dispose();

  // ---------- post.take(): the engine stops rebuilding the chain (both backends); the handle's remove() rebuilds ----------
  const manual = (renderer, read) => {
    const q = postOn(renderer, [vignette(), grain({ animated: false })]);
    q.render(0.016);
    const was = read(q);
    const hold = q.take();
    const writer = q.engine._owned.get('post.chain')?.info().writer;
    q.get('grain').enabled = false;   // a chain change while the game owns it
    q.render(0.016);
    const kept = read(q) === was;
    hold.remove();
    const rebuilt = read(q) !== was;
    const r = { kept, rebuilt, writer };
    q.dispose();
    return r;
  };
  out.manual = {
    gpu: manual(gpu, q => q._pipe.output),
  };
  return out;
};
