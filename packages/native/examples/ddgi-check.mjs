// Verification suite for N4 (lightweight SM 6.6 RayQuery 3-cascade clipmap DDGI)
// and C3 SSR reversed-depth mirror-hit verification with steady multi-frame GPU timing.
// Runs strictly serially on D3D12.
import '../src/register.js';
import { runFrames } from '../src/scripted.js';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { performance } from 'node:perf_hooks';

const THREE = await import('three/webgpu');
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { writePng } = await import('../src/png.js');
const { reflections } = await import('../../post-effects/threeNodes.js');
const { build: buildCourtyard } = await import('../scene/courtyard-hall.js');
const { staticDaylight } = await import('../tools/staticDaylight.mjs');
const { exposureToEv100 } = await import('../../engine/render/units.js');

// Count actual dispatches independent of the GPU timing queue's readback delay.
{
  const { createDDGI, DDGI_PROBES_PER_CASCADE } = await import('../src/wheels/ddgi.js');
  const probes = createDDGI(), camera = new THREE.PerspectiveCamera();
  let view = 0;
  const submitted = [];
  const renderer = { backend: { _storageReadIndex: () => ++view }, compute: pass => submitted.push([pass.name, pass.count]) };
  const tick = () => {
    submitted.length = 0;
    probes.update(renderer, camera);
    if (!submitted.length) return false;
    assert.deepEqual(submitted, [['ddgi.trace', DDGI_PROBES_PER_CASCADE * 64], ['ddgi.update', DDGI_PROBES_PER_CASCADE * 64]]);
    return true;
  };
  try {
    probes.setLevel('low');
    assert.deepEqual(Array.from({length: 13}, tick), [...Array(9).fill(true), false, true, false, true]);
    probes.clear(); // next frame would otherwise skip
    assert.deepEqual(Array.from({length: 3}, tick), [true, true, true]);
    probes.setLevel('medium');
    assert.deepEqual(Array.from({length: 4}, tick), [true, true, true, true]);
  } finally { probes.dispose(); }
  console.log('ok   DDGI warmup, low cadence, uninterrupted refill and medium dispatch');
}

const FIXED_EXP = 0.18;
const EV100 = exposureToEv100(FIXED_EXP);
const lum = (r, g, b) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

async function stepFrames(engine, n = 1) {
  await runFrames(engine, n);
}

async function readLin(engine) {
  engine.quality.linearView(true);
  await stepFrames(engine, 2);
  const img = await engine.quality.readLinear();
  engine.quality.linearView(false);
  await stepFrames(engine, 1);
  return img;
}

async function avgGpuMs(engine, frames = 30) {
  const vals = [];
  for (let i = 0; i < frames; i++) {
    await runFrames(engine, 1);
    const ms = engine.renderer.frame?.describe?.().gpuMs;
    if (Number.isFinite(ms) && ms > 0) vals.push(ms);
  }
  if (!vals.length) return null;
  vals.sort((a, b) => a - b);
  return +(vals[vals.length >> 1]).toFixed(3);
}

function readPfmTopDown(filePath, expScale = 1) {
  const buf = readFileSync(filePath);
  const header = /^PF\n(\d+) (\d+)\n(-?[\d.]+)\n/.exec(buf.toString('ascii', 0, 32));
  if (!header) throw new Error('Invalid PFM header: ' + filePath);
  const w = Number(header[1]), h = Number(header[2]), off = header[0].length;
  const data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) {
    const sy = h - 1 - y;
    for (let x = 0; x < w; x++) {
      const so = off + (sy * w + x) * 12, d = (y * w + x) * 4;
      data[d] = buf.readFloatLE(so) * expScale;
      data[d + 1] = buf.readFloatLE(so + 4) * expScale;
      data[d + 2] = buf.readFloatLE(so + 8) * expScale;
      data[d + 3] = 1;
    }
  }
  return { width: w, height: h, data };
}

