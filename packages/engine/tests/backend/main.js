// Renderer backend page (tests/specs/backend.mjs): createEngine({ renderer: 'webgpu' }) and a game's own WebGPURenderer, the three fallbacks with
// WebGPU taken away (navigator.gpu missing, requestDevice failing), the loud line and describe().renderer, and a small WebGPU-route scene
// (ground + swaying trees through the engine's own patches) that must draw and sway. Why stub navigator.gpu: headless browsers differ in
// whether they offer WebGPU at all, and the fallback paths must be tested the same way on every machine.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { createEngine, applyEffects, world, hlod, threePatches } from '../../index.js';
import { terrain } from '@threedog/kits/open-world';
import { temporalAA, vignette } from '@threedog/post-effects';
import { renderOnce, stats, whyNoWebGPU } from '../../render/backend.js';
import { watchPipelineBuilds, watchGpuMemory } from '../../render/shaderErrors.js';
import { watchGeometries } from '../../core/inspect/geometryWatch.js';

const W = 160, H = 120;
const base = { lights: false, pixelRatio: 1, adaptiveResolution: false, ui: { loading: false }, urlState: false };
// the default engine (WebGPURenderer): describe / perf / tier
const engine = window.engine = createEngine({ canvas: document.getElementById('view'), ...base, saveKey: 'test-backend' });
await engine.start();
engine.dev.halt();

const canvas = () => { const c = Object.assign(document.createElement('canvas'), { width: W, height: H }); c.style.cssText = `width:${W}px;height:${H}px`; document.body.appendChild(c); return c; };
let n = 0;
const make = opts => createEngine({ canvas: canvas(), ...base, saveKey: `test-backend-${++n}`, ...opts });

/** Run fn with navigator.gpu replaced (undefined = missing), collecting console.warn lines */
async function withGpu(gpu, fn) {
  const warns = [], warn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); warn(...a); };
  Object.defineProperty(navigator, 'gpu', { value: gpu, configurable: true });
  try { return { ...(await fn()), warns: warns.filter(w => w.startsWith('[threedog]') || /WebGPU/.test(w)) }; }
  finally { delete navigator.gpu; console.warn = warn; }
}
const failingDevice = { requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => { throw new Error('test: no device'); } }) };
const message = async p => { try { await p; return ''; } catch (e) { return String(e?.message ?? e).split('\n')[0]; } };
const trees = (node) => {
  const mat = node ? new TG.MeshLambertNodeMaterial({ color: 0x9ad070 }) : new THREE.MeshLambertMaterial({ color: 0x9ad070 });
  return new THREE.Mesh(new THREE.BoxGeometry(0.6, 3, 0.6, 1, 10, 1).translate(0, 1.5, 0), mat);
};

/** Pixels of one render of e's scene into a target (async read-back) */
async function shot(e, cam) {
  const r = e.renderer;
  const rt = new TG.RenderTarget(W, H); r.setClearColor(0x000000, 1); renderOnce(r, e.scene, cam, rt);
  const b = new Uint8Array(await r.readRenderTargetPixelsAsync(rt, 0, 0, W, H)); rt.dispose(); return b;
}
const mean = a => { let s = 0; for (let i = 0; i < a.length; i += 4) s += a[i] + a[i + 1] + a[i + 2]; return +(s / (W * H * 3)).toFixed(2); };
const changed = (a, b) => { let d = 0; for (let i = 0; i < a.length; i += 4) if (Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]) > 24) d++; return +(100 * d / (W * H)).toFixed(2); };

// The startup probe: a yes costs one device per page, and a stand-in that fails or a missing navigator.gpu still gets its own answer
window.probeCases = async () => {
  let devices = 0, adapters = 0;
  const gpu = { requestAdapter: async () => { adapters++; return { requestDevice: async () => { devices++; return { destroy() {} }; } }; } };
  const first = await withGpu(gpu, () => whyNoWebGPU(undefined, undefined, navigator.gpu).then(why => ({ why })));
  const again = await withGpu(gpu, () => whyNoWebGPU(undefined, undefined, navigator.gpu).then(why => ({ why })));
  const failing = await withGpu(failingDevice, () => whyNoWebGPU(undefined, undefined, navigator.gpu).then(why => ({ why })));
  const none = await withGpu({ requestAdapter: async () => null }, () => whyNoWebGPU(undefined, undefined, navigator.gpu).then(why => ({ why })));
  const missing = await withGpu(undefined, () => whyNoWebGPU(undefined, undefined, navigator.gpu).then(why => ({ why })));
  return { first: first.why, again: again.why, failing: failing.why, none: none.why, missing: missing.why, devices, adapters };
};

// A KTX2 asset asked for before start() on WebGPU: the decoder's setup needs the renderer's init, which the engine waits for itself
window.ktxBeforeStart = async () => {
  const e = make({ renderer: 'webgpu' });
  const t = await e.assets.texture(new URL('../fixtures/tex-bc1.ktx2', import.meta.url).href).catch(err => err);
  await e.start();
  const out = { compressed: !!t.isCompressedTexture, error: t instanceof Error ? t.message : null, backend: e.describe().renderer.backend };
  e.dispose();
  return out;
};
window.backendCases = async () => {
  const out = {};
  out.defaultEngine = { renderer: engine.describe().renderer, isGPU: !!engine.renderer.isWebGPURenderer, perf: Object.keys(engine.describe().perf), preset: engine.gfx.quality.preset,
    stats: stats(engine.renderer), counts: Object.keys(engine.dev.counts()) };

  // fallback 'webgl2' (default), navigator.gpu missing: same WebGPURenderer, WebGL2 backend
  out.webgl2 = await withGpu(undefined, async () => {
    const e = make({}); await e.start();
    const r = { renderer: e.describe().renderer, text: e.describe.text(), isGPU: !!e.renderer.isWebGPURenderer, drawCalls: typeof stats(e.renderer).drawCalls };
    e.dispose(); return r;
  });
  // fallback 'error': start() rejects
  out.error = await withGpu(failingDevice, async () => {
    const e = make({ fallback: 'error' });
    const r = { error: await message(e.start()) }; e.dispose(); return r;
  });
  // a game's own WebGPURenderer asking for WebGL2 itself: not a fallback, no loud line
  out.own = await withGpu(undefined, async () => {
    const r0 = new TG.WebGPURenderer({ canvas: canvas(), antialias: false, forceWebGL: true /* kept */ });
    const e = make({ renderer: r0 }); await e.start();
    const r = { renderer: e.describe().renderer, same: e.renderer === r0, initialized: r0.initialized }; e.dispose(); return r;
  });
  // WebGL-only material: start() names it
  const sm = make({}), bad = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.ShaderMaterial({ name: 'myGlow' })); bad.name = 'glow';
  sm.scene.add(bad);
  out.shaderMaterial = { error: await message(sm.start()) }; sm.dispose();
  // a game's onBeforeCompile (WebGPURenderer never runs it): named at start(); an engine-patched material without one is not
  const hookStart = async (mat, name) => { const e = make({}), m = new THREE.Mesh(new THREE.BoxGeometry(), mat); m.name = name; e.scene.add(m);
    const err = await message(e.start()); e.dispose(); return err; };
  const bend = new THREE.MeshStandardMaterial({ name: 'myBend' }); bend.onBeforeCompile = s => { s.vertexShader = '// bend\n' + s.vertexShader; };
  const patchedOnly = applyEffects(new THREE.MeshLambertMaterial({ name: 'enginePatched' }), { clouds: false, wind: 0.3 });
  const patchedThenHook = applyEffects(new THREE.MeshLambertMaterial({ name: 'patchedThenHook' }), { clouds: false, wind: 0.3 });
  patchedThenHook.onBeforeCompile = () => {};
  out.hook = { game: await hookStart(bend, 'bent'), engine: await hookStart(patchedOnly, 'swaying'), under: await hookStart(patchedThenHook, 'both') };
  // a ShaderMaterial added after start(): named on the next frame through the scene-entry visitor (sceneDelta), with no full scene walk per frame
  {
    const e = make({}); await e.start(); e.dev.halt();
    const errs = [], error = console.error; console.error = (...a) => errs.push(a.map(String).join(' '));
    try {
      e.dev.step(1 / 60, { describe: false }); e.dev.step(1 / 60, { describe: false });
      const walks = e._webglOnlyView.walks;
      const late = new THREE.Mesh(new THREE.PlaneGeometry(), new THREE.RawShaderMaterial({ name: 'lateRaw' })); late.name = 'late';
      const holder = new THREE.Group(); e.scene.add(holder); holder.add(late);   // nested add: still seen
      e.dev.step(1 / 60, { describe: false });
      out.late = { error: errs.find(l => l.includes("'lateRaw'")) ?? '', frozen: !!e.dev.error, logged: errs.some(l => l.includes("'lateRaw'")), walks: e._webglOnlyView.walks - walks };
    } finally { console.error = error; e.dispose(); }
  }
  // option mistakes and removed renderer: 'webgl'
  out.badName = (() => { try { make({ renderer: 'vulkan' }); return ''; } catch (e) { return e.message; } })();
  out.badFallback = (() => { try { make({ fallback: 'webgl' }); return ''; } catch (e) { return e.message; } })();
  out.webglName = (() => { try { make({ renderer: 'webgl' }); return ''; } catch (e) { return e.message; } })();
  out.webglInstance = (() => { const gl = new THREE.WebGLRenderer({ canvas: canvas() }); try { make({ renderer: gl }); return ''; } catch (e) { return e.message; } finally { gl.dispose(); } })();

  // the WebGPU route draws: ground + trees with the engine's wind patch (tsl field), real navigator.gpu (webgpu or its webgl2 fallback)
  const g = make({ lights: true });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), applyEffects(new TG.MeshLambertNodeMaterial({ color: 0xc8d0a0 }), { clouds: false }));
  const tree = trees(true); applyEffects(tree.material, { clouds: false, wind: 0.3 }); tree.castShadow = true; ground.receiveShadow = true;
  g.scene.add(ground, tree);
  await g.start();
  const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 200); cam.position.set(0, 3, 8); cam.lookAt(0, 1.5, 0); cam.updateMatrixWorld();
  const U = g.gfx.uniforms;
  U.uTime.value = 1.7; U.uWindFreq.value = 1; U.uWindAmp.value = 1; U.uWind.value = 0;
  const still = await shot(g, cam);
  U.uWind.value = 2;
  const sway = await shot(g, cam);
  out.scene = { renderer: g.describe().renderer, mean: mean(still), sway: changed(still, sway) };
  g.dispose();
  return out;
};

