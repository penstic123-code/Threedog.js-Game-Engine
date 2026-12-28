#!/usr/bin/env node
import { raySkipReason } from './ray-path.mjs';
// Queue Item 9 (Froxel Fog S6 — Native Integration) check:
//   - Tier mapping: WARP -> analytic, native rt:false -> volumetric over the level's sun cascades, native RT -> volumetric rayVisibility (160 m default)
//   - Ladder drop high -> low -> high & fog.enabled toggle: 0 shader compiles, uniform fallback to singleMapVisibility
//   - Colonnade backlit shafts: reversePixels ~ 0 (<= 200 with per-pixel GI), shadowed air darker than open control, out/fog-s6-colonnade-rt.png & csm.png
//   - Lamps & ultra local-light ray shadows: point+spot ray shadows in the fog, out/fog-s6-lamps.png
//   - Optional --compare-3x (Chrome real WebGPU colonnade shot -> out/fog-s6-colonnade-3x.png, <3% mean lum diff)
//   - Optional --bench (1080p & 1440p GPU ms breakdown, 1080p total <= 1.0 ms)
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readFileSync } from 'node:fs';
const TSL = await import('three/tsl');
const THREE = await import('three');
// dynamic, after register.js: a static import of quality.js is linked before register() runs, so it would load the bundled three/tsl (a second TSL instance whose stack the node builder never sets)
const { presetSettings } = await import('../src/quality.js');
const { createEngine } = await import('../src/engine.js');
const { runFrames } = await import('../src/scripted.js');
const { writePng, pictureStats } = await import('../src/png.js');
const { decodeImage } = await import('../../tools/lib/image.mjs');
const { registerGiPass, unregisterGiPass } = await import('../src/gi/registry.js');
const { fog } = await import('@threedog/kits/open-world');
const { drawOnly } = await import('../../engine/core/scene/drawOnly.js');

const here = dirname(fileURLToPath(import.meta.url));
const nativeRoot = resolve(here, '..');
const outDir = join(nativeRoot, 'out');
const argv = process.argv.slice(2);
const COMPARE_3X = argv.includes('--compare-3x');
const BENCH = argv.includes('--bench');

let failed = 0, passed = 0;
function verify(ok, msg) {
  if (ok) { passed++; console.log(`ok   ${msg}`); }
  else { failed++; console.log(`FAIL ${msg}`); }
}

const lumAt = (px, i) => 0.2126 * px[i] + 0.7152 * px[i + 1] + 0.0722 * px[i + 2];
function boxLum(px, w, h, x0, x1, y0, y1) {
  let s = 0, n = 0;
  for (let y = Math.round(y0 * h); y < Math.round(y1 * h); y++) {
    for (let x = Math.round(x0 * w); x < Math.round(x1 * w); x++) {
      s += lumAt(px, (y * w + x) * 4);
      n++;
    }
  }
  return n ? s / n : 0;
}
function diffReport(openPx, shutPx, w, h) {
  let rev = 0;
  for (let i = 0; i < openPx.length; i += 4) {
    if (lumAt(openPx, i) - lumAt(shutPx, i) < -3) rev++;
  }
  return {
    reversePixels: rev,
    beamOpen: +boxLum(openPx, w, h, 0.25, 0.8, 0.18, 0.26).toFixed(2),
    beamShut: +boxLum(shutPx, w, h, 0.25, 0.8, 0.18, 0.26).toFixed(2),
    groundOpen: +boxLum(openPx, w, h, 0.15, 0.85, 0.8, 0.88).toFixed(2),
    groundShut: +boxLum(shutPx, w, h, 0.15, 0.85, 0.8, 0.88).toFixed(2),
  };
}