function statsForBox(img, [x0, y0, w, h]) {
  const vals = [];
  let rS = 0, gS = 0, bS = 0;
  for (let y = Math.max(0, y0); y < Math.min(img.height, y0 + h); y++) {
    for (let x = Math.max(0, x0); x < Math.min(img.width, x0 + w); x++) {
      const i = (y * img.width + x) * 4;
      const r = img.data[i], g = img.data[i + 1], b = img.data[i + 2];
      vals.push(lum(r, g, b));
      rS += r; gS += g; bS += b;
    }
  }
  vals.sort((a, b) => a - b);
  const n = vals.length || 1;
  const mR = rS / n, mG = gS / n, mB = bS / n;
  return {
    median: +vals[n >> 1].toFixed(5),
    mean: +lum(mR, mG, mB).toFixed(5),
    bOverR: mR > 1e-6 ? +(mB / mR).toFixed(3) : null,
  };
}

function boxAroundWorld(cam, worldPos, w, h, halfPx = 10) {
  const v = new THREE.Vector3(...worldPos).project(cam);
  const cx = Math.round((v.x * 0.5 + 0.5) * w);
  const cy = Math.round((0.5 - v.y * 0.5) * h);
  return [cx - halfPx, cy - halfPx, halfPx * 2, halfPx * 2];
}

function makeUniformSky(val = 0.5) {
  const data = new Float32Array([val, val, val, 1, val, val, val, 1, val, val, val, 1, val, val, val, 1]);
  const tex = new THREE.DataTexture(data, 2, 2, THREE.RGBAFormat, THREE.FloatType);
  tex.mapping = THREE.EquirectangularReflectionMapping;
  tex.colorSpace = THREE.LinearSRGBColorSpace;
  tex.minFilter = tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

// ---------- 1. Zero allocation when off ----------
async function testZeroAllocWhenOff() {
  const engine = standaloneQuality({
    title: 'n4-off', width: 320, height: 180, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', exposure: { ev100: EV100 }, log: false },
  });
  await engine.start();
  await engine.quality.prepare(engine.scene, engine.camera);
  await stepFrames(engine, 2);
  assert.equal(engine.quality.describe().gi.set, 'none');
  assert.equal(engine.renderer.raytracing ?? null, null);
  assert.equal(engine.renderer.engineGI ?? null, null);
  console.log('ok   zero-allocation when ddgi=false, rt=false');
  await engine.dispose();
}

// ---------- 2. White furnace energy conservation ----------
async function testFurnace() {
  const w = 320, h = 180;
  const engine = standaloneQuality({
    title: 'n4-furnace', width: w, height: h, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: { ev100: exposureToEv100(1.0) }, log: false },
  });
  await engine.start();
  const sky = makeUniformSky(0.5);
  try {
    return await measureFurnace(engine, sky, w, h);
  } finally {
    sky.dispose();
    await engine.dispose();
  }
}