// engine.dev.viewMode on the WebGPU route: every built-in mode draws something of its own, swayed meshes keep their sway inside the
// scene-wide views, shaderCost ranks the node programs, 'off' gives back the exact real picture. Console errors are collected per mode.
window.debugViewCases = async () => {
  const g = make({ renderer: 'webgpu', lights: true });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), applyEffects(new TG.MeshLambertNodeMaterial({ color: 0xc8d0a0 }), { clouds: false }));
  const tree = trees(true); applyEffects(tree.material, { clouds: false, wind: 0.3 }); tree.position.x = 1.5;
  const box = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.2, 1.2), new THREE.MeshStandardMaterial({ color: 0xd02020, roughness: 0.6 })); box.position.set(-1.5, 0.6, 0);
  const glass = new THREE.MeshBasicMaterial({ color: 0x4060ff, transparent: true, opacity: 0.4 });
  const panes = [0, 1].map(i => { const p = new THREE.Mesh(new THREE.PlaneGeometry(2, 1.5), glass); p.position.set(0, 1.5, 2 + i * 0.3); return p; });
  g.scene.add(ground, tree, box, ...panes);
  await g.start(); g.dev.halt();
  const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 200); cam.position.set(0, 3, 8); cam.lookAt(0, 1, 0); cam.updateMatrixWorld();
  const U = g.gfx.uniforms; U.uTime.value = 1.7; U.uWindFreq.value = 1; U.uWindAmp.value = 1; U.uWind.value = 0;
  const errs = [], orig = console.error;
  console.error = (...a) => { errs.push(a.map(String).join(' ').slice(0, 200)); orig(...a); };
  const share = (b, f) => { let n = 0; for (let i = 0; i < b.length; i += 4) if (f(b[i], b[i + 1], b[i + 2])) n++; return +(100 * n / (W * H)).toFixed(2); };
  const red = b => share(b, (r, gg, bb) => r > gg + 60 && r > bb + 60);
  const res = { backend: g.describe().renderer.backend, modes: g.dev._view.modes(), views: {} };
  try {
    const off = await shot(g, cam);
    res.off = { mean: mean(off), red: red(off), green: share(off, (r, gg) => gg > r + 30) };
    for (const mode of ['albedo', 'lighting', 'shadow', 'normals', 'overdraw', 'shaderCost']) {
      const n0 = errs.length, st = g.dev.viewMode(mode);
      const a = await shot(g, cam);
      const v = res.views[mode] = { mode: st.mode, mean: mean(a), changed: changed(off, a), red: red(a), green: share(a, (r, gg) => gg > r + 30), levels: new Set(Array.from({ length: W * H }, (_, i) => a[i * 4])).size };
      if (mode === 'lighting' || mode === 'albedo') { U.uWind.value = 2; v.sway = changed(a, await shot(g, cam)); U.uWind.value = 0; }
      if (mode === 'shaderCost') { const cols = new Set(); g.scene.traverse(o => { if (o.isMesh) cols.add(o.material.color?.getHex()); }); v.colors = [...cols]; }
      v.override = g.scene.overrideMaterial ? { type: g.scene.overrideMaterial.type, node: !!g.scene.overrideMaterial.isNodeMaterial } : null;
      v.errors = errs.slice(n0);
    }
    g.dev.viewMode('off');
    const back = await shot(g, cam);
    res.restored = { changed: changed(off, back), override: g.scene.overrideMaterial, materials: [ground, tree, box, ...panes].every(o => !o.material.userData._dbgOf) };
  } finally { console.error = orig; g.dispose(); }
  return res;
};

// debug.view('shadow') with an environment map: scene.environment lights every standard material from all sides, so it lifted
// the shadows the view is meant to show black. Shadow area = ground pixels the sun's shadow darkens (castShadow on vs off, both in the view);
// level = their brightness in shadow over lit. Then 'off' must give back the real picture byte for byte and leave nothing on the scene.
window.shadowViewEnvCases = async () => {
  const g = make({ lights: true });
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xd0d0d0, roughness: 0.8 }));
  ground.receiveShadow = true;
  const box = new THREE.Mesh(new THREE.BoxGeometry(1.5, 2, 1.5), new THREE.MeshStandardMaterial({ color: 0xd02020 })); box.position.set(0, 1, 0); box.castShadow = true;
  g.scene.add(ground, box);
  await g.start(); g.dev.halt();
  const sun = g.gfx.lights.sun; sun.castShadow = true; sun.position.set(4, 6, 2); sun.target.position.set(0, 0, 0);
  const step = () => g.dev.step(1 / 60, { describe: false });
  step();
  if (!g.scene.environment) {   // no map by default; this check needs one
    const pm = new TG.PMREMGenerator(g.renderer);
    g.scene.environment = pm.fromScene(new THREE.Scene().add(new THREE.HemisphereLight(0xffffff, 0xffffff, 3)), 0.04).texture;
  }
  const env = g.scene.environment, warns = [], warn = console.warn;
  console.warn = (...a) => { warns.push(a.join(' ')); warn(...a); };
  const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 200); cam.position.set(-2, 4, 4.5); cam.lookAt(-1, 0, -0.5); cam.updateMatrixWorld();
  try {
    step(); const off = await shot(g, cam);
    g.dev.viewMode('shadow'); step();
    sun.castShadow = false; step();
    const lit = await shot(g, cam);
    sun.castShadow = true; step();
    const dark = await shot(g, cam);
    let n = 0, sd = 0, sl = 0;
    for (let i = 0; i < dark.length; i += 4) {
      const a = dark[i] + dark[i + 1] + dark[i + 2], b = lit[i] + lit[i + 1] + lit[i + 2];
      if (b - a > 60) { n++; sd += a; sl += b; }
    }
    const envInView = g.scene.environment === env;   // between renders the scene keeps its real map (nothing for an ownership check to see)
    g.dev.viewMode('off'); step();
    const back = await shot(g, cam);
    let diff = 0; for (let i = 0; i < back.length; i++) if (back[i] !== off[i]) diff++;
    return { backend: g.describe().renderer.backend, env: !!env, area: +(100 * n / (W * H)).toFixed(2), level: n ? +(sd / sl).toFixed(3) : null,
      envInView, restored: { bytes: diff, env: g.scene.environment === env, hooks: Object.hasOwn(g.scene, 'onBeforeRender') || Object.hasOwn(g.scene, 'onAfterRender'),
        override: g.scene.overrideMaterial }, ownedWarns: warns.filter(w => /owned-prop|stopped writing/.test(w)) };
  } finally { console.warn = warn; g.dispose(); }
};