/** Build the exact backlit colonnade (or lamps / wide) scene from tests/fog-look/main.js. */
const hemisphere = intensity => new THREE.HemisphereLight(new THREE.Color(0.55, 0.65, 0.85), new THREE.Color(0.3, 0.27, 0.22), intensity);
function buildLookScene(engine, mode = 'backlit', { compare = false, many = false, extraPointBoard = false, cascades = false } = {}) {
  const scene = engine.scene, cam = engine.camera;
  const stone = new THREE.MeshStandardMaterial({ color: 0x9a9184, roughness: 0.9 });
  const add = (geo, x, y, z, cast = true) => {
    const m = new THREE.Mesh(geo, stone);
    m.position.set(x, y, z); m.castShadow = cast; m.receiveShadow = true;
    scene.add(m);
    return m;
  };
  add(new THREE.PlaneGeometry(4000, 4000).rotateX(-Math.PI / 2), 0, 0, 0, false);
  const EL = THREE.MathUtils.degToRad(20), AZ = THREE.MathUtils.degToRad(20);
  const toSun = new THREE.Vector3(Math.sin(AZ) * Math.cos(EL), Math.sin(EL), -Math.cos(AZ) * Math.cos(EL));
  const SUN_COLOR = new THREE.Color(1.0, 0.82, 0.6);
  const isLamps = mode === 'lamps';
  const SUN_I = isLamps ? 0 : 4, HEMI = isLamps ? 0.05 : 1;

  if (isLamps) {
    add(new THREE.BoxGeometry(60, 30, 0.5), 0, 15, -16);
    add(new THREE.BoxGeometry(2, 0.2, 3), 4, 4.5, -7);
    if (extraPointBoard) add(new THREE.BoxGeometry(0.2, 3.6, 4), -5.2, 2.2, -6);
    const point = new THREE.PointLight(0xffb070, 30, 0, 2); point.position.set(-4, 2.2, -6);
    const spot = new THREE.SpotLight(0xcfe0ff, 300, 0, 0.45, 0.25, 2); spot.position.set(3, 7, -7); spot.target.position.set(3, 0, -7);
    spot.castShadow = true; spot.shadow.mapSize.setScalar(1024); spot.shadow.bias = -0.0005; Object.assign(spot.shadow.camera, { near: 0.5, far: 20 });
    scene.add(point, spot, spot.target);
    if (many) {
      for (let i = 0; i < 11; i++) { const l = new THREE.PointLight(0xffd0a0, 5, 0, 2); l.position.set(-10 + i * 2, 1.5, -3 - (i % 3) * 3); scene.add(l); }
      for (let i = 0; i < 3; i++) {
        const l = new THREE.SpotLight(0xffffff, 100, 0, 0.4, 0.3, 2); l.position.set(-8 + i * 4, 6, -11); l.target.position.set(-8 + i * 4, 0, -11);
        l.castShadow = true; l.shadow.mapSize.setScalar(1024); Object.assign(l.shadow.camera, { near: 0.5, far: 20 }); scene.add(l, l.target);
      }
    }
  } else {
    const column = new THREE.CylinderGeometry(0.4, 0.4, 6, 32);
    for (let i = 0; i < 8; i++) add(column, -7 + i * 2, 3, 0);
    add(new THREE.BoxGeometry(16.8, 0.7, 1.2), 0, 6.35, 0);
    add(new THREE.BoxGeometry(16.8, 0.3, 18.5), 0, 6.85, 8.75);
    add(new THREE.BoxGeometry(16.8, 7, 0.3), 0, 3.5, 18.2);
    for (const x of [-8.55, 8.55]) add(new THREE.BoxGeometry(0.3, 7, 17.6), x, 3.5, 9.4);
    if (mode === 'wide') {
      add(new THREE.BoxGeometry(2, 2, 2), -45, 1, 0);
      add(new THREE.BoxGeometry(2, 2, 2), 45, 1, 0);
    }
  }

  const sun = new THREE.DirectionalLight(SUN_COLOR, SUN_I);
  sun.name = 'sun';
  sun.target.position.set(0, 0, 2); sun.position.copy(sun.target.position).addScaledVector(toSun, 60);
  sun.castShadow = !isLamps; sun.shadow.mapSize.setScalar(2048); sun.shadow.bias = -0.0005; sun.shadow.normalBias = 0.02;
  // With an explicit cascade request the authored box is intentional. Leave the automatic policy its default camera.
  if (cascades) {
    Object.assign(sun.shadow.camera, { left: -22, right: 22, top: 22, bottom: -22, near: 1, far: 150 });
    sun.shadow.camera.updateProjectionMatrix();
  }
  scene.add(sun, sun.target);
  if (!compare) scene.add(hemisphere(HEMI));

  engine.renderer.toneMapping = THREE.ACESFilmicToneMapping;
  engine.renderer.toneMappingExposure = isLamps ? 1 : 0.6;
  Object.assign(cam, { fov: isLamps ? 60 : 65, near: 0.1, far: 1000 }); cam.updateProjectionMatrix();
  if (isLamps) { cam.position.set(0, 2, 6); cam.lookAt(1, 3, -7); }
  else { cam.position.set(-2.1, 1.7, 8.5); cam.lookAt(2.9, 4.5, -6); }
  cam.updateMatrixWorld();

  // Sky dome via fog.toEnd (added in install/init after fog is installed)
  return { toSun, SUN_COLOR, SUN_I, isLamps, sun };
}