async function measureFurnace(engine, sky, w, h) {
  const scene = new THREE.Scene();
  scene.background = sky;
  scene.environment = sky;
  const cam = new THREE.PerspectiveCamera(45, w / h, 0.1, 50);
  cam.position.set(0, 0, 4);
  cam.lookAt(0, 0, 0);
  cam.updateMatrixWorld();
  const s1 = new THREE.Mesh(new THREE.SphereGeometry(0.8, 32, 24), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1.0, metalness: 0.0 }));
  s1.position.set(-1.0, 0, 0);
  const s2 = new THREE.Mesh(new THREE.SphereGeometry(0.8, 32, 24), new THREE.MeshStandardMaterial({ color: new THREE.Color().setRGB(0.5, 0.5, 0.5, THREE.LinearSRGBColorSpace), roughness: 1.0, metalness: 0.0 }));
  s2.position.set(1.0, 0, 0);
  scene.add(s1, s2);
  engine.scene = scene;
  engine.camera = cam;
  await engine.quality.prepare(scene, cam);
  await stepFrames(engine, 16);
  const img = await readLin(engine);
  const b1 = statsForBox(img, boxAroundWorld(cam, [-1.0, 0, 0.78], w, h, 8));
  const b2 = statsForBox(img, boxAroundWorld(cam, [1.0, 0, 0.78], w, h, 8));
  console.log(`FURNACE albedo1=${b1.mean} (expected ~0.50, ${(b1.mean / 0.5).toFixed(3)}x) albedo05=${b2.mean} (expected ~0.25, ${(b2.mean / 0.25).toFixed(3)}x)`);
  console.log('DDGI_INFO', JSON.stringify(engine.quality.describe().gi.ddgi));
  // The same irradiance split across two oppositely oriented hemispheres.
  // Redundant full-sphere lights would not catch an inverted ground lobe.
  scene.environment = null;
  scene.background = new THREE.Color(0);
  const top = new THREE.HemisphereLight(0xffffff,0,Math.PI * .5);
  const bottom = new THREE.HemisphereLight(0xffffff,0,Math.PI * .5);
  bottom.position.set(0,-1,0);
  scene.add(top,bottom);
  const sample = async () => {
    await stepFrames(engine, 64);
    const image = await readLin(engine);
    return [-.44,.44].map(y => statsForBox(image, boxAroundWorld(cam, [-1,y,.65], w,h,6)).mean);
  };
  const both = await sample();
  scene.remove(top); scene.add(top);
  const reversed = await sample();
  bottom.visible = false;
  const single = await sample();
  bottom.visible = true;
  const restored = await sample();
  console.log('HEMISPHERES',JSON.stringify({both,reversed,single,restored}));
  for (const pair of [both,reversed,restored]) for (const v of pair)
    assert.ok(Math.abs(v-.5)<.065, 'split sky changed diffuse irradiance');
  assert.ok(single[1]-single[0]>.12, 'hidden hemisphere still contributes');
  // Exercise the very first three frames of the coarse-to-fine refill. A reset counter alone
  // cannot prove that a valid-looking near cell from the previous lighting was not sampled.
  const front = async () => {
    await stepFrames(engine);
    const rt = engine.quality.scenePass.renderTarget;
    const [x, y] = boxAroundWorld(cam, [-1, 0, .78], rt.width, rt.height, 0);
    const px = await engine.renderer.readRenderTargetPixelsAsync(rt, x, y, 1, 1);
    return Array.from(px.slice(0, 3), v => px instanceof Uint16Array ? THREE.DataUtils.fromHalfFloat(v) : v);
  };
  const clears = () => engine.quality.describe().gi.ddgi.clears;
  const since = clears();
  top.intensity *= .99;
  scene.background = new THREE.Color(0xff0000);
  await front();
  assert.equal(clears(), since, 'a gradual fade and a background hidden from sky rays must keep probe history');
  top.visible = bottom.visible = false;
  const red = [await front(), await front(), await front()];
  assert.equal(clears(), since + 1, 'hiding the hemisphere lights must update probe lighting');
  scene.background.set(0x0000ff);
  const blue = [await front(), await front(), await front()];
  assert.equal(clears(), since + 2, 'in-place edits to the active sky must update probe lighting');
  scene.background = new THREE.Color(0);
  const black = [await front(), await front(), await front()];
  top.visible = bottom.visible = true;
  const white = await front();
  console.log('DDGI_REFILL', JSON.stringify({ red, blue, black, white }));
  assert.ok(red.every(([r,g,b]) => r > .2 && g < .002 && b < .002), 'old sky survived the switch to red');
  assert.ok(blue.every(([r,g,b]) => b > .2 && g < .002 && r < .002), 'old sky survived the switch to blue');
  assert.ok(black.flat().every(v => v >= 0 && v < .002), 'old sky survived the switch to black');
  assert.ok(white.every(v => v > .2), 'restoring hemisphere lights must reach the next frame');

  // A fixed point on an otherwise unlit wall must not flash when the eye crosses a probe-cell boundary.
  // Use a colour background alone so loss of probe coverage is observable at the far edge.
  top.visible = bottom.visible = false;
  scene.background.set(0xffffff);
  scene.remove(s1, s2);
  const wall = new THREE.Mesh(new THREE.PlaneGeometry(80, 60), s1.material);
  scene.add(wall);
  try {
    const { grid, spacings } = engine.quality.describe().gi.ddgi;
    const boundary = (grid[2] / 2 - 1) * spacings.at(-1);
    const at = async z => {
      cam.position.z = z;
      cam.updateMatrixWorld();
      return (await front())[1];
    };
    await at(boundary - .0001);
    await stepFrames(engine, 12);
    const start = clears();
    const samples = [await at(boundary - .0001), await at(boundary + .0001), await at(boundary - .0001)];
    console.log('DDGI_BORDER', JSON.stringify({ boundary, samples }));
    assert.equal(clears(), start, 'crossing one cell must keep history');
    assert.ok(Math.min(...samples) > .2, 'the wall lost its probe contribution at the border');
    assert.ok(Math.max(...samples) / Math.min(...samples) < 1.02, 'sub-millimetre movement toggled the far cascade');
    // Put the wall inside a solid, then reveal it with the very same sky and camera.
    // A full near-layer rotation must recover the wall without clearing the other cells.
    const block = new THREE.Mesh(new THREE.BoxGeometry(8, 6, 3), new THREE.MeshStandardMaterial({ color: 0 }));
    block.position.z = .375;
    await at(4);
    await stepFrames(engine, 12);
    const lit = (await front())[1], before = clears();
    scene.add(block);
    try {
      wall.visible = false;
      await stepFrames(engine, 28);
      const dark = (await front())[1];
      block.visible = false;
      wall.visible = true;
      await stepFrames(engine, 3);
      const revealed = (await front())[1];
      console.log('DDGI_REVEAL', { lit, dark, revealed });
      assert.equal(clears(), before);
      assert.ok(lit > .2 && dark < .01, 'the solid must cover the sampled point');
      assert.ok(Math.abs(revealed / lit - 1) < .1, 'buried history darkened the exposed surface');
    } finally {
      scene.remove(block);
      block.geometry.dispose();
      block.material.dispose();
    }
  } finally {
    wall.geometry.dispose();
  }
  return { b1, b2 };
}