// Shader errors on the WebGPU route (render/shaderErrors.js, render/fx/patchNodes.tsl.js): a tsl patch failing where it runs and inside three's
// build both name the patch and slot with this file on top of the stack; a compile error in a node program and a WebGPU pipeline failure name
// the material, the mesh and the patches on it. console.error is captured, not passed on: these errors are the point of the test.
window.shaderErrorCases = async () => {
  const TSL = await import('three/tsl'), { error: threeError } = await import('three');
  const out = {};
  try { applyEffects(new TG.MeshLambertNodeMaterial(), { clouds: false, patches: [{ name: 'oops', slot: 'position', tsl: c => c.nope.mul(2) }] }); }
  catch (e) { out.sync = { message: String(e.message).split('\n')[0], top: String(e.stack).split('\n')[1] ?? '' }; }
  const g = make({ renderer: 'webgpu', lights: true });
  await g.start(); g.dev.halt();
  const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 100); cam.position.set(0, 1, 4); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
  const errs = [], orig = console.error;
  console.error = (...a) => { errs.push(a.map(x => (x instanceof Error ? `${x.message}\n${x.stack}` : String(x))).join(' ')); };
  const settle = async () => { await shot(g, cam); await new Promise(r => setTimeout(r, 300)); await shot(g, cam); return errs.splice(0).join('\n'); };
  try {
    // a lighting hook object runs only inside three's build (applyEffects keeps it as text): three logs 'TSL:' with the location of the error's stack
    const late = applyEffects(new TG.MeshLambertNodeMaterial({ color: 0x808080 }), { clouds: false, patches: [{ name: 'late', slot: 'lighting', tsl: { after: c => { c.nope.mul(2); } } }] });
    const a = new THREE.Mesh(new THREE.BoxGeometry(), late); a.name = 'lateBox'; g.scene.add(a);
    out.build = await settle();
    a.removeFromParent();
    // code that runs fine but returns a node three cannot build (a null input, like a node made for another slot): the 'TSL:' log names
    // the patch and slot, then the material and mesh that now draw as three's plain stand-in
    const nul = applyEffects(new TG.MeshLambertNodeMaterial({ name: 'nullInput' }), { clouds: false,
      patches: [{ name: 'wetPatch', slot: 'color', tsl: c => { const n = c.tsl.mix(c.color, c.tsl.vec4(1), 0.5); n.cNode = null; return n; } }] });
    const nb = new THREE.Mesh(new THREE.BoxGeometry(), nul); nb.name = 'nullBox'; g.scene.add(nb);
    out.nullPatch = await settle();
    nb.removeFromParent();
    // the same in a post effect's node, and a Loop written outside an Fn (three drops it with no error): both name the effect
    const warns = [], warn = console.warn;
    console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
    try {
      g.gfx.post.add({ name: 'nullFog', slot: 'hdr', node: (input, { tsl }) => { const n = tsl.mix(input, tsl.vec4(1), 0.5); n.cNode = null; return n; } });
      g.gfx.post.render(0.016); await new Promise(r => setTimeout(r, 300)); g.gfx.post.render(0.016);
      out.nullPost = errs.splice(0).join('\n');
      g.gfx.post.get('nullFog').enabled = false;
      g.gfx.post.add({ name: 'loopFog', slot: 'hdr', node: (input, { tsl }) => {
        const acc = tsl.vec4(0).toVar(); tsl.Loop(3, () => { acc.addAssign(input.mul(0.3)); }); return acc; } });
      g.gfx.post.render(0.016);
      out.loop = warns.join('\n');
      g.gfx.post.get('loopFog').enabled = false;
    } finally { console.warn = warn; }
    // code three cannot compile, inside a node program with an engine patch on it
    const bad = applyEffects(new TG.MeshLambertNodeMaterial({ name: 'broken' }), { clouds: false, wind: 0.2 });
    out.backend = g.describe().renderer.backend;
    bad.colorNode = out.backend === 'webgpu' ? TSL.wgslFn('fn brokenColor() -> vec4f { return nope; }')() : TSL.glslFn('vec4 brokenColor() { return nope; }')();
    const b = new THREE.Mesh(new THREE.BoxGeometry(), bad); b.name = 'brokenBox'; g.scene.add(b);
    out.compile = await settle();
    // the WebGPU backend's only report path, called the way three's popErrorScope handler calls it (headless runs the WebGL2 backend)
    threeError(`WebGPURenderer: Render pipeline creation failed (renderPipeline_${bad.name}_${bad.id}): test validation error`);
    out.pipeline = errs.splice(0).join('\n');
    g.scene.remove(b);   // its errors are read; the default ao effect draws the scene again in a pass of its own, which would report the broken material a second time into the post effect check below
    // a pipeline the driver's compiler refused (FXC: no validation error, so three's scope misses it): the device then names it invalid on every frame.
    // The material belongs to a post effect's own pass, kept on its display node as three's nodes keep theirs
    // the device is a stand-in with the members the scope and the memory watcher use: it answers an 'internal' scope with an error, on either backend
    const passMat = new TG.NodeMaterial(), scopes = [], made = [];
    const listeners = [], toasts = [];
    const device = { addEventListener: (t, f) => listeners.push([t, f]), pushErrorScope: f => scopes.push(f), popErrorScope: () => Promise.resolve(scopes.pop() === 'internal' ? { message: 'FXC compile failed' } : null), createRenderPipeline: d => { made.push(d.label); return {}; } };
    // on the real WebGPU backend the renderer's own device is put back after: the frames below still draw with it
    const realDevice = g.renderer.backend.device;
    g.renderer.backend.device = device;
    const gpuMem = g.renderer.info.memory;
    for (let i = 0; i < 2; i++) { watchPipelineBuilds(g.renderer); watchGpuMemory(g.renderer, () => toasts.push('told')); }   // twice: one scope and one listener, not two
    if (realDevice) g.renderer.backend.device = realDevice; else delete g.renderer.backend.device;   // the wrapper keeps the renderer; nothing else here may take the stand-in for a real device
    const invalid = async () => { const d = { label: `renderPipeline_Godrays_${passMat.id}` }; device.createRenderPipeline(d); d.label = ''; await new Promise(r => setTimeout(r, 20)); };
    g.gfx.post.add({ name: 'brokenFx', slot: 'hdr', order: 10, node: (input, { display }) => { display.own({ _material: passMat, dispose() {} }); return input.mul(1); } });
    g.gfx.post.add({ name: 'fineFx', slot: 'hdr', order: 20, node: input => input.mul(1) });
    g.gfx.post.render(0.016);
    const row = () => g.describe().render.post.find(p => p.name === 'brokenFx');
    const before = { on: row().on, order: [...g.gfx.post._pipe.order] };
    await invalid(); const depth = scopes.length;
    g.gfx.post.render(0.016);
    out.failed = { before, made, depth, text: errs.splice(0), row: row(), order: [...g.gfx.post._pipe.order], gameOn: g.gfx.post.get('brokenFx')._on(), fine: g.describe().render.post.find(p => p.name === 'fineFx').on };
    // out of memory: an event the device raises outside every scope, five times over (an exhausted device raises it on each allocation), and a validation error that is not ours
    // headless has no WebGPU, so the standard class the watcher tests with `instanceof` is stood in for on the global (restored below)
    class GPUValidationError { constructor(m) { this.message = m; } }
    const hadOom = Object.hasOwn(globalThis, 'GPUOutOfMemoryError'), oomWas = globalThis.GPUOutOfMemoryError;
    class GPUOutOfMemoryError { constructor(m) { this.message = m; } }
    globalThis.GPUOutOfMemoryError = GPUOutOfMemoryError;
    errs.splice(0);
    const raise = error => listeners.filter(([t]) => t === 'uncapturederror').forEach(([, f]) => f({ error }));
    raise(new GPUValidationError('some validation error'));
    for (let i = 0; i < 5; i++) raise(new GPUOutOfMemoryError('Failed to allocate texture of 268435456 bytes (grassAtlas)'));
    if (hadOom) globalThis.GPUOutOfMemoryError = oomWas; else delete globalThis.GPUOutOfMemoryError;
    out.oom = { listeners: listeners.length, text: errs.splice(0), toasts: [...toasts], memory: !!gpuMem };
    g.gfx.post.get('brokenFx').remove();
    g.gfx.post.add({ name: 'brokenFx', slot: 'hdr', order: 10, node: input => input.mul(1) });
    out.failed.again = row().on;
    out.failed.listed = g.describe().threePatches.some(p => p.id === 'pipeline-internal-scope' && p.offable);
  } finally { console.error = orig; g.dispose(); }
  return out;
};

