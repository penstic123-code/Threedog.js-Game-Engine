// Reproducible U4/U5 engineering fixture. Run with node --random-seed=1 from packages/native.
// --workload all|room|foliage|glass --styles flat,lit,toon --rounds 3 --frames 1200
// --mode both|perf|picture --quality high --scale 1 --out out/m0-motion
// --compare <old output> adds RGB difference evidence; --max-rgb-mae <limit in byte levels>
// optionally asserts the frozen limit. Use --scale 2 separately for spatial reference.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { captureRun, checkPictureBaseline } from './captureRun.mjs';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';

import { native } from '../src/addon.js';

const { values: args } = parseArgs({ options: Object.fromEntries(
  ['workload', 'styles', 'rounds', 'frames', 'mode', 'quality', 'scale', 'out', 'compare', 'max-rgb-mae', 'warm-limit']
    .map(name => [name, { type: 'string' }])) });
const workloadNames = ['room', 'foliage', 'glass'];
const workloads = args.workload && args.workload !== 'all' ? [args.workload] : workloadNames;
const styles = (args.styles ?? 'flat,lit,toon').split(',');
const rounds = Number(args.rounds ?? 3), frames = Number(args.frames ?? 1200);
const warmLimit = Number(args['warm-limit'] ?? 300);
const scale = Number(args.scale ?? 1), width = 1920 * scale, height = 1080 * scale;
const out = args.out ?? 'out/m0-motion';
const mode = args.mode ?? 'both', preset = args.quality ?? 'high';
const maxMae = args['max-rgb-mae'] == null ? null : Number(args['max-rgb-mae']);
const manifest = { fixture: 1, width, height, frames, rounds, styles, workloads, preset, warmLimit, mode,
  node: process.version, os: process.platform, headless: true, gpuPowerAndDriver: 'record with run',
  fixedStepHz: 60, internalResolutionPolicy: 'adaptive off, upscaler off', exposures: 'manual',
  includes: ['indoor/outdoor', 'instanced foliage', 'layered transparency', 'flat/lit/three-band materials'] };
assert.ok(workloads.every(x => workloadNames.includes(x)));
assert.ok(new Set(styles).size === styles.length && styles.every(x => ['flat', 'lit', 'toon'].includes(x)));
assert.ok([rounds, frames, warmLimit, width / 2, height / 2].every(n => Number.isSafeInteger(n) && n > 0) && warmLimit >= 96);
assert.ok(['perf', 'picture', 'both'].includes(mode));
assert.ok(maxMae == null || (args.compare && Number.isFinite(maxMae) && maxMae >= 0));
assert.ok(mode !== 'perf' || !args.compare, '--compare and --max-rgb-mae require picture or both mode');
const json = (dir, file, content) => writeFileSync(join(dir, file), JSON.stringify(content, null, 2));
if (args.compare) {
  const baseline = JSON.parse(readFileSync(join(args.compare, 'manifest.json'), 'utf8'));
  checkPictureBaseline(manifest, baseline);
}