function attachSky(engine, { toSun, SUN_COLOR, SUN_I }) {
  const { positionWorld, cameraPosition, vec3, mix, smoothstep, dot } = engine.tsl;
  const f = engine.gfx.fog;
  const skyDir = positionWorld.sub(cameraPosition).normalize(), SUN_DIR = vec3(toSun.x, toSun.y, toSun.z);
  const skyBase = mix(vec3(0.65, 0.7, 0.78), vec3(0.18, 0.32, 0.65), smoothstep(0, 0.5, skyDir.y.max(0)))
    .add(vec3(SUN_COLOR.r, SUN_COLOR.g, SUN_COLOR.b).mul(SUN_I * 12).mul(smoothstep(0.9993, 0.9997, dot(skyDir, SUN_DIR))));
  const skyMat = new THREE.MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  const air = f.toEnd(skyDir);
  skyMat.colorNode = skyBase.mul(air.a).add(air.rgb);
  const sky = new THREE.Mesh(new THREE.SphereGeometry(900, 48, 24), skyMat);
  sky.renderOrder = -1; sky.frustumCulled = false;
  drawOnly(sky);
  engine.scene.add(sky);
  engine.onBeforeDraw(() => sky.position.copy(engine.camera.position));
}

async function bootScene(opts) {
  const engine = createEngine({ headless: true, warp: !!opts.warp, width: opts.width ?? 1280, height: opts.height ?? 720, lights: false, autoExposure: false, ...(opts.compare && { ao: false }), quality: { log: false, exposure: { ev100: exposureToEv100(1) }, ...opts.quality }, urlState: false });
  const sceneMeta = buildLookScene(engine, opts.mode ?? 'backlit', opts);
  if (opts.cascades) engine.gfx.shadows.add({ kind: 'cascades', light: sceneMeta.sun, ...(opts.cascades === true ? {} : opts.cascades) });
  const fogOpts = opts.mode === 'lamps'
    ? { density: 0.05, height: 0, falloff: 0, anisotropy: 0.3, end: 400, ...(opts.distance !== undefined ? { distance: opts.distance } : {}) }
    : { density: 0.05, height: 0, falloff: 0.15, anisotropy: 0.7, end: 400, ...(opts.distance !== undefined ? { distance: opts.distance } : {}) };
  engine.use(fog(fogOpts));
  await engine.start();
  if (opts.quality?.rt && !opts.probe && engine.quality.caps.path !== 'rays') {
    await engine.dispose();
    throw Error('ray path did not activate');
  }

  if (opts.mode !== 'lamps') {
    engine.tsl = TSL;
    attachSky(engine, sceneMeta);
  }
  return engine;
}

// ---- 1. WARP -> analytic ----
{
  const e = await bootScene({ width: 320, height: 180, warp: true });
  await runFrames(e, 2);
  const d = e.describe().fog;
  verify(e.gfx.fog.volumetric === false && d.mode === 'analytic' && d.why.some(w => /WARP/i.test(w)),
    `WARP tier: mode=${d.mode}, why=${JSON.stringify(d.why)}`);
  await e.dispose();
}