// ---------- 3. Sealed dark room negative control ----------
async function testSealedRoom() {
  const w = 320, h = 180;
  const engine = standaloneQuality({
    title: 'n4-sealed', width: w, height: h, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: { ev100: exposureToEv100(1.0) }, log: false },
  });
  await engine.start();
  const sky = makeUniformSky(2.0);
  const scene = new THREE.Scene();
  scene.background = sky;
  scene.environment = sky;
  const cam = new THREE.PerspectiveCamera(60, w / h, 0.05, 50);
  cam.position.set(0, 1.5, 1.5);
  cam.lookAt(0, 1.5, -2);
  cam.updateMatrixWorld();
  const wallMat = new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9, metalness: 0.0, shadowSide: THREE.FrontSide });
  const add = (x0, x1, y0, y1, z0, z1) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), wallMat);
    m.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
    m.castShadow = m.receiveShadow = true;
    scene.add(m);
  };
  // Thick sealed 6x3x6 m room
  add(-3.4, 3.4, -0.4, 0, -3.4, 3.4);   // floor
  add(-3.4, 3.4, 3.0, 3.4, -3.4, 3.4);  // roof
  add(-3.4, -3.0, 0, 3.0, -3.4, 3.4);   // left
  add(3.0, 3.4, 0, 3.0, -3.4, 3.4);     // right
  add(-3.0, 3.0, 0, 3.0, -3.4, -3.0);   // back
  add(-3.0, 3.0, 0, 3.0, 3.0, 3.4);     // front
  engine.scene = scene;
  engine.camera = cam;
  await engine.quality.prepare(scene, cam);
  await stepFrames(engine, 24);
  const img = await readLin(engine);
  let sum = 0, max = 0, n = 0;
  for (let i = 0; i < img.data.length; i += 4) {
    const v = lum(img.data[i], img.data[i + 1], img.data[i + 2]);
    sum += v; if (v > max) max = v; n++;
  }
  const mean = sum / n;
  console.log(`SEALED_DDGI meanLum=${mean} maxLum=${max}`);
  sky.dispose();
  await engine.dispose();
  return { mean, max };
}