function fixture(workload) {
  const scene = new T.Scene();
  scene.background = new T.Color(0x94b1c5);
  scene.fog = new T.FogExp2(0x94b1c5, .018);
  const camera = new T.PerspectiveCamera(57, width / height, .18, 100);
  const cutCamera = camera.clone(), objects = [], owned = new Set(), movement = [];
  const texture = (data, w, h) => {
    const t = new T.DataTexture(data, w, h);
    owned.add(t); t.needsUpdate = true;
    return t;
  };
  const n = 256, data = new Uint8Array(4 * n * n);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = 4 * (y * n + x);
    const grain = ((x * 19 ^ y * 43) & 31);
    const seam = (x % 32 < 2 || y % 64 < 2) ? 48 : 0;
    data.set([149 + grain - seam, 136 + grain - seam, 121 + grain - seam, 255], i);
  }
  const map = texture(data, n, n);
  map.colorSpace = T.SRGBColorSpace; map.generateMipmaps = true;
  map.wrapS = map.wrapT = T.RepeatWrapping;
  map.magFilter = T.LinearFilter; map.minFilter = T.LinearMipmapLinearFilter;
  map.repeat.set(8, 16);
  const ramp = texture(new Uint8Array([54,54,54,255, 138,138,138,255, 255,255,255,255]), 3, 1);
  ramp.magFilter = ramp.minFilter = T.NearestFilter;
  const material = (color, props = {}) => Object.fromEntries(styles.map(style => {
    const parameters = { color, ...props };
    const mat = style === 'flat' ? new T.MeshBasicMaterial(parameters)
      : style === 'lit' ? new T.MeshStandardMaterial({ roughness: .71, ...parameters })
      : new T.MeshToonMaterial({ gradientMap: ramp, ...parameters });
    owned.add(mat);
    return [style, mat];
  }));
  const floor = material(0xffffff, { map });
  const plaster = material(0xcdd5dd), beam = material(0x523d30);
  const green = material(0x557743), leaf = material(0x859a54);
  const stone = material(0x938676), water = material(0x417c9f, { transparent: true, opacity: .55, depthWrite: false });
  const blue = material(0x2688cb, { transparent: true, opacity: .36, depthWrite: false, side: T.DoubleSide });
  const ochre = material(0xff9e39, { transparent: true, opacity: .46, depthWrite: false, side: T.DoubleSide });
  const stripes = [0x282828, 0x707070, 0xb0b0b0, 0xefefef].map(color => material(color));
  const geom = g => { owned.add(g); return g; };
  const box = geom(new T.BoxGeometry()), plane = geom(new T.PlaneGeometry());
  const cone = geom(new T.ConeGeometry(1, 1, 7)), orb = geom(new T.SphereGeometry(1, 16, 10));
  function add(geo, mats, x, y, z, sx, sy, sz) {
    const mesh = new T.Mesh(geo, mats[styles[0]]);
    mesh.position.set(x, y, z); mesh.scale.set(sx, sy, sz);
    mesh.castShadow = !mesh.material.transparent; mesh.receiveShadow = true;
    scene.add(mesh); objects.push({ mesh, mats });
    return mesh;
  }
  add(plane, floor, 0, 0, -17, 30, 64, 1).rotation.x = -Math.PI / 2;
  add(box, plaster, -3.6, 1.8, 4, .25, 3.6, 13);
  add(box, plaster, 0, 3.65, 4, 7.4, .22, 13);
  for (const x of [-3.5, 3.5]) {
    for (const z of [-2, 2, 8]) add(box, beam, x, 1.8, z, .24, 3.6, .24);
  }
  add(box, water, 8, .11, -20, 8, .02, 28);
  for (let i = 0; i < 18; i++) {
    const x = Math.cos(i * 11) * 8, z = -8 - i * 1.9;
    add(orb, stone, x, .65, z, .65, .65, 1.1);
  }
  stripes.forEach((mat, i) => add(box, mat, -1.35 + i * .34, 1.45, -6.2, .32, .38, .035));
  const flyer = add(orb, beam, 0, 1.7, -9, .5, .5, .5);
  for (let i = 0, count = workload === 'glass' ? 38 : 5; i < count; i++) {
    movement.push(add(plane, i % 2 ? blue : ochre, 0, 1.4, -2 - i * .42, 2.1, 2.7, 1));
  }
  const treeCount = workload === 'foliage' ? 2000 : 180;
  const trs = new T.Object3D();
  for (const mats of [green, leaf]) {
    const mesh = new T.InstancedMesh(cone, mats[styles[0]], treeCount);
    mesh.castShadow = mesh.receiveShadow = true;
    mesh.instanceMatrix.setUsage(T.StaticDrawUsage);
    for (let i = 0; i < treeCount; i++) {
      const k = mats === green ? 0 : 1;
      const x = (i % 2 ? 1 : -1) * (3.8 + ((i * 61) % 157) * .085);
      const z = -3.5 - ((i * 127) % 401) * .105;
      const h = 1.25 + (i % 17) * .13;
      trs.position.set(x, h * (.44 + k * .44), z);
      trs.scale.set(.48 + (i % 13) * .04, h * (1.2 - k * .25), .59);
      trs.rotation.y = i * .53; trs.updateMatrix();
      mesh.setMatrixAt(i, trs.matrix);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    scene.add(mesh); objects.push({ mesh, mats });
  }
  const sun = new T.DirectionalLight(0xffedd6, 3);
  sun.position.set(9, 13, 3); sun.castShadow = true;
  Object.assign(sun.shadow.camera, { left: -24, right: 24, top: 24, bottom: -24, near: .2, far: 72 });
  sun.shadow.camera.updateProjectionMatrix(); sun.shadow.mapSize.set(1024, 1024);
  scene.add(sun, new T.HemisphereLight(0xd4eaff, 0x9a8170, .75));
  function pose(i, lens = camera) {
    const frame = i % 240, t = Math.PI * frame / 120;
    lens.position.set(Math.sin(t) * 1.43, 1.62 + .16 * Math.cos(t * 2), -4 + 10 * Math.cos(t));
    lens.lookAt(.25, 1.55, -22);
    flyer.position.set(1.05 * Math.sin(t * 2), 1.55 + .45 * Math.cos(t * 2), -8);
    movement.forEach((mesh, j) => {
      mesh.position.x = Math.sin(t * 2 + j * 1.81) * 2.5;
      mesh.position.y = 1.65 + .28 * Math.cos(t * 3 + j);
      mesh.rotation.y = .8 * Math.sin(t + j * .35);
    });
  }
  pose(0);
  return {
    scene, camera, cutCamera, pose, flyer, treeCount, layers: movement.length, objects,
    setStyle(style) { for (const { mesh, mats } of objects) mesh.material = mats[style]; },
    clean() { for (const value of owned) value.dispose(); },
  };
}

