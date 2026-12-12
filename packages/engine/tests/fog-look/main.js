// Fog volume page: the fog module (modules/fog, render/fx/froxel.tsl.js) on the backlit colonnade of docs/plans/done/2026-12-05-froxel-fog-design.md §9.1, and the checks
// of the volume against CPU numbers. Real WebGPU only (the volume needs it):
//   node packages/tools/real-webgpu.mjs --urls=/tests/fog-look/index.html?threedog-preset=high --shots=<dir> --eval=<file: window.fogLook() timing | window.fogProbe(gx, gy) | window.fogAccuracy() | window.fogTemporal()>
// Query: ?fog=0 no fog module; ?shadow=0 the fog ignores the sun's shadow maps (V = 1, the control picture of the shaft metrics); ?jitter=0 no z jitter;
//   ?csm=0 one shadow box round the colonnade instead of the cascades a game has (engine.gfx.shadows.add({ kind: 'cascades' }), the default);
//   ?vol=0 fog.enabled held off (the analytic fog); ?scene=backlit|side|accuracy|outdoor|lamps (?many=1: 16 lamps, 4 shadowed spots, for timing); ?view=beam|deep; ?az=&el= sun azimuth and elevation (degrees); ?exp= exposure;
//   ?density=&falloff=&end= the medium; ?cam=x_y_z&look=x_y_z&fov= another view; ?w=1920&h=1080 the canvas in pixels (timing); ?fps=60 frames held to that rate
// Shaft metrics (§9.2): shots of the same view with ?jitter=0, ?shadow=0&jitter=0, the default (jittered) and ?shadow=0 (jittered; the shaft direction is judged on this accumulated pair); the CPU reference of that view from
// window.fogReference() (eval output saved to a file); then node packages/engine/tests/fog-look/metrics.mjs <normal.png> <control.png> <jittered.png> [<jittered-control.png>] --ref=<file>
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { Fn, int, ivec2, ivec3, vec3, uniform, instanceIndex, instancedArray, texture3DLoad, textureLoad, positionWorld, cameraPosition, mix, smoothstep, dot } from 'three/tsl';
import { createEngine, fog } from '../../index.js';

const q = new URLSearchParams(location.search), FOG = q.get('fog') !== '0', num = (k, d) => Number(q.get(k) ?? d);
const SCENE = q.get('scene') ?? 'backlit', BACKLIT = SCENE === 'backlit', ACCURACY = SCENE === 'accuracy', OUTDOOR = SCENE === 'outdoor', LAMPS = SCENE === 'lamps', CSM = q.get('csm') !== '0';
// ?fps: requestAnimationFrame lets a frame through only once 1/fps has passed (the test Chrome runs unthrottled, 150+ fps), so the trail is measured at a game's
// frame rate: the history moves further per frame at fewer frames. Every callback of one let-through frame runs (the engine's loop and this page's waits alike)
if (q.get('fps')) {
  const rawRaf = window.requestAnimationFrame.bind(window), step = 1000 / num('fps', 60);
  let next = 0, open = -1;
  window.requestAnimationFrame = cb => rawRaf(function gate(t) {
    if (t !== open && t < next - 0.5) return rawRaf(gate);
    if (t !== open) { open = t; next = next + step < t ? t + step : next + step; }
    cb(t);
  });
}
const canvas = /** @type {HTMLCanvasElement} */ (document.getElementById('view'));
if (q.get('w')) Object.assign(canvas.style, { width: `${q.get('w')}px`, height: `${q.get('h')}px` });
const renderer = new TG.WebGPURenderer({ canvas, antialias: false, trackTimestamp: true });
renderer.shadowMap.enabled = true;   // a page's own renderer is configured by the page (the engine configures only the one it makes)
// a fixed exposure (autoExposure: false below): auto exposure drifts with the frame count and pictures stop being comparable. The accuracy scene reads linear values
renderer.toneMapping = ACCURACY ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
// ao: false: this page measures the fog; the default AO prepass would only double each software-rendered frame (the still-camera run passed 120 s)
const engine = window.engine = createEngine({ renderer, lights: false, ao: false, autoExposure: false, pixelRatio: 1, adaptiveResolution: false, ui: { loading: false }, urlState: false, saveKey: 'test-fog-look' });