// ---------- 4. courtyard-hall full benchmark + screenshots ----------
async function testCourtyardHall() {
  const cw = 960, ch = 540;
  const refFile = existsSync(resolve('out/ch-current-ref.pfm')) ? 'out/ch-current-ref.pfm' : 'out/audit-r1/ch-ref.pfm';
  // The optional archived reference is never needed to run the raster assertions.
  const refPfm = process.argv.includes('--archived-reference') ? readPfmTopDown(resolve(refFile), FIXED_EXP) : null;
  const results = {};

  for (const camKey of ['hall', 'exterior', 'transition']) {
    const { scene, camera, beforeRender } = buildCourtyard({ cam: camKey });
    const daylight = staticDaylight(scene);
    const engine = standaloneQuality({
      title: `n4-ch-${camKey}`, width: cw, height: ch, headless: true, lights: false,
      quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: { ev100: EV100 }, log: false },
    });
    const t0 = performance.now();
    await engine.start();
    if (beforeRender) await beforeRender(engine.renderer);
    engine.scene = scene;
    engine.camera = camera;
    await engine.quality.prepare(scene, camera);
    assert.equal(engine.renderer.raytracing.shadows, false, 'DDGI must keep per-pixel ray shadows off');
    assert.equal(engine.renderer.raytracing.reflections, false, 'DDGI must keep per-pixel ray reflections off');
    assert.equal(engine.renderer.raytracing.probes, true, 'DDGI must keep probes flag true');
    assert.equal(engine.quality.describe().gi.set, 'ddgi', 'DDGI must be active on courtyard-hall');
    camera.aspect = cw / ch;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);

    // The first cold frame fills the coarsest cascade.
    await stepFrames(engine, 1);
    const coldF1Ms = Math.round(performance.now() - t0);
    // Fixed timing checkpoint. A 20-frame warmup does not establish GI convergence.
    await stepFrames(engine, 19);
    const warm20Ms = Math.round(performance.now() - t0);
    const gpuMs = await avgGpuMs(engine, 30);
    const frameDesc = engine.renderer.frame?.describe?.();
    const aliasViol = frameDesc?.memory?.aliasViolations ?? 0;
    const ddgiInfo = engine.quality.describe().gi.ddgi;
    if (camKey === 'hall') {
      const ddgiPasses = (frameDesc?.passes || frameDesc?.nodes || []).filter(p => p.name?.startsWith('ddgi.')).map(p => ({ name: p.name, gpuMs: p.gpuMs }));
      console.log('DDGI_PASSES', JSON.stringify(ddgiPasses));
    }

    mkdirSync(resolve('out'), { recursive: true });
    writePng(resolve(`out/n4-ddgi-${camKey}.png`), engine.renderer.readPixels(), cw, ch);

    if (refPfm && camKey === 'hall') {
      const lin = await readLin(engine);
      const boxes = {
        frame: [0, 0, cw, ch],
        windowSky: boxAroundWorld(camera, [-4.3, 2.85, 0.0], cw, ch, 14),
        terracottaWall: boxAroundWorld(camera, [-1.5, 2.0, -4.45], cw, ch, 24),
        // Historical "terracottaLit" box. The table occludes its world anchor.
        tableStillLife: boxAroundWorld(camera, [-2.6, 0.35, -1.6], cw, ch, 10),
        dividerWallMid: boxAroundWorld(camera, [1.14, 1.85, -3.0], cw, ch, 14),
        alcoveWallRight: boxAroundWorld(camera, [1.49, 1.85, -3.0], cw, ch, 14),
        ceilingMid: boxAroundWorld(camera, [-1.2, 3.78, -0.8], cw, ch, 16),
        leftWallNearWin: boxAroundWorld(camera, [-3.98, 1.8, 2.9], cw, ch, 10),
        sunFloor: boxAroundWorld(camera, [-0.2, 0.02, -0.6], cw, ch, 12),
        shadedOpenFloor: boxAroundWorld(camera, [0.4, 0.02, -2.5], cw, ch, 12),
        underTableFloor: boxAroundWorld(camera, [-1.15, 0.02, -0.25], cw, ch, 10),
        brassLampBase: boxAroundWorld(camera, [0.72, 0.05, -2.05], cw, ch, 4),
        brassLampPole: boxAroundWorld(camera, [0.72, 0.9, -2.05], cw, ch, 2),
        glazedVase: boxAroundWorld(camera, [-1.60, 0.93, -0.37], cw, ch, 5),
      };
      // Verify surface identity before attributing an archived luminance gap to a material.
      // Use the original screen rectangles unchanged, including the mixed tabletop sample.
      const ray = new THREE.Raycaster(), uv = new THREE.Vector2();
      scene.updateMatrixWorld(true);
      for (const [key, names] of Object.entries({
        tableStillLife: ['table_top', 'matte_bowl', 'book_bottom', 'book_top'],
        terracottaWall: ['wall_north_terracotta'],
        brassLampPole: ['brass_lamp_pole'],
      })) {
        const [x, y, w, h] = boxes[key], hits = new Map();
        for (let j = y; j < y + h; j++) for (let i = x; i < x + w; i++) {
          ray.setFromCamera(uv.set(2 * (i + .5) / cw - 1, 1 - 2 * (j + .5) / ch), camera);
          const name = ray.intersectObjects(scene.children, true)[0]?.object.name;
          assert.ok(names.includes(name), key + ' sample hit unexpected surface ' + name);
          hits.set(name, (hits.get(name) ?? 0) + 1);
        }
        console.log('DDGI_REGION', key, Object.fromEntries(hits));
      }
      console.log('=== COURTYARD-HALL DDGI vs PT REF ===');
      for (const [k, b] of Object.entries(boxes)) {
        const sr = statsForBox(refPfm, b);
        const sd = statsForBox(lin, b);
        const ratio = sr.median > 1e-5 ? (sd.median / sr.median).toFixed(2) : 'n/a';
        console.log(`${k.padEnd(18)} PT=${sr.median.toFixed(4).padStart(7)} DDGI=${sd.median.toFixed(4).padStart(7)} (${ratio}x)  B/R:${sr.bOverR ?? 'n/a'}->${sd.bOverR ?? 'n/a'}`);
      }
    }

    console.log(`DDGI_CH ${JSON.stringify({ camKey, coldF1Ms, warm20Ms, steadyGpuMs: gpuMs, memoryMB: ddgiInfo.memoryMB, aliasViolations: aliasViol, origins: ddgiInfo.origins })}`);
    assert.equal(aliasViol, 0);
    results[camKey] = { coldF1Ms, warm20Ms, gpuMs, memoryMB: ddgiInfo.memoryMB };
    daylight?.map?.dispose();
    await engine.dispose();
  }
  return results;
}

