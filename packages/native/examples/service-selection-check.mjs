// M2 Steps 4 & 5 (01 · B & 11 · C / Task 2A):
// 1. Cross-check packer offline selection against constructor dependency rules & explanation reasons.
// 2. Verify {} threads=false default, { threads: 0 } explicit, { streaming: true, threads: false } dependency,
//    { gameplay: true, cameras: false } explicit opt-out, dynamic spread staticUnknown=true, nodeAudio packOnly=true.
// 3. Verify constructor getter single-evaluation, dev:false + tools:true coexistence, and capabilities attribution.
// 4. Verify 3-launch CLI quality override cycle (low -> --quality medium -> low) & 1B x 2A 3-layer attribution counterexample.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { scanModule } from '../tools/pack-scan.mjs';
import { selectedFeatures, bindings } from '../src/services.js';
import { createEngine } from '../src/engine.js';

const scanFull = body => scanModule("import { runGame } from 'threedog-native/core';" + body, true,
  id => id === 'threedog-native/core' ? 'factory' : null);
const scan = body => [...scanFull(body).selected];

// 1. Offline selection equivalence + order preservation + explain records
for (const opts of [
  {},
  { threads: false },
  { threads: 0 },
  { threads: 'auto' },
  { streaming: true },
  { streaming: true, threads: false },
  { state: true },
  { gameplay: true },
  { actions: true },
  { gameplay: true, cameras: false, rays: false, rules: false },
  { audio: true },
]) {
  const literal = JSON.stringify(opts);
  const inlineRes = scanFull('runGame(' + literal + ',setup)');
  const namedRes = scanFull('const opts=' + literal + ';runGame(opts,setup)');
  const inline = [...inlineRes.selected];
  const named = [...namedRes.selected];
  const explain = [];
  const actual = selectedFeatures((k, f = false) => opts[k] ?? f, explain);
  const expectedPack = opts.audio ? [...actual, 'nodeAudio'] : actual;
  assert.deepEqual(named, expectedPack, `named mismatch for ${literal}`);
  assert.deepEqual(inline, named, `inline mismatch for ${literal}`);
  assert.equal(explain.length, Object.keys(bindings).length);
  console.log(literal, actual);
}

// Specific Task 2A reason semantics
{
  const expEmpty = [];
  assert.deepEqual(selectedFeatures((k, f = false) => ({})[k] ?? f, expEmpty), []);
  const thEmpty = expEmpty.find(e => e.feature === 'threads');
  assert.deepEqual(thEmpty, { feature: 'threads', selected: false, reason: 'default', dependsOn: [] });

  const expZero = [];
  assert.deepEqual(selectedFeatures((k, f = false) => ({ threads: 0 })[k] ?? f, {
    entries: expZero,
    meta: k => ({ explicit: k === 'threads' }),
  }), ['threads']);
  assert.deepEqual(expZero.find(e => e.feature === 'threads'), { feature: 'threads', selected: true, reason: 'explicit', dependsOn: [] });

  const expDep = [];
  const selDep = selectedFeatures((k, f = false) => ({ streaming: true, threads: false })[k] ?? f, {
    entries: expDep,
    meta: k => ({ explicit: k === 'streaming' || k === 'threads' }),
  });
  assert.deepEqual(selDep, ['threads', 'streaming']);
  assert.deepEqual(expDep.find(e => e.feature === 'threads'), { feature: 'threads', selected: true, reason: 'dependency', dependsOn: ['streaming'] });

  const expGpOptOut = [];
  const selGp = selectedFeatures((k, f = false) => ({ gameplay: true, cameras: false })[k] ?? f, {
    entries: expGpOptOut,
    meta: k => ({ explicit: k === 'gameplay' || k === 'cameras' }),
  });
  assert.ok(selGp.includes('gameplay') && selGp.includes('actions') && selGp.includes('rules') && selGp.includes('rays'));
  assert.ok(!selGp.includes('cameras'));
  assert.deepEqual(expGpOptOut.find(e => e.feature === 'cameras'), { feature: 'cameras', selected: false, reason: 'explicit', dependsOn: [] });
  assert.deepEqual(expGpOptOut.find(e => e.feature === 'rules'), { feature: 'rules', selected: true, reason: 'dependency', dependsOn: ['gameplay'] });
}