// ---- The colonnade (§9.1): 8 columns (radius 0.4, 6 high, 2 apart) under a beam.
//   backlit (default): a roofed hall from the columns to a back wall 18 m away, side walls, the camera inside looking out toward the sun's azimuth, the sun low
//     behind the columns. Why: a column's shadow wedge is a vertical slab with normal up x toSun; a view ray close to the sun's azimuth lies nearly inside it and
//     stays in one bright or dark band instead of averaging a run of them, and cos(theta) near 1 puts HG(0.7)'s forward peak far above the sky light.
//   side: the earlier side-lit scene (sun 60 degrees off the view), kept to compare.
//   accuracy: a black card facing the camera at chosen distances, no shadows: its pixel is the fog's in-scatter alone, volume against closed form.
//   outdoor: a ridge 200 m off with the sun low behind it, its shadow over the whole valley floor up to the camera: the volume ends at 96 m inside the shadow,
//     where the analytic fog beyond is unshadowed (the seam the visibility fades out toward the volume's end).
//   lamps: night (no sun, a dim sky light), a point light and a shadow-casting spot light pointing down, with a board under half of the spot's cone: the
//     cone's lit half is a shaft, the half behind the board must stay dark. A wall closes the view (no sky).
const stone = new THREE.MeshStandardMaterial({ color: 0x9a9184, roughness: 0.9 });
// the CPU reference intersects rays with these exactly: unrotated boxes and upright cylinders (the meshes' own shapes, the cylinder's 32 facets aside)
const solids = [];
const add = (geo, x, y, z) => {
  const m = new THREE.Mesh(geo, stone); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true;
  engine.scene.add(m);
  const g = geo.parameters;
  if (geo.type === 'BoxGeometry') solids.push({ box: true, lo: [x - g.width / 2, y - g.height / 2, z - g.depth / 2], hi: [x + g.width / 2, y + g.height / 2, z + g.depth / 2] });
  else if (geo.type === 'CylinderGeometry') solids.push({ box: false, x, z, r: g.radiusTop, lo: [0, y - g.height / 2, 0], hi: [0, y + g.height / 2, 0] });
  return m;
};
let card = null;
if (ACCURACY) {
  card = new THREE.Mesh(new THREE.PlaneGeometry(400, 400), new THREE.MeshBasicMaterial({ color: 0x000000 }));
  engine.scene.add(card);
} else {
  const ground = add(new THREE.PlaneGeometry(4000, 4000).rotateX(-Math.PI / 2), 0, 0, 0); ground.castShadow = false;
}
if (OUTDOOR) add(new THREE.BoxGeometry(800, 60, 30), 0, 30, -200);
else if (LAMPS) {
  add(new THREE.BoxGeometry(60, 30, 0.5), 0, 15, -16);     // the wall behind
  add(new THREE.BoxGeometry(2, 0.2, 3), 4, 4.5, -7);      // the board under the spot: it covers the cone's +x half from x = 3
}
else if (!ACCURACY) {
  const column = new THREE.CylinderGeometry(0.4, 0.4, 6, 32);
  for (let i = 0; i < 8; i++) add(column, -7 + i * 2, 3, 0);
  add(new THREE.BoxGeometry(16.8, 0.7, 1.2), 0, 6.35, 0);
  if (BACKLIT) {
    add(new THREE.BoxGeometry(16.8, 0.3, 18.5), 0, 6.85, 8.75);   // roof from z -0.5 to 18, over the camera: the upper hall is in its shadow, the dark behind the shafts
    add(new THREE.BoxGeometry(16.8, 7, 0.3), 0, 3.5, 18.2);       // back wall
    for (const x of [-8.55, 8.55]) add(new THREE.BoxGeometry(0.3, 7, 17.6), x, 3.5, 9.4);   // side walls: light enters only between the columns
  } else add(new THREE.BoxGeometry(16.8, 0.3, 7), 0, 6.85, 3);
}

// ---- The sun behind the columns (-z), 20 degrees up; backlit: 20 degrees off the colonnade's normal toward +x, a few degrees from the view's azimuth.
// The accuracy scene's sun is dimmer so the far in-scatter stays below 1, where the 8-bit target would clip both pictures alike
const EL = THREE.MathUtils.degToRad(num('el', OUTDOOR ? 12 : 20)), AZ = THREE.MathUtils.degToRad(num('az', SCENE === 'side' ? 60 : OUTDOOR ? 25 : 20));
const toSun = new THREE.Vector3(Math.sin(AZ) * Math.cos(EL), Math.sin(EL), -Math.cos(AZ) * Math.cos(EL));
const SUN_COLOR = new THREE.Color(1.0, 0.82, 0.6), SUN_I = ACCURACY ? 1 : LAMPS ? 0 : 4, HEMI = LAMPS ? 0.05 : 1, SKY = new THREE.Color(0.55, 0.65, 0.85), GROUND = new THREE.Color(0.3, 0.27, 0.22);
const sun = new THREE.DirectionalLight(SUN_COLOR, SUN_I);
sun.name = 'sun';   // the fog module reads the light named 'sun'
sun.target.position.set(0, 0, 2); sun.position.copy(sun.target.position).addScaledVector(toSun, 60);
sun.castShadow = !ACCURACY && !LAMPS; sun.shadow.mapSize.setScalar(2048); sun.shadow.bias = -0.0005; sun.shadow.normalBias = 0.02;
Object.assign(sun.shadow.camera, { near: 1, far: 150 });
engine.scene.add(sun, sun.target, new THREE.HemisphereLight(SKY, GROUND, HEMI));
// the lamps scene's lights: what the fog reads of them is what the CPU reference below works with (falloff, cone, the spot's map)
const lamps = [];
if (LAMPS) {
  const point = new THREE.PointLight(0xffb070, 30, 0, 2); point.position.set(-4, 2.2, -6);
  const spot = new THREE.SpotLight(0xcfe0ff, 300, 0, 0.45, 0.25, 2); spot.position.set(3, 7, -7); spot.target.position.set(3, 0, -7);
  spot.castShadow = true; spot.shadow.mapSize.setScalar(1024); spot.shadow.bias = -0.0005; Object.assign(spot.shadow.camera, { near: 0.5, far: 20 });
  engine.scene.add(point, spot, spot.target); lamps.push(point, spot);
  if (q.get('many') === '1') {
    // to time the volume at its limits: 14 more lamps (16) of which 3 more shadowed spots (4 maps)
    for (let i = 0; i < 11; i++) { const l = new THREE.PointLight(0xffd0a0, 5, 0, 2); l.position.set(-10 + i * 2, 1.5, -3 - (i % 3) * 3); engine.scene.add(l); lamps.push(l); }
    for (let i = 0; i < 3; i++) {
      const l = new THREE.SpotLight(0xffffff, 100, 0, 0.4, 0.3, 2); l.position.set(-8 + i * 4, 6, -11); l.target.position.set(-8 + i * 4, 0, -11);
      l.castShadow = true; l.shadow.mapSize.setScalar(1024); Object.assign(l.shadow.camera, { near: 0.5, far: 20 }); engine.scene.add(l, l.target); lamps.push(l);
    }
  }
}
// shadows as a game has them: cascades along the view; ?csm=0 one map round the colonnade. The outdoor valley reaches 250 m, so they do too, and the ridge stands
// some 280 m up the sun's ray from the camera: lightMargin (how far behind each slice its light starts) must reach it or the near cascades miss its shadow
if (!ACCURACY && !LAMPS) {
  if (CSM) engine.gfx.shadows.add({ kind: 'cascades', light: sun, ...(OUTDOOR ? { count: 4, maxFar: 250, lightMargin: 400 } : {}) });
  else engine.gfx.shadows.add({ kind: 'box', light: sun, follow: false, extent: 20 });
}
renderer.toneMappingExposure = num('exp', BACKLIT ? 0.6 : 1);   // looking into the sun the forward-scattering fog is bright; at 1 the gaps sit on ACES's shoulder

