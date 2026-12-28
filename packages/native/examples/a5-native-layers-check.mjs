#!/usr/bin/env node
// Verifies 4.0 A5 three-layer decomposition of packages/native:
//   1. Static transitive dependency graph isolation (host / backend / gi-passes / quality).
//   2. Layer entry exports and package.json subpath exports map.
//   3. Pluggable GI pass registry lifecycle, experimental opt-in, custom pass hot-mount, and guards.
//   4. quality.js:83 defaultRays literal invariant, backend defaultRays, Quality custom giPass, and A2 Render Profile compatibility.
import '../src/register.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const NATIVE_ROOT = resolve(HERE, '..');
const SRC_ROOT = resolve(NATIVE_ROOT, 'src');

const results = [];
async function check(label, fn) {
  try {
    await fn();
    results.push({ label, ok: true });
    console.log(`PASS: ${label}`);
  } catch (err) {
    results.push({ label, ok: false, error: err?.message || String(err) });
    console.error(`FAIL: ${label} -> ${err?.message || String(err)}`);
  }
}

function collectLocalImports(absFile) {
  const txt = readFileSync(absFile, 'utf8');
  // Strip single-line and block comments so commented examples are ignored.
  const stripped = txt
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:\\])\/\/[^\n]*/g, '$1');
  const out = [];
  const re = /(?:import|export)\s+(?:[^'"()]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const m of stripped.matchAll(re)) {
    const spec = m[1] || m[2];
    if (!spec) continue;
    out.push(spec);
  }
  return out;
}

function transitiveSrcDeps(entryRel) {
  const startAbs = resolve(SRC_ROOT, entryRel);
  assert.ok(existsSync(startAbs), `missing layer entry: packages/native/src/${entryRel}`);
  const visited = new Set();
  const externalSpecs = new Set();
  const queue = [startAbs];
  while (queue.length > 0) {
    const cur = queue.shift();
    const rel = relative(SRC_ROOT, cur).replace(/\\/g, '/');
    if (visited.has(rel)) continue;
    visited.add(rel);
    if (!existsSync(cur)) continue;
    for (const spec of collectLocalImports(cur)) {
      if (spec.startsWith('.')) {
        const nextAbs = resolve(dirname(cur), spec);
        const nextRel = relative(SRC_ROOT, nextAbs).replace(/\\/g, '/');
        if (!nextRel.startsWith('..')) queue.push(nextAbs);
        else externalSpecs.add(nextRel);
      } else {
        externalSpecs.add(spec);
      }
    }
  }
  return { srcFiles: [...visited].sort(), externalSpecs: [...externalSpecs].sort() };
}

// 1. Package exports map
await check('package.json defines A5 subpath exports (./host, ./backend, ./gi, ./gi/registry)', () => {
  const pkg = JSON.parse(readFileSync(resolve(NATIVE_ROOT, 'package.json'), 'utf8'));
  assert.ok(pkg.exports && typeof pkg.exports === 'object', 'packages/native/package.json must define "exports"');
  assert.equal(pkg.exports['./host'], './src/host/index.js');
  assert.equal(pkg.exports['./backend'], './src/backend/index.js');
  assert.equal(pkg.exports['./gi'], './src/gi/index.js');
  assert.equal(pkg.exports['./gi/registry'], './src/gi/registry.js');
});

// 2. Static transitive dependency isolation checks
await check('Layer 1 host/index.js has zero backend, quality, or GI pass dependencies', () => {
  const { srcFiles } = transitiveSrcDeps('host/index.js');
  const forbidden = /(?:^|\/)(?:NativeBackend\.js|NativeRenderer\.js|quality\.js|restir\.js|pathtrace\.js|radianceCache\.js|lightmapSpike\.js)$|^(?:backend|gi|wheels)\//;
  const leaks = srcFiles.filter(f => forbidden.test(f));
  assert.deepEqual(leaks, [], `host/index.js leaked forbidden rendering/GI dependencies: ${leaks.join(', ')}`);
});

await check('Layer 2 backend/index.js has zero quality or GI pass algorithm dependencies', () => {
  const { srcFiles } = transitiveSrcDeps('backend/index.js');
  const forbidden = /(?:^|\/)(?:quality\.js|restir\.js|pathtrace\.js|radianceCache\.js|lightmapSpike\.js)$|^(?:gi|wheels)\//;
  // Backend dispatch uses the registry and lazy loader, never the GI algorithms.
  const dispatch = new Set(['gi/registry.js', 'gi/rtLoader.js']);
  const leaks = srcFiles.filter(f => forbidden.test(f) && !dispatch.has(f));
  assert.deepEqual(leaks, [], `backend/index.js leaked forbidden quality/GI dependencies: ${leaks.join(', ')}`);
});

