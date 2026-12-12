// Shot page for lit particles (recipes/25 "Lit particles"): a smoke column with `lit: true` over a ground plane, a wall whose shadow crosses half
// of it, under one of four lights picked by ?light=day|dusk|lamp|off. Judged by numbers and by an independent look, not taste:
//   node packages/tools/real-webgpu.mjs --urls=/tests/lit-dust/index.html?light=day,... --shots=out/dir   one picture per light
//   window.litMeasure(frames)   CPU ms of particles.update and GPU ms of the render per frame (three's trackTimestamp), for ?n=2000
// ?n= particle count (default 400), ?move=1 lets the smoke rise, ?shadow=0 keeps shadows off the smoke (the flicker check's reference). Seeded scatter: the same cloud every load.
import { createEngine, particles, THREE } from '../../index.js';

const q = new URLSearchParams(location.search), light = q.get('light') ?? 'lamp', n = +(q.get('n') ?? 400), move = q.get('move') === '1';
const engine = window.engine = createEngine({ canvas: document.getElementById('view'), lights: false, autoExposure: false, pixelRatio: 1,
  ui: { loading: false }, urlState: false, saveKey: 'threedog-lit-dust-test' });
engine.use(particles());
const S = engine.scene;
S.background = new THREE.Color({ day: 0x9ec5ea, dusk: 0x3a2c44, lamp: 0x000000, off: 0x000000 }[light]);

const ground = engine.add(new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshStandardMaterial({ color: 0x8a8478, roughness: 1 })));
ground.rotation.x = -Math.PI / 2; ground.receiveShadow = true;
// A tall wall whose vertical edge's shadow splits the column: the shadow boundary is a plane through that edge along the light, placed through the
// column's middle and far from the camera, so it shows as the soft edge it is through a volume, not as a line seen edge-on
const wall = engine.add(new THREE.Mesh(new THREE.BoxGeometry(0.3, 8, 1), new THREE.MeshStandardMaterial({ color: 0x6f6a62, roughness: 1 })));
wall.castShadow = wall.receiveShadow = true;

/** wall: [x, z from, z to] */
const sun = (color, intensity, pos, [x, z0, z1]) => {
  const s = engine.add(new THREE.DirectionalLight(color, intensity)); s.position.set(...pos); s.castShadow = true;
  Object.assign(s.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 0.5, far: 40 }); s.shadow.mapSize.set(2048, 2048);
  wall.scale.z = z1 - z0; wall.position.set(x, 4, (z0 + z1) / 2);
};
if (light === 'day') {
  sun(0xfff2e0, 3, [8, 10, 6], [2.2, -4, 2.2]);   // high, from the front right: the right front of the column is in the wall's shadow
  engine.add(new THREE.HemisphereLight(0xbcd4ff, 0x6b5a45, 1));
} else if (light === 'dusk') {
  sun(0xff8a4a, 2.2, [-12, 1.6, -4], [-3, -5, -0.99]);   // low and from behind-left: the camera sees the side away from the sun; the back half is shaded
  engine.add(new THREE.HemisphereLight(0x4a5a80, 0x201810, 0.35));
} else {
  wall.scale.z = 4; wall.position.set(-6, 4, -4);
  engine.add(new THREE.AmbientLight(0xffffff, light === 'off' ? 0.15 : 0.03));   // off: the baseline, smoke under a faint fill only
  const lamp = engine.add(new THREE.PointLight(0xffb070, 30, 0, 2)); lamp.position.set(0.9, 1.4, 0.8); lamp.visible = light === 'lamp';
}

const smoke = engine.gfx.particles.define('smoke', { max: n, lifetime: move ? [6, 9] : [1e5, 1e5], speed: move ? [0.1, 0.3] : 0, spread: 0.4, gravity: move ? 0.15 : 0,
  drag: move ? 0.3 : 0, area: [0.9, move ? 0.2 : 1.4, 0.9], size: move ? [0.8, 1.8] : 1.1, color: 0xb8b4ae, opacity: move ? [0.35, 0] : 0.3, lit: true });
await engine.start();
engine.camera.position.set(0, 2.2, 7); engine.camera.lookAt(0, 1.8, 0);

/** Run fn with Math.random seeded (mulberry32): the same scatter every load, so two builds draw the same cloud */
function seeded(seed, fn) {
  const r = Math.random; let a = seed >>> 0;
  Math.random = () => { a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296; };
  try { return fn(); } finally { Math.random = r; }
}
smoke.points.receiveShadow = q.get('shadow') !== '0';
if (move) engine.gfx.particles.attach('smoke', engine.add(new THREE.Object3D()), { rate: n / 7, offset: [0, 0.4, 0] });
else seeded(7, () => engine.gfx.particles.emit('smoke', [0, 1.8, 0], { count: n }));

/** Per frame over `frames`: CPU ms of the particle update, GPU ms of the scene render. The loop is halted so nothing else runs between */
window.litMeasure = async (frames = 120) => {
  engine.dev.halt();
  const r = engine.renderer, P = engine.gfx.particles, cpu = [], gpu = [];
  for (let i = 0; i < frames + 10; i++) {
    const t0 = performance.now(); P.update(1 / 60); const t1 = performance.now();
    r.render(S, engine.camera);
    const g = r.backend.trackTimestamp ? await r.resolveTimestampsAsync('render') : null;
    if (i >= 10) { cpu.push(t1 - t0); if (typeof g === 'number') gpu.push(g); }   // the first frames compile and upload
  }
  const med = a => a.length ? +[...a].sort((x, y) => x - y)[a.length >> 1].toFixed(3) : null;
  return { n: P.count(), cpuMs: med(cpu), gpuMs: med(gpu), backend: r.backend.isWebGPUBackend ? 'webgpu' : 'webgl2', size: [r.domElement.width, r.domElement.height] };
};

/**
 * Flicker: the rising smoke stepped `frames` times at 60 Hz into a target; per frame the share of pixels whose brightness jumps by more than
 * `jump` (0..255) from the last frame. Smooth drift moves a pixel a little each frame; a particle switching light or shadow at once makes jumps
 */
window.litFlicker = async (frames = 90, jump = 6) => {
  engine.dev.halt();
  const r = engine.renderer, W = 640, H = 360, rt = new THREE.RenderTarget(W, H), shares = [];
  for (let i = 0; i < 120; i++) engine.dev.step(1 / 60);   // the column fills first
  let last = null;
  for (let i = 0; i < frames; i++) {
    engine.dev.step(1 / 60);
    r.setRenderTarget(rt); r.render(S, engine.camera); r.setRenderTarget(null);
    const b = await r.readRenderTargetPixelsAsync(rt, 0, 0, W, H), y = new Float32Array(W * H);
    for (let k = 0; k < W * H; k++) y[k] = (b[k * 4] + b[k * 4 + 1] + b[k * 4 + 2]) / 3;
    if (last) { let n = 0; for (let k = 0; k < W * H; k++) if (Math.abs(y[k] - last[k]) > jump) n++; shares.push(n / (W * H)); }
    last = y;
  }
  rt.dispose();
  const mean = shares.reduce((a, b) => a + b, 0) / shares.length;
  return { meanJumpShare: +(100 * mean).toFixed(3), maxJumpShare: +(100 * Math.max(...shares)).toFixed(3) };
};