// ---- Probe hardware rayQuery ----
let skipRT;
{
  const e = await bootScene({ width: 128, height: 128, probe: true, quality: { preset: 'auto', rt: true } });
  await runFrames(e, 2);
  skipRT = raySkipReason(e.renderer);
  verify((e.quality.caps.path === 'rays') === !skipRT && !!e.renderer.fogRayVisibility === !skipRT, 'fog ray visibility matches RayQuery + DLSS-RR');
  const d = e.describe().fog;
  if (!skipRT) {
    verify(d.distance === 160, `native RT default distance: ${d.distance} m (want 160)`);
  } else {
    verify(d.distance === 96, `native non-RT default distance: ${d.distance} m (want 96)`);
  }
  await e.dispose();
}

// ---- 2. Native non-RT (rt: false): the game's casting sun carries the engine's one set of cascades whatever the scene's extent, their count the 'gfx.shadows'
// level's (render/shadows.js CASCADE_COUNT, design-m1-cascades.md); a game's add({ kind: 'cascades' }) with no count keeps that count ----
const CASCADES = /^the sun's (\d) shadow cascades$/;
let levelCascades = 0;
{
  const e = await bootScene({ width: 320, height: 180, quality: { preset: 'auto', rt: false }, distance: 96 });
  await runFrames(e, 6);
  const d = e.describe().fog;
  levelCascades = Number(CASCADES.exec(d.volume?.visibility ?? '')?.[1] ?? 0);
  verify(e.gfx.fog.volumetric === true && levelCascades >= 2,
    `non-RT colonnade (no request): the level's cascades: volumetric=${e.gfx.fog.volumetric}, vis="${d.volume?.visibility}"`);
  await e.dispose();
}
{
  const e = await bootScene({ width: 1280, height: 720, quality: { preset: 'auto', rt: false }, cascades: true, distance: 96 });
  await runFrames(e, 96);
  const d = e.describe().fog;
  // a request with no count takes the level's count, as the engine's own set (same rule as the browser)
  verify(e.gfx.fog.volumetric === true && d.volume?.visibility === `the sun's ${levelCascades} shadow cascades`,
    `non-RT colonnade (shadows.add({ kind: 'cascades' })): volumetric=${e.gfx.fog.volumetric}, vis="${d.volume?.visibility}"`);
  const csmShot = join(outDir, 'fog-s6-colonnade-csm.png');
  writePng(csmShot, Buffer.from(e.renderer.readPixels()), 1280, 720);
  const st = pictureStats(e.renderer.readPixels());
  verify(st.std > 0.01 && st.opaque === 1280 * 720, `colonnade-csm picture stats: mean=${st.mean.toFixed(3)}, std=${st.std.toFixed(3)}`);
  await e.dispose();
}
{
  const e = await bootScene({ width: 320, height: 180, quality: { preset: 'auto', rt: false }, mode: 'wide', distance: 96 });
  await runFrames(e, 6);
  const d = e.describe().fog;
  verify(e.gfx.fog.volumetric === true && d.volume?.visibility === `the sun's ${levelCascades} shadow cascades`,
    `non-RT wide (>64m, the same set): volumetric=${e.gfx.fog.volumetric}, vis="${d.volume?.visibility}"`);
  await e.dispose();
}

if (skipRT) {
  console.log('skip RT checks: ' + skipRT);
  process.exit(failed ? 1 : 0);
}