const cam = engine.camera;
const v3 = (k, d) => new THREE.Vector3(...(q.get(k)?.split('_').map(Number) ?? d));
// backlit's two views, both toward the sun's azimuth. beam (default): 8.5 m from the columns, eye 1.7 m, inside the sunlit layer and in the shadow of the column
// at x = 1 (the sun hides behind it), looking up so the shafts stand against the beam, the roof's underside and the dark walls. deep: 15 m in, above the thin
// sunlit layer, looking down on the ground it lights (the earlier view, to compare)
const DEEP = q.get('view') === 'deep';
Object.assign(cam, { fov: num('fov', BACKLIT ? (DEEP ? 50 : 65) : 60), near: 0.1, far: 1000 }); cam.updateProjectionMatrix();
cam.position.copy(v3('cam', BACKLIT ? (DEEP ? [-4, 1.7, 15] : [-2.1, 1.7, 8.5]) : OUTDOOR ? [0, 3, 0] : LAMPS ? [0, 2, 6] : [0, 1.7, 7]));
cam.lookAt(v3('look', BACKLIT ? (DEEP ? [3, 2.6, -8] : [2.9, 4.5, -6]) : OUTDOOR ? [30, 0, -150] : LAMPS ? [1, 3, -7] : [0, 3, -10]));

// ---- The medium (§9.1: density 0.05 at the ground thinning at 0.15 per metre, anisotropy 0.7, the sky integrated to 400 m)
// outdoor: thinner air (a valley 200 m deep stays visible)
// lamps: an even fog and a milder phase, the spot's cone is seen from the side
const DENSITY = num('density', OUTDOOR ? 0.01 : 0.05), FALLOFF = num('falloff', ACCURACY || LAMPS ? 0 : OUTDOOR ? 0.03 : 0.15), FOG_END = num('end', 400), G = LAMPS ? 0.3 : 0.7, Z = 64, C = 4;
if (FOG) engine.use(fog({ density: DENSITY, height: 0, falloff: FALLOFF, anisotropy: G, end: FOG_END, distance: 96 }));
// ?vol=0 holds the volume off (the analytic fog)
if (FOG && q.get('vol') === '0') engine.mod('fog.enabled', { owner: 'test', set: false });

await engine.start();
await new Promise(r => { const h = engine.onFrame(() => { h.remove(); r(); }); });   // the shadow map exists after the first frame
await new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r)));
const size = renderer.getDrawingBufferSize(new THREE.Vector2());
const f = FOG ? engine.gfx.fog : null;
if (f && q.get('shadow') === '0') f._P.shadowed.value = 0;
if (f && q.get('jitter') === '0') f._P.jitter.value = 0;
// the volume's history still holds the frames drawn before these switches (0.9 a frame): let it forget them before anything is measured
if (f && (q.get('jitter') === '0' || q.get('shadow') === '0')) await new Promise(r => { let n = 90; const h = engine.onFrame(() => { if (--n <= 0) { h.remove(); r(); } }); });

// ---- The sky: a dome of its own (fog: false) that reads the fog the public way, toEnd(dir): the volume's last slice, then the closed form to the fog's end
const skyDir = positionWorld.sub(cameraPosition).normalize(), SUN_DIR = vec3(toSun.x, toSun.y, toSun.z);
const skyBase = mix(vec3(0.65, 0.7, 0.78), vec3(0.18, 0.32, 0.65), smoothstep(0, 0.5, skyDir.y.max(0)))
  .add(vec3(SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b).mul(SUN_I * 12).mul(smoothstep(0.9993, 0.9997, dot(skyDir, SUN_DIR))));
if (!ACCURACY) {
  const skyMat = new TG.MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  const air = f ? f.toEnd(skyDir) : null;
  skyMat.colorNode = air ? skyBase.mul(air.a).add(air.rgb) : skyBase;
  const sky = new THREE.Mesh(new THREE.SphereGeometry(900, 48, 24), skyMat);
  sky.renderOrder = -1; sky.frustumCulled = false; engine.scene.add(sky);
  engine.onBeforeDraw(() => sky.position.copy(cam.position));
}