// What a dropped mesh leaves in WebGPURenderer until the record sweep comes by (tests/specs/webgpu-release.mjs). The WebGL2 backend runs the same RenderObjects bookkeeping as real WebGPU, so this needs no GPU.
// ao: false: the default ao effect draws every mesh a second time (its normal prepass), which doubles the record count these cases read.
// The stream page passes {}: it guards the default picture, whose scene pass (the ao context) is what engine.gfx.prepare must compile for
const gpuEngine = async (opts = { ao: false }) => { const e = make({ renderer: new TG.WebGPURenderer({ canvas: canvas(), antialias: false, forceWebGL: true }), batching: false, ...opts }); await e.start(); e.dev.halt(); return e; };
const records = e => e.renderer._objects._renderObjects.size;
window.releaseCases = async () => {
  const out = {};
  const e = await gpuEngine(), mat = new THREE.MeshLambertMaterial();   // outlives every mesh, like a ground or asset material
  e.camera.position.set(0, 0, 8); e.camera.lookAt(0, 0, 0);
  e.gfx.renderOnce();
  const keep = new THREE.Mesh(new THREE.BoxGeometry(), mat); e.scene.add(keep); e.gfx.renderOnce();   // an emptied scene reads like three's fallback Scene (render/recordSweep.js)
  const base = records(e);
  const spawn = () => { const ms = []; for (let i = 0; i < 12; i++) { const m = new THREE.Mesh(new THREE.BoxGeometry(), mat); m.frustumCulled = false; ms.push(m); e.scene.add(m); } e.gfx.renderOnce(); return ms; };
  let ms = spawn(); out.drawn = records(e) - base;
  const targets = new Set(ms);
  out.drawnObjects = new Set([...e.renderer._objects._renderObjects].map(ro => ro.object).filter(o => targets.has(o))).size;
  for (const m of ms) { m.removeFromParent(); m.geometry.dispose(); }
  e.gfx.renderOnce(); out.plainDrop = records(e) - base;
  const sweep = g => { g._records.sweepNow(); g._records.sweepNow(); };   // both, as a mesh must stay out across two
  sweep(e); out.released = records(e) - base;
  e.assets.shared.add(mat);   // what engine.remove skips: it may not dispose this material, and the records must go all the same
  ms = spawn(); e.remove(...ms); e.gfx.renderOnce(); sweep(e); out.engineRemove = records(e) - base;
  e.dispose();
  // streamed terrain: fly until far more chunks have come and gone than stay loaded
  const t = await gpuEngine();
  t.gfx.renderOnce(); const other = records(t);   // what the engine itself draws without terrain (sky, ...): not a chunk's record
  t.use(world(), terrain({ height: () => 0, viewDistance: 40 }));
  const cam = t.camera, seen = new Set(), dt = 1 / 60, say = console.warn, said = []; let x = 0, samples = 0;
  console.warn = (...a) => said.push(a.join(' '));
  cam.position.set(0, 40, 0); t.stream.addSource(cam, { detail: 'full' });
  for (let i = 0; i < 600 && seen.size < 100; i++) {
    x += 6; cam.position.set(x, 40, 0); cam.lookAt(x + 20, 0, 0);
    t.input.poll(dt); t._fixedStep(); t._frameHooks(dt); t._render(dt); t.input.endFrame(); t._runHooks('afterRender', dt);
    for (const k of t.terrain.chunks.keys()) seen.add(k);
    if (i % 2 === 0) { watchGeometries(t, 10); samples++; }   // streaming that disposes what it unloads: the geometry warning must stay silent
    await new Promise(r => setTimeout(r, 5));
  }
  console.warn = say; sweep(t);
  out.terrain = { seen: seen.size, loaded: t.terrain.chunks.size, records: records(t) - other, samples, geometryWarnings: said.filter(m => m.includes('[geometry-undisposed]')).length };
  t.dispose();
  return out;
};

// What the record sweep frees and what it must leave alone (render/recordSweep.js), and the dev geometry warning (core/inspect/geometryWatch.js). tests/specs/webgpu-release.mjs reads these.
// three's BundleGroup beside the engine (tests/specs/bundles.mjs). Everything is read off real pixels: a bundle's whole point is that it draws what was recorded, not what the scene says now.
// Top-down camera, sun from +x, so the box's shadow falls on the ground at x = -3 and, with the sun moved, at x = +3. Points sit on the middle row, so the read-back's row order does not matter.
window.bundleCases = async () => {
  const e = make({ renderer: new TG.WebGPURenderer({ canvas: canvas(), antialias: false, forceWebGL: true }) }); await e.start(); e.dev.halt();
  const r = e.renderer, out = { bundles: r.backend.beginBundle !== undefined }, cam = e.camera;
  r.shadowMap.enabled = true;
  cam.position.set(0, 30, 0.001); cam.lookAt(0, 0, 0); cam.updateMatrixWorld();
  const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(10, 20, 0); sun.castShadow = true; Object.assign(sun.shadow.camera, { left: -20, right: 20, top: 20, bottom: -20 }); e.scene.add(sun, new THREE.AmbientLight(0xffffff, 0.3));
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(40, 40).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1 })); ground.receiveShadow = true; e.scene.add(ground);
  let recorded = 0;
  if (out.bundles) { const begin = r.backend.beginBundle; r.backend.beginBundle = function (c) { recorded++; return begin.call(this, c); }; }
  const px = async () => {
    const b = await shot(e, cam);
    return x => { const v = new THREE.Vector3(x, 0, 0).project(cam), i = Math.round((v.x + 1) / 2 * (W - 1)), j = H >> 1, o = (j * W + i) * 4; return [b[o], b[o + 1], b[o + 2]]; };
  };
  const red = c => c[0] > c[1] * 2 + 20, sum = c => c[0] + c[1] + c[2];
  const state = async () => { await px(); const q = await px(); return { box: red(q(0)), left: sum(q(-3)), right: sum(q(3)) }; };
  const empty = await state();
  const shadowed = v => v < empty.right * 0.75;   // the unshadowed ground, with nothing standing on it
  const mat = new THREE.MeshStandardMaterial({ color: 0xff0000, roughness: 1 }), geo = new THREE.BoxGeometry(3, 6, 3).translate(0, 3, 0), box = new THREE.Mesh(geo, mat); box.castShadow = true;
  const bundle = new TG.BundleGroup(); bundle.name = 'town'; bundle.add(box); e.scene.add(bundle);
  const seen = async () => { const s = await state(); return { box: s.box, shadowLeft: shadowed(s.left), shadowRight: shadowed(s.right) }; };
  out.drawn = await seen();
  const rec = recorded; out.replay = await seen(); out.replayRecorded = recorded - rec;   // nothing changed: nothing is recorded again

  // the shadow pass replays too, and must follow the light, not the frame it was recorded in
  sun.position.set(-10, 20, 0); out.sunMoved = await seen();
  sun.position.set(10, 20, 0); await seen();

  // a child's visible: the bundle keeps replaying it until the game says so, and its shadow goes with it
  box.visible = false; out.childHiddenStale = await seen();
  bundle.needsUpdate = true; out.childHidden = await seen();
  box.visible = true; bundle.needsUpdate = true; out.childBack = await seen();
  // the group's own visible works at once, for the shadow as well, and costs no recording
  const before = recorded; bundle.visible = false; out.groupHidden = await seen();
  bundle.visible = true; out.groupBack = await seen(); out.groupRecorded = recorded - before;

  // read, not assumed: what a replayed bundle takes along without a recording
  box.position.x = 6; box.updateMatrixWorld(); out.moved = await seen();
  box.position.x = 0; box.updateMatrixWorld(); await seen();
  mat.color.set(0x0000ff); out.recolored = await seen();
  mat.color.set(0xff0000); await seen();

  // a light added after the recording
  const extra = new THREE.PointLight(0xffffff, 400); extra.position.set(0, 12, 0); e.scene.add(extra);
  const lit = await state(); out.lightAdded = { box: lit.box, ground: lit.right }; e.scene.remove(extra); extra.dispose(); await state();

  // removal from the group, then the group from the scene, through the engine: nothing stays drawn, nothing stays held
  bundle.remove(box); out.removedStale = await seen();
  bundle.needsUpdate = true; out.removed = await seen();
  bundle.add(box); bundle.needsUpdate = true; await seen();
  let freed = 0; geo.addEventListener('dispose', () => freed++);
  const records = () => r._objects._renderObjects.size, held = records();
  e.remove(bundle); out.gone = await seen(); e._records.sweepNow(); e._records.sweepNow(); await seen();
  out.goneFreed = freed; out.recordsDropped = held - records();

  // one owner: what is in a bundle is never batched, a plain group of the same is
  const warned = []; const say = console.warn; console.warn = (...a) => warned.push(a.join(' '));
  try {
    const kit = new THREE.BoxGeometry(), kitMat = new THREE.MeshStandardMaterial(), copies = (root, n = 12) => { for (let i = 0; i < n; i++) { const m = new THREE.Mesh(kit, kitMat); m.position.set(i * 2 - 12, 0.5, 8); root.add(m); } return root; };
    const asked = copies(new TG.BundleGroup()); asked.name = 'asked'; asked.userData.batch = true; e.scene.add(asked);
    const held2 = copies(new THREE.Group()), inner = copies(new TG.BundleGroup()); held2.add(inner); held2.userData.batch = true; e.scene.add(held2);
    e.dev.step(1 / 60); e.dev.step(1 / 60);
    out.batched = e.gfx.batching.stats.instances;   // the 12 plain copies alone
    out.bundledLayers = [...asked.children, ...inner.children].every(m => m.layers.mask === 1 && !m.userData.batched);
    out.batchWarned = warned.filter(w => w.includes('BundleGroup')).length;
    const d = e.describe?.().render ?? e.describe?.render; out.described = d?.bundles ?? null; out.describedText = /render bundles/.test(d?.text ?? '');
    const seenItem = e.dev.inspect.scene({ limit: 500 }).items.find(x => x.path.includes('asked'));
    out.inspected = seenItem?.reasons?.some(x => x.code === 'in-bundle') ?? false;
    // a stream build may return a bundle: it loads with its meshes untouched, and unloading takes it out of the scene
    let built = null;
    const entry = e.stream.add({ position: [0, 0, 0], radius: 10, build: () => (built = copies(new TG.BundleGroup())) });
    e.stream.addSource(cam, { detail: 'full', physics: false });
    // a material the renderer has not drawn compiles first and attaches a task later (render/prepare.js): let the compile settle between steps
    for (let i = 0; i < 60 && !built?.parent; i++) { e.dev.step(1 / 60); await new Promise(res => setTimeout(res, 10)); }
    e.dev.step(1 / 60);
    out.streamLoaded = !!built?.parent; out.streamBatched = e.gfx.batching.stats.instances;
    entry.remove?.(); for (let i = 0; i < 10 && built?.parent; i++) e.dev.step(1 / 60);
    out.streamUnloaded = !built?.parent;
    // hlod leaves a bundle alone and says so
    e.use(hlod()); warned.length = 0;
    const h = e.gfx.hlod.add(asked); for (let i = 0; i < 5; i++) e.dev.step(1 / 60);   // the page is paused, so whenReady would wait for jobs nobody runs
    out.hlodCells = h.cells.length; out.hlodWarned = warned.filter(w => w.includes('hlod')).length;
    out.hlodTouched = asked.children.some(m => m.userData.hlod);
    h.remove(); e.remove(asked); e.remove(held2);
  } finally { console.warn = say; }

  // a batch rests: its instances are static to three, and a write still reaches the screen (a move, a recolor, a copy leaving)
  e.scene.add(new THREE.AmbientLight(0xffffff, 1));
  const copyGeo = new THREE.BoxGeometry(2, 2, 2), copyMat = new THREE.MeshBasicMaterial({ color: 0xff0000 }), copies = [];
  for (let i = 0; i < 12; i++) { const m = new THREE.Mesh(copyGeo, copyMat); m.position.set(i === 0 ? 0 : 200 + i * 3, 1, 0); m.userData.batch = true; e.scene.add(m); copies.push(m); }
  const look = async () => { e.dev.step(1 / 60); e.dev.step(1 / 60); await px(); const p = await px(); return { at0: red(p(0)), at6: red(p(6)), dimmed6: p(6)[0] > 20 && p(6)[0] < 150 }; };
  out.batch = await look();
  const im = e.gfx.batching.of(copies[0])[0]?.mesh; out.batchUsage = im ? im.instanceMatrix.usage === THREE.DynamicDrawUsage : null;
  copies[0].position.x = 6; out.batchMoved = await look();
  // the first tint of a batch already drawn: the copy at 6 goes darker (red x grey) (spec in bundles.mjs)
  e.gfx.batching.tint(copies[0], 0x808080); out.batchTinted = await look();
  e.gfx.batching.tint(copies[0], null); e.remove(copies[0]); out.batchLeft = await look();
  e.dispose();
  return out;
};