// ---- 3. Native RT (high/medium): colonnade, ladder drop 0-recompile, fog.enabled toggle ----
{
  const e = await bootScene({ width: 1280, height: 720, quality: { preset: 'auto', rt: true }, distance: 96 });
  const bk = e.renderer.backend;
  let compiles = 0;
  const origCP = bk.createProgram.bind(bk);
  bk.createProgram = p => { compiles++; return origCP(p); };

  await runFrames(e, 96);
  const baseCompiles = compiles;
  const dRT = e.describe().fog;
  verify(/rayQuery inline shadow rays/.test(dRT.volume?.visibility ?? ''), `RT colonnade visibility: "${dRT.volume?.visibility}"`);
  verify(dRT.volume?.gpuMs['fog.inject'] > 0 && dRT.volume?.gpuMs['fog.integrate'] > 0 && dRT.volume?.gpuMs['fog.tailCopy'] >= 0,
    `describe().fog.volume.gpuMs: ${JSON.stringify(dRT.volume?.gpuMs)}`);

  const rtPx = Buffer.from(e.renderer.readPixels());
  const rtShot = join(outDir, 'fog-s6-colonnade-rt.png');
  writePng(rtShot, rtPx, 1280, 720);

  // Unjittered pair for reversePixels & shaft contrast (§9.2)
  e.gfx.fog._P.jitter.value = 0;
  await runFrames(e, 96);
  const rtUnjitPx = Buffer.from(e.renderer.readPixels());

  // Control V = 1
  e.gfx.fog._P.shadowed.value = 0;
  await runFrames(e, 96);
  const openPx = Buffer.from(e.renderer.readPixels());
  writePng(join(outDir, 'fog-s6-colonnade-rt-open.png'), openPx, 1280, 720);
  e.gfx.fog._P.shadowed.value = 1;
  e.gfx.fog._P.jitter.value = 1;
  await runFrames(e, 96);

  const rtDiff = diffReport(openPx, rtUnjitPx, 1280, 720);
  verify(rtDiff.reversePixels <= 200 && rtDiff.beamOpen > rtDiff.beamShut + 50 && rtDiff.groundOpen > rtDiff.groundShut + 15,
    `RT colonnade shafts (high, rtGI+DLSS): ${JSON.stringify(rtDiff)}`);

  // Medium changes the sampling budget while keeping the ray path.
  const q = e.quality;
  const setPreset = (name) => { q.settingsSource = () => presetSettings(name); q._apply(); };
  setPreset('medium');
  {
    await runFrames(e, 96);
    writePng(join(outDir, 'fog-s6-colonnade-medium.png'), Buffer.from(e.renderer.readPixels()), 1280, 720);
    e.gfx.fog._P.jitter.value = 0;
    await runFrames(e, 96);
    const medShut = Buffer.from(e.renderer.readPixels());
    e.gfx.fog._P.shadowed.value = 0;
    await runFrames(e, 96);
    const medOpen = Buffer.from(e.renderer.readPixels());
    e.gfx.fog._P.shadowed.value = 1;
    e.gfx.fog._P.jitter.value = 1;
    const medDiff = diffReport(medOpen, medShut, 1280, 720);
    verify(medDiff.reversePixels === 0 && medDiff.beamOpen > medDiff.beamShut + 50,
      `RT colonnade shafts (medium): ${JSON.stringify(medDiff)}`);
  }

  // Step down all the way to low: the ray path keeps ray visibility on every tier (tiers change precision only)
  setPreset('low');
  await runFrames(e, 60);
  const dLow = e.describe().fog;
  const lowPx = Buffer.from(e.renderer.readPixels());
  e.gfx.fog._P.shadowed.value = 0;
  await runFrames(e, 60);
  const lowOpenPx = Buffer.from(e.renderer.readPixels());
  e.gfx.fog._P.shadowed.value = 1;
  const lowDiff = diffReport(lowOpenPx, lowPx, 1280, 720);
  verify(e.gfx.fog.volumetric === true && dLow.volume?.visibility?.startsWith('rayQuery inline shadow rays'),
    `RT ladder -> low keeps ray visibility: volumetric=${e.gfx.fog.volumetric}, vis="${dLow.volume?.visibility}"`);
  // Open and shut are two separately rendered frames and low's per-pixel GI is noisy (the count moves between runs: 19, 36), so a few stray pixels where the shut frame is
  // brighter by 3 are GI noise, not a shadow that lights air; the same bound as the high tier's check above.
  verify(lowDiff.reversePixels <= 200 && lowDiff.beamOpen > lowDiff.beamShut + 5,
    `RT low shafts: ${JSON.stringify(lowDiff)}`);
  verify(compiles === baseCompiles, `ladder drop to low shader compiles: ${compiles - baseCompiles} (want 0)`);

  // Step back up to best tier + toggle fog.enabled
  setPreset('high');
  await runFrames(e, 4);
  const hold = e.mod('fog.enabled', { owner: 'test', set: false });
  await runFrames(e, 3);
  verify(e.gfx.fog.volumetric === false && e.describe().fog.mode === 'analytic', 'fog.enabled=false switches to analytic');
  hold.remove();
  await runFrames(e, 3);
  verify(e.gfx.fog.volumetric === true && compiles === baseCompiles,
    `step-up + fog.enabled toggle compiles: ${compiles - baseCompiles} (want 0)`);

  await e.dispose();
}