const raf = () => new Promise(r => requestAnimationFrame(() => r()));
const frames = async n => { for (let i = 0; i < n; i++) await raf(); };
const median = a => { const s = [...a].sort((x, y) => x - y); return s.length ? +s[s.length >> 1].toFixed(3) : null; };
const info = () => ({ canvas: [size.x, size.y], adapter: renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2', fog: engine.describe().fog ?? null });

/** GPU ms per pass, medians: the compute passes from the engine's timer (describe().perf.compute), the scene pass from three's render pool, fog on and with no fogNode
 *  (the sampling in the materials has no pass of its own: its cost is the difference) */
async function measure(n) {
  const acc = {};
  for (let i = 0; i < n; i++) {
    await frames(4);
    for (const [k, v] of Object.entries(engine.describe().perf.compute ?? {})) (acc[k] ??= []).push(v);
    const pool = renderer.backend.timestampQueryPool?.render;
    pool?.timestamps.clear();   // three leaves the table as it was when a poll finds no new query
    await renderer.resolveTimestampsAsync('render');
    const per = {}; for (const [uid, ms] of pool?.timestamps ?? []) { const fr = uid.split(':').at(-1); per[fr] = (per[fr] ?? 0) + ms; }
    if (Object.keys(per).length) (acc.render ??= []).push(Object.values(per).reduce((a, b) => a + b, 0) / Object.keys(per).length);
  }
  return Object.fromEntries(Object.entries(acc).map(([k, v]) => [k, median(v)]));
}
window.fogLook = async () => {
  const out = info();
  if (!f) return out;
  out.fogOn = await measure(30);
  const node = engine.scene.fogNode;
  engine.scene.fogNode = null; await frames(20);   // materials recompile without the fog: let them settle
  out.fogOff = await measure(30);
  engine.scene.fogNode = node; await frames(20);
  out.samplingMs = +(out.fogOn.render - out.fogOff.render).toFixed(3);
  return out;
};

// ---- Probe: one column of the module's volume read back (inject and integrated values per slice) against the CPU on the same centre ray: ray casts for V,
// the same integral. Run with ?jitter=0 so the CPU knows where each cell samples.
const probeBuf = instancedArray(Z * 2 + 1, 'vec4'), probeCell = uniform(new THREE.Vector2());
const probe = f?._vol && Fn(() => {
  const i = int(instanceIndex), c = ivec3(int(probeCell.x), int(probeCell.y), i);
  probeBuf.element(i).assign(texture3DLoad(f._vol.injTex, c));
  probeBuf.element(i.add(Z)).assign(texture3DLoad(f._vol.intTex, c));
  // every thread writes the same texel: the tail visibility of the tail column next to the cell's centre (4 tail columns per cell edge, froxel.tsl.js SUB)
  probeBuf.element(int(Z * 2)).assign(textureLoad(f._vol.tailTex, ivec2(int(probeCell.x).mul(4).add(1), int(probeCell.y).mul(4).add(1))));
})().compute(Z);
const sunG = SUN_COLOR.g * SUN_I, ambG = (SKY.g + GROUND.g) * 0.5 / Math.PI, hgC = c => (1 - G * G) / (4 * Math.PI) / (1 + G * G - 2 * G * c) ** 1.5;
const density = y => DENSITY * Math.exp(-FALLOFF * Math.max(y, 0));
window.fogProbe = async (gx, gy) => {
  if (!probe) return { error: 'no volume', ...info() };
  probeCell.value.set(gx, gy); renderer.compute(probe);
  const b = new Float32Array(await renderer.getArrayBufferAsync(probeBuf.value));
  const grid = f._P.grid.value, DIST = f._P.distance.value, LOGD = Math.log2(1 + DIST / C), camPos = f._P.camPos.value;
  const dir = new THREE.Vector3((gx + 0.5) / grid.x * 2 - 1, (gy + 0.5) / grid.y * 2 - 1, 0.5).unproject(cam).sub(camPos).normalize();
  const ph = hgC(dir.dot(toSun)), dOf = t => C * (2 ** (t * LOGD) - 1), shadowed = f._P.shadowed.value === 1;
  const p = new THREE.Vector3();
  const V = at => (!shadowed || !sun.castShadow ? 1 : sunVisible(at));
  let S = 0, T = 1, d0 = 0, vMis = 0; const rows = [];
  for (let z = 0; z < Z; z++) {
    const d1 = dOf((z + 1) / Z), dm = dOf((z + 0.5) / Z); p.copy(camPos).addScaledVector(dir, dm);
    const st = density(p.y), v = V(p), tr = Math.exp(-st * (d1 - d0));
    S += T * (sunG * v * ph + ambG) * (1 - tr); T *= tr;
    const gi = b.subarray(z * 4, z * 4 + 4), go = b.subarray((Z + z) * 4, (Z + z) * 4 + 4), Vg = (gi[1] / gi[3] - ambG) / (sunG * ph);
    if (Math.abs(Vg - v) > 0.5) vMis++;
    rows.push([z, +dm.toFixed(2), +Vg.toFixed(2), v, +go[1].toFixed(4), +S.toFixed(4), +go[3].toFixed(3), +T.toFixed(3)]);
    d0 = d1;
  }
  // the fragment read (slice k - 1 plus the fill, no jitter) worked on the read-back column at a few depths, against a 0.01 m CPU step integral
  const at = i => [b[(Z + i) * 4 + 1], b[(Z + i) * 4 + 3]], depth = {};
  for (const dd of [0.3, 2, 5, 10, 30, 90]) {
    const m = Math.min(Math.floor(Math.log2(dd / C + 1) / LOGD * Z) - 1, Z - 1);
    const [S0, T0] = m < 0 ? [0, 1] : at(m), inj = b.subarray(Math.max(m, 0) * 4, Math.max(m, 0) * 4 + 4), tr = Math.exp(-inj[3] * (dd - (m < 0 ? 0 : dOf((m + 1) / Z))));
    const fill = S0 + T0 * inj[1] / inj[3] * (1 - tr);
    let ex = 0, tt = 1;
    for (let s = 0.005; s < dd; s += 0.01) { p.copy(camPos).addScaledVector(dir, s); const st = density(p.y); ex += tt * (sunG * V(p) * ph + ambG) * (1 - Math.exp(-st * 0.01)); tt *= Math.exp(-st * 0.01); }
    depth[dd] = { exact: +ex.toFixed(4), fillErrPct: +((fill / ex - 1) * 100).toFixed(2) };
  }
  // the tail's sun visibility past the volume: the GPU's TAIL samples of this column against ray casts at the same points (froxel.tsl.js, injectPass)
  const tailFar = f._P.tailFar.value, span = Math.max(tailFar - DIST, 0), tailAt = [0, 1, 2, 3].map(i => DIST + span * (i + 0.5) / 4);
  const tdir = new THREE.Vector3((gx * 4 + 1.5) / (grid.x * 4) * 2 - 1, (gy * 4 + 1.5) / (grid.y * 4) * 2 - 1, 0.5).unproject(cam).sub(camPos).normalize();
  const tail = { surface: +hit(camPos, tdir, true).t.toFixed(1), at: tailAt.map(t => +t.toFixed(1)), gpu: [...b.subarray(Z * 8, Z * 8 + 4)].map(v => +v.toFixed(2)), cpu: tailAt.map(t => V(p.copy(camPos).addScaledVector(tdir, t))) };
  return { cell: [gx, gy], cosToSun: +dir.dot(toSun).toFixed(3), vMismatch: vMis, depth, tail, cols: 'z d Vgpu Vcpu Sgpu Scpu Tgpu Tcpu', rows };
};

// ---- Accuracy (scene=accuracy): the black card at distance d on the centre ray; its pixel is the in-scatter S alone. Volume against the closed form (the same
// shader with fog.enabled off, itself checked against CPU numbers by tests/specs/fog.mjs), mean of the centre 9 x 9 pixels, linear light
const rt = new TG.RenderTarget(size.x, size.y);
const linear = v => { const c = v / 255; return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4; };
async function centre() {
  await frames(4); engine.gfx.renderOnce(rt);
  const W = 9, x0 = (size.x >> 1) - 4, y0 = (size.y >> 1) - 4, px = await renderer.readRenderTargetPixelsAsync(rt, x0, y0, W, W);
  let s = 0; for (let i = 0; i < W * W; i++) s += linear(px[i * 4]) + linear(px[i * 4 + 1]) + linear(px[i * 4 + 2]);
  return s / (W * W * 3);
}
window.fogAccuracy = async () => {
  if (!ACCURACY || !f) return { error: 'open with ?scene=accuracy', ...info() };
  if (!f._vol) return { info: info() };   // no volume (WebGL2, low tier): nothing to compare, and software rendering would take minutes
  const dirs = { level: new THREE.Vector3(0.2, 0, -1).normalize(), down: new THREE.Vector3(0.2, -0.12, -1).normalize() }, out = { info: info(), cases: {}, switches: 0 };
  await centre();   // the first pictures compile the card and the target: counted before, not as a switch
  const programs0 = engine.dev.inspect.perf().programs;
  for (const falloff of [0, 0.15]) {
    f.set({ falloff });
    for (const [name, dir] of Object.entries(dirs)) {
      const rows = [];
      for (const d of [0.15, 0.3, 0.45, 1, 2, 5, 10, 20, 40, 70, 94, 95.5, 96.5, 98, 120, 200]) {
        cam.position.set(0, falloff ? 6 : 1.7, 0); cam.lookAt(dir.clone().add(cam.position));
        card.position.copy(cam.position).addScaledVector(dir, d); card.lookAt(cam.position); card.updateMatrixWorld();
        engine.mod('fog.enabled', { owner: 'test', set: true }); const vol = await centre();
        engine.mod('fog.enabled', { owner: 'test', set: false }); const ana = await centre();
        out.switches += 2;
        rows.push({ d, vol: +vol.toFixed(5), ana: +ana.toFixed(5), errPct: +((vol / ana - 1) * 100).toFixed(2) });
      }
      engine.mod('fog.enabled', { owner: 'test', set: true });
      const mean = rs => +(rs.reduce((a, r) => a + Math.abs(r.errPct), 0) / rs.length).toFixed(2);
      const pick = d => rows.find(r => r.d === d).errPct;
      out.cases[`falloff ${falloff}, ${name}`] = {
        integrationPct: mean(rows.filter(r => r.d >= 1 && r.d <= 94)), nearPct: mean(rows.filter(r => r.d <= 0.45)),
        seamPct: +Math.abs(pick(96.5) - pick(95.5)).toFixed(2), farPct: mean(rows.filter(r => r.d > 96)), rows };
    }
  }
  out.compiled = engine.dev.inspect.perf().programs - programs0;   // fog.enabled is a uniform: no material may recompile
  await frames(12);   // the timer polls every 4 frames: let a poll see the passes running again (the last picture was the closed form's)
  out.compute = engine.describe().perf.compute ?? {};
  return out;
};

// ---- CPU reference of a whole view (§9.2 from S3 on): every pixel of the asked rows ray-marched on the CPU through the same medium, with the sun's visibility
// from exact ray casts, the surface's own lit colour from a fogless float render of the same frame, then the page's exposure, ACES and sRGB. Two pictures, the
// normal one and the control one (V = 1), as luminance 0-255 averaged over 16 x 8 pixel bins, the bins metrics.mjs makes of the GPU shots. Also the pixels whose ray
// lands on the roof's underside away from the beam and the walls: the one surface the shaft direction is measured on.
/** Distance along the ray (o, d) to the first solid, Infinity if none; with `ground`, the plane y = 0 counts (it receives, it casts nothing) */
function hit(o, d, ground) {
  let best = ground && d.y < 0 ? -o.y / d.y : Infinity, which = best < Infinity ? 'ground' : null;
  const O = [o.x, o.y, o.z], D = [d.x, d.y, d.z];
  for (const s of solids) {
    let t0 = 1e-4, t1 = best;
    if (s.box) {
      for (let a = 0; a < 3 && t0 <= t1; a++) {
        const inv = 1 / D[a]; let ta = (s.lo[a] - O[a]) * inv, tb = (s.hi[a] - O[a]) * inv;
        if (ta > tb) [ta, tb] = [tb, ta];
        t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
      }
    } else {
      // upright cylinder: the side within [lo.y, hi.y], or the caps
      const ox = O[0] - s.x, oz = O[2] - s.z, A = D[0] * D[0] + D[2] * D[2], B = ox * D[0] + oz * D[2], C = ox * ox + oz * oz - s.r * s.r;
      if (A > 1e-12) { const disc = B * B - A * C; if (disc < 0) continue; const q = Math.sqrt(disc); t0 = Math.max(t0, (-B - q) / A); t1 = Math.min(t1, (-B + q) / A); }
      else if (C > 0) continue;
      const inv = 1 / D[1]; let ta = (s.lo[1] - O[1]) * inv, tb = (s.hi[1] - O[1]) * inv;
      if (ta > tb) [ta, tb] = [tb, ta];
      t0 = Math.max(t0, ta); t1 = Math.min(t1, tb);
    }
    if (t0 <= t1 && t0 < best) { best = t0; which = s; }
  }
  return { t: best, which };
}
function sunVisible(at) { return hit(at, toSun, false).t === Infinity ? 1 : 0; }
const SUN_RGB = SUN_COLOR.clone().multiplyScalar(SUN_I), AMB_RGB = SKY.clone().add(GROUND).multiplyScalar(0.5 * HEMI / Math.PI);
/** The lamps' light scattered toward the camera at p (view direction d), as the fog's inject pass works it (froxel.tsl.js lampLight), with a spot's
 *  visibility from an exact ray cast toward it (shadowed: false, V = 1). Added into out (rgb) */
const _lp = new THREE.Vector3(), _ld = new THREE.Vector3(), _ax = new THREE.Vector3();
function lampsAt(p, d, shadowed, out) {
  for (const l of lamps) {
    l.getWorldPosition(_lp); _ld.subVectors(_lp, p); const dist = _ld.length(); _ld.divideScalar(Math.max(dist, 1e-4));
    let att = 1 / Math.max(dist ** l.decay, 0.01);
    if (l.distance > 0) att *= Math.min(1, Math.max(0, 1 - (dist / l.distance) ** 4)) ** 2;
    if (l.isSpotLight) {
      _ax.subVectors(l.target.getWorldPosition(_ax), _lp).normalize();
      att *= THREE.MathUtils.smoothstep(-_ld.dot(_ax), Math.cos(l.angle), Math.cos(l.angle * (1 - l.penumbra)));
      if (att > 0 && shadowed && l.castShadow && hit(p, _ld, false).t < dist) att = 0;
    }
    const k = att * l.intensity * hgC(d.dot(_ld));
    out[0] += k * l.color.r; out[1] += k * l.color.g; out[2] += k * l.color.b;
  }
}
const skyCPU = d => {
  const k = THREE.MathUtils.smoothstep(Math.max(d.y, 0), 0, 0.5), c = new THREE.Color(0.65, 0.7, 0.78).lerp(new THREE.Color(0.18, 0.32, 0.65), k);
  return c.add(SUN_COLOR.clone().multiplyScalar(SUN_I * 12 * THREE.MathUtils.smoothstep(d.dot(toSun), 0.9993, 0.9997)));
};
/** (scattered rgb, transmittance) along the ray to distance L, the sun's visibility cast at each step (shadowed: false gives the control picture's V = 1) */
function march(o, d, L, shadowed) {
  const ph = hgC(d.dot(toSun)), p = new THREE.Vector3(), S = [0, 0, 0];
  let T = 1, s = 0;
  while (s < L) {
    const ds = Math.min(0.03 + 0.01 * s, 2, L - s), m = s + ds / 2;
    p.copy(o).addScaledVector(d, m);
    const st = density(p.y), v = shadowed && sun.castShadow ? sunVisible(p) : 1, k = T * (1 - Math.exp(-st * ds)), lm = [0, 0, 0];
    if (lamps.length) lampsAt(p, d, shadowed, lm);
    S[0] += k * (SUN_RGB.r * v * ph + AMB_RGB.r + lm[0]); S[1] += k * (SUN_RGB.g * v * ph + AMB_RGB.g + lm[1]); S[2] += k * (SUN_RGB.b * v * ph + AMB_RGB.b + lm[2]);
    T *= Math.exp(-st * ds); s += ds;
  }
  return { S, T };
}
// three's ACESFilmicToneMapping (src/nodes/display/ToneMappingFunctions.js) and the sRGB transfer, on the CPU
const fit = v => (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.432951) + 0.238081);
const srgb = c => (c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055);
function display(r, g, b) {
  const e = renderer.toneMappingExposure / 0.6; r *= e; g *= e; b *= e;
  const a = fit(0.59719 * r + 0.35458 * g + 0.04823 * b), bb = fit(0.076 * r + 0.90834 * g + 0.01566 * b), c = fit(0.0284 * r + 0.13383 * g + 0.83777 * b);
  const o = [1.60475 * a - 0.53108 * bb - 0.07367 * c, -0.10208 * a + 1.10813 * bb - 0.00605 * c, -0.00327 * a - 0.07276 * bb + 1.07602 * c].map(x => srgb(Math.min(1, Math.max(0, x))) * 255);
  return 0.2126 * o[0] + 0.7152 * o[1] + 0.0722 * o[2];
}
/** The lit surfaces without fog, linear, top row first: the scene drawn once into a float target with no fogNode (every material recompiles once, then back) */
async function surfaces() {
  const W = size.x, H = size.y, target = new TG.RenderTarget(W, H, { type: THREE.HalfFloatType });
  const node = engine.scene.fogNode; engine.scene.fogNode = null;
  await frames(6);   // the shadow maps of this camera drawn and settled before the one fogless picture
  renderer.setRenderTarget(target); renderer.render(engine.scene, cam); renderer.setRenderTarget(null);
  const px = await renderer.readRenderTargetPixelsAsync(target, 0, 0, W, H);
  engine.scene.fogNode = node; target.dispose();
  const flip = !!window.__glRows || !renderer.backend.isWebGPUBackend;   // a GL-order read (bottom row first): real-webgpu.mjs flips WebGPU reads to it
  const out = new Float32Array(W * H * 3);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = ((flip ? H - 1 - y : y) * W + x) * 4, o = (y * W + x) * 3;
    for (let c = 0; c < 3; c++) out[o + c] = px.BYTES_PER_ELEMENT === 2 ? THREE.DataUtils.fromHalfFloat(px[i + c]) : px[i + c];
  }
  return out;
}
const rayOf = (x, y) => new THREE.Vector3((x + 0.5) / size.x * 2 - 1, 1 - (y + 0.5) / size.y * 2, 0.5).unproject(cam).sub(cam.position).normalize();
/**
 * @param {{ rows?: number[], column?: number, skyColumn?: number, roofImage?: boolean }} [o] rows: picture heights (0-1) of the 8-pixel bands to work out; column: a picture x
 *   (0-1) whose ground pixels are worked out one by one with their distance (the outdoor seam check); skyColumn: a picture x whose sky pixels are worked out one
 *   by one, every row (the sky above the outdoor ridge, where the tail's visibility must not step from row to row)
 */