window.sweepCases = async () => {
  const e = await gpuEngine(), r = e.renderer, s = e._records, out = {}, mat = new THREE.MeshLambertMaterial();
  const set = () => r._objects._renderObjects, box = new THREE.BoxGeometry();
  const spawn = (n, into = e.scene) => Array.from({ length: n }, () => { const m = new THREE.Mesh(new THREE.BoxGeometry(), mat); m.frustumCulled = false; into.add(m); return m; });
  const both = () => { s.sweepNow(); s.sweepNow(); };
  e.camera.position.set(0, 0, 8); e.camera.lookAt(0, 0, 0);
  spawn(1);   // a scene that stays in use: an emptied one reads like three's internal fallback Scene (drawnWithoutScene)
  e.gfx.renderOnce();
  // plain three.js: scene.remove, material still in use, no event
  // The fallback renderer can allocate an unrelated mesh on its second frame.
  // Track all records of the twelve test meshes, including any duplicates.
  const ms = spawn(12), targets = new Set(ms);
  const count = () => [...set()].filter(ro => targets.has(ro.object)).length;
  e.gfx.renderOnce(); out.drawn = count();
  out.drawnObjects = new Set([...set()].map(ro => ro.object).filter(o => targets.has(o))).size;
  ms.forEach(m => e.scene.remove(m));
  s.sweepNow(); out.afterOneSweep = count();
  s.sweepNow(); out.afterTwoSweeps = count();
  // the record is a cache
  const pool = ms[0]; e.scene.add(pool); e.gfx.renderOnce(); out.readded = count();
  // a pooled mesh in and out between sweeps keeps its record
  const rec = [...set()].find(o => o.object === pool);
  for (let i = 0; i < 4; i++) { e.scene.remove(pool); s.sweepNow(); e.scene.add(pool); e.gfx.renderOnce(); s.sweepNow(); }
  out.poolKept = set().has(rec);
  e.scene.remove(pool); both(); out.poolFreed = !set().has(rec);
  // a game's own second Scene and everything drawn with no Scene above it
  const second = new THREE.Scene(); spawn(3, second);
  // A scene may inherit its transform from an ordinary group, even while
  // rendered independently. Every mesh in it must keep its records.
  new THREE.Group().add(second);
  const tex = new THREE.DataTexture(new Uint8Array([40, 90, 200, 255]), 1, 1); tex.mapping = THREE.EquirectangularReflectionMapping; tex.needsUpdate = true;
  e.scene.background = tex;
  const quad = new TG.QuadMesh(new TG.MeshBasicNodeMaterial());
  const solo = new THREE.Mesh(box, mat), group = new THREE.Group(); group.add(new THREE.Mesh(box, mat));
  const pmrem = new TG.PMREMGenerator(r), env = pmrem.fromScene(second, 0, 0.1, 100, { size: 32 }), equi = pmrem.fromEquirectangular(tex);
  e.scene.environment = env.texture;
  e.gfx.post.add({ name: 'dim', slot: 'hdr', node: input => input.mul(0.9) });
  const draw = () => { e.gfx.renderOnce(); r.render(second, e.camera); quad.render(r); r.render(solo, e.camera); r.render(group, e.camera); };
  draw();
  const held = new Set(set());
  for (let i = 0; i < 3; i++) { s.sweepNow(); draw(); }
  out.rebuilt = [...held].filter(o => !set().has(o)).map(o => `${o.object.type}:${o.object.name}`);
  const top = o => { while (o.parent) o = o.parent; return o; };
  out.noScene = [...new Set([...set()].filter(o => !top(o.object).isScene).map(o => `${o.object.isQuadMesh ? 'QuadMesh' : o.object.type}:${o.object.name}`))];
  e.scene.background = null; e.scene.environment = null; equi.dispose();
  // a child taken out of a live render bundle is still replayed until the game sets needsUpdate; the WebGL2 backend has no bundles, there it is a plain group
  out.bundles = r.backend.beginBundle !== undefined;
  const bundle = new TG.BundleGroup(); spawn(2, bundle); e.scene.add(bundle); e.gfx.renderOnce();
  const child = bundle.children[0], kept = [...set()].filter(o => o.object === child); bundle.remove(child);
  both(); out.bundleKept = kept.length > 0 && kept.every(o => set().has(o));
  e.gfx.renderOnce();
  e.scene.remove(bundle); both(); out.bundleFreed = kept.every(o => !set().has(o));
  // three moved the private field: off, one coded warning, no throw
  const say = console.warn, said = []; console.warn = (...a) => said.push(a.join(' '));
  try {
    const Sweep = s.constructor, keep = r._objects._renderObjects, objects = r._objects;
    const guard = change => { const g = new Sweep(r); change(); try { g.sweepNow(); g.sweepNow(); return g.off; } catch { return 'threw'; } finally { r._objects = objects; objects._renderObjects = keep; } };
    out.guards = [guard(() => { delete objects._renderObjects; }), guard(() => { objects._renderObjects = new Set([{}]); }), guard(() => { r._objects = undefined; })];
    out.guardWarnings = said.splice(0).filter(m => m.includes('[webgpu-records-unread]')).length;
    out.sweeping = !s.off && s.sweeps > 0;
    // the geometry warning: silent on what is not a leak
    const round = (n, fn) => { e._geometryWatch = null; for (let i = 0; i < n; i++) { fn(); e.gfx.renderOnce(); watchGeometries(e, 10); } return said.splice(0).filter(x => x.includes('[geometry-undisposed]')).length; };
    let live = [];
    out.warnStreaming = round(30, () => { live.forEach(m => { e.scene.remove(m); m.geometry.dispose(); }); live = spawn(30); });
    live.forEach(m => { e.scene.remove(m); m.geometry.dispose(); }); live = [];
    const world = spawn(400); world.forEach(m => { m.visible = false; });
    e.gfx.renderOnce();
    let shown = 0;
    out.warnFirstDraws = round(20, () => { for (let i = 0; i < 20; i++) world[shown++].visible = true; });
    world.forEach(m => { e.scene.remove(m); m.geometry.dispose(); });
    out.warnGrowingWorld = round(20, () => { live.push(...spawn(20)); });
    live.forEach(m => { e.scene.remove(m); m.geometry.dispose(); }); live = [];
    out.warnOneBurst = round(20, () => { if (!live.length) { live = spawn(300); e.gfx.renderOnce(); live.forEach(m => e.scene.remove(m)); } });
    live.forEach(m => m.geometry.dispose());
    const leak = () => { const lost = spawn(20); e.gfx.renderOnce(); lost.forEach(m => e.scene.remove(m)); };
    out.warnLeak = round(20, leak);
    out.warnLeakAgain = round(20, leak);
  } finally { console.warn = say; }
  e.dispose();
  return out;
};