// ---------- 5. High-speed toroidal clipmap scrolling ----------
async function testHighSpeedScroll() {
  const { scene, camera, beforeRender } = buildCourtyard({ cam: 'exterior' });
  const daylight = staticDaylight(scene);
  const w = 640, h = 360;
  const engine = standaloneQuality({
    title: 'n4-scroll', width: w, height: h, headless: true, lights: false,
    quality: { preset: 'low', rt: false, ddgi: true, upscaler: 'off', exposure: { ev100: EV100 }, log: false },
  });
  await engine.start();
  if (beforeRender) await beforeRender(engine.renderer);
  engine.scene = scene;
  engine.camera = camera;
  await engine.quality.prepare(scene, camera);
  await stepFrames(engine, 4);
  const oStart = engine.quality.describe().gi.ddgi.origins;
  const t0 = performance.now();
  for (let i = 0; i < 60; i++) {
    camera.position.x = -12 + (i / 59) * 40;
    camera.lookAt(camera.position.x + 6, 1.5, -1.5);
    camera.updateMatrixWorld(true);
    await runFrames(engine, 1);
  }
  const scrollMs = Math.round(performance.now() - t0);
  const oEnd = engine.quality.describe().gi.ddgi.origins;
  const aliasViol = engine.renderer.frame?.describe?.().memory?.aliasViolations ?? 0;
  assert.notDeepEqual(oStart, oEnd, 'cascade origins must scroll with camera');
  assert.equal(aliasViol, 0);
  console.log(`DDGI_SCROLL 40m/60f wallMs=${scrollMs} (${(scrollMs / 60).toFixed(2)}ms/f) oStart=${JSON.stringify(oStart)} oEnd=${JSON.stringify(oEnd)} aliasViol=${aliasViol}`);
  daylight?.map?.dispose();
  await engine.dispose();
}