// ---- 4. Lamps & ultra local-light ray shadows ----
{
  const e = await bootScene({ width: 1280, height: 720, quality: { preset: 'auto', rt: true }, mode: 'lamps', distance: 96, extraPointBoard: true });
  const bk = e.renderer.backend;
  let compiles = 0;
  const origCP = bk.createProgram.bind(bk);
  bk.createProgram = p => { compiles++; return origCP(p); };

  await runFrames(e, 96);
  const baseCompiles = compiles;

  // The open control: the fog's shadows off
  e.gfx.fog._P.shadowed.value = 0;
  await runFrames(e, 96);
  const pxOpen = new Uint8Array(e.renderer.readPixels());
  e.gfx.fog._P.shadowed.value = 1;

  const spotLitO = boxLum(pxOpen, 1280, 720, 0.516, 0.559, 0.49, 0.51);
  const spotBehO = boxLum(pxOpen, 1280, 720, 0.578, 0.609, 0.49, 0.51);
  // Local-light ray shadows (every level of the ray path)
  await runFrames(e, 96);
  const pxUltra = Buffer.from(e.renderer.readPixels());
  writePng(join(outDir, 'fog-s6-lamps-point-board.png'), pxUltra, 1280, 720);

  const spotLitU = boxLum(pxUltra, 1280, 720, 0.516, 0.559, 0.49, 0.51);
  const spotBehU = boxLum(pxUltra, 1280, 720, 0.59, 0.63, 0.52, 0.58);
  const spotBehOU = boxLum(pxOpen, 1280, 720, 0.59, 0.63, 0.52, 0.58);
  // Point light at (-4, 2.2, -6) with vertical board at (-5.2, 2.2, -6): check left (-x) behind board vs right (+x) open side (subtract ambient background on right wall)
  const bgU = boxLum(pxUltra, 1280, 720, 0.85, 0.95, 0.45, 0.56);
  const bgO = boxLum(pxOpen, 1280, 720, 0.85, 0.95, 0.45, 0.56);
  const ptBehU = boxLum(pxUltra, 1280, 720, 0.10, 0.16, 0.46, 0.56) - bgU;
  const ptBehO = boxLum(pxOpen, 1280, 720, 0.10, 0.16, 0.46, 0.56) - bgO;
  const ptLitU = boxLum(pxUltra, 1280, 720, 0.27, 0.34, 0.45, 0.56);
  const ptLitO = boxLum(pxOpen, 1280, 720, 0.27, 0.34, 0.45, 0.56);

  verify(spotBehU < 0.5 * spotBehOU && Math.abs(spotLitU - spotLitO) <= 0.04 * spotLitO,
    `ultra lamps spot ray: lit ${spotLitU.toFixed(1)} vs ${spotLitO.toFixed(1)}, behind ${spotBehU.toFixed(1)} vs ${spotBehOU.toFixed(1)}`);
  verify(ptBehU < 0.75 * ptBehO && Math.abs(ptLitU - ptLitO) <= 0.05 * ptLitO,
    `ultra lamps point ray (above bg): lit ${ptLitU.toFixed(1)} vs ${ptLitO.toFixed(1)}, behind ${ptBehU.toFixed(1)}, open=${ptBehO.toFixed(1)}`);

  await e.dispose();
}
{
  // Canonical ?scene=lamps geometry (no extraPointBoard) matching 3.x tests/fog-look?scene=lamps
  const e = await bootScene({ width: 1280, height: 720, quality: { preset: 'auto', rt: true }, mode: 'lamps', distance: 96, extraPointBoard: false });
  await runFrames(e, 96);
  writePng(join(outDir, 'fog-s6-lamps.png'), Buffer.from(e.renderer.readPixels()), 1280, 720);
  await e.dispose();
}

