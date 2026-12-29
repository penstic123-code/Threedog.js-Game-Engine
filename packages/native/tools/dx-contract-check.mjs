#!/usr/bin/env node
// Unified Batch 01 Native DX contract check (01a-01e).
// Default mode runs zero-GPU checks: package entry & external resolution, RPC registry vs TS union parity,
// tsc positive/negative type tests, real describe.add cleanup, truthful describeCapabilities across 5 snapshots,
// and dependency/load-vs-mount contract checks.
// Pass --live to also run a real Native engine + devBridge RPC check (skips explicitly if addon/GPU is unavailable).
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const args = process.argv.slice(2);
const LIVE = args.includes('--live');
const WARP = args.includes('--warp');
const RASTER_ONLY = args.includes('--raster-only');

const nativeDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(nativeDir, '../..');
const nativePkgPath = join(nativeDir, 'package.json');
const indexJsPath = join(nativeDir, 'src/index.js');
const indexDtsPath = join(nativeDir, 'src/index.d.ts');
const capsJsPath = join(nativeDir, 'src/capabilities.js');
const engineJsPath = join(nativeDir, 'src/engine.js');
const tscBin = join(repoRoot, 'node_modules/typescript/bin/tsc');

const results = [];
let failed = 0;

async function check(id, label, fn) {
  const t0 = performance.now();
  try {
    const detail = await fn();
    if (detail?.skip) return skip(id, label, detail.skip);
    const ms = Math.round(performance.now() - t0);
    results.push({ id, label, status: 'PASS', ms, detail: detail || '' });
    console.log(`[PASS] ${id} ${label}${detail ? ` — ${detail}` : ''} (${ms}ms)`);
  } catch (err) {
    failed++;
    const ms = Math.round(performance.now() - t0);
    const msg = err?.message || String(err);
    results.push({ id, label, status: 'FAIL', ms, detail: msg });
    console.error(`[FAIL] ${id} ${label} (${ms}ms)\n  ${msg}`);
  }
}

function skip(id, label, reason) {
  results.push({ id, label, status: 'SKIP', ms: 0, detail: reason });
  console.log(`[SKIP] ${id} ${label} — ${reason}`);
}

function runNode(code, cwd, extraEnv = {}) {
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    timeout: 30000,
  });
  return r;
}

// Import capabilities.js directly (pure JS, zero GPU).
const { describeCapabilities } = await import(pathToFileURL(capsJsPath).href);

// ============================================================================
// 01a: Canonical package name (`threedog-native`), alias retention, fresh-process imports
// ============================================================================
await check('01a.1', 'Canonical entry matches package.json name in code, types, and capabilities', () => {
  const pkg = JSON.parse(readFileSync(nativePkgPath, 'utf8'));
  assert.equal(pkg.name, 'threedog-native');
  const snap = describeCapabilities({});
  assert.equal(snap.entry, 'threedog-native', `capabilities.entry should be 'threedog-native', got ${JSON.stringify(snap.entry)}`);
  assert.ok(
    snap.workflow?.devBridge?.client?.includes("'threedog-native/client'"),
    `devBridge.client should import from 'threedog-native/client', got ${JSON.stringify(snap.workflow?.devBridge?.client)}`,
  );
  assert.ok(
    !snap.workflow?.devBridge?.client?.includes('@threedog/native'),
    `devBridge.client must not advertise '@threedog/native' as canonical entry`,
  );
  for (const [label, file] of [
    ['src/index.js', indexJsPath],
    ['src/index.d.ts', indexDtsPath],
    ['src/capabilities.js', capsJsPath],
    ['src/engine.js', engineJsPath],
  ]) {
    const src = readFileSync(file, 'utf8');
    assert.ok(
      !src.includes('@threedog/native'),
      `${label} still contains '@threedog/native' instead of canonical 'threedog-native'`,
    );
  }
  const hooksSrc = readFileSync(join(nativeDir, 'src/three-src-hooks.mjs'), 'utf8');
  assert.ok(hooksSrc.includes("'@threedog/native'"), 'three-src-hooks.mjs must keep @threedog/native registered alias');
  return 'entry=threedog-native, alias preserved in hooks';
});

await check('01a.2', 'Fresh Node process inside packages/native imports threedog-native without register', () => {
  const code = `
    const t0 = performance.now();
    const m = await import('threedog-native');
    const ms = Math.round(performance.now() - t0);
    const { default: assert } = await import('node:assert/strict');
    const core = await import('threedog');
    const synth = await import('@threedog/synth');
    assert.equal(core.ease('linear')(0.5), 0.5);
    assert.equal(core.sampleGrid([1, 1, 1, 1], { width: 2, height: 2, cellSize: 1 })(0, 0), 1);
    assert.ok(synth.synthSfxSamples(synth.listSfxPresets()[0]).samples instanceof Float32Array);
    const alias = await import('@threedog/native');
    console.log(JSON.stringify({
      ms,
      sameAlias: m === alias,
      hasCreateEngine: typeof m.createEngine === 'function',
      hasTHREE: !!m.THREE,
      hasTSL: !!m.TSL,
      hasConnect: typeof m.connect === 'function',
      hasSky: typeof m.sky === 'function',
      hasVegetation: typeof m.vegetation === 'function',
      exportCount: Object.keys(m).length,
    }));
  `;
  const r = runNode(code, nativeDir);
  assert.equal(r.status, 0, `in-package import failed (exit ${r.status}): ${r.stderr || r.stdout}`);
  const info = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.equal(info.hasCreateEngine, true);
  assert.equal(info.hasTHREE, true);
  assert.equal(info.hasTSL, true);
  assert.equal(info.hasConnect, false);
  assert.equal(info.hasSky, false);
  assert.equal(info.hasVegetation, false);
  assert.equal(info.sameAlias, true, '@threedog/native alias should resolve to same module after auto-registration');
  return `${info.exportCount} exports in ${info.ms}ms`;
});