// ---------- 6. C3 SSR reversed-depth mirror-hit & steady 30-frame GPU ms ----------
async function testSSRMirrorHit() {
  const w = 640, h = 360;
  const engine = standaloneQuality({
    title: 'c3-mirror-hit', width: w, height: h, headless: true, lights: false,
    quality: { preset: 'high', rt: false, upscaler: 'off', postBuffers: false, exposure: { ev100: exposureToEv100(1.0) }, log: false },
  });
  await engine.start();
  const scene = new THREE.Scene();
  scene.background = new THREE.Color(0x000000);
  const cam = new THREE.PerspectiveCamera(50, w / h, 0.1, 80);
  cam.position.set(1.5, 3, 5);
  cam.lookAt(-1, 0, -1);
  cam.updateMatrixWorld();
  const plane = new THREE.Mesh(new THREE.PlaneGeometry(10, 10), new THREE.MeshStandardMaterial({ color: 0xffffff, metalness: 1.0, roughness: 0.05 }));
  plane.rotation.x = -Math.PI / 2;
  const box = new THREE.Mesh(new THREE.BoxGeometry(1.2, 1.2, 1.2), new THREE.MeshStandardMaterial({ color: 0x000000, emissive: 0xffffff, emissiveIntensity: 3.0 }));
  box.position.set(-1, 1.2, -1);
  scene.add(plane, box);
  engine.scene = scene;
  engine.camera = cam;
  await engine.quality.prepare(scene, cam);

  const offGpuMs = await avgGpuMs(engine, 30);
  const offLin = await readLin(engine);
  const mirrorBox = boxAroundWorld(cam, [-1, -1.2, -1], w, h, 10);
  const offVal = statsForBox(offLin, mirrorBox);

  const fx = engine.gfx.post.add(reflections({ intensity: 1.0, maxDistance: 10, thickness: 0.5, resolutionScale: 0.5 }));
  const onGpuMs = await avgGpuMs(engine, 30);
  const onLin = await readLin(engine);
  const onVal = statsForBox(onLin, mirrorBox);
  mkdirSync(resolve('out'), { recursive: true });
  writePng(resolve('out/c3-mirror-hit.png'), engine.renderer.readPixels(), w, h);

  const delta = +(onVal.mean - offVal.mean).toFixed(4);
  const aliasViol = engine.renderer.frame?.describe?.().memory?.aliasViolations ?? 0;
  console.log(`C3_MIRROR offMean=${offVal.mean} onMean=${onVal.mean} delta=${delta} offGpuMs=${offGpuMs} onGpuMs=${onGpuMs} aliasViol=${aliasViol}`);
  const readMirror = async () => {
    await stepFrames(engine, 8);
    return statsForBox(await readLin(engine), mirrorBox).mean;
  };
  plane.geometry.deleteAttribute('uv');
  plane.material.needsUpdate = true;
  const noUV = await readMirror();
  box.material = new THREE.MeshBasicMaterial({color:0});
  scene.add(new THREE.AmbientLight(0xffffff, Math.PI / 4));
  const dark = await readMirror();
  fx.set({ intensity: 0 });
  const muted = await readMirror();
  fx.remove();
  const restored = await readMirror();
  console.log('SSR_METAL', {noUV, dark, muted, restored});
  assert.ok(Math.abs(onVal.mean - noUV) < 0.02 && noUV > 0.01, 'reflection depends on mesh UVs');
  assert.ok(restored - dark > 0.02 && Math.abs(muted-restored) < 0.01, 'SSR must replace ambient then restore it');
  await engine.dispose();
  return { offVal, onVal, delta, offGpuMs, onGpuMs };
}

await testZeroAllocWhenOff();
const furnace = await testFurnace();
assert.ok(furnace.b1.mean / 0.5 >= 0.90 && furnace.b1.mean / 0.5 <= 1.10, `furnace albedo1 ratio out of range: ${(furnace.b1.mean / 0.5).toFixed(3)}`);
assert.ok(furnace.b2.mean / 0.25 >= 0.90 && furnace.b2.mean / 0.25 <= 1.10, `furnace albedo05 ratio out of range: ${(furnace.b2.mean / 0.25).toFixed(3)}`);
const sealed = await testSealedRoom();
assert.ok(sealed.mean < 0.005, `sealed room leak too high: ${sealed.mean}`);
// The frame average hides small strips where discarded cascade weight lets the sky through.
assert.ok(sealed.max < 0.0001, `sealed room local leak too high: ${sealed.max}`);
await testCourtyardHall();
await testHighSpeedScroll();
const mirror = await testSSRMirrorHit();

assert.ok(mirror.delta > 0.01, `SSR mirror delta too low (${mirror.delta}) — check D3D12 reversed depth in SSRNode`);
console.log('DDGI CHECK SUITE FINISHED');
process.exit(0);