// ---- 5. Optional --compare-3x: 3.x real WebGPU colonnade vs native ----
if (COMPARE_3X) {
  // The browser uses just a hemisphere for indirect light. Keep the full GI checks
  // above and compare fog with that same lighting on both Native shadow paths.
  const giPass = 'fog-hemisphere';
  registerGiPass(giPass, { requiresRayHardware: false, create({ scene }) {
    const light = hemisphere(1);
    scene.add(light);
    return { dispose() { light.removeFromParent(); } };
  } });
  async function matchingView(rt) {
    const e = await bootScene({ compare: true, quality: { preset: 'high', rt, ddgi: false, giPass }, cascades: !rt, distance: 96 });
    try {
      await runFrames(e, 96);
      const vis = e.describe().fog.volume?.visibility ?? '';
      verify(e.renderer.engineGI?.set === giPass && !e.quality.levers.ao &&
        (rt ? /rayQuery inline shadow rays/.test(vis) : CASCADES.test(vis)), 'hemisphere fog comparison: ' + vis);
      return pictureStats(Buffer.from(e.renderer.readPixels()));
    } finally { await e.dispose(); }
  }
  let sCSM, sRT;
  try {
    sCSM = await matchingView(false);
    sRT = await matchingView(true);
  } finally { unregisterGiPass(giPass); }
  const { buildAndPreview, launchRealGPU } = await import('../../tools/browser.mjs');
  const { ENGINE } = await import('../../tools/paths.mjs');
  process.env.THREEDOG_TEST = '1';
  const prev = await buildAndPreview(ENGINE);
  const browser = await launchRealGPU();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    await page.goto(`${prev.base}/tests/fog-look/index.html?threedog-preset=high`);
    await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
    await page.evaluate(() => new Promise(r => { let n = 96; const h = window.engine.onFrame(() => { if (--n <= 0) { h.remove(); r(); } }); }));
    const refShot = join(outDir, 'fog-s6-colonnade-3x.png');
    await page.locator('canvas').screenshot({ path: refShot });
    const adapter = await page.evaluate(() => window.engine.renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2');
    const d3x = await decodeImage(readFileSync(refShot));
    const s3x = pictureStats(d3x.data);
    const diffCSMPct = Math.abs(sCSM.mean - s3x.mean) / s3x.mean * 100;
    const diffRTPct = Math.abs(sRT.mean - s3x.mean) / s3x.mean * 100;
    console.log(`3.x (${adapter}) mean=${(s3x.mean * 255).toFixed(2)}, native-CSM mean=${(sCSM.mean * 255).toFixed(2)} (${diffCSMPct.toFixed(2)}%), native-RT mean=${(sRT.mean * 255).toFixed(2)} (${diffRTPct.toFixed(2)}%)`);
    verify(adapter === 'webgpu' && s3x.mean > 0 && diffCSMPct < 3 && diffRTPct < 3,
      `3.x vs native mean luminance diff: CSM=${diffCSMPct.toFixed(2)}%, RT=${diffRTPct.toFixed(2)}% (limit 3%)`);

    await page.goto(`${prev.base}/tests/fog-look/index.html?scene=lamps&threedog-preset=high`);
    await page.waitForFunction(() => window.ready, null, { timeout: 60000 });
    await page.evaluate(() => new Promise(r => { let n = 96; const h = window.engine.onFrame(() => { if (--n <= 0) { h.remove(); r(); } }); }));
    const lampsRefShot = join(outDir, 'fog-s6-lamps-3x.png');
    await page.locator('canvas').screenshot({ path: lampsRefShot });
    const dLamps3x = await decodeImage(readFileSync(lampsRefShot));
    const dNatLamps = await decodeImage(readFileSync(join(outDir, 'fog-s6-lamps.png')));
    const contrast = px => {
      const bg = boxLum(px, 1280, 720, 0.85, 0.95, 0.45, 0.56);
      return {
        lit: (boxLum(px, 1280, 720, 0.516, 0.559, 0.49, 0.51) - bg) / 255,
        beh: (boxLum(px, 1280, 720, 0.59, 0.63, 0.52, 0.58) - bg) / 255,
        pt: (boxLum(px, 1280, 720, 0.27, 0.34, 0.45, 0.56) - bg) / 255,
      };
    };
    const c3x = contrast(dLamps3x.data), cNat = contrast(dNatLamps.data);
    const diffLitPct = Math.abs(cNat.lit - c3x.lit) * 100, diffBehPct = Math.abs(cNat.beh - c3x.beh) * 100, diffPtPct = Math.abs(cNat.pt - c3x.pt) * 100;
    console.log(`3.x vs native lamps contrast above bg: lit=${diffLitPct.toFixed(2)}%, beh=${diffBehPct.toFixed(2)}%, pt=${diffPtPct.toFixed(2)}%`);
    verify(diffLitPct < 3 && diffBehPct < 3 && diffPtPct < 3,
      `3.x vs native lamps fog contrast diff: spotLit=${diffLitPct.toFixed(2)}%, spotBeh=${diffBehPct.toFixed(2)}%, point=${diffPtPct.toFixed(2)}% (limit 3%)`);
  } finally {
    await browser.close();
    await prev.close();
  }
}