// engine.gfx.prepare and start() compiling for the post chain's scene pass (render/passCompile.js): the cases beyond the stream page. Each engine draws
// through the default chain (ao on); counts are programs built since a snapshot, so a pass releasing an old variant cannot hide a new one.
window.prepareFrameCases = async () => {
  const out = {}, dt = 1 / 60;
  const live = r => new Set([...r._pipelines.programs.vertex.values(), ...r._pipelines.programs.fragment.values()]);
  const built = (r, was) => [...live(r)].filter(p => !was.has(p)).length;
  // programs the scene pass draw of m (its own material, not an override pass) built: the ones a wrong compile state would change
  // null when that draw did not happen (no such record with a pipeline): a zero must come from a real draw
  const mainBuilt = (r, m, was) => {
    const ros = [...r._objects._renderObjects].filter(ro => ro.object === m && ro.material === m.material && ro.pipeline);
    return ros.length ? ros.flatMap(ro => [ro.pipeline.vertexProgram, ro.pipeline.fragmentProgram]).filter(p => !was.has(p)).length : null;
  };
  const box = (mat, x) => { const m = new THREE.Mesh(new THREE.BoxGeometry(), mat); m.position.set(x, 2, -6); return m; };
  const engineOf = async (pre = () => {}) => {
    const e = make({ renderer: new TG.WebGPURenderer({ canvas: canvas(), antialias: false, forceWebGL: true }), batching: false });
    e.camera.position.set(0, 2, 0); e.camera.lookAt(0, 2, -10); e.camera.updateMatrixWorld();
    // a mesh in view at start: the ao prepass program plain meshes share is built by start(), as in any game with something on screen
    e.scene.add(new THREE.AmbientLight(0xffffff, 1), box(new THREE.MeshLambertMaterial(), 3)); pre(e);
    await e.start(); e.dev.halt(); return e;
  };
  // the first draw of m in view: programs it built (prepared first or not)
  const firstDraw = async (e, m, prep, main = false) => {
    if (prep) await e.gfx.prepare(m);
    for (let i = 0; i < 5; i++) e.dev.step(dt);
    const was = live(e.renderer); e.scene.add(m); e.dev.step(dt); e.dev.step(dt);
    return main ? mainBuilt(e.renderer, m, was) : built(e.renderer, was);
  };
  // 0. start() compiles what is outside the view too: a mesh behind the camera at start draws its first frame, when the camera turns to it, building nothing
  {
    let behind;
    const e = await engineOf(g => { behind = box(new THREE.MeshPhongMaterial({ color: 0xaa5533, shininess: 40 }), 0); behind.position.set(0, 2, 6); g.scene.add(behind); });
    for (let i = 0; i < 5; i++) e.dev.step(dt);
    const was = live(e.renderer);
    e.camera.lookAt(0, 2, 10); e.camera.updateMatrixWorld(); e.dev.step(dt); e.dev.step(dt);
    out.behind = { built: built(e.renderer, was), drawn: [...e.renderer._objects._renderObjects].some(ro => ro.object === behind && ro.pipeline), known: e.gfx._prep.get(behind.material, 'plain') === true };
    e.dispose();
  }
  // 1. start(): content in the scene before start draws its first frame building nothing
  {
    const e = await engineOf(g => g.scene.add(box(new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 0.4 }), 0)));
    const was = live(e.renderer); e.dev.step(dt); out.start = { firstFrame: built(e.renderer, was), pass: !!e.gfx.post._pipe?.scenePass };
    e.dispose();
  }
  // 1b. an ldr effect on and off only rebuilds its own stage: the scene pass is the same object and what start() compiled for it still counts as compiled
  // (the chain's key once slid into a comment, so every sync rebuilt the scene pass and forgot every mark)
  {
    const m = new THREE.MeshStandardMaterial({ color: 0x808080, roughness: 0.4 });
    const e = await engineOf(g => g.scene.add(box(m, 0)));
    e.dev.step(dt);
    const pass = e.gfx.post._pipe?.scenePass, marked = e.gfx._prep.get(m, 'plain') === true;
    const fx = e.gfx.post.add(vignette()); e.dev.step(dt); e.dev.step(dt);
    const onSame = e.gfx.post._pipe?.scenePass === pass, onMarked = e.gfx._prep.get(m, 'plain') === true;
    fx.remove(); e.dev.step(dt); e.dev.step(dt);
    out.ldr = { marked, onSame, onMarked, offSame: e.gfx.post._pipe?.scenePass === pass, offMarked: e.gfx._prep.get(m, 'plain') === true };
    e.dispose();
  }
  // 1c. start() marks only what compileAsync collected: a subtree hidden at start was not compiled, so its material is unknown (not marked) until prepare compiles it when it is shown
  {
    const hiddenMat = new THREE.MeshPhongMaterial({ color: 0x3355aa, shininess: 20 }), group = new THREE.Group();
    const e = await engineOf(g => { group.add(box(hiddenMat, 2)); group.visible = false; g.scene.add(group); });
    const unmarked = e.gfx._prep.get(hiddenMat, 'plain') === undefined;
    group.visible = true;
    const wait = e.gfx.prepareStep(group);   // a Promise when something is compiled; null would mean "known, show it now"
    out.hiddenAtStart = { unmarked, compiles: wait !== null };
    await wait; out.hiddenAtStart.markedAfter = e.gfx._prep.get(hiddenMat, 'plain') === true;
    e.dispose();
  }
  // 2. temporalAA (a velocity target in the scene pass MRT): an InstancedMesh's vertex stage reads last frame's instance matrices only under that MRT,
  // so a prepare built under any other state would leave its first draw a program to build. The control, not prepared, must build some
  {
    const e = await engineOf();
    e.gfx.post.add(temporalAA()); e.dev.step(dt);
    const inst = (mat, x) => { const m = new THREE.InstancedMesh(new THREE.BoxGeometry(), mat, 4); for (let i = 0; i < 4; i++) m.setMatrixAt(i, new THREE.Matrix4().makeTranslation(x + i * 0.3, 2, -6)); m.frustumCulled = false; return m; };
    out.taa = { velocity: !!e.gfx.post._pipe?.scenePass?.getMRT()?.has('velocity'),
      prepared: await firstDraw(e, inst(new THREE.MeshPhongMaterial({ flatShading: true, color: 0x88aa66 }), 1), true, true),
      // A color change under ambient light can share the program. Force an unseen cutout variant.
      plain: await firstDraw(e, inst(new THREE.MeshToonMaterial({ color: 0x6688aa, alphaTest: 0.25 }), -2), false, true) };
    e.dispose();
  }
  // 3. a prepare of several unseen materials that yields between and inside items (three yields after 8 ms of work: the clock is pushed on here),
  // with frames drawn in those gaps. Every frame starts on the caller's target and context, and the group's first draw builds nothing
  {
    const e = await engineOf(), r = e.renderer, ctx0 = r.contextNode, passTarget = e.gfx.post._pipe?.scenePass?.renderTarget;
    const group = new THREE.Group();
    [new THREE.MeshPhongMaterial({ specular: 0x333333 }), new THREE.MeshLambertMaterial({ emissive: 0x220000 }), new THREE.MeshToonMaterial(), new THREE.MeshStandardMaterial({ metalness: 0.7 })]
      .forEach((m, i) => group.add(box(m, i - 1.5)));
    const now = performance.now, finish = r._finishPreCompile;
    let skew = 0, finishes = 0, frames = 0, wrong = 0, compiling = true;
    r._finishPreCompile = function () { finishes++; return finish.call(this); };
    performance.now = () => now.call(performance) + (skew += 10);
    const ready = e.gfx.prepare(group);
    const drawing = (async () => { while (compiling) { await new Promise(res => setTimeout(res, 0)); if (!compiling) break; if (r.getRenderTarget() === passTarget || r.contextNode !== ctx0) wrong++; e.dev.step(dt); frames++; } })();
    try { await ready; } finally { compiling = false; performance.now = now; r._finishPreCompile = finish; }
    await drawing;
    out.yields = { finishes, frames, wrong, stateBack: r.getRenderTarget() !== passTarget && r.contextNode === ctx0, firstDraw: null };
    e.scene.remove(group); out.yields.firstDraw = await firstDraw(e, group, false);   // already compiled: firstDraw without a second prepare
    e.dispose();
  }
  // 3b. draws the caller sets up in the same task right after a prepare (a game's onRender('before') into its own target after a streamed prepareStep in the
  // frame's jobs). r188 restores the first item's state before yielding. Verify an actual item ran and the caller owns both draws and its restore.
  {
    const e = await engineOf(), r = e.renderer, held = r.getRenderTarget(), rt = new THREE.RenderTarget(8, 8), seen = [];
    const group = new THREE.Group(); group.add(box(new THREE.MeshPhongMaterial({ specular: 0x446622, shininess: 12 }), 0));
    const own = new THREE.Scene(), probe = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial());
    probe.frustumCulled = false; probe.onBeforeRender = rr => seen.push(rr.getRenderTarget()); own.add(probe);
    const finish = r._finishPreCompile;
    let ready, builtItem = false;
    r._finishPreCompile = function () {
      if (this._precompilationState?.item?.object === group.children[0]) builtItem = true;
      return finish.call(this);
    };
    try { ready = e.gfx.prepare(group); } finally { r._finishPreCompile = finish; }
    const restored = !r._precompilationState && r.getRenderTarget() === held;
    const prev = r.getRenderTarget(); r.setRenderTarget(rt); r.render(own, e.camera); r.render(own, e.camera); const stays = r.getRenderTarget() === rt; r.setRenderTarget(prev);
    await ready;
    out.ownTarget = { builtItem, restored, drawn: seen.length, intoRt: seen.length > 0 && seen.every(t => t === rt), stays, back: r.getRenderTarget() === held };
    rt.dispose(); e.dispose();
  }
  // 4. draws in a prepare's gaps into another target of the pass target's kind (same textures, samples, depth, MRT, call depth): three shares one render
  // context between the two and each draw writes its own target's textures into it. Every item still builds its pipeline against the pass target's
  // depth texture, not the other's (a GI bake's target, freed by the time the item builds: "depthStencil format undefined" on WebGPU)
  {
    const e = await engineOf(), r = e.renderer, pass = e.gfx.post._pipe?.scenePass, other = pass.renderTarget.clone(), mrt = pass.getMRT();
    const group = new THREE.Group();
    [new THREE.MeshPhongMaterial({ specular: 0x224466 }), new THREE.MeshLambertMaterial({ emissive: 0x002200 }), new THREE.MeshStandardMaterial({ roughness: 0.2 })]
      .forEach((m, i) => group.add(box(m, i - 1)));
    const mats = new Set(group.children.map(m => m.material)), get = r._pipelines.getForRender, now = performance.now;
    let skew = 0, builds = 0, wrong = 0, draws = 0, compiling = true;
    r._pipelines.getForRender = function (ro, ...a) { if (mats.has(ro.material) && r._precompilationState?.item) { builds++; if (ro.context.depthTexture === other.depthTexture) wrong++; } return get.call(this, ro, ...a); };
    performance.now = () => now.call(performance) + (skew += 10);
    const ready = e.gfx.prepare(group);
    const drawing = (async () => { while (compiling) {
      await new Promise(res => setTimeout(res, 0)); if (!compiling) break;
      const t = r.getRenderTarget(), m = r.getMRT(); r.setRenderTarget(other); r.setMRT(mrt); r.render(e.scene, e.camera); r.setRenderTarget(t); r.setMRT(m); draws++;
    } })();
    try { await ready; } finally { compiling = false; performance.now = now; r._pipelines.getForRender = get; }
    await drawing;
    out.shared = { builds, wrong, draws, oneContext: r._renderContexts.get(other, mrt, 0, e.camera) === r._renderContexts.get(pass.renderTarget, mrt, 0, e.camera) };
    other.dispose(); e.dispose();
  }
  // 4. the change switched off (threePatches.off, page-wide: last here): prepare compiles for the canvas as before the change, settles, leaves the state
  // as it found it, and the first draw through the chain then builds its programs (what the change saves)
  {
    const e = await engineOf(), r = e.renderer, held = [r.getRenderTarget(), r.getMRT(), r.contextNode];
    threePatches.off('compile-item-state');
    const m = box(new THREE.MeshPhongMaterial({ color: 0xaa4444, flatShading: true, shininess: 80, alphaTest: 0.25 }), 0);
    await e.gfx.prepare(m);
    out.off = { on: threePatches.list().find(p => p.id === 'compile-item-state')?.on, stateBack: [r.getRenderTarget(), r.getMRT(), r.contextNode].every((v, i) => v === held[i]) };
    e.dev.step(dt); const was = live(r); e.scene.add(m); e.dev.step(dt); e.dev.step(dt); out.off.firstDraw = built(r, was);
    e.dispose();
  }
  return out;
};