// 2. Dynamic spread & opaque factory use: staticUnknown=true (never masquerades as explicit), nodeAudio packOnly=true
for (const body of [
  'const opts={};opts.audio=true;runGame(opts,setup)',
  'const opts={};tweak(opts);runGame(opts,setup)',
  'const opts={};function f(opts){runGame(opts,setup)}',
  'const opts={...dynamic};runGame(opts,setup)',
  'export const opts={};runGame(opts,setup)',
]) {
  const res = scanFull(body);
  for (const name of Object.keys(bindings)) {
    assert.ok(res.selected.has(name), `${body} missing ${name}`);
  }
  assert.ok(res.selected.has('nodeAudio'), `${body} missing nodeAudio`);
  const spreadRows = res.explain.filter(r => r.selected);
  assert.ok(spreadRows.length > 0 && spreadRows.every(r => r.staticUnknown === true && r.reason === 'static-unknown'),
    `dynamic call must mark staticUnknown=true, never explicit: ${body}`);
  const na = res.explain.find(r => r.feature === 'nodeAudio');
  assert.equal(na?.packOnly, true, 'nodeAudio must be marked packOnly=true');
}

// 3. Constructor getter single-evaluation + dev:false with tools:true + capabilities attribution
{
  let getterCalls = 0;
  const opts = {
    headless: true,
    warp: true,
    width: 64,
    height: 64,
    dev: false,
    tools: true,
    streaming: true,
    threads: false,
    quality: { preset: 'low', rt: false, upscaler: 'off', ddgi: false },
    get gameplay() {
      getterCalls++;
      return false;
    },
  };
  const e = createEngine(opts);
  try {
    assert.equal(getterCalls, 1, `service getter must be evaluated exactly once, got ${getterCalls}`);
    assert.ok(e.dev, 'tools:true must install dev tools even when dev:false');
    assert.equal(e.devBridge, null, 'dev:false must not start devBridge');
    const caps = e.describe('capabilities').capabilities;
    assert.ok(caps.attribution?.services, 'capabilities must expose attribution.services');
    const thRow = caps.attribution.services.find(s => s.feature === 'threads');
    assert.equal(thRow.selected, true);
    assert.equal(thRow.reason, 'dependency');
    assert.deepEqual(thRow.dependsOn, ['streaming']);
    const toolsRow = caps.attribution.services.find(s => s.feature === 'tools');
    assert.equal(toolsRow.selected, true);
    assert.equal(toolsRow.reason, 'explicit');
    assert.equal(toolsRow.controller, 'project');
    const qAttr = caps.attribution.quality;
    assert.equal(qAttr.requested, 'low');
    assert.equal(qAttr.controller, 'project');
    assert.equal(qAttr.evidenceSource, 'direct');
  } finally {
    await e.dispose();
  }
}