function size(renderer) {
  const v = renderer.getDrawingBufferSize?.(new T.Vector2());
  return v ? [v.x, v.y] : null;
}
function signal(engine) {
  const f = engine.renderer.frame?.describe?.();
  const mem = f?.memory;
  const quality = engine.quality?.describe?.();
  return {
    pipelines: quality?.pipeline?.builds ?? null,
    tracked: mem ? [mem.renderTargetMB, mem.textureMB, mem.bufferMB] : null,
    programs: engine.renderer.info?.programs?.length ?? null,
  };
}
async function warmStyle(engine, model, stylesSeen, style) {
  model.setStyle(style);
  const firstVisit = !stylesSeen.has(style);
  if (firstVisit) {
    for (let start = 0; start < 240; start += 24) {
      await runFrames(engine, 24, { sample: i => model.pose(start + i) });
      await new Promise(resolve => setImmediate(resolve));
    }
    stylesSeen.add(style);
  }
  const warmed = await settle(engine, model);
  return { ...warmed, firstVisitTraversalFrames: firstVisit ? 240 : 0 };
}
async function settle(engine, model) {
  let previous, equalWindows = 0;
  for (let done = 24; done <= warmLimit; done += 24) {
    await runFrames(engine, 24, { sample: i => model.pose(i) });
    // Permit asynchronous resource uploads between windows.
    await new Promise(resolve => setImmediate(resolve));
    const observed = signal(engine);
    const key = JSON.stringify(observed);
    equalWindows = key === previous ? equalWindows + 1 : 0;
    previous = key;
    if (equalWindows >= 3) {
      const observable = Object.values(observed).some(x => x != null);
      return { frames: done, observed, stableProxy: observable ? true : null };
    }
  }
  assert.fail('warm-up pipeline/allocations did not settle in ' + warmLimit + ' frames');
}
function pixelsOf(engine, w, h) {
  const rgba = engine.renderer.readPixels();
  assert.equal(rgba.byteLength, 4 * w * h, 'unexpected framebuffer dimensions');
  // Normalized probes also work for the separate high-resolution reference.
  const rgb = Buffer.alloc(64 * 36 * 3);
  let min = 255, max = 0;
  for (let y = 0; y < 36; y++) for (let x = 0; x < 64; x++) {
    const offset = 4 * (Math.floor((y + .5) * h / 36) * w + Math.floor((x + .5) * w / 64));
    const output = 3 * (y * 64 + x);
    for (let ch = 0; ch < 3; ch++) rgb[output + ch] = rgba[offset + ch];
    const luma = (rgba[offset] * .2126 + rgba[offset + 1] * .7152 + rgba[offset + 2] * .0722);
    min = Math.min(min, luma); max = Math.max(max, luma);
  }
  assert.ok(max - min > 10, 'frame lacks scene detail');
  return rgb;
}
function delta(a, b) {
  assert.equal(a.length, b.length);
  let total = 0, max = 0, changed = 0;
  for (let i = 0; i < a.length; i++) {
    const d = Math.abs(a[i] - b[i]);
    total += d; max = Math.max(max, d); changed += d > 0;
  }
  return { mae: total / a.length, max, changedFraction: changed / a.length };
}
async function pictures(dir, e, model, workload, stylesSeen) {
  const result = {};
  for (const style of styles) {
    const warmed = await warmStyle(e, model, stylesSeen, style);
    const captures = [];
    let previous;
    const capture = async (label, frame, edit, w = width, h = height, png = true) => {
      model.pose(frame, e.camera);
      edit?.();
      await runFrames(e, 1);
      const rgb = pixelsOf(e, w, h);
      const stem = [workload, style, label].join('-');
      if (png) e.writePng(join(dir, stem + '.png'));
      writeFileSync(join(dir, stem + '.rgb'), rgb);
      const baseline = args.compare ? delta(rgb, readFileSync(join(args.compare, stem + '.rgb'))) : null;
      const record = { label, frame, size: [w, h], sample: [64, 36],
        sha256: createHash('sha256').update(rgb).digest('hex'),
        previous: previous ? delta(rgb, previous) : null, baseline };
      previous = rgb; captures.push(record);
      return rgb;
    };
    const still = await capture('still', 0);
    await capture('still-repeat', 0, null, width, height, false);
    for (let i = 44; i < 56; i++) await capture('travel-' + i, i, null, width, height, i === 44 || i === 55);
    await capture('zoom', 55, () => { e.camera.fov = 38; e.camera.updateProjectionMatrix(); });
    model.camera.fov = 57; model.camera.updateProjectionMatrix();
    e.camera = model.cutCamera;
    await capture('cut', 135);
    await capture('teleport', 135, () => model.flyer.position.set(.25, 2.4, -13));
    e.renderer.setSize(width / 2, height / 2, false);
    e.camera.aspect = width / height; e.camera.updateProjectionMatrix();
    await capture('resize', 135, null, width / 2, height / 2);
    e.renderer.setSize(width, height, false);
    e.camera = model.camera;
    await capture('restore', 0);
    assert.ok(captures.some(c => c.previous?.mae > .25), 'motion did not change sampled pixels');
    result[style] = { warmed, captures, still: createHash('sha256').update(still).digest('hex') };
    if (maxMae != null) for (const c of captures)
      assert.ok(c.baseline.mae <= maxMae, workload + '/' + style + '/' + c.label + ' RGB MAE ' + c.baseline.mae);
  }
  assert.equal(new Set(Object.values(result).map(x => x.still)).size, styles.length, 'material directions produce identical RGB probes');
  json(dir, workload + '-picture.json', result);
}
await captureRun(out, async dir => {
  for (const workload of workloads) {
    const start = performance.now(), model = fixture(workload), fixtureReady = performance.now();
    const e = createEngine({ scene: model.scene, camera: model.camera, width, height, headless: true,
      saveDir: join(dir, 'saves-' + workload), adaptiveResolution: false, antialias: true, autoExposure: false, ao: false,
      quality: { preset, upscaler: 'off', ddgi: false, rt: false, log: false } });
    try {
      const created = performance.now();
      await e.start();
      const running = performance.now();
      await runFrames(e, 1);
      const first = performance.now();
      const q = e.quality?.describe?.();
      const draws = size(e.renderer);
      const target = e.quality?.scenePass?.renderTarget;
      if (draws) assert.deepEqual(draws, [width, height]);
      const stylesSeen = new Set();
      const results = {
        workload, treesPerGroup: model.treeCount, transparencyLayers: model.layers,
        cold: { proceduralBuildMs: fixtureReady - start, createMs: created - fixtureReady,
          startMs: running - created, firstScriptedStepMs: first - running, totalFromFixtureMs: first - start,
          processCold: workload === workloads[0], note: 'includes first explicit stepped frame, start() may prepare or draw before it' },
        adapter: e.quality?.caps?.adapter ?? null, path: q?.path ?? null,
        outputSize: draws, internalSize: target ? [target.width, target.height] : null,
        internalSizeSource: 'scene pass render target after first scripted step',
        segments: [],
      };
      if (mode !== 'picture') {
        for (let round = 0; round < rounds; round++) {
          // Rotate style order to spread systematic order effects across rounds.
          for (let offset = 0; offset < styles.length; offset++) {
            const style = styles[(round + offset) % styles.length];
            const warmed = await warmStyle(e, model, stylesSeen, style);
            const before = native.queryVideoMemory?.() ?? null;
            const meter = steppedMeter(e);
            for (let i = 0; i < frames; i++) {
              const frameStart = performance.now();
              model.pose(i);
              const submitStart = performance.now();
              await runFrames(e, 1);
              meter.take(i, frameStart, submitStart, performance.now());
            }
            const sample = meter.finish();
            const after = native.queryVideoMemory?.() ?? null;
            sample.resource.dxgiEndpointUsageMB = [before?.usageMB ?? null, after?.usageMB ?? null];
            sample.resource.dxgiEndpointBudgetMB = [before?.budgetMB ?? null, after?.budgetMB ?? null];
            results.segments.push({ round, style, warmed, end: signal(e), ...sample });
            assert.equal(sample.count, frames);
            assert.equal(sample.resource.aliasViolations, 0, 'render-graph alias violations');
          }
        }
      }
      json(dir, workload + '-perf.json', results);
      if (mode !== 'perf') await pictures(dir, e, model, workload, stylesSeen);
    } finally {
      await e.dispose();
      model.clean();
    }
  }
  json(dir, 'manifest.json', manifest);
}, { compare: args.compare });