window.fogReference = async (o = {}) => {
  if (!f) return { error: 'no fog', ...info() };
  cam.updateMatrixWorld();
  const W = size.x, H = size.y, BIN = 16, surf = await surfaces(), shadowed = true;   // march() casts toward the sun only when it casts shadows, toward a spot only when it does
  const pixel = (x, y) => {
    const d = rayOf(x, y), h = hit(cam.position, d, true), i = (y * W + x) * 3;
    const L = h.which ? h.t : FOG_END, base = h.which ? [surf[i], surf[i + 1], surf[i + 2]] : skyCPU(d).toArray();
    const n = march(cam.position, d, L, shadowed), c = march(cam.position, d, L, false);
    return { d: h.t, norm: display(...base.map((b, k) => b * n.T + n.S[k])), ctrl: display(...base.map((b, k) => b * c.T + c.S[k])) };
  };
  const rows = (o.rows ?? []).map(r => {
    const y0 = Math.round(r * H), bins = [];
    for (let x = 0; x + BIN <= W; x += BIN) {
      let n = 0, c = 0;
      for (let y = y0 - 4; y < y0 + 4; y++) for (let xx = x; xx < x + BIN; xx++) { const v = pixel(xx, y); n += v.norm; c += v.ctrl; }
      bins.push([+(n / (8 * BIN)).toFixed(2), +(c / (8 * BIN)).toFixed(2)]);
    }
    return { row: r, bins };
  });
  // the roof's underside, 2 m clear of the beam and the side walls and short of the back wall: one flat surface, so every strong edge on it is a shaft's edge
  const roof = [];
  if (BACKLIT) for (let y = 0; y < H; y++) {
    let run = null;
    for (let x = 0; x <= W; x++) {
      let ok = false;
      if (x < W) { const d = rayOf(x, y), h = hit(cam.position, d, true); if (h.which?.box && h.which.lo[1] > 6.6 && h.which.lo[1] < 6.8) { const p = cam.position.clone().addScaledVector(d, h.t); ok = p.z > 2 && p.z < 17 && Math.abs(p.x) < 7.5 && Math.abs(p.y - 6.7) < 1e-3; } }
      if (ok && !run) run = [x, x]; else if (ok) run[1] = x; else if (run) { roof.push([y, run[0], run[1]]); run = null; }
    }
  }
  // with roofImage the reference's own difference (control - normal) on every masked pixel, row by row: the direction metric run on it says what the
  // geometry gives, the bar the GPU is held to
  const roofImage = o.roofImage ? roof.map(([y, a, b]) => { const r = []; for (let x = a; x <= b; x++) { const v = pixel(x, y); r.push(+(v.ctrl - v.norm).toFixed(1)); } return r; }) : null;
  let column = null;
  if (o.column != null) {
    const x = Math.round(o.column * W); column = [];
    for (let y = H - 1; y >= 0; y -= 2) { const v = pixel(x, y); if (!Number.isFinite(v.d)) break; column.push([y, +v.d.toFixed(1), +v.norm.toFixed(2)]); }
  }
  let skyColumn = null;
  if (o.skyColumn != null) {
    const x = Math.round(o.skyColumn * W); skyColumn = [];
    for (let y = 0; y < H; y++) { const v = pixel(x, y); if (Number.isFinite(v.d)) break; skyColumn.push([y, +v.norm.toFixed(2)]); }
  }
  return { size: [W, H], view: DEEP ? 'deep' : 'beam', exposure: renderer.toneMappingExposure, rows, roof, roofImage, column, skyColumn, sunPx: window.fogInfo().sunPx, info: info() };
};