// 4. Three-launch CLI quality override cycle (low -> --quality medium -> low) + 1B x 2A 3-layer attribution counterexample
{
  const cliBin = resolve(import.meta.dirname, '../bin/threedog-native.mjs');
  const dir = mkdtempSync(join(tmpdir(), '3dog-attrib-3launch-'));
  try {
    writeFileSync(join(dir, 'main.mjs'), `
import { writeFileSync } from 'node:fs';
import { runGame } from 'threedog-native/core';

const mode = process.env.ATTRIB_MODE || 'project-low';
const projectOpts = mode === 'default-auto'
  ? { width: 96, height: 64, quality: { rt: false, upscaler: 'off', ddgi: false } }
  : { width: 96, height: 64, quality: 'low' };

await runGame(projectOpts, engine => {
  engine.events.once('engine:ready', () => {
    const beforeRuntime = {
      caps: engine.describe('capabilities').capabilities.attribution.quality,
      lighting: engine.inspectLighting().attribution,
    };
    let afterRuntime = null;
    let afterRevert = null;
    if (mode === 'three-layer') {
      const prevPreset = engine.gfx.quality.preset;
      engine.gfx.quality.preset = 'high';
      afterRuntime = engine.describe('capabilities').capabilities.attribution.quality;
      engine.gfx.quality.preset = prevPreset;
      afterRevert = engine.describe('capabilities').capabilities.attribution.quality;
    }
    writeFileSync(process.env.OUT_FILE, JSON.stringify({ beforeRuntime, afterRuntime, afterRevert }, null, 2));
  });
});
`);

    const runOne = (outName, extraArgs = [], env = {}) => {
      const outPath = join(dir, outName);
      const res = spawnSync(process.execPath, [cliBin, 'main.mjs', '--headless', '--frames', '2', '--no-rt', '--no-upscale', ...extraArgs], {
        cwd: dir,
        encoding: 'utf8',
        timeout: 90000,
        windowsHide: true,
        env: { ...process.env, THREEDOG_NATIVE_GUIDE: '0', OUT_FILE: outPath, ...env },
      });
      assert.equal(res.status, 0, `${outName} failed:\n${res.stderr}\n${res.stdout}`);
      return JSON.parse(readFileSync(outPath, 'utf8'));
    };

    // Launch 1: project quality: 'low'
    const run1 = runOne('run1.json', [], { ATTRIB_MODE: 'project-low' });
    assert.equal(run1.beforeRuntime.caps.requested, 'low');
    assert.equal(run1.beforeRuntime.caps.effective, 'low');
    assert.equal(run1.beforeRuntime.caps.controller, 'project');
    assert.equal(run1.beforeRuntime.caps.evidenceSource, 'direct');

    // Launch 2: CLI --quality medium overrides project 'low'
    const run2 = runOne('run2.json', ['--quality', 'medium'], { ATTRIB_MODE: 'project-low' });
    assert.equal(run2.beforeRuntime.caps.requested, 'medium');
    assert.equal(run2.beforeRuntime.caps.projectRequested, 'low');
    assert.equal(run2.beforeRuntime.caps.cliRequested, 'medium');
    assert.equal(run2.beforeRuntime.caps.effective, 'medium');
    assert.equal(run2.beforeRuntime.caps.controller, 'cli');

    // Launch 3: remove CLI flag -> reverts cleanly back to project 'low'
    const run3 = runOne('run3.json', [], { ATTRIB_MODE: 'project-low' });
    assert.equal(run3.beforeRuntime.caps.requested, 'low');
    assert.equal(run3.beforeRuntime.caps.effective, 'low');
    assert.equal(run3.beforeRuntime.caps.controller, 'project');

    // 1B x 2A 3-layer counterexample: default -> project explicit -> runtime override -> revert
    const runDefault = runOne('run-default.json', [], { ATTRIB_MODE: 'default-auto' });
    assert.equal(runDefault.beforeRuntime.caps.requested, 'auto');
    assert.equal(runDefault.beforeRuntime.caps.controller, 'default');
    assert.equal(runDefault.beforeRuntime.lighting.exposure.evidenceSource, 'direct');

    const runLayers = runOne('run-layers.json', [], { ATTRIB_MODE: 'three-layer' });
    assert.equal(runLayers.beforeRuntime.caps.effective, 'low');
    assert.equal(runLayers.beforeRuntime.caps.controller, 'project');
    assert.equal(runLayers.afterRuntime.effective, 'high');
    assert.equal(runLayers.afterRuntime.controller, 'runtime');
    assert.equal(runLayers.afterRevert.effective, 'low');
    assert.equal(runLayers.afterRevert.controller, 'project');

    console.log('PASS 3-launch low -> medium -> low & 3-layer attribution counterexample');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

console.log('PASS service-selection-check (M2 Steps 4 & 5: attribution + Task 2A)');