// Streaming after start (render/prepare.js) on either renderer; tests/specs/stream-prepare.mjs reads these. An entry with an unseen material and texture must be
// uploaded and compiled before it is attached; one sharing a startup material attaches in the same step; walking away and back N times gives its memory back.
// Keep this scene's real loop running. A halted test would drain every batch immediately.
window.livePrepareCases = async () => {
  const e = make({ batching: false });
  await e.start();
  const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1);
  tex.needsUpdate = true;
  const material = new THREE.MeshBasicMaterial({ map: tex });
  const chunks = [1, 2, 3].map(w => new THREE.Mesh(new THREE.BoxGeometry(w, 1, 1), material));
  const frames = [];
  let frame = 0;
  const h = e.onFrame(() => frame++);
  // Record one submission per chunk independent of any texture initializations made by the renderer itself.
  const prep = e.gfx._prep, compile = prep._compile;
  prep._compile = function (root) {
    if (chunks.includes(root)) frames.push(frame);
    return compile.call(this, root);
  };
  try {
    await e.gfx.prepare(chunks, { perFrame: 1 });
    const seen = frames.splice(0);
    const pause = e.time.freeze('menu');
    try { await e.gfx.prepare(chunks); } finally { pause.remove(); }
    const frozen = frames.splice(0);
    const controller = new AbortController();
    const cancel = e.onFrame(() => { controller.abort(); cancel.remove(); });
    const error = await e.gfx.prepare(chunks, { signal: controller.signal }).then(() => '', err => err.name);
    return { seen, frozen, error, cancelled: frames.length, detached: chunks.every(o => !o.parent) };
  } finally {
    h.remove();
    prep._compile = compile;
    for (const o of chunks) o.geometry.dispose();
    material.dispose(); tex.dispose();
    e.dispose();
  }
};
window.streamCases = async (gpu) => {
  const e = gpu ? await gpuEngine({}) : make({ batching: false });
  if (!gpu) { await e.start(); e.dev.halt(); }
  const r = e.renderer, S = e.stream, dt = 1 / 60, out = {}, frame = () => e.dev.step(dt);
  const startMat = new THREE.MeshLambertMaterial(), shared = new THREE.DataTexture(new Uint8Array(16 * 16 * 4).fill(200), 16, 16);
  shared.needsUpdate = true;
  let sharedDisposed = 0; shared.addEventListener('dispose', () => sharedDisposed++);   // a game-owned texture: unloading must never dispose it
  // With ambient alone Three can share the Lambert and Phong program. Force a direct specular term.
  e.scene.add(new THREE.DirectionalLight(0xffffff, 1), new THREE.AmbientLight(0xffffff, 1), new THREE.Mesh(new THREE.BoxGeometry(), startMat));
  e.gfx.markCompiled(e.scene);   // what start() does after its compile; this engine started empty, so its scene is marked here
  frame();
  const until = async (ok, n = 300) => { for (let i = 0; i < n && !ok(); i++) { frame(); await new Promise(res => setTimeout(res, 5)); } return ok(); };
  S.radius = 40;
  // 1. unseen material + texture, behind the camera (WebGPU's compileAsync culls by the frustum): readied first, attached after, drawn later with no compile
  e.camera.position.set(0, 2, 0); e.camera.lookAt(0, 2, -10); e.camera.updateMatrixWorld();
  // programs built since a snapshot, not the net count: a post pass releasing an old variant of its own in the same frames (real WebGPU's GTAO) would hide a new one
  const live = () => new Set(gpu ? [...r._pipelines.programs.vertex.values(), ...r._pipelines.programs.fragment.values()] : r.info.programs);
  const built = was => [...live()].filter(p => !was.has(p)).length, stalls = e.dev.budget.cost.compiles.length;
  let mesh = null;
  const tex = new THREE.DataTexture(new Uint8Array(4 * 4 * 4).fill(90), 4, 4); tex.needsUpdate = true;
  const c0 = e.gfx._prep.compiles, t0 = r.info.memory.textures, p0 = r.info.programs?.length ?? null;
  const fresh = S.add({ position: [0, 0, 6], build: () => (mesh = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshStandardMaterial({ map: tex, roughness: 0.3 }))).translateZ(6).translateY(2) });
  e.dev.step(dt, { render: false });
  out.fresh = { compiled: e.gfx._prep.compiles - c0, uploadedBeforeDraw: r.info.memory.textures - t0, programsBeforeDraw: p0 == null ? null : r.info.programs.length - p0, attachedInStep: fresh.built };
  out.fresh.attached = await until(() => fresh.built);
  frame(); const before = live();
  e.camera.lookAt(0, 2, 10); e.camera.updateMatrixWorld(); frame(); frame();   // turn around: the first draw of it
  out.fresh.programsOnTurn = built(before);
  out.fresh.drawn = !gpu || [...r._objects._renderObjects].some(ro => ro.object === mesh);
  out.fresh.stallsAfterAttach = e.dev.budget.cost.compiles.length - stalls;   // WebGL: neither the compile's own frame nor the first draw counts as a stall
  // 2. a material start() compiled: shown in the same step, no compile
  const c1 = e.gfx._prep.compiles, kit = S.add({ position: [-2, 0, 0], build: () => new THREE.Mesh(new THREE.BoxGeometry(), startMat) });
  frame();
  out.kit = { attachedInStep: kit.built, compiled: e.gfx._prep.compiles - c1 };
  // 2b. the public one-step entry (engine.gfx.prepare): a game's own mesh, never seen by the renderer, is prepared and then scene.add-ed in view; its first draw makes no program.
  // The control (the same kind of mesh added with no prepare) must make some, or the zero above proves nothing
  e.camera.lookAt(0, 2, -10); e.camera.updateMatrixWorld();
  const own = (flat, x) => { const m = new THREE.Mesh(new THREE.BoxGeometry(), new THREE.MeshPhongMaterial({ flatShading: flat, color: 0x6688aa })); m.position.set(x, 2, -6); return m; };
  const drawn = async m => { frame(); const p0 = live(); e.scene.add(m); frame(); frame(); return built(p0); };
  const plain = own(false, -1), prepared = own(true, 1);
  out.entry = { plainPrograms: await drawn(plain) };
  const held = [r.getRenderTarget(), r.getMRT(), r.contextNode];
  // r188 builds items synchronously and restores state before each yield.
  // A draw queued by the first actual item must run before prepare resolves.
  // Drawn with the scissor test on: a layer, so the engine does not read it as the game taking the frame (render/ownFrame.js)
  const gapScene = new THREE.Scene(), gapSeen = [], gapMesh = new THREE.Mesh(new THREE.BoxGeometry(), startMat);
  gapMesh.position.set(0, 2, -5); gapScene.add(gapMesh);
  // inside a render three may draw into its own frame buffer target, so the check is that the draw is not into the scene pass target
  const passTarget = gpu ? e.gfx.post._pipe?.scenePass?.renderTarget : undefined;
  gapMesh.onBeforeRender = rr => gapSeen.push(!!passTarget && rr.getRenderTarget() !== passTarget && rr.getMRT() === held[1] && rr.contextNode === held[2]);
  let gaps = 0, leaked = false, completed = false;
  const begin = r._beginPreCompile;
  if (gpu) r._beginPreCompile = function (state) {
    const result = begin.call(this, state);
    if (state?.item && !gaps) {
      gaps++;
      queueMicrotask(() => {
        leaked = completed || !!r._precompilationState?.item;
        r.setScissorTest(true);
        try { r.render(gapScene, e.camera); } finally { r.setScissorTest(false); }
      });
    }
    return result;
  };
  try {
    const ready = e.gfx.prepare(prepared);
    out.entry.isPromise = typeof ready?.then === 'function';
    await ready;
    completed = true;
  } finally { if (gpu) r._beginPreCompile = begin; }
  out.entry.gapDraws = gpu ? { gaps, drawn: gapSeen.length, callerState: !leaked && gapSeen.every(Boolean) } : null;
  // compiling for the chain's scene pass sets its target, MRT and context only while three collects the work items: all back afterwards (render/passCompile.js)
  out.entry.stateBack = [r.getRenderTarget(), r.getMRT(), r.contextNode].every((v, i) => v === held[i]);
  out.entry.preparedPrograms = await drawn(prepared);
  out.entry.again = await e.gfx.prepare(prepared) === undefined;   // already known: resolves at once
  out.entry.badArg = await e.gfx.prepare({}).then(() => 'resolved', err => err instanceof TypeError ? 'TypeError' : 'other');
  // the default ao effect draws each mesh twice (the scene pass, and its normal prepass with an override material) and the prepare compile made records
  // of its own: every one of them goes with the mesh when it leaves the scene (render/recordSweep.js)
  const recs = m => [...r._objects._renderObjects].filter(ro => ro.object === m);
  if (gpu) out.entry.prepassShown = recs(prepared).filter(ro => ro.material !== prepared.material).length;
  plain.removeFromParent(); prepared.removeFromParent();
  if (gpu) { e._records.sweepNow(); e._records.sweepNow(); out.entry.sweptLeft = recs(prepared).length + recs(plain).length; }
  fresh.remove(); kit.remove();
  // 3. walk away and back: 24 entries 200 m out, each with its own geometry and material and the game's shared texture
  const reused = new THREE.MeshLambertMaterial({ color: 0xc08060 });   // one game material every build of an entry reuses: the unload disposes it
  S.add({ position: [210, 0, 12], build: () => new THREE.Mesh(new THREE.BoxGeometry(), reused) });
  for (let i = 0; i < 24; i++) S.add({ position: [200 + (i % 6) * 3, 0, Math.floor(i / 6) * 3], build: () => new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1, 2, 2, 2), new THREE.MeshLambertMaterial({ map: shared, color: 0x80a0c0 })) });
  const mem = () => { if (gpu) { e._records.sweepNow(); e._records.sweepNow(); } frame(); const m = r.info.memory; return { geometries: m.geometries, textures: m.textures, total: m.total ?? null, records: gpu ? records(e) : null }; };
  const trip = async () => {
    e.view.focus.set(205, 0, 4); const there = await until(() => S.stats.built === 25 && S.ready), knownThere = e.gfx._prep.get(reused, 'plain') === true;
    e.view.focus.set(0, 0, 0); const back = await until(() => S.stats.built === 0 && e.jobs.pending === 0);
    return there && back && knownThere && e.gfx._prep.get(reused, 'plain') === undefined;   // compiled each time it comes back, forgotten when disposed
  };
  // First use can warm deferred resources. Track that pass too, then require
  // six additional full trips with no further allocation or record growth.
  out.coldTrip = { ok: await trip(), ...mem() };
  out.trips = [];
  for (let i = 0; i < 6; i++) out.trips.push({ ok: await trip(), ...mem() });
  out.sharedDisposed = sharedDisposed;
  // 4. the GPU memory metric: in the budget only where three counts bytes, reported only against the game's own limit
  e.dev.budget.enable({ gpuMemoryMB: 0.001 });
  const v = e.dev.budget.values();
  out.metric = { value: v.gpuMemoryMB ?? null, notice: e.dev.budget.notice() ?? '', describe: e.describe().perf.gpuMemory, perfText: e.dev.inspect.perf().text.includes('GPU memory') };
  e.dev.budget.disable();
  e.dispose();
  return out;
};