await check('Layer 3 gi/registry.js has zero host, backend, or engine dependencies', () => {
  const { srcFiles, externalSpecs } = transitiveSrcDeps('gi/registry.js');
  assert.deepEqual(srcFiles, ['gi/registry.js'], `gi/registry.js must have no internal src dependencies, got: ${srcFiles.join(', ')}`);
  assert.deepEqual(externalSpecs, [], `gi/registry.js must have zero external dependencies, got: ${externalSpecs.join(', ')}`);
});

await check('Quality uses the registry without eagerly loading native-rt', () => {
  const qImports = collectLocalImports(resolve(SRC_ROOT, 'quality.js'));
  assert.ok(qImports.includes('./gi/registry.js'));
  const { srcFiles, externalSpecs } = transitiveSrcDeps('quality.js');
  assert.ok(!srcFiles.includes('gi/index.js'), 'the public barrel registers optional RT on import');
  assert.ok(!externalSpecs.some(s => s.includes('native-rt')), 'heavy RT must stay lazy');
  const directGi = qImports.filter(s => /(?:restir|rtGI|ddgi|pathtrace|radianceCache|lightmapSpike)\.js$/.test(s));
  assert.deepEqual(directGi, [], `quality.js still directly imports GI passes: ${directGi.join(', ')}`);
});

// 3. Layer 1 & Layer 2 runtime export surfaces
await check('Layer 1 host/index.js exports all expected host shell symbols', async () => {
  const host = await import('../src/host/index.js');
  const expected = [
    'createNativeHost', 'WebWorkerShim', 'FsSaveStore', 'gameDir',
    'createNativeUIHost', 'makeFileStorage', 'sdlDevices', 'addonKeyLayout',
    'NativeGpuTimer', 'createFaults', 'startDevBridge', 'NativeHot',
  ];
  for (const name of expected) {
    assert.ok(name in host && host[name] !== undefined, `host/index.js missing export: ${name}`);
  }
});

await check('Layer 2 backend/index.js exports all expected backend symbols and defaultRays() === false', async () => {
  const backend = await import('../src/backend/index.js');
  const expected = [
    'NativeRenderer', 'NativeBackend', 'routeWindowEvent', 'CommandStream',
    'HLSLNodeBuilder', 'NativeLighting', 'NativeFrameGen',
    'getRTUniforms', 'rtSegmentShadow', 'updateRaytracingScene', 'disposeRaytracing', 'defaultRays',
  ];
  for (const name of expected) {
    assert.ok(name in backend && backend[name] !== undefined, `backend/index.js missing export: ${name}`);
  }
  assert.equal(backend.defaultRays(), false);
});

// 4. Layer 3 GI pass registry lifecycle, experimental opt-in, custom pass, and security guards
await check('Layer 3 gi/index.js registers mainline passes by default and keeps experimental passes opt-in', async () => {
  const gi = await import('../src/gi/index.js');
  for (const id of ['rtgi', 'ddgi', 'restir']) {
    assert.equal(gi.hasGiPass(id), true, `mainline pass '${id}' should be registered by default`);
    const spec = gi.getGiPass(id);
    assert.ok(spec && spec.id === id && spec.experimental === false && typeof spec.create === 'function');
    assert.equal(Object.isFrozen(spec), true, `getGiPass('${id}') should return a frozen descriptor`);
  }
  for (const id of ['pathtrace', 'radianceCache', 'lightmapSpike']) {
    assert.equal(gi.hasGiPass(id), false, `experimental pass '${id}' must NOT be registered by default`);
    assert.equal(gi.getGiPass(id), null);
  }
  assert.equal(gi.listGiPasses({ experimental: true }).length, 0);
  assert.equal(gi.listGiPasses({ experimental: false }).length, 3);

  // Opt-in experimental registration
  const { registerExperimentalGiPasses } = await import('../src/gi/experimental.js');
  registerExperimentalGiPasses();
  for (const id of ['pathtrace', 'radianceCache', 'lightmapSpike']) {
    assert.equal(gi.hasGiPass(id), true, `experimental pass '${id}' should be visible after registerExperimentalGiPasses()`);
    const spec = gi.getGiPass(id);
    assert.ok(spec && spec.experimental === true && typeof spec.create === 'function');
  }
  assert.equal(gi.listGiPasses({ experimental: true }).length, 3);
  assert.equal(gi.listGiPasses().length, 6);

  // Restore clean mainline baseline via resetGiRegistry + registerBuiltinGiPasses
  gi.resetGiRegistry();
  assert.equal(gi.listGiPasses().length, 0);
  gi.registerBuiltinGiPasses();
  assert.equal(gi.listGiPasses().length, 3);
  assert.equal(gi.hasGiPass('pathtrace'), false);
});