function steppedMeter(engine, budgetMs = 1000 / 60) {
  const submit = [], full = [], gpu = [];
  const cpu = process.cpuUsage();
  let firstMiss = null, misses = 0, previous, observationMs = 0;
  let trackedPeakMB = null, aliasViolations = null;
  const peak = (prior, value) => Number.isFinite(value) ? Math.max(prior ?? value, value) : prior;
  function take(index, frameStart, submitStart, end) {
    const interval = end - (previous ?? frameStart);
    previous = end;
    full.push(interval);
    submit.push(end - submitStart);
    if (interval > budgetMs) { firstMiss ??= { index, intervalMs: interval }; misses++; }
    const frame = engine.renderer?.frame?.describe?.();
    if (Number.isFinite(frame?.gpuMs) && frame.gpuMs > 0) gpu.push(frame.gpuMs);
    const m = frame?.memory;
    if (m) {
      trackedPeakMB = peak(trackedPeakMB, m.renderTargetMB + m.textureMB + m.bufferMB);
      aliasViolations = peak(aliasViolations, m.aliasViolations);
    }
    observationMs += performance.now() - end;
  }
  function finish() {
    const q = values => {
      const sorted = [...values].sort((a, b) => a - b);
      return Object.fromEntries([50, 95, 99].map(p => ['p' + p, sorted[Math.ceil(p / 100 * sorted.length) - 1] ?? null]));
    };
    const proc = process.cpuUsage(cpu);
    return {
      count: full.length, submitWallMs: q(submit), steppedFrameIntervalMs: q(full),
      gpuMs: q(gpu), gpuSamples: gpu.length, gpuMissing: full.length - gpu.length,
      gpuAlignment: 'latest resolved whole-frame timestamp, roughly two frames delayed on current Native; timestamp identity unavailable',
      presentIntervalMs: null, presentReason: 'headless stepping has no swapchain',
      processCpuMsPerFrame: (proc.user + proc.system) / 1000 / full.length,
      resource: { trackedPeakMB, aliasViolations, residencyPeakMB: null },
      observationMs, budgetMs, missedFraction: misses / full.length, firstMiss,
    };
  }
  return { take, finish };
}