// texture MB in inspect.perf / threedog perf (tests/specs/texture-memory.mjs): one 256x256 texture drawn must read above zero on both renderers.
// WebGPU: the texture sits only in a TSL node (no material slot), the case the material walk missed; the reading is three's info.memory.texturesSize.
// WebGL: three counts no bytes, so the estimate walks material slots and shadow maps
window.textureMemoryCase = async (gpu) => {
  const e = gpu ? await gpuEngine() : make({ batching: false });
  if (!gpu) { await e.start(); e.dev.halt(); }
  const tex = new THREE.DataTexture(new Uint8Array(256 * 256 * 4).fill(150), 256, 256); tex.needsUpdate = true;
  const mat = gpu ? Object.assign(new TG.MeshBasicNodeMaterial(), { colorNode: TG.TSL.texture(tex) }) : new THREE.MeshBasicMaterial({ map: tex });
  e.camera.position.set(0, 0, 3); e.camera.lookAt(0, 0, 0);
  e.dev.step(1 / 60);
  const before = e.dev.inspect.perf().textureMB;
  e.scene.add(new THREE.Mesh(new THREE.PlaneGeometry(), mat));
  e.dev.step(1 / 60); e.dev.step(1 / 60);
  const p = e.dev.inspect.perf(), out = { before, after: p.textureMB, line: p.text.split('\n')[0] };
  e.dispose();
  return out;
};

// createEngine({ alpha }): left out keeps three's defaults; false is opaque on WebGPU and WebGL2 (WebGPU: the context is configured 'opaque' from
// backend.parameters.alpha; WebGL2 canvases get a black backing); a renderer the game built refuses it
window.alphaCases = async () => {
  const gpu = opts => { const e = make(opts); const a = e.renderer.backend.parameters.alpha; e.dispose(); return a; };
  const gl2 = opts => withGpu(undefined, async () => {
    const e = make(opts); await e.start();
    const r = { backend: e.describe().renderer.backend, alpha: e.renderer.alpha, bg: e.renderer.domElement.style.backgroundColor }; e.dispose(); return r;
  });
  const mine = new TG.WebGPURenderer({ canvas: canvas(), forceWebGL: true }), own = await message((async () => make({ renderer: mine, alpha: false }))()); mine.dispose();
  return {
    gpu: { plain: gpu({}), off: gpu({ alpha: false }) },
    gl2: { plain: await gl2({}), off: await gl2({ alpha: false }) },
    own,
  };
};