// ---- 6. Optional --bench: 1080p & 1440p GPU ms ----
if (BENCH) {
  const med = (values, name) => {
    const s = values.filter(v => Number.isFinite(v) && v >= 0).sort((x, y) => x - y);
    if (!s.length) throw Error('no GPU samples for ' + name);
    return +s[s.length >> 1].toFixed(3);
  };
  async function benchCase(label, w, h, mode, many = false) {
    const e = await bootScene({ width: w, height: h, quality: { preset: 'auto', rt: true }, mode, many, distance: mode === 'lamps' ? 96 : 160 });
    try {
      await runFrames(e, 20);
      const samp = async (vol) => {
        const hold = vol ? null : e.mod('fog.enabled', { owner: 'bench', set: false });
        await runFrames(e, 10);
        const acc = { inject: [], integrate: [], tailCopy: [], scene: [] };
        for (let i = 0; i < 30; i++) {
          await runFrames(e, 1);
          const f = e.renderer.frame.describe();
          for (const p of f.passes || []) {
            if (p.name === 'fog.inject') acc.inject.push(p.gpuMs);
            else if (p.name === 'fog.integrate') acc.integrate.push(p.gpuMs);
            else if (p.name === 'fog.tailCopy') acc.tailCopy.push(p.gpuMs);
            else if (p.name === 'scene') acc.scene.push(p.gpuMs);
          }
        }
        hold?.remove();
        const scene = med(acc.scene, 'scene');
        if (!vol) return { scene };
        return { inject: med(acc.inject, 'fog.inject'), integrate: med(acc.integrate, 'fog.integrate'), tailCopy: med(acc.tailCopy, 'fog.tailCopy'), scene };
      };
      const on = await samp(true), off = await samp(false);
      const sampleMs = +Math.max(0, on.scene - off.scene).toFixed(3);
      const totalMs = +(on.inject + on.integrate + on.tailCopy + sampleMs).toFixed(3);
      console.log(`bench ${label} (${w}x${h}): inject=${on.inject} ms, integrate=${on.integrate} ms, tailCopy=${on.tailCopy} ms, sample=${sampleMs} ms -> total=${totalMs} ms`);
      if (w === 1920 && h === 1080) {
        verify(totalMs <= 1.0, `1080p ${label} budget: ${totalMs} ms <= 1.0 ms`);
      }
    } finally { await e.dispose(); }
  }
  await benchCase('colonnade-sun', 1920, 1080, 'backlit', false);
  await benchCase('16-lamps', 1920, 1080, 'lamps', true);
  await benchCase('colonnade-sun', 2560, 1440, 'backlit', false);
  await benchCase('16-lamps', 2560, 1440, 'lamps', true);
}

process.exit(failed ? 1 : 0);