await check('01a.core', 'External starter, offline guide and lean entry agree without directory links', async () => {
  const cwd = mkdtempSync(join(tmpdir(), 'threedog-starter-'));
  const cli = join(nativeDir, 'bin', 'threedog-native.mjs');
  const run = (...args) => spawnSync(process.execPath, [cli, ...args], { cwd, encoding: 'utf8', timeout: 60000 });
  try {
    const result = run('--schema');
    assert.equal(result.status, 0, result.stderr);
    const schema = JSON.parse(result.stdout);
    assert.deepEqual(schema.chain.post, describeCapabilities(null).chain.post);
    for (const name of ['step', 'checkSave', 'checkSkip']) {
      const help = schema.chain.dev[name];
      assert.match(help, /tools:true/);
      if (name !== 'step') assert.match(help, /state:true/);
    }
    assert.match(schema.chain.dev.checkSkip, /advanced/);
    for (const key of ['quality', 'renderProfile', 'renderProfile.custom.toneMapping']) {
      const result = run('--schema', key);
      assert.equal(result.status, 0, result.stderr);
      assert.deepEqual(JSON.parse(result.stdout), key.split('.').reduce((v, k) => v[k], schema.chain));
    }
    for (const [name, field] of [['engine.gfx.mesh','material.vertexColors'], ['mergeColored','geometry.mergeColored'], ['bakeVertexAO','geometry.bakeVertexAO'], ['loft','geometry.loft'], ['runGame','launch'], ['runFrames','chain.input.sequence'], ['engine.gfx.applyEffects','material.effects']]) {
      const lookup = JSON.parse(run('--schema', name).stdout);
      assert.equal(lookup.symbol, name);
      assert.ok(lookup.matches[field].includes(name));
      for (const [path, text] of Object.entries(lookup.matches)) {
        assert.equal(JSON.parse(run('--schema', path).stdout), text, name + ' via ' + path);
      }
    }
    const rpc = JSON.parse(run('--schema', 'input.sequence').stdout);
    assert.equal(rpc.name, 'input.sequence');
    assert.match(rpc.host, /Native --dev session/);
    const rigid = JSON.parse(run('--schema', 'modules.rigid').stdout);
    assert.equal(rigid.import, "import { rigid } from 'threedog';");
    assert.deepEqual(rigid.prerequisites, ['colliders']);
    assert.deepEqual(rigid.options, { streaming: true });
    assert.ok(rigid.names.includes('addWheeled'));
    const cast = JSON.parse(run('--schema', 'modules.characters').stdout);
    assert.deepEqual(cast.prerequisites, ['world']);
    assert.deepEqual(cast.options, { streaming: true, gameplay: true });
    const draw = JSON.parse(run('--schema', 'modules.weatherDraw').stdout);
    assert.equal(draw.import, "import { weather } from '@threedog/kits/open-world';");
    assert.deepEqual(draw.factoryModules, ['weather', 'weatherDraw']);
    assert.deepEqual(draw.prerequisites, []);
    const { metadata } = await import('threedog/metadata');
    for (const id of ['water', 'terrain', 'terrainDraw', 'vegetation', 'vegetationDraw']) {
      const detail = JSON.parse(run('--schema', 'modules.' + id).stdout);
      assert.equal(detail.mount, metadata.modules[id].mount, id);
      assert.deepEqual(detail.guards, metadata.modules[id].guards, id);
    }
    assert.match(run('--schema', 'unknown').stderr, /quality.*renderProfile/);
    assert.equal(run('--schema', 'renderProfile.profiles.pbr-daylight.antialias').status, 1);
    const { resolveRenderProfile } = await import(pathToFileURL(join(nativeDir, '../engine/render/renderProfile.js')).href);
    for (const renderProfile of Object.values(schema.chain.renderProfile.profiles)) {
      const resolved = resolveRenderProfile({ renderProfile }, {});
      assert.deepEqual(resolved.toneMapping, renderProfile.toneMapping);
    }
    const scene = { sun: { direction: [0, 1, 0] }, ambient: { intensity: 0 }, fog: { near: 0, far: 10, color: 0 } };
    const world = resolveRenderProfile({ renderProfile: scene }, {});
    scene.sun.direction[1] = 0;
    scene.ambient.intensity = 1;
    assert.deepEqual(world.sun.direction, [0, 1, 0]);
    assert.equal(world.ambient.intensity, 0);
    assert.match(schema.chain.renderProfile.world, /direction/);
    for (const renderProfile of [scene, { ambient: { intensity: -1 } }, { sun: { color: 0xffffff + 1 } },
      { fog: { near: 1, far: 1, color: 0 } }, { ambient: { colour: 0 } }, { lighting: 'none', sun: {} }]) {
      assert.throws(() => resolveRenderProfile({ renderProfile }, {}), /renderProfile/);
    }
    const example = run('--schema', 'post.example');
    assert.equal(example.status, 0, example.stderr);
    assert.equal(JSON.parse(example.stdout), schema.chain.post.example);
    assert.equal(run('--schema', '__proto__').status, 1);
    assert.equal(run('--schema', 'post.missing').status, 1);
    mkdirSync(join(cwd, 'empty'));
    assert.equal(run('--init', 'empty').status, 0);
    assert.ok(existsSync(join(cwd, 'empty', 'package.json')));
    mkdirSync(join(cwd, 'occupied'));
    writeFileSync(join(cwd, 'occupied', 'notes.txt'), 'keep');
    assert.notEqual(run('--init', 'occupied').status, 0);
    assert.equal(readFileSync(join(cwd, 'occupied', 'notes.txt'), 'utf8'), 'keep');
    assert.ok(!existsSync(join(cwd, 'occupied', 'main.mjs')));
    const created = run('--init', 'game');
    assert.equal(created.status, 0, created.stderr);
    const file = join(cwd, 'game/main.mjs');
    const template = readFileSync(file, 'utf8');
    assert.ok(template.includes('threedog-native/core'));
    const id = src => src.match(/saveKey: "([a-f0-9-]{36})"/)?.[1];
    assert.ok(id(template));
    assert.notEqual(id(template), id(readFileSync(join(cwd, 'empty/main.mjs'), 'utf8')));
    const agentsMd = readFileSync(join(cwd, 'game/AGENTS.md'), 'utf8');
    assert.ok(agentsMd.trim().length > 0 && agentsMd.includes('main.mjs'), 'generated AGENTS.md must be non-empty and reference main.mjs');
    const topics = new Set();
    function verifyTopics(source, names) {
      assert.ok(names.length, source + ' must advertise a schema topic');
      for (const topic of names) {
        if (topics.has(topic)) continue;
        const res = run('--schema', topic);
        assert.equal(res.status, 0, source + ' schema topic "' + topic + '" failed: ' + res.stderr);
        topics.add(topic);
      }
    }
    for (const [source, text] of [['AGENTS.md', agentsMd], ['main.mjs', template], ['--init', created.stdout]]) {
      verifyTopics(source, [...text.matchAll(/(?:schema --|--schema) ([\w-]+(?:\.[\w-]+)*)/g)].map(m => m[1]));
    }
    assert.ok(template.includes('gfx.mesh(') && template.includes('gfx.terms.overrideDiffuseResponse('));
    writeFileSync(join(cwd, 'probe.mjs'), "console.log('stdout-ok')");
    const guide = run('probe.mjs', '--shot');
    assert.equal(guide.status, 0, guide.stderr);
    assert.equal(guide.stdout.trim(), 'stdout-ok');
    if (process.env.THREEDOG_NATIVE_GUIDE !== '0') {
      const guideLine = guide.stderr.split(/\r?\n/).find(l => l.includes('--schema'));
      assert.ok(guideLine, `expected --schema guide line on stderr, got: ${guide.stderr}`);
      const guideTopics = guideLine.split('--schema')[1].split('|').map(s => s.trim()).filter(Boolean);
      verifyTopics('startup guide', guideTopics);
      const quiet = spawnSync(process.execPath, [cli, 'probe.mjs', '--shot'], {
        cwd,
        env: { ...process.env, THREEDOG_NATIVE_GUIDE: '0' },
        encoding: 'utf8',
        timeout: 60000,
      });
      assert.equal(quiet.status, 0, quiet.stderr);
      assert.ok(!quiet.stderr.includes('--schema'), `THREEDOG_NATIVE_GUIDE=0 should silence guide, got: ${quiet.stderr}`);
      assert.ok(schema.chain.start.includes('runGame('));
      assert.ok(schema.chain.post.add && schema.chain.post.depth);
    }
    assert.notEqual(run('--init', 'game').status, 0);
    assert.equal(readFileSync(file, 'utf8'), template);
    writeFileSync(join(cwd, 'game', 'module-types.mjs'), `
import { createEngine } from 'threedog-native/core';
import { runGame } from 'threedog-native';
const e = createEngine();
if (e.has('terrainDraw')) e.gfx.terrain?.recolor({});
// @ts-expect-error generator belongs to the terrain data module
e.gfx.terrain?.generator;
runGame({}, engine => {
  if (engine.has('sky')) engine.gfx.sky?.set({starDensity: 0.008});
  // @ts-expect-error a module name is a string
  engine.unuse(42);
});
`);
    const types = spawnSync(process.execPath, [tscBin, '-p', 'game/jsconfig.json', '--noEmit'], { cwd, encoding: 'utf8', timeout: 60000 });
    assert.equal(types.status, 0, types.stdout + types.stderr);
    const probe = run('--input-type=module', '-e', `
      import assert from 'node:assert/strict';
      import { registerHooks } from 'node:module';
      const optional = new Set();
      registerHooks({ resolve(id, ctx, next) {
        if (id.startsWith('@threedog/')) optional.add(id);
        return next(id, ctx);
      } });
      const lean = await import('threedog-native/core');
      assert.equal(optional.size, 0);
      const three = await import('three');
      assert.equal(lean.THREE.Mesh, three.Mesh);
      const full = await import('threedog-native');
      assert.equal(lean.createEngine, full.createEngine);
      assert.equal(typeof lean.runGame, 'function');
      assert.equal(lean.runGame, full.runGame);
      assert.equal(lean.THREE.Mesh, full.THREE.Mesh);
      assert.equal(optional.size, 0);
      assert.equal(typeof (await import('@threedog/flora')).createTree, 'function');
    `);
    assert.equal(probe.status, 0, probe.stderr);
    return 'external project typechecks, no eager optional packs or duplicate Three.js';
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

await check('01a.3', 'Fresh Node process from external linked game imports threedog-native without register', () => {
  const extDir = mkdtempSync(join(tmpdir(), 'threedog-01a-ext-'));
  try {
    writeFileSync(join(extDir, 'package.json'), JSON.stringify({
      name: 'ext-native-game-test',
      private: true,
      type: 'module',
      dependencies: { 'threedog-native': `file:${nativeDir}` },
    }, null, 2));
    mkdirSync(join(extDir, 'node_modules'), { recursive: true });
    symlinkSync(nativeDir, join(extDir, 'node_modules', 'threedog-native'), process.platform === 'win32' ? 'junction' : 'dir');

    const code = `
      const t0 = performance.now();
      const m = await import('threedog-native');
      const ms = Math.round(performance.now() - t0);
      const alias = await import('@threedog/native');
      console.log(JSON.stringify({
        ms,
        sameAlias: m === alias,
        hasCreateEngine: typeof m.createEngine === 'function',
        hasSky: typeof m.sky === 'function',
        hasVegetation: typeof m.vegetation === 'function',
        hasConnect: typeof m.connect === 'function',
      }));
    `;
    const r = runNode(code, extDir);
    assert.equal(r.status, 0, `external linked import failed (exit ${r.status}): ${r.stderr || r.stdout}`);
    const info = JSON.parse(r.stdout.trim().split('\n').at(-1));
    assert.equal(info.hasCreateEngine, true);
    assert.equal(info.hasSky, false);
    assert.equal(info.hasVegetation, false);
    assert.equal(info.hasConnect, false);
    assert.equal(info.sameAlias, true);

    // Counterexample: importing unregistered @threedog/native first in a brand-new external process fails.
    const bad = runNode(`await import('@threedog/native');`, extDir);
    assert.notEqual(bad.status, 0, 'unregistered @threedog/native should not resolve in external game without package link');
    return `external linked ok in ${info.ms}ms; unregistered alias properly rejected`;
  } finally {
    rmSync(extDir, { recursive: true, force: true });
  }
});

// ============================================================================
// 01b: RPC registry single source of truth, static subset, BuiltinRpcMethod TS union parity
// ============================================================================
let registeredMethods = null;
await check('01b.1', 'Collect actual registered RPC methods via createControlRegistry (zero GPU)', async () => {
  const { checkControlSchema } = await import('./control-schema.mjs');
  registeredMethods = await checkControlSchema();

  for (const required of ['capture.debugViews', 'capture.frame', 'capture.diagnose', 'profiler.gpu', 'profiler.passes', 'scene.statistics', 'engine.capabilities']) {
    assert.ok(registeredMethods.has(required), `expected registered RPC method ${required}`);
  }
  for (const stale of ['capture.debugView', 'capture.screenshot', 'scene.tree', 'scene.set']) {
    assert.ok(!registeredMethods.has(stale), `stale RPC method ${stale} should not exist in registry`);
  }
  return `${registeredMethods.size} registered methods`;
});

await check('01b.2', 'BuiltinRpcMethod in src/index.d.ts matches registered RPC set exactly', () => {
  assert.ok(registeredMethods && registeredMethods.size > 0, 'registeredMethods must be populated');
  const dts = readFileSync(indexDtsPath, 'utf8');
  assert.match(dts, /export type BuiltinRpcMethod = keyof BuiltinRpcParams;/);
  const generated = readFileSync(join(nativeDir, 'src/control.generated.d.ts'), 'utf8');
  const typedNames = new Set([...generated.matchAll(/^  '([^']+)':/gm)].map(x => x[1]));
  const missing = [...registeredMethods].filter(n => !typedNames.has(n)).sort();
  const extra = [...typedNames].filter(n => !registeredMethods.has(n)).sort();
  assert.deepEqual(missing, [], `BuiltinRpcMethod missing registered methods: ${missing.join(', ')}`);
  assert.deepEqual(extra, [], `BuiltinRpcMethod contains unregistered methods: ${extra.join(', ')}`);
  return `exact parity (${typedNames.size} methods)`;
});

await check('01b.3', 'capabilities.js uses live reg.listMethods() at runtime and verified subset when static', () => {
  assert.ok(registeredMethods && registeredMethods.size > 0, 'registeredMethods must be populated');
  const staticSnap = describeCapabilities({});
  const staticRpc = staticSnap.workflow?.devBridge?.rpc ?? [];
  assert.ok(Array.isArray(staticRpc) && staticRpc.length > 0, 'static rpc subset should be non-empty');
  for (const name of staticRpc) {
    assert.ok(registeredMethods.has(name), `static rpc hint '${name}' is not a registered control method`);
  }
  for (const expected of ['capture.debugViews', 'profiler.gpu', 'profiler.passes', 'scene.statistics', 'engine.capabilities']) {
    assert.ok(staticRpc.includes(expected), `static rpc subset should include '${expected}'`);
  }

  // Runtime registry authority check: attach a mock registry with a sentinel method.
  const mockReg = {
    listMethods: () => [
      { name: 'engine.capabilities', summary: '' },
      { name: 'custom.sentinel', summary: '' },
    ],
  };
  const liveSnap = describeCapabilities({ devBridge: { registry: mockReg } });
  assert.equal(liveSnap.workflow?.devBridge?.active, true, 'devBridge.active should be true when registry is present');
  assert.equal(liveSnap.workflow?.devBridge?.rpcSource, 'registry', 'rpcSource should be registry when live');
  assert.deepEqual(liveSnap.workflow?.devBridge?.rpc, ['engine.capabilities', 'custom.sentinel']);
  return `static=${staticRpc.length} verified; live reads reg.listMethods()`;
});

// ============================================================================
// 01c: TypeScript declarations (describe, describe.add, RPC engine.capabilities, sky, vegetation)
// ============================================================================
await check('01c.1', 'tsc positive & negative checks on src/index.d.ts', () => {
  assert.ok(existsSync(tscBin), `typescript binary not found at ${tscBin}`);
  const dtsSrc = readFileSync(indexDtsPath, 'utf8');
  assert.ok(!dtsSrc.includes('@threedog/kits'), 'root types must not import optional kits');

  const tsDir = mkdtempSync(join(tmpdir(), 'threedog-01c-ts-'));
  try {
    symlinkSync(join(repoRoot,'node_modules'), join(tsDir,'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
    writeFileSync(join(tsDir, 'tsconfig.json'), JSON.stringify({
      compilerOptions: {
        target: 'ES2022',
        module: 'ESNext',
        moduleResolution: 'bundler',
        strict: true,
        noEmit: true,
        skipLibCheck: true,
      },
      include: ['./check.ts'],
    }, null, 2));

    const indexDtsImport = indexDtsPath.replace(/\\/g, '/').replace(/\.d\.ts$/, '');
    // Positive cases must compile cleanly; every @ts-expect-error line MUST fail in tsc (unused directive fails tsc!).
    writeFileSync(join(tsDir, 'check.ts'), `
import type {
  NativeEngine,
  NativeCapabilities,
  DescribeCapabilitiesResult,
  EngineCapabilitiesRpcResult,
  BuiltinRpcMethod,
} from '${indexDtsImport}';
import { createEngine, THREE, runFrames, runGame } from '${indexDtsImport}';
declare const dynamic: boolean, switches: { cameras?: boolean, rays?: boolean };
const configured = createEngine({ gameplay: true, cameras: dynamic });
configured.rays.pick;
configured.cameras?.add;
// @ts-expect-error the caller can disable cameras even with gameplay
configured.cameras.add;
runGame({ gameplay: true, ...switches }, e => {
  e.rays?.pick;
  // @ts-expect-error optional override may disable rays
  e.rays.pick;
  // @ts-expect-error optional override may disable cameras
  e.cameras.add;
});
createEngine({ cameras: true }).cameras.add;
runGame({ gameplay: true }, e => { e.cameras.add; e.rays.pick; });
import { connect, type NativeClient } from '${indexDtsImport.replace(/index$/, 'client')}';
import { sky, vegetation } from '@threedog/kits/open-world';
import { bloom, vignette, grain, lut, dof, outline } from '@threedog/post-effects';
import { ease, sampleGrid } from 'threedog';
import { wind } from 'threedog/tsl';
import { synthSfxSamples, listSfxPresets } from '@threedog/synth';

// Compile the actual guide as a fresh literal so missing and extra fields both fail.
const guide: NativeCapabilities['chain'] = ${JSON.stringify(describeCapabilities(null).chain)};
async function verifyPositive() {
  const eased: number = ease('linear')(0.5);
  const height: number = sampleGrid([1, 1, 1, 1], { width: 2, height: 2, cellSize: 1 })(0, 0);
  // @ts-expect-error a grid needs its world extent or cell spacing
  sampleGrid([1, 1, 1, 1], { width: 2, height: 2 });
  const samples: Float32Array = synthSfxSamples(listSfxPresets()[0]).samples;
  // @ts-expect-error the old facade incorrectly implied that ease evaluated the curve
  ease('linear', 0.5);
  // @ts-expect-error wind requires position, origin and amplitude
  wind({});
  const e = createEngine();
  if (e.has('water')) e.gfx.water?.ripple({ x: 0, y: 0, z: 0 }, { strength: 1 });
  if (e.has('particles')) e.gfx.particles?.clear();
  if (e.has('decals')) e.gfx.decals?.clear();
  if (e.has('lightPool')) e.gfx.lightPool?.add({ x: 0, y: 1, z: 0 }).set({ intensity: 1 }).remove();
  if (e.has('terrainDraw')) e.unuse('terrainDraw');
  // @ts-expect-error the terrain data API does not draw
  e.terrain?.recolor({});
  // @ts-expect-error a module name is a string
  e.has(42);
  ${['sky', 'water', 'terrain', 'particles', 'decals', 'lightPool'].map(key =>
    '// @ts-expect-error optional module APIs are typed\n  e.gfx.' + key + '?.missingMethod();').join('\n  ')}
  // @ts-expect-error state is opt-in
  createEngine().saves.list();
  createEngine({state:true}).saves.list();
  const engine = createEngine({ tools: true, title: 'dx-test', headless: true, picture: false });
  engine.gfx.post.add(bloom());
  engine.gfx.post.add(vignette());
  engine.gfx.post.add(grain({ amount: 0.05 }));
  engine.gfx.post.add(lut());
  engine.gfx.post.add(dof());
  engine.gfx.post.add(outline({ strength: 0.6, mode: 'both' }));
  engine.gfx.post.add({ node: (input, ctx) => { void ctx.borrowRenderer; return input; } });
  const descRes: DescribeCapabilitiesResult = engine.describe('capabilities');
  const caps: NativeCapabilities = descRes.capabilities;
  const probedSupport: boolean = engine.frameGen.describe({ probe: true }).supported;
  // @ts-expect-error read-only snapshots can report 'unknown' before probing
  const uncheckedSupport: boolean = engine.frameGen.describe().supported;
  // @ts-expect-error capabilities preserves the same unprobed state
  const uncheckedCaps: boolean = caps.active.frameGen!.supported;
  const entryName: string = caps.entry;
  caps.attribution?.exposure.conflicts.forEach(c => c.fix.toUpperCase());
  caps.attribution?.quality.controller.toUpperCase();
  caps.attribution?.services.forEach(s => s.feature.toUpperCase());
  const pathState: 'rays' | 'raster' | 'game-owned' | 'pending' | 'unknown' = caps.active.path;
  void entryName;
  void pathState;
  engine.rigid?.addWheeled;
  // @ts-expect-error misspelled physics API
  engine.rigid?.addWheelled();
  // @ts-expect-error misspelled navigation API
  engine.nav?.findPaath();

  await runFrames(engine, 6, { press: 'Space:0-1,Space:3', sample: frame => frame.toFixed() });
  // @ts-expect-error misspelled capture options must not be silently ignored
  await runFrames(engine, 6, { keys: 'Space' });
  engine.input.bind({ jump: ['Space'] });
  const down: boolean = engine.input.down('jump');
  engine.events.on('post:add', name => name.toUpperCase());
  // @ts-expect-error a typo must not be swallowed by any
  engine.input.dwon('jump');
  // @ts-expect-error post:add supplies a string
  engine.events.on('post:add', name => name.toFixed());
  const custom = engine.gfx.mesh({ positions: new Float32Array(9), indices: [0, 1, 2] },
    { color: 0xa05030, roughness: 0.35, effects: { lighting: { diffuseResponse: n => n.mul(n) } } });
  // @ts-expect-error surface must be a standard node material parameter bag
  engine.gfx.mesh(new THREE.BoxGeometry(), { roughnes: 1 });
  custom.material.roughness = 0.45;
  engine.gfx.mesh({ positions: new Float32Array(9), hexColors: new Uint32Array(3) });
  // @ts-expect-error competing color spaces
  engine.gfx.mesh({ positions: new Float32Array(9), colors: [], hexColors: [] });
  // @ts-expect-error positions are required
  engine.gfx.mesh({ colors: [1, 1, 1] });
  const mat = new THREE.MeshStandardNodeMaterial();
  // @ts-expect-error diffuse response must return a scalar node
  engine.gfx.applyEffects(mat, { lighting: { diffuseResponse: n => 0.4 } });
  const projectLighting = ${describeCapabilities(null).chain.material.projectLighting};
  projectLighting.remove();
  // @ts-expect-error project curve must return a scalar node
  engine.gfx.terms.overrideDiffuseResponse(n => 0.4);
  const styled: typeof mat = ${describeCapabilities(null).chain.material.lighting};
  ${describeCapabilities(null).chain.material.effects};
  engine.gfx.applyEffects(mat, { season: 'ground' });
  // @ts-expect-error unknown detail projection
  engine.gfx.applyEffects(mat, { detail: { projection: 'typo' } });
  // @ts-expect-error a season selects ground or foliage
  engine.gfx.applyEffects(mat, { season: true });
  // @ts-expect-error patch slot names are checked
  engine.gfx.applyEffects(mat, { patches: [{ name: 'bad', slot: 'typo' }] });
  engine.gfx.terms.overrideDiffuseResponse({ indirect: rgb => rgb.mul(0.5) });
  // @ts-expect-error indirect diffuse is linear RGB
  engine.gfx.terms.overrideDiffuseResponse({ indirect: rgb => rgb.x });
  const lighting = engine.inspectLighting();
  lighting.areas.ambient.toFixed();
  lighting.projectDiffuse.indirect.valueOf();
  lighting.indirect.warning?.toLowerCase();
  lighting.indirect.capturedOverlap.valueOf();
  if (lighting.exposure?.mode === 'fixed') lighting.exposure.ev100.toFixed();
  createEngine({ autoExposure: false, quality: { exposure: { ev100: 10 } } });
  // @ts-expect-error EV100 takes a finite number
  createEngine({ quality: { exposure: { ev100: 'bright' } } });
  const size: number[] = [engine.width, engine.height];
  engine.onResize((w, h) => size.push(w, h)).remove();
  // @ts-expect-error dimensions are managed by the surface
  engine.width = 42;
  const post = engine.gfx.post;
  const fx = post.add({ name: 'contract', slot: 'hdr', needsBuffers: ['normal'],
    node(input, ctx) { ctx.scenePass.getLinearDepthNode(); ctx.buffer('normal'); return input; } });
  fx.remove();
  // @ts-expect-error batch members cannot borrow their siblings' inputs
  post.add({ needsBuffers: ['normal'], node: c => c }, { node: (c, ctx) => ctx.buffer('normal') });
  post.add({ node: c => c }, { needsBuffers: ['normal'], node: (c, ctx) => ctx.buffer('normal') }, { node: c => c });
  // @ts-expect-error other effects cannot supply an undeclared input
  post.add({ node: (c, ctx) => ctx.buffer('normal') });
  // @ts-expect-error declaring diffuse alone does not make normal available
  post.add({ needsBuffers: ['diffuse'], node: (c, ctx) => ctx.buffer('normal') });
  post.add({ needsBuffers: ['normal'], node: (c, ctx) => ctx.buffer('normal').sample(ctx.uv) });
  post.add({ node: (c, { tsl }) => tsl.vec4(c.rgb.mul(0.8), c.a) });
  post.add({ node: (c, { display, tsl }) => display.texture(c).sample(tsl.screenUV) });
  post.add({ node: (c, { sample, uv, pixelSize }) => sample(uv.add(pixelSize)) });
  post.add({ node: (c, { sampleOffset }) => sampleOffset(-1, 1) });
  post.add({ node: (c, ctx) => ctx.sample(ctx.projectWorld(c.rgb).uv) });
  // @ts-expect-error world points need three components
  post.add({ node: (c, ctx) => ctx.sample(ctx.projectWorld(ctx.uv).uv) });
  // @ts-expect-error sampling expects normalized 2D coordinates
  post.add({ node: (c, ctx) => ctx.sample(c.rgb) });
  // @ts-expect-error a CPU scalar is not a GPU color
  post.add({ node: () => 1 });
  // @ts-expect-error a color has no fifth channel
  post.add({ node: c => c.fifth });
  // @ts-expect-error RGB is missing the alpha channel
  post.add({ node: c => c.rgb });
  // @ts-expect-error sceneColor also requires a GPU color
  createEngine({ quality: { sceneColor: () => false } });
  // @ts-expect-error removal is a handle method
  post.remove('contract');
  // @ts-expect-error custom scene rendering belongs to quality.sceneColor or draw
  post.add({ name: 'bad', slot: 'scene', node: (x: any) => x });
  // @ts-expect-error the depth attachment is already provided through scenePass
  post.add({ name: 'bad', needsBuffers: ['depth'], node: (x: any) => x });
  // @ts-expect-error listing an effect returns metadata, not a handle
  post.list()[0].set({});
  const handle: { remove(): void } = engine.describe.add('custom', () => ({ ok: true }));
  handle.remove();
  const watchOne: { remove(): void } = engine.hot.watch('./materials');
  watchOne.remove();
  const watchMany: { remove(): void } = engine.hot.watch(['./materials', './systems']);
  watchMany.remove();

  const client: NativeClient = await connect();
  const rpcRes: EngineCapabilitiesRpcResult = await client.call('engine.capabilities');
  const firstMethod: string = rpcRes.methods[0].name;
  const rpcEngineCaps: NativeCapabilities = rpcRes.engine;
  void firstMethod;
  void rpcEngineCaps;

  const knownRpc: BuiltinRpcMethod = 'capture.debugViews';
  await client.call(knownRpc);
  await client.call('profiler.gpu');
  await client.call('profiler.passes');
  await client.call('scene.statistics');
  // Extension string overload must remain valid
  await client.call('game.customExtensionMethod', { flag: true });
  const dynamicName: string = String('mod.action');
  await client.call(dynamicName, { code: 99 });
  const step = await client.call('engine.step', { frames: 2, render: false });
  const count: number = step.rendered;
  const tick: number = step.after.simTick;
  const status = await client.call('engine.status', { sources: true });
  const action: 'inspect' | 'none' | 'reload' | 'restart' | undefined = status.sources?.plan.action;
  status.sources?.plan.reload.map(({ kind, path }) => kind + ':' + path);
  status.sources?.sourceRoot?.toUpperCase();
  const reply = await client.call('engine.capabilities', { prefix: 'game.' }, { meta: true });
  const method: string = reply.value.methods[0].name;
  await client.call('input.sequence', { steps: [
    { op: 'keyDown', code: 'KeyF' }, { op: 'mouseMove', x: 10, y: 20, atFrame: 1 },
  ] });
  await client.batch([{ method: 'engine.step', params: { render: false } }, { method: 'custom.act', params: { ok: true } }]);
  await client.call('engine.reload');
  await client.call('engine.reload', { kind: 'all' });
  await client.call('engine.reload', { kind: 'assets', path: 'atlas.png' });
  await client.call('engine.reload', { kind: 'module', path: 'stage.mjs' });
  await client.call('engine.reload', { kind: 'material', path: 'look.mjs' });
  await client.call('entity.project', { point: [0, 0, 0] });
  await client.call('entity.project', { id: 'camera', point: [0, 0, 0] });
  await client.call('camera.lookAt', { id: 'player' });
  await client.call('camera.orbit', { target: [0, 0, 0], distance: 2, yawDeg: 0 });
  await client.call('camera.captureOrbit', { id: 'player', distance: 2, outDir: 'views' });
  await client.call('ui.click', { x: 0, y: 0 });
  await client.call('ui.click', { selector: '#play', x: 2 });
  await client.call('input.gamepad', { action: 'connect' });
  await client.call('input.gamepad', { action: 'up', code: 'A' });
  await client.call('input.gamepad', { action: 'axis', axis: 0, value: 0 });
  await client.batch([{ method: 'ui.click', params: { selector: '#play' } }, { method: 'engine.reload' }]);
  void [count, tick, method];

  sky({ time: '16:20', clouds: { coverage: 0.35 } });
  sky();
  vegetation({ density: 0.8, viewDistance: 120, seed: 7 });
  vegetation();
}

async function verifyNegative(engine: NativeEngine, client: NativeClient) {
  const descRes = engine.describe('capabilities');
  // @ts-expect-error describe('capabilities') returns { capabilities }, not RPC { methods }
  void descRes.methods;
  // @ts-expect-error capabilities.entry is string, not number (proves describe('capabilities') is not any)
  const badEntry: number = descRes.capabilities.entry;
  void badEntry;

  const rpcRes = await client.call('engine.capabilities');
  // @ts-expect-error RPC engine.capabilities returns { methods, engine }, not { capabilities }
  void rpcRes.capabilities;
  // @ts-expect-error the custom method fallback must not accept a misspelled parameter on a built-in
  await client.call('engine.step', { renders: false });
  // @ts-expect-error the RPC flag is boolean
  await client.call('engine.step', { render: 'false' });
  // @ts-expect-error a pixel needs both coordinates
  await client.call('capture.pixel', { x: 4 });
  // @ts-expect-error a pixel needs params
  await client.call('capture.pixel');
  // @ts-expect-error invalid reload kind
  await client.call('engine.reload', { kind: 'everything' });
  // @ts-expect-error module reload needs a path
  await client.call('engine.reload', { kind: 'module' });
  // @ts-expect-error material reload needs a path in batches too
  await client.batch([{ method: 'engine.reload', params: { kind: 'material' } }]);
  // @ts-expect-error projection needs an id or a point
  await client.call('entity.project');
  // @ts-expect-error a hold option alone does not identify a target
  await client.call('camera.lookAt', { hold: false });
  // @ts-expect-error orbit needs an id or a target
  await client.call('camera.orbit', { distance: 2, yawDeg: 0 });
  // @ts-expect-error the multi-view wrapper needs the same target
  await client.call('camera.captureOrbit', { distance: 2, outDir: 'views' });
  // @ts-expect-error a coordinate pair must be complete without a selector
  await client.call('ui.click', { x: 0 });
  // @ts-expect-error button events require a code
  await client.call('input.gamepad', { action: 'down' });
  // @ts-expect-error axis events require a value, even with a button code
  await client.call('input.gamepad', { action: 'axis', axis: 0, code: 'A' });
  // @ts-expect-error a keyboard press needs its code
  await client.call('input.sequence', { steps: [{ op: 'keyDown' }] });
  // @ts-expect-error vec3 must contain three coordinates
  await client.call('camera.set', { position: [1, 2] });
  // @ts-expect-error counters are numbers
  const badCount: string = (await client.call('engine.step')).stepped;
  // @ts-expect-error batch uses the same input contract
  await client.batch([{ method: 'engine.step', params: { render: 1 } }]);

  const h = engine.describe.add('x', () => ({ a: 1 }));
  // @ts-expect-error describe.add returns { remove(): void }, not string
  const badHandle: string = h;
  void badHandle;

  // @ts-expect-error sky time must be string | number, not boolean
  sky({ time: true });
  // @ts-expect-error vegetation density must be number, not string
  vegetation({ density: 'high' });
}

void verifyPositive;
void verifyNegative;
`);
    const r = spawnSync(process.execPath, [tscBin, '-p', join(tsDir, 'tsconfig.json')], {
      cwd: repoRoot,
      encoding: 'utf8',
      timeout: 30000,
    });
    assert.equal(r.status, 0, `tsc contract check failed:\n${r.stdout}\n${r.stderr}`);
    return 'all positive & @ts-expect-error negative cases passed';
  } finally {
    rmSync(tsDir, { recursive: true, force: true });
  }
});

await check('01c.2', 'Real describe.add handle remove() cleans up section without leaving stale state', async () => {
  await import(pathToFileURL(join(nativeDir, 'src/register.js')).href);
  const { describeApi } = await import(pathToFileURL(join(repoRoot, 'packages/engine/core/inspect/Describe.js')).href);
  const { Vector3 } = await import('three/webgpu');
  const stubEngine = {
    _modules: new Map(),
    _modState: new Map(),
    _modBlocked: new Map(),
    players: { local: null },
    view: { focus: new Vector3() },
    camera: { getWorldDirection: v => v.set(0, 0, -1), position: new Vector3() },
    ops: { list: () => [] },
    mod: { _rows: () => [], has: () => false, changed: () => [], describe: () => ({}) },
    i18n: { has: () => false },
    owned: {},
  };
  const { describe } = describeApi(stubEngine);
  const h = describe.add('dxProbe', () => ({ value: 42 }));
  assert.equal(typeof h?.remove, 'function', 'describe.add must return { remove() } handle');
  assert.equal(describe._extras.has('dxProbe'), true, 'registered section must be tracked in _extras');
  assert.deepEqual(describe('dxProbe').dxProbe, { value: 42 });
  h.remove();
  // Calling remove() twice must be idempotent.
  h.remove();
  assert.equal(describe._extras.has('dxProbe'), false, 'removed section must be deleted from _extras');
  // Re-registering the same name must succeed once removed, and old handle must not remove the new registration.
  const h2 = describe.add('dxProbe', () => ({ value: 99 }));
  h.remove();
  assert.deepEqual(describe('dxProbe').dxProbe, { value: 99 });
  h2.remove();
  assert.equal(describe._extras.has('dxProbe'), false);
  return 'add -> read -> remove -> idempotent & identity-safe cleanup verified';
});

await check('01c.3', 'NativeHot.watch supports single dir and dir array, returning removable handle', async () => {
  await import(pathToFileURL(join(nativeDir, 'src/register.js')).href);
  const { NativeHot } = await import(pathToFileURL(join(nativeDir, 'src/hot.js')).href);
  const dirA = mkdtempSync(join(tmpdir(), 'threedog-01c-hotA-'));
  const dirB = mkdtempSync(join(tmpdir(), 'threedog-01c-hotB-'));
  const hot = new NativeHot({});
  try {
    const h1 = hot.watch(dirA);
    assert.equal(typeof h1?.remove, 'function');
    assert.equal(hot._watchers.length, 1);
    h1.remove();
    assert.equal(hot._watchers.length, 0);

    const h2 = hot.watch([dirA, dirB]);
    assert.equal(typeof h2?.remove, 'function');
    assert.equal(hot._watchers.length, 2);
    h2.remove();
    assert.equal(hot._watchers.length, 0);
    return 'watch(dir) and watch([dirA, dirB]) + remove() verified';
  } finally {
    hot.close();
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
  }
});

// ============================================================================
// 01d: Truthful describeCapabilities across 5 mandatory snapshots (no false hints, no fake FPS)
// ============================================================================
await check('01d.1', 'Snapshot 1: empty object {} reports unknown path, zero false hints/diagnostics', () => {
  const c = describeCapabilities({});
  assert.equal(c.active.path, 'unknown', `empty snapshot path must be 'unknown', got ${JSON.stringify(c.active.path)}`);
  assert.deepEqual(c.diagnostics, [], `empty snapshot must have 0 diagnostics, got ${JSON.stringify(c.diagnostics)}`);
  assert.deepEqual(c.hints, [], `empty snapshot must have 0 hints, got ${JSON.stringify(c.hints)}`);
  assert.equal(c.active.modulesState, 'unknown', 'empty snapshot should mark module state unknown');
  assert.equal(c.active.postExecuted, 'unknown', 'post execution must not be claimed without GPU evidence');
  assert.equal(c.help, undefined, 'optional help should be omitted unless requested');

  const withHelp = describeCapabilities({}, { help: true });
  assert.ok(Array.isArray(withHelp.help) && withHelp.help.length > 0, 'optional help should be available when { help: true }');
  return 'path=unknown, diagnostics=0, hints=0';
});

await check('01d.2', 'Snapshot 2: pure raster without RT/post/hot reports raster, zero warnings, no 1000/gpuMs FPS', () => {
  const rasterEngine = {
    quality: {
      describe: () => ({
        path: { path: 'raster' },
        levers: { upscaleMode: 'off' },
        rayDiagnostics: null,
      }),
    },
    frameGen: { describe: () => ({ supported: true, enabled: false }) },
    renderer: { frame: { describe: () => ({ gpuMs: 31.2 }) } },
    _modules: new Map(),
    _modState: new Map(),
    gfx: { post: { list: () => [], _sorted: () => [], _held: () => null }, fx: {} },
    hot: { _modules: new Map(), _materials: new Map(), _watchers: [] },
  };
  const c = describeCapabilities(rasterEngine);
  assert.equal(c.active.path, 'raster');
  assert.deepEqual(c.diagnostics, [], 'pure raster must emit 0 diagnostics');
  assert.deepEqual(c.hints, [], 'pure raster without post/hot must emit 0 hints');
  for (const [rayUse, count, want] of [['none', 9, false], ['ddgi-probes', 2, true], ['ddgi-probes', 0, false]]) {
    const probe = describeCapabilities({ ...rasterEngine, quality: { describe: () => ({
      path: { path: 'raster', rayUse }, rayDiagnostics: { opaqueCutoutCount: count, opaqueCutoutTriangles: count * 2 },
    }) } });
    const issue = probe.diagnostics.find(d => d.code === 'ddgi-opaque-cutouts');
    assert.equal(!!issue, want);
    if (want) assert.equal(issue.meshCount, 2);
  }
  const json = JSON.stringify(c);
  assert.ok(!/\bFPS\b/i.test(json), 'must not fabricate FPS from 1000/gpuMs');
  return 'path=raster, diagnostics=0, hints=0, no fake FPS';
});

await check('01d.3', 'Snapshot 3: mounted physical sky does NOT claim broken emissives', () => {
  const skyEngine = {
    quality: {
      describe: () => ({
        path: { path: 'raster' },
        levers: { upscaleMode: 'dlss' },
        rayDiagnostics: null,
      }),
    },
    _modules: new Map([['sky', { name: 'sky' }], ['fog', { name: 'fog' }]]),
    _modState: new Map([['sky', 'running'], ['fog', 'failed']]),
    gfx: { post: { list: () => [], _sorted: () => [], _held: () => null }, fx: {} },
  };
  const c = describeCapabilities(skyEngine);
  assert.deepEqual(c.active.modules, ['sky'], 'active.modules should include only running modules');
  assert.deepEqual(c.active.modulesRegistered, ['sky', 'fog']);
  assert.deepEqual(c.active.modulesFailed, ['fog']);
  const blocked = describeCapabilities({ ...skyEngine, moduleStates: { sky: 'blocked' } }).active;
  assert.deepEqual(blocked.modules, []);
  assert.deepEqual(blocked.modulesPending, ['sky']);
  assert.deepEqual(blocked.modulesFailed, ['fog']);
  const restored = describeCapabilities({ ...skyEngine, moduleStates: { sky: 'running' } }).active;
  assert.deepEqual(restored.modules, ['sky']);
  const unknown = describeCapabilities({ ...skyEngine, _modState: undefined }).active;
  assert.equal(unknown.modulesState, 'unknown');
  assert.deepEqual(unknown.modules, []);
  assert.deepEqual(c.diagnostics, [], 'mounted sky alone must not produce a diagnostic');
  assert.deepEqual(c.hints, [], 'mounted sky alone must not produce a warning/hint');
  return 'sky running, fog failed separated, diagnostics=0, hints=0';
});

await check('01d.4', 'Snapshot 4: game-owned draw reports game-owned and distinguishes held post effects', () => {
  const postHandle = { name: 'bloom', slot: 'hdr', order: 0, enabled: false, _on: () => true };
  const drawEngine = {
    draw: () => {},
    quality: null,
    _modules: new Map(),
    _modState: new Map(),
    gfx: {
      post: {
        list: () => [{ name: 'bloom', slot: 'hdr', order: 0, enabled: false }],
        status: () => ({ owner: 'game-draw', effects: [
          { ...postHandle, held: 'native game draw owns the pipeline (createEngine({ draw }))' },
        ] }),
      },
      fx: {},
    },
  };
  const c = describeCapabilities(drawEngine);
  assert.equal(c.active.path, 'game-owned');
  assert.deepEqual(c.active.post, []);
  assert.equal(c.active.postHeld?.length, 1);
  assert.equal(c.active.postHeld[0].name, 'bloom');
  assert.deepEqual(c.diagnostics, [], 'game-owned draw with no confirmed error emits 0 diagnostics');
  assert.deepEqual(c.hints, [], 'game-owned draw emits 0 false hints');
  return 'path=game-owned, postHeld tracked, diagnostics=0';
});

await check('01d.5', 'Snapshot 5: RT enabled with genuinely unsynced custom material reports verified diagnostic', () => {
  const rtUnsyncedEngine = {
    quality: {
      describe: () => ({
        path: { path: 'rays' },
        levers: { upscaleMode: 'dlss-rr' },
        rayDiagnostics: {
          meshCount: 12,
          instanceCount: 12,
          triangleCount: 24000,
          ignoredNodes: {
            count: 1,
            list: [{ material: 'custom-water', synced: false }],
          },
        },
      }),
    },
    frameGen: { describe: () => ({ supported: true, enabled: false }) },
    renderer: { frame: { describe: () => ({ gpuMs: 31.2 }) } },
    _modules: new Map([['sky', { name: 'sky' }]]),
    _modState: new Map([['sky', 'running']]),
    gfx: { post: { list: () => [], _sorted: () => [], _held: () => null }, fx: {} },
  };
  const c = describeCapabilities(rtUnsyncedEngine);
  assert.equal(c.active.path, 'rays');
  for (const [supported, requiresRestart, enabled, recommend] of [
    [true, false, false, true], ['unknown', false, false, false],
    [false, false, false, false], [true, true, false, false], [true, false, true, false],
  ]) {
    const frameGen = { describe: () => ({ supported, probed: supported !== 'unknown', requiresRestart, enabled }) };
    const snapshot = describeCapabilities({ ...rtUnsyncedEngine, frameGen }, { help: true });
    assert.equal(snapshot.active.frameGen.supported, supported);
    assert.equal(snapshot.help.some(h => h.includes('frameGen.enable')), recommend,
      'frame generation recommendation for ' + JSON.stringify(snapshot.active.frameGen));
  }
  const unsynced = c.diagnostics.find(d => d.code === 'ray-unsynced-material');
  assert.ok(unsynced, 'must report ray-unsynced-material diagnostic when RT has unsynced TSL material');
  assert.ok(unsynced.materials.includes('custom-water'), 'diagnostic must identify unsynced material name');
  assert.ok(c.hints.some(h => h.includes('custom-water') && h.includes('syncRayMaterial')), 'hints must retain compatibility for confirmed diagnostics');
  const json = JSON.stringify(c);
  assert.ok(!/32\.1\s*FPS/i.test(json) && !/~\s*\d+(\.\d+)?\s*FPS/i.test(json), 'must never derive ~FPS from 1000/gpuMs');
  return 'ray-unsynced-material reported; no fake FPS';
});

// ============================================================================
// 01e: Entry dependencies, load-vs-mount separation, synchronous exports, isolated failure contract
// ============================================================================
await check('01e.1', 'src/index.js avoids brittle ../../engine/modules/ relative imports and keeps sync exports', () => {
  const src = readFileSync(indexJsPath, 'utf8');
  assert.ok(
    !src.includes('../../engine/modules/'),
    'src/index.js should import sky/fog/vegetation/ambience via @threedog/kits/open-world rather than relative ../../engine/modules/ paths',
  );
  // Measure fresh load + verify synchronous exports and load-vs-mount distinction.
  const code = `
    const t0 = performance.now();
    const mod = await import('threedog-native');
    const loadMs = Math.round(performance.now() - t0);
    const syncExports = ['createEngine', 'THREE', 'TSL'];
    const asyncExports = ['runGame','runFrames','untilDisposed'];
    const missing = [...syncExports, ...asyncExports].filter(k => mod[k] === undefined);
    const asyncFuncs = syncExports.filter(k => mod[k]?.constructor?.name === 'AsyncFunction');
    console.log(JSON.stringify({ loadMs, missing, asyncFuncs, totalExports: Object.keys(mod).length }));
  `;
  const r = runNode(code, nativeDir);
  assert.equal(r.status, 0, `load check failed: ${r.stderr || r.stdout}`);
  const info = JSON.parse(r.stdout.trim().split('\n').at(-1));
  assert.deepEqual(info.missing, []);
  assert.deepEqual(info.asyncFuncs, [], 'synchronous exports must not be turned into async functions');
  return `${info.totalExports} sync exports loaded in ${info.loadMs}ms (loaded != mounted)`;
});

await check('01e.2', 'Root loads with optional packages blocked', () => {
  const r = runNode(`
    import { registerHooks, createRequire } from 'node:module';
    registerHooks({resolve(id, ctx, next) {
      if(id.startsWith('@threedog/')) throw Error('Unexpected extension ' + id);
      return next(id,ctx);
    }});
    const m = await import('threedog-native');
    const r = createRequire(import.meta.url);
    if (r('three/webgpu').Mesh !== m.THREE.Mesh || m.sky !== undefined) throw Error('Duplicate Three or extension');
  `, nativeDir);
  assert.equal(r.status, 0, r.stderr);
  return 'same Three across ESM and selected services';
});

// ============================================================================
// Live GPU + devBridge verification (--live)
// ============================================================================
if (!LIVE) {
  skip('live', 'Real Native engine + devBridge RPC parity (--live not passed)', 'run with --live to exercise real D3D12/WARP engine and devBridge');
} else {
  const addonBuilt = existsSync(join(nativeDir, 'build/threedog_native.node'))
    || existsSync(join(nativeDir, 'build/Release/threedog_native.node'));
  if (!addonBuilt) {
    skip('live', 'Real Native engine + devBridge RPC parity', 'native addon binary not built');
  } else {
    await check('live.1', 'Minimal Native game (no RT/post/hot): in-process describe vs RPC engine.capabilities + zero false warnings', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'threedog-01-live-'));
      let engine = null;
      try {
        const mod = await import('threedog-native');
        engine = mod.createEngine({
          title: 'dx-contract-live-raster',
          width: 320,
          height: 180,
          headless: true,
          warp: WARP,
          dev: true,
          devRoot: workDir,
          saveDir: join(workDir, 'saves'),
          picture: false,
          quality: { preset: 'low', rt: false, upscaler: 'off' },
        });
        // Add a simple lit cube so frame is valid and minimal.
        const cube = new mod.THREE.Mesh(
          new mod.THREE.BoxGeometry(1, 1, 1),
          new mod.THREE.MeshBasicNodeMaterial({ color: 0x6699cc }),
        );
        engine.scene.add(cube);
        engine.camera.position.set(0, 1, 4);
        engine.camera.lookAt(0, 0, 0);

        // Verify real describe.add handle cleanup on live engine.
        const h = engine.describe.add('liveContractProbe', () => ({ ok: true }));
        assert.deepEqual(engine.describe('liveContractProbe').liveContractProbe, { ok: true });
        h.remove();
        assert.ok(engine.describe('liveContractProbe').unknownSections?.includes('liveContractProbe'));

        // Verify unmounted modules: importing threedog-native loaded vegetation/sky, but engine did NOT mount them.
        assert.equal(engine._modules.has('vegetation'), false, 'vegetation must not be mounted when not passed to engine.use()');
        assert.equal(engine._modules.has('sky'), false, 'sky must not be mounted when not passed to engine.use()');

        engine.input.bind({ testToggle: ['KeyF'] });
        let presses = 0;
        const toggles = engine.onFixed(() => {
          if (engine.input.pressed('testToggle')) presses++;
        });
        await engine.start();
        await mod.runFrames(engine, 6, { press: 'KeyF:0-1,KeyF:3-4' });
        toggles.remove();
        assert.equal(presses, 2, 'two scripted holds must trigger two action edges');
        assert.equal(engine.input.down('testToggle'), false);

        const inProc = engine.describe('capabilities').capabilities;
        const client = await (await import('threedog-native/client')).connect({ root: workDir, pid: process.pid });
        const rpcCaps = await client.call('engine.capabilities');

        // Verify every RPC method returned exists in live registry.
        const regSet = new Set(engine.devBridge.registry.listMethods().map(m => m.name));
        assert.ok(rpcCaps.methods.length > 0);
        for (const m of rpcCaps.methods) {
          assert.ok(regSet.has(m.name), `RPC engine.capabilities returned unregistered method ${m.name}`);
        }

        // Compare same-instance in-process capabilities vs RPC result.engine.
        // Stable fields must match identically on the same instance; dynamic fields (e.g. live timing if added later) are noted separately.
        assert.equal(inProc.entry, 'threedog-native');
        assert.equal(rpcCaps.engine.entry, inProc.entry);
        assert.equal(rpcCaps.engine.active.path, inProc.active.path);
        assert.equal(inProc.active.path, 'raster');
        assert.equal(rpcCaps.engine.active.upscaler, inProc.active.upscaler);
        assert.deepEqual(rpcCaps.engine.active.frameGen, inProc.active.frameGen);
        assert.deepEqual(rpcCaps.engine.active.modules, inProc.active.modules);
        assert.deepEqual(rpcCaps.engine.active.modulesRegistered, inProc.active.modulesRegistered);
        assert.deepEqual(rpcCaps.engine.active.post, inProc.active.post);
        assert.deepEqual(rpcCaps.engine.active.postHeld, inProc.active.postHeld);
        assert.deepEqual(rpcCaps.engine.workflow.devBridge.rpc, inProc.workflow.devBridge.rpc);
        assert.deepEqual(rpcCaps.engine.diagnostics, inProc.diagnostics);
        assert.deepEqual(rpcCaps.engine.hints, inProc.hints);
        assert.equal(inProc.diagnostics.length, 0, `minimal raster game must have 0 diagnostics, got ${JSON.stringify(inProc.diagnostics)}`);
        assert.equal(inProc.hints.length, 0, `minimal raster game must have 0 false hints, got ${JSON.stringify(inProc.hints)}`);
        assert.equal(inProc.workflow.devBridge.active, true);
        assert.equal(inProc.workflow.devBridge.rpcSource, 'registry');

        // Exercise real registered diagnostic RPCs.
        const views = await client.call('capture.debugViews');
        assert.ok(Array.isArray(views.channels) && views.channels.length > 0);
        const point = await client.call('capture.pixel', { x: 0, y: 0 });
        assert.equal(point.rgba.length, 4);
        if (point.alias !== 'off') {
          assert.deepEqual(point.scene, {});
          assert.match(point.missing.depth, /transient/);
        }
        const diag = await client.call('capture.diagnose');
        assert.equal(diag.ok, true, JSON.stringify(diag));
        const stats = await client.call('scene.statistics');
        assert.ok(typeof stats.meshes === 'number' && stats.meshes >= 1);
        const gpu = await client.call('profiler.gpu');
        assert.ok(gpu && typeof gpu === 'object');
        const passes = await client.call('profiler.passes');
        assert.ok(passes && typeof passes === 'object');

        return `path=${inProc.active.path}, rpcMethods=${rpcCaps.methods.length}, inProc===rpcEngine, diagnostics=0, hints=0`;
      } finally {
        await engine?.dispose();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    await check('live.2', 'Live game-owned draw path reports game-owned with zero false warnings', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'threedog-01-live-draw-'));
      let engine = null;
      try {
        const mod = await import('threedog-native');
        engine = mod.createEngine({
          title: 'dx-contract-live-draw',
          width: 320,
          height: 180,
          headless: true,
          warp: WARP,
          dev: false,
          saveDir: join(workDir, 'saves'),
          picture: false,
          draw: (scene, camera) => engine.renderer.render(scene, camera),
        });
        await engine.start();
        await mod.runFrames(engine, 2);
        const caps = engine.describe('capabilities').capabilities;
        assert.equal(caps.active.path, 'game-owned');
        assert.equal(caps.diagnostics.length, 0);
        assert.equal(caps.hints.length, 0);
        return 'path=game-owned, diagnostics=0, hints=0';
      } finally {
        await engine?.dispose();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    await check('live.3', 'Live physical sky() mounted reports running sky with zero false emissive warnings', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'threedog-01-live-sky-'));
      let engine = null;
      try {
        const mod = await import('threedog-native');
        engine = mod.createEngine({
          lights: true, title: 'dx-contract-live-sky',
          width: 320,
          height: 180,
          headless: true,
          warp: WARP,
          dev: false,
          saveDir: join(workDir, 'saves'),
          picture: false,
          quality: { preset: 'low', rt: false, upscaler: 'off' },
        });
        engine.use((await import('@threedog/kits/open-world')).sky({ time: '16:20' }));
        await engine.start();
        await mod.runFrames(engine, 2);
        const caps = engine.describe('capabilities').capabilities;
        assert.equal(caps.active.path, 'raster');
        assert.ok(caps.active.modules.includes('sky'), `sky must appear in running modules, got ${JSON.stringify(caps.active.modules)}`);
        assert.equal(caps.diagnostics.length, 0, `normal physical sky must emit 0 diagnostics, got ${JSON.stringify(caps.diagnostics)}`);
        assert.equal(caps.hints.length, 0, `normal physical sky must emit 0 false hints, got ${JSON.stringify(caps.hints)}`);
        return 'sky running, diagnostics=0, hints=0';
      } finally {
        await engine?.dispose();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    if (process.argv.includes('--raster-only')) skip('live.4', 'Live DXR material sync', 'raster only');
    else await check('live.4', 'Live DXR raytracing catches unsynced custom colorNode and clears after syncRayMaterial()', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'threedog-01-live-rt-'));
      let engine = null;
      try {
        const mod = await import('threedog-native');
        engine = mod.createEngine({
          title: 'dx-contract-live-rt',
          width: 320,
          height: 180,
          headless: true,
          warp: WARP,
          dev: false,
          saveDir: join(workDir, 'saves'),
          picture: false,
          quality: { preset: 'low', rt: true, upscaler: 'auto' },
        });
        // Purely dynamic TSL colorNode (no static color constant operand) cannot be folded by raySceneRules -> unsynced until syncRayMaterial().
        const customMat = new mod.THREE.MeshStandardNodeMaterial({ name: 'live-unsynced-tsl', roughness: 0.4, metalness: 0 });
        customMat.colorNode = mod.TSL.positionWorld.sin();
        const mesh = new mod.THREE.Mesh(new mod.THREE.BoxGeometry(1.5, 1.5, 1.5), customMat);
        mesh.position.set(0, 0.75, 0);
        engine.scene.add(mesh);
        const sun = new mod.THREE.DirectionalLight(0xffffff, 2);
        sun.position.set(4, 8, 4);
        engine.scene.add(sun);
        engine.camera.position.set(0, 1.5, 4);
        engine.camera.lookAt(0, 0.75, 0);

        await engine.start();
        await mod.runFrames(engine, 3);
        const before = engine.describe('capabilities').capabilities;
        if (before.active.path !== 'rays') {
          return { skip: `DXR requires rays, adapter resolved to path=${before.active.path}` };
        }
        const diag = before.diagnostics.find(d => d.code === 'ray-unsynced-material');
        assert.ok(diag && diag.materials.includes('live-unsynced-tsl'), `expected live ray-unsynced-material for live-unsynced-tsl, got ${JSON.stringify(before.diagnostics)}`);
        assert.ok(before.hints.some(h => h.includes('live-unsynced-tsl')), 'hints should mirror live confirmed ray diagnostic');

        // Apply syncRayMaterial() and verify diagnostic clears on subsequent frames.
        (await import('threedog-native/raytracing')).syncRayMaterial(customMat, { albedo: 0x6688aa, roughness: 0.4, metalness: 0 });
        customMat.needsUpdate = true;
        await mod.runFrames(engine, 2);
        const after = engine.describe('capabilities').capabilities;
        assert.equal(after.diagnostics.filter(d => d.code === 'ray-unsynced-material').length, 0, `expected diagnostic to clear after syncRayMaterial(), got ${JSON.stringify(after.diagnostics)}`);
        return 'live DXR caught live-unsynced-tsl and cleared cleanly after syncRayMaterial()';
      } finally {
        await engine?.dispose();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    await check('live.5', 'Two sequential Native instances (draw -> quality) share zero owner/held state', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'threedog-01-live-seq-'));
      let eng1 = null;
      let eng2 = null;
      try {
        const mod = await import('threedog-native');
        eng1 = mod.createEngine({
          title: 'dx-contract-seq-draw',
          width: 320,
          height: 180,
          headless: true,
          warp: WARP,
          dev: false,
          saveDir: join(workDir, 'saves1'),
          picture: false,
          draw: (s, c) => eng1.renderer.render(s, c),
        });
        eng1.gfx.post.add((await import('@threedog/post-effects')).bloom({ strength: 0.2, threshold: 1.0 }));
        await eng1.start();
        await mod.runFrames(eng1, 2);
        const r1 = eng1.describe('render').render.post.find(p => p.name === 'bloom');
        assert.equal(r1.pipelineOwner, 'game-draw');
        assert.equal(r1.requested, true);
        assert.equal(r1.on, false);
        assert.ok(r1.held && r1.held.includes('draw'));
        await eng1.dispose();
        eng1 = null;

        eng2 = mod.createEngine({
          title: 'dx-contract-seq-quality',
          width: 320,
          height: 180,
          headless: true,
          warp: WARP,
          dev: false,
          saveDir: join(workDir, 'saves2'),
          picture: false,
          quality: { preset: 'low', rt: false, upscaler: 'off' },
        });
        eng2.gfx.post.add((await import('@threedog/post-effects')).bloom({ strength: 0.2, threshold: 1.0 }));
        await eng2.start();
        await mod.runFrames(eng2, 2);
        const r2 = eng2.describe('render').render.post.find(p => p.name === 'bloom');
        assert.equal(r2.pipelineOwner, 'quality');
        assert.equal(r2.requested, true);
        assert.equal(r2.on, true);
        assert.equal(r2.held ?? null, null);
        return 'draw->dispose->quality isolated (pipelineOwner, on, held clean)';
      } finally {
        await eng1?.dispose();
        await eng2?.dispose();
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    await check('live.6', 'Paired triggering & non-triggering checks for draw render.post conflict notice (incl. upscale silence)', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'threedog-01-live-notice-'));
      const mod = await import('threedog-native');
      const captureNotices = async fn => {
        const lines = [];
        const origInfo = console.info;
        console.info = (...a) => {
          const msg = a.map(String).join(' ');
          if (msg.includes('render.post:')) lines.push(msg);
        };
        try { await fn(); } finally { console.info = origInfo; }
        return lines;
      };
      try {
        // Triggering case: dev=true + draw + 4 requested post effects -> emits ONCE, caps at 3 names (+1 more), mentions render.post & both choices.
        const trigLines = await captureNotices(async () => {
          let e = null;
          try {
            e = mod.createEngine({
              title: 'dx-notice-trigger',
              width: 320,
              height: 180,
              headless: true,
              warp: WARP,
              dev: true,
              devRoot: join(workDir, 'trig'),
              saveDir: join(workDir, 'saves-trig'),
              picture: false,
              draw: (s, c) => e.renderer.render(s, c),
            });
            e.gfx.post.add((await import('@threedog/post-effects')).bloom({ strength: 0.2 }));
            e.gfx.post.add((await import('@threedog/post-effects')).vignette({ strength: 0.2 }));
            e.gfx.post.add((await import('@threedog/post-effects')).grain({ amount: 0.05 }));
            e.gfx.post.add({ name: 'extraTint', slot: 'ldr', node: input => input });
            await e.start();
            await mod.runFrames(e, 3);
          } finally { await e?.dispose(); }
        });
        assert.equal(trigLines.length, 1, `expected exactly 1 render.post notice, got ${JSON.stringify(trigLines)}`);
        assert.ok(trigLines[0].includes('(+1 more)') && trigLines[0].includes('Keep draw') && trigLines[0].includes('without draw'), trigLines[0]);

        // Non-triggering case A: dev=true + draw + default picture with autoExposure: false, ao: false (internal upscale stage present, 0 user requests).
        const upscaleSilent = await captureNotices(async () => {
          let e = null;
          try {
            e = mod.createEngine({
              title: 'dx-notice-upscale-silent',
              width: 320,
              height: 180,
              headless: true,
              warp: WARP,
              dev: true,
              devRoot: join(workDir, 'up'),
              saveDir: join(workDir, 'saves-up'),
              autoExposure: false,
              ao: false,
              draw: (s, c) => e.renderer.render(s, c),
            });
            await e.start();
            await mod.runFrames(e, 2);
          } finally { await e?.dispose(); }
        });
        assert.deepEqual(upscaleSilent, [], `internal upscale stage must NOT trigger render.post notice, got ${JSON.stringify(upscaleSilent)}`);

        // Non-triggering case B: dev=true + quality owner + bloom enabled -> silent (0 draw conflict notices).
        const qualitySilent = await captureNotices(async () => {
          let e = null;
          try {
            e = mod.createEngine({
              title: 'dx-notice-quality-silent',
              width: 320,
              height: 180,
              headless: true,
              warp: WARP,
              dev: true,
              devRoot: join(workDir, 'qual'),
              saveDir: join(workDir, 'saves-qual'),
              picture: false,
              quality: { preset: 'low', rt: false, upscaler: 'off' },
            });
            e.gfx.post.add((await import('@threedog/post-effects')).bloom({ strength: 0.2 }));
            await e.start();
            await mod.runFrames(e, 2);
          } finally { await e?.dispose(); }
        });
        assert.deepEqual(qualitySilent, [], `quality owner must emit 0 draw conflict notices, got ${JSON.stringify(qualitySilent)}`);

        return 'trigger emits once (<=3 names + both choices); upscale-only & quality-owner stay silent';
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    // Package self-reference tests the guard even on systems that deny junction creation.
    // Keep the external test independent so a broken link is still a reported failure.
    for (const external of [false, true]) await check(external ? 'live.7' : 'live.7.local',
      (external ? 'Linked game' : 'Package self-reference') + ': dual Three.js fails fast on bare node and works via launcher', () => {
      const base = external ? tmpdir() : join(nativeDir, 'out');
      if (!external) mkdirSync(base, { recursive: true });
      const workDir = mkdtempSync(join(base, 'threedog-live-dual-three-'));
      try {
        const entry = join(workDir, 'static-entry.mjs');
        writeFileSync(entry, [
          `import { THREE, createEngine, runFrames } from 'threedog-native'; const { sky } = await import('@threedog/kits/open-world');`,
          `import { attachVolumetricClouds } from '@threedog/shaders/clouds';`,
          `import { createProceduralMaterial } from '@threedog/shaders/textures';`,
          `const e = createEngine({ lights: true, title: 'dual-three-probe', width: 320, height: 180, headless: true, warp: ${WARP ? 'true' : 'false'}, quality: { preset: 'low', rt: false, upscaler: 'off' } });`,
          `e.use(sky({ time: '17:00' }));`,
          `const mat = createProceduralMaterial('bricks', { pbr: true });`,
          `e.scene.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), mat));`,
          `await e.start();`,
          `const clouds = attachVolumetricClouds(e, { steps: 4 });`,
          `await runFrames(e, 2);`,
          `const caps = e.describe('capabilities').capabilities;`,
          `console.log('LIVE7_OK ' + JSON.stringify({ path: caps.active.path, gi: caps.active.gi, brick: caps.rayDiagnostics ? caps.rayDiagnostics.ignoredNodes.list.find(x => x.uuid === mat.uuid) : null }));`,
          `clouds.dispose();`,
          `await e.dispose();`,
        ].join('\n'));
        // Link repo node_modules + threedog-native so the standalone file resolves bare package names like an external project.
        if (external) {
          const nm = join(workDir, 'node_modules');
          mkdirSync(nm, { recursive: true });
          for (const pkg of ['three', '@threedog', 'threedog', 'threedog-native']) {
            const src = pkg === 'threedog-native' ? nativeDir : join(repoRoot, 'node_modules', pkg);
            if (existsSync(src)) symlinkSync(src, join(nm, pkg), process.platform === 'win32' ? 'junction' : 'dir');
          }
        }

        // 1) Bare node with static sibling imports must fail fast with THREEDOG_NATIVE_DUAL_THREE (no RangeError / stack spam).
        const bare = spawnSync(process.execPath, [entry], { cwd: workDir, encoding: 'utf8', timeout: 60000 });
        const bareOut = `${bare.stderr}\n${bare.stdout}`;
        assert.notEqual(bare.status, 0, 'bare node static sibling import must fail fast');
        assert.ok(bareOut.includes('Dual Three.js instance detected'), `expected THREEDOG_NATIVE_DUAL_THREE message, got:\n${bareOut.slice(0, 800)}`);
        assert.ok(!bareOut.includes('Maximum call stack size exceeded'), 'must fail fast before OperatorNode stack overflow');

        // The launcher checks a single three/src on raster. DXR coverage belongs to live.4.
        const launcher = join(nativeDir, 'bin/threedog-native.mjs');
        const launched = spawnSync(process.execPath, [launcher, entry], { cwd: workDir, encoding: 'utf8', timeout: 90000 });
        assert.equal(launched.status, 0, `launcher run failed:\n${launched.stderr}\n${launched.stdout}`);
        const okLine = launched.stdout.split('\n').find(l => l.startsWith('LIVE7_OK '));
        assert.ok(okLine, `missing LIVE7_OK marker:\n${launched.stdout}`);
        const info = JSON.parse(okLine.slice('LIVE7_OK '.length));
        assert.equal(info.path, 'raster');
        if (info.brick !== null) {
          assert.ok(info.brick, 'missing procedural material diagnostics');
          assert.deepEqual(info.brick.unsupported, ['normalNode']);
          assert.deepEqual(info.brick.estimated, [], 'color and roughness have explicit ray proxies');
          assert.equal(info.brick.synced, false, 'procedural bump normals are raster-only');
        }
        return `bare node blocked with THREEDOG_NATIVE_DUAL_THREE; launcher ok (path=${info.path}, gi=${info.gi}, DXR sync not tested on raster)`;
      } finally {
        rmSync(workDir, { recursive: true, force: true });
      }
    });

    await check('live.8', 'Raster sky+PointLight & picture:false+lights:true emit zero false warnings', async () => {
      const workDir = mkdtempSync(join(tmpdir(), 'threedog-live-p2-'));
      let e = null;
      const warns = [];
      const origWarn = console.warn;
      console.warn = (...a) => { warns.push(a.map(String).join(' ')); };
      try {
        const mod = await import('threedog-native');
        const { TSL, THREE } = mod;
        e = mod.createEngine({
          title: 'dx-live-p2',
          width: 320,
          height: 180,
          headless: true,
          warp: WARP,
          picture: false,
          lights: true,
          saveDir: join(workDir, 'saves'),
          quality: { preset: 'low', rt: false, upscaler: 'off' },
        });
        assert.ok(!!e.gfx.lights.sun.parent, 'explicit lights: true must mount engine sun even when picture: false');
        e.use((await import('@threedog/kits/open-world')).sky({ time: '17:00' }));

        const lamp = new THREE.PointLight(0xffaa55, 60, 12, 2);
        lamp.position.set(0, 3, 2);
        e.scene.add(lamp);

        const mat = new THREE.MeshStandardNodeMaterial({ color: 0x888888, emissive: 0xffaa44 });
        mat.name = 'synced-rough-emissive';
        mat.roughnessNode = TSL.float(0.65);
        mat.emissiveIntensityNode = TSL.float(1.5);
        (await import('threedog-native/raytracing')).syncRayMaterial(mat, { albedo: 0x888888, roughness: 0.65, emissive: 0xffaa44, emissiveIntensity: 1.5 });
        e.scene.add(new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), mat));

        await e.start();
        await mod.runFrames(e, 3);
        const caps = e.describe('capabilities').capabilities;
        const entry = caps.rayDiagnostics?.ignoredNodes?.list?.find(x => x.material === 'synced-rough-emissive');
        if (entry) assert.equal(entry.synced, true, `roughnessNode/emissiveIntensityNode must report synced=true: ${JSON.stringify(entry)}`);
        const badWarns = warns.filter(w => /sky-no-sun|placeholder lights|synced-rough-emissive/.test(w));
        assert.deepEqual(badWarns, [], `unexpected warnings: ${JSON.stringify(badWarns)}`);
        assert.equal(caps.active.path, 'raster');
        return `sun mounted under picture:false+lights:true, sky+PointLight quiet, DXR sync not tested on raster, gi=${caps.active.gi}`;
      } finally {
        console.warn = origWarn;
        await e?.dispose();
        rmSync(workDir, { recursive: true, force: true });
      }
    });
  }
}

const passed = results.filter(r => r.status === 'PASS').length;
const skipped = results.filter(r => r.status === 'SKIP').length;
const liveCases = results.filter(r => r.id.startsWith('live.'));
const live4 = results.find(r => r.id === 'live.4') ?? null;
console.log('DX_CONTRACT_REPORT ' + JSON.stringify({
  liveRequested: LIVE,
  rasterOnly: RASTER_ONLY,
  warp: WARP,
  total: results.length,
  passed,
  failed,
  skipped,
  rasterLivePassed: liveCases.filter(r => r.id !== 'live.4' && r.status === 'PASS').length,
  live4Status: live4?.status ?? (LIVE ? 'NOT_RUN' : 'SKIP'),
}));
console.log(`\ndx-contract-check summary: ${passed} passed, ${failed} failed, ${skipped} skipped`);
if (failed > 0) process.exit(1);