// ---- Temporal (§9.2): a still camera's consecutive frames once the history has settled, and the trail the history leaves behind a moving camera. Each picture
// is the frame the loop just advanced the volume for, drawn again into a target (renderOnce runs no inject: the volume stays that frame's)
const lumAt = (px, i) => 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
const grab = window.fogGrab = async () => { engine.gfx.renderOnce(rt); return await renderer.readRenderTargetPixelsAsync(rt, 0, 0, size.x, size.y); };
/** @param {{ settle?: number, n?: number, speed?: number, seconds?: number }} [o] settle: frames before measuring; n: frame pairs; speed (m/s) and seconds of the move (0: no move) */
window.fogTemporal = async ({ settle = 150, n = 10, speed = 1, seconds = 1.5 } = {}) => {
  const W = size.x, H = size.y, N = W * H;
  // no volume (WebGL2, WARP): nothing temporal to settle, and these frames are the slow ones (the analytic fog samples the sun's shadow maps per pixel)
  if (!engine.describe().fog?.volume) return { size: [W, H], still: [], volume: null };
  await frames(settle);
  const still = []; let prev = await grab();
  for (let k = 0; k < n; k++) {
    await raf(); const cur = await grab();
    let s = 0, over = 0; for (let i = 0; i < cur.length; i += 4) { const d = Math.abs(lumAt(cur, i) - lumAt(prev, i)); s += d; if (d > 2) over++; }
    still.push({ meanPct: +(s / N / 255 * 100).toFixed(3), over2Pct: +(over / N * 100).toFixed(2) });
    prev = cur;
  }
  if (!seconds) return { size: [W, H], still, volume: engine.describe().fog?.volume };
  // the move: sideways (the camera's right) at `speed`, real frame time, then the picture against the same view held still until the history settles. The
  // trail: per row, the widest run of pixels more than 4/255 apart and the largest difference inside such a run
  const from = cam.position.clone(), right = new THREE.Vector3().setFromMatrixColumn(cam.matrixWorld, 0);
  let t0 = performance.now(), went = 0, nF = 0;
  while (went < seconds) { await raf(); const t = performance.now(); went += Math.min((t - t0) / 1000, 0.05); t0 = t; cam.position.copy(from).addScaledVector(right, went * speed); nF++; }
  const moving = await grab();
  await frames(settle);
  const settled = await grab();
  const flip = !!window.__glRows || !renderer.backend.isWebGPUBackend, rows = {};
  for (const fr of [0.22, 0.5, 0.84]) {
    const y = Math.round(fr * H), yy = flip ? H - 1 - y : y, d = new Float32Array(W); let run = 0, widest = 0, count = 0, most = 0;
    for (let x = 0; x < W; x++) { const i = (yy * W + x) * 4; d[x] = Math.abs(lumAt(moving, i) - lumAt(settled, i)); if (d[x] > 4) { count++; widest = Math.max(widest, ++run); } else run = 0; }
    // the largest difference that is the middle of 3 over 4/255 in a row: a lone pixel on a geometry edge differs by 20-30 with no history at all (an isotropic medium)
    for (let x = 1; x < W - 1; x++) if (d[x - 1] > 4 && d[x + 1] > 4) most = Math.max(most, Math.min(d[x - 1], d[x], d[x + 1]));
    const bins = []; for (let x = 0; x + 16 <= W; x += 16) { let d = 0; for (let k = x; k < x + 16; k++) { const i = (yy * W + k) * 4; d += lumAt(moving, i) - lumAt(settled, i); } bins.push(Math.round(d / 16)); }
    rows[fr] = { widestPx: widest, overPx: count, maxDiff: +most.toFixed(1), bins };
  }
  let s = 0; for (let i = 0; i < moving.length; i += 4) s += Math.abs(lumAt(moving, i) - lumAt(settled, i));
  cam.position.copy(from);
  return { size: [W, H], fps: Math.round(nF / seconds), still, trail: { meanPct: +(s / N / 255 * 100).toFixed(3), rows }, volume: engine.describe().fog?.volume };
};