await check('GI registry supports custom pass lifecycle and enforces ID, prototype-key, and duplicate guards', async () => {
  const reg = await import('../src/gi/registry.js');
  const gi = await import('../src/gi/index.js');

  // Prototype keys and invalid IDs rejected
  for (const badId of ['', '   ', null, undefined, 42, '__proto__', 'constructor', 'prototype', 'bad id', '../x']) {
    assert.throws(() => reg.registerGiPass(badId, { create: () => ({}) }), `expected invalid ID ${JSON.stringify(badId)} to throw`);
  }
  // Missing / invalid create factory rejected
  assert.throws(() => reg.registerGiPass('bad-spec', null));
  assert.throws(() => reg.registerGiPass('bad-spec', {}));
  assert.throws(() => reg.registerGiPass('bad-spec', { create: 'nope' }));

  // Custom pass register -> inspect -> create -> duplicate guard -> replace -> unregister
  let created = 0;
  let disposed = 0;
  reg.registerGiPass('mock-gi', {
    stage: 'custom',
    experimental: false,
    requiresRayHardware: false,
    description: 'Unit test mock GI pass',
    create: (opts = {}) => {
      created++;
      return {
        tag: 'mock-v1',
        gain: opts.gain ?? 1,
        dispose() { disposed++; },
      };
    },
  });
  assert.equal(reg.hasGiPass('mock-gi'), true);
  assert.ok(reg.listGiPasses({ stage: 'custom' }).some(p => p.id === 'mock-gi'));
  const inst1 = reg.createGiPass('mock-gi', { gain: 2.5 });
  assert.equal(inst1.tag, 'mock-v1');
  assert.equal(inst1.gain, 2.5);
  assert.equal(created, 1);
  inst1.dispose();
  assert.equal(disposed, 1);

  // Duplicate without replace throws
  assert.throws(() => reg.registerGiPass('mock-gi', { create: () => ({ tag: 'mock-v2' }) }));
  // Duplicate with replace succeeds
  reg.registerGiPass('mock-gi', { stage: 'custom', create: () => ({ tag: 'mock-v2' }) }, { replace: true });
  assert.equal(reg.createGiPass('mock-gi').tag, 'mock-v2');

  // Unregister and unknown create guard
  assert.equal(reg.unregisterGiPass('mock-gi'), true);
  assert.equal(reg.hasGiPass('mock-gi'), false);
  assert.equal(reg.unregisterGiPass('mock-gi'), false);
  assert.throws(() => reg.createGiPass('mock-gi'));

  // Ensure built-ins remain intact
  assert.equal(gi.hasGiPass('rtgi'), true);
  assert.equal(gi.hasGiPass('ddgi'), true);
  assert.equal(gi.hasGiPass('restir'), true);
});

// The public backend and Quality consume the same raster-first choice.
await check('One raster-first policy for backend and Quality', async () => {
  const qMod = await import('../src/quality.js');
  const backend = await import('../src/backend/index.js');
  assert.equal(qMod.defaultRays, backend.defaultRays);
  assert.equal(qMod.defaultRays(), false);
});

await check('Quality mounts, updates, and disposes a custom registered GI pass without modifying host/backend/quality', async () => {
  const THREE = await import('three');
  const { NativeRenderer } = await import('../src/backend/index.js');
  const { Quality } = await import('../src/quality.js');
  const { registerGiPass, unregisterGiPass } = await import('../src/gi/index.js');

  let builds = 0;
  let updates = 0;
  let disposes = 0;
  registerGiPass('a5-mock-pass', {
    stage: 'custom',
    experimental: false,
    requiresRayHardware: false,
    description: 'Headless Quality integration mock GI pass',
    create: () => {
      builds++;
      return {
        update() { updates++; },
        clear() {},
        describe() { return { kind: 'a5-mock-pass', updates }; },
        dispose() { disposes++; },
      };
    },
  });

  const rt = process.argv.includes('--rt');
  const warp = !rt && !process.argv.includes('--hardware');
  const renderer = await new NativeRenderer({ width: 64, height: 64, headless: true, warp }).init();
  try {
    const scene = new THREE.Scene();
    scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x6688aa })));
    const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
    camera.position.set(0, 1, 4);
    camera.lookAt(0, 0, 0);

    const q = new Quality(renderer, { rt, upscaler: 'off', log: false, exposure: { ev100: 0 }, giPass: 'a5-mock-pass' });
    await q.prepare(scene, camera);
    renderer.beginFrame();
    q.render(scene, camera);

    assert.equal(builds, 1, 'custom GI pass factory should run once');
    assert.ok(updates >= 1, 'custom GI pass update() should run during Quality.render');
    assert.equal(q.describe().gi.set, 'a5-mock-pass');
    assert.equal(q.describe().path.path, rt ? 'rays' : 'raster');
    assert.equal(q.ddgiOn, false);
    assert.ok(renderer.engineGI.custom);
    if (!warp) assert.ok(q.caps.rayHardware);

    q.dispose();
    assert.equal(disposes, 1, 'custom GI pass dispose() should run during Quality.dispose');
  } finally {
    unregisterGiPass('a5-mock-pass');
    await renderer.dispose();
  }
});

await check('A2 Render Profiles (unlit-flat & pbr-daylight) remain compatible on native raster baseline', async () => {
  const THREE = await import('three');
  const { createEngine } = await import('../src/engine.js');

  const eUnlit = createEngine({ title: 'a5-unlit', name: 'a5-unlit', width: 64, height: 64, headless: true, warp: true, quality: 'low', renderProfile: 'unlit-flat' });
  try {
    eUnlit.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshBasicMaterial({ color: 0x808080 })));
    await eUnlit.start();
    await (await import('../src/scripted.js')).runFrames(eUnlit, 1);
    const pic = eUnlit.describe('picture').picture;
    assert.equal(pic.profile, 'unlit-flat');
    assert.equal(eUnlit.scene.background, null, 'unlit-flat should leave scene.background null');
    assert.equal(eUnlit.gfx.lights.sun.parent, null, 'unlit-flat should omit default placeholder lights from the scene');
    assert.equal(pic.ao?.on, false, 'unlit-flat should disable AO by default');
    assert.equal(pic.ao?.writer, 'renderProfile:unlit-flat');
    assert.equal(pic.autoExposure?.on, false, 'unlit-flat should disable autoExposure by default');
    assert.equal(pic.autoExposure?.writer, 'renderProfile:unlit-flat');
    assert.equal(eUnlit.quality.describe().exposure.mode, 'off (exposure 1)');
    assert.equal(eUnlit.quality.describe().path.path, 'raster');
    assert.equal(eUnlit.quality.describe().path.requested, 'raster');
  } finally {
    await eUnlit.dispose();
  }

  const eDaylight = createEngine({ title: 'a5-daylight', name: 'a5-daylight', width: 64, height: 64, headless: true, warp: true, quality: 'low', renderProfile: 'pbr-daylight' });
  try {
    eDaylight.scene.add(new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x808080 })));
    await eDaylight.start();
    await (await import('../src/scripted.js')).runFrames(eDaylight, 1);
    const pic = eDaylight.describe('picture').picture;
    assert.equal(pic.profile, 'pbr-daylight');
    assert.equal(pic.toneMapping, 'neutral');
    const { sun } = eDaylight._renderProfile;
    assert.ok(eDaylight.scene.environment?.userData.managedDaylight);
    assert.equal(eDaylight.scene.background, eDaylight.scene.environment);
    assert.ok(eDaylight.scene.backgroundNode?.isNode);
    assert.equal(eDaylight.gfx.lights.sun.intensity, sun.intensity);
    assert.equal(eDaylight.quality.describe().exposure.compensation, 0.5);
    assert.equal(eDaylight.gfx.lights.sun.parent, eDaylight.scene, 'pbr-daylight should mount daylight sun on the scene');
    assert.equal(pic.ao?.on, true, 'pbr-daylight should enable AO by default');
    assert.equal(pic.autoExposure?.on, true, 'pbr-daylight should enable autoExposure by default');
    assert.equal(eDaylight.quality.describe().exposure.mode, 'auto');
    assert.equal(eDaylight.quality.describe().path.path, 'raster');
    assert.equal(eDaylight.quality.describe().path.requested, 'raster');
  } finally {
    await eDaylight.dispose();
  }
});

const passed = results.filter(r => r.ok).length;
const failed = results.length - passed;
console.log(`\nA5 native layers check: ${passed}/${results.length} passed, ${failed} failed`);
if (failed > 0) process.exit(1);