/** The lamps scene's guard numbers: mean luminance of a box in the spot's lit half and one behind the board (row 0.5 of the 1280 x 720 view), with the
 *  spots' maps read and with V = 1 (?shadow=0's switch, flipped here and back), each after the history settled; and what describe says of the lamps */
window.fogLamps = async () => {
  if (!LAMPS || !f?._vol) return { error: 'open with ?scene=lamps on WebGPU', ...info() };
  const W = size.x, H = size.y, flip = !!window.__glRows || !renderer.backend.isWebGPUBackend;
  const box = (px, x0, x1) => { let s = 0, n = 0; for (let y = Math.round(0.49 * H); y < Math.round(0.51 * H); y++) for (let x = Math.round(x0 * W); x < Math.round(x1 * W); x++) { s += lumAt(px, ((flip ? H - 1 - y : y) * W + x) * 4); n++; } return +(s / n).toFixed(1); };
  const pair = async () => { await frames(90); const px = await grab(); return { lit: box(px, 0.516, 0.559), behind: box(px, 0.578, 0.609) }; };
  const shadowed = await pair();
  f._P.shadowed.value = 0; const open = await pair(); f._P.shadowed.value = 1;
  return { shadowed, open, lamps: engine.describe().fog.volume.lamps };
};

/** What the metrics script needs: the sun's pixel (shaft edges drawn along toSun all point at it) */
window.fogInfo = () => {
  cam.updateMatrixWorld(); const sp = cam.position.clone().addScaledVector(toSun, 100).project(cam);
  return { sunPx: [+((sp.x + 1) / 2 * size.x).toFixed(1), +((1 - sp.y) / 2 * size.y).toFixed(1)], sunInFront: sp.z < 1, ...info() };
};
window.ready = true;
