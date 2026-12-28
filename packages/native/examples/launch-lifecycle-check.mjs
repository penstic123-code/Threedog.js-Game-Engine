// Exercise the real launcher and a separate client, plus M2 Step 2 (1B) string quality preservation,
// --observe-steps validation, and atomic post-disposal observation publication guards.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { connect, waitForSession } from '../src/control/client.js';
import { handoff } from '../bin/handoff.mjs';

const runBin = resolve(import.meta.dirname, '../bin/run.mjs');
const cliBin = resolve(import.meta.dirname, '../bin/threedog-native.mjs');

async function exercise(source, frames) {
  const cwd = mkdtempSync(join(tmpdir(), '3dog-lifecycle-'));
  console.log(source, frames, cwd);
  const entry = source === 'legacy'
    ? "import { createEngine } from 'threedog'; const e = createEngine(options); observe(e); e.start();"
    : "import { runGame } from 'threedog-native/core'; await runGame(options, observe);";
  writeFileSync(join(cwd, 'game.mjs'), `import { writeFileSync } from 'node:fs';
let ticks = 0, closed = false;
process.on('exit', () => writeFileSync('result.json', JSON.stringify({ ticks, closed })));
const options = { dev: ${source === 'option' || source === 'legacy'}, headless: true, width: 96, height: 64, saveDir: './project-saves',
  quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off' } };
function observe(e) {
  e.host.storage().setItem('ordinary-dev', 'yes');
  e.onFixed(() => { ticks++; });
  const dispose = e.dispose.bind(e);
  e.dispose = async (...args) => { await dispose(...args); closed = true; };
}
${entry}`);
  const args = [runBin, 'game.mjs'];
  if (frames) args.push('--headless', '--frames', String(frames));
  if (source === 'flag') args.push('--dev');
  const child = spawn(process.execPath, args, { cwd, windowsHide: true, timeout: 60000, stdio: 'inherit',
    env: { ...process.env, THREEDOG_DEV: source === 'env' ? '1' : '0', THREEDOG_DEV_ROOT: cwd, THREEDOG_SAVE_DIR: join(cwd, 'saves') } });
  const exit = once(child, 'exit');
  try {
    if (!frames) {
      const opts = { root: cwd, pid: child.pid };
      await waitForSession(opts, { child });
      const client = await connect(opts);
      await client.call('engine.wait', { ready: true });
      const state = await client.call('engine.status', { sources: true });
      const tracked = source === 'flag' || source === 'env';
      assert.equal(state.sources.status, tracked ? 'match' : 'unknown');
      if (tracked) assert.equal(state.sources.entry, 'game.mjs');
      await assert.rejects(client.call('engine.reload', { kind: 'module', path: 'game.mjs' }), /Restart/);
      const result = await client.call('engine.step', { frames: 3 });
      assert.equal(result.stepped, 3);
      await client.call('engine.quit');
    }
    assert.equal((await exit)[0], 0);
    const actual = JSON.parse(readFileSync(join(cwd, 'result.json'), 'utf8'));
    console.log('after exit', actual);
    assert.deepEqual(actual, { ticks: frames || 3, closed: true });
    assert.equal(JSON.parse(readFileSync(join(cwd, 'saves', '_storage.json'), 'utf8'))['ordinary-dev'], 'yes');
    assert(!existsSync(join(cwd, 'project-saves')));
  } finally {
    if (child.exitCode === null && !child.signalCode) { child.kill(); await exit; }
    rmSync(cwd, { recursive: true, force: true, maxRetries: 4 });
  }
}

function runSync(bin, args, cwd, extraEnv = {}) {
  return spawnSync(process.execPath, [bin, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 90000,
    windowsHide: true,
    env: { ...process.env, TEMP: cwd, TMP: cwd, TMPDIR: cwd, THREEDOG_NATIVE_GUIDE: '0', ...extraEnv },
  });
}

function testStringQualityWithOverrides() {
  const cwd = mkdtempSync(join(tmpdir(), '3dog-str-quality-'));
  try {
    writeFileSync(join(cwd, 'empty.mjs'), 'export default 1;');
    const missing = runSync(runBin, ['empty.mjs', '--headless', '--shot', 'missing.png', '--frames', '1,2'], cwd);
    assert.notEqual(missing.status, 0);
    assert.match(missing.stderr, /without a running engine/i);
    assert(!existsSync(join(cwd, 'missing.1.png')));
    writeFileSync(join(cwd, 'main.mjs'), `
import { writeFileSync } from 'node:fs';
import { runGame } from 'threedog-native/core';
await runGame({ quality: 'low', width: 96, height: 64 }, engine => {
  engine.events.once('engine:ready', () => {
    const running = engine._backend?.method?.running ?? null;
    writeFileSync('quality.json', JSON.stringify({
      preset: engine.gfx?.quality?.preset ?? null,
      running,
    }));
  });
});
`);
    for (const [args, reason] of [
      [['--frames', '2,2', '--shot', 'view.png'], /strictly increasing/],
      [['--frames', '1,2'], /--shot view.png/],
      [['--frames', '1,2', '--shot', 'view.png', '--bench'], /single frame count/],
      [['--frames', '5', '--shot', 'view.png', '--bench'], /--frames >= 60/],
    ]) {
      const bad = runSync(runBin, ['main.mjs', '--headless', ...args], cwd);
      assert.notEqual(bad.status, 0);
      assert.match(bad.stderr, reason);
      assert(!existsSync(join(cwd, 'quality.json')), 'invalid capture started the game');
    }
    const res = runSync(cliBin, ['main.mjs', '--headless', '--frames', '1,2', '--shot', 'view.png', '--allow-blank', '--no-rt', '--no-upscale'], cwd);
    assert.equal(res.status, 0, res.stderr + res.stdout);
    assert(!existsSync(join(cwd, 'view.png')));
    for (const frame of [1, 2]) assert(readFileSync(join(cwd, 'view.' + frame + '.png')).length > 8);
    const out = JSON.parse(readFileSync(join(cwd, 'quality.json'), 'utf8'));
    assert.equal(out.preset, 'low', `string quality 'low' must survive --no-rt/--no-upscale, got ${JSON.stringify(out)}`);
    assert.equal(out.running?.rt, false);
    assert.equal(out.running?.upscaler, 'off');
    console.log('PASS string quality preserved with --no-rt --no-upscale:', out);
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

function testObservationSaveIsolation() {
  const cwd = mkdtempSync(join(tmpdir(), '3dog-save-scope-'));
  try {
    const entry = join(cwd, 'storage.mjs');
    const external = join(cwd, 'external'), chosen = join(cwd, 'chosen');
    const sentinel = '{"origin":"external"}\n';
    mkdirSync(external);
    mkdirSync(chosen);
    writeFileSync(join(external, '_storage.json'), sentinel);
    writeFileSync(join(chosen, '_storage.json'), '{"origin":"chosen"}');
    writeFileSync(entry, `
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { runGame } from ${JSON.stringify(new URL('../src/launch.js', import.meta.url).href)};
const mode = process.env.TEST_MODE;
await runGame({ quality: 'low', width: 96, height: 64,
  saveDir: './project-saves', storeOpts: { dir: './project-slots' } }, async engine => {
  const dir = engine.host.saveStore().dir;
  const storage = engine.host.storage();
  const origin = storage.getItem('origin');
  storage.setItem('probe', mode);
  await engine.host.cacheStore.put('probe', new Uint8Array([3]));
  writeFileSync(mode + '-paths.json', JSON.stringify({
    dir, origin, storage: existsSync(join(dir, '_storage.json')), cache: existsSync(join(dir, 'gen-cache', 'probe')),
  }));
  if (mode === 'failure') throw Error('injected observation setup failure');
  engine.describe.add('probe', () => ({ origin }));
});
`);
    // Bypass the outer CLI's child-environment cleanup on both supported entry paths.
    for (const mode of ['implicit', 'explicit', 'failure']) {
      const explicit = mode === 'explicit';
      const out = join(cwd, mode + '.json');
      const args = ['--dev', '--observe', out, '--frames', '1', '--no-rt', '--no-ddgi', '--no-upscale'];
      if (explicit) args.push('--save-dir', chosen, '--fresh', '--query', 'fresh=0', '--play');
      const r = runSync(explicit ? entry : runBin, explicit ? args : [entry, ...args], cwd, {
        TEST_MODE: mode, THREEDOG_DEV_ROOT: cwd, THREEDOG_SAVE_DIR: external,
      });
      assert.equal(readFileSync(join(external, '_storage.json'), 'utf8'), sentinel);
      assert.deepEqual(readdirSync(external), ['_storage.json']);
      assert(!existsSync(join(cwd, 'project-saves')) && !existsSync(join(cwd, 'project-slots')));
      if (mode === 'failure') {
        assert.notEqual(r.status, 0);
        assert.match(r.stderr, /injected observation setup failure/);
        assert(!existsSync(out));
      } else {
        assert.equal(r.status, 0, r.stderr + r.stdout);
        const { conditions } = JSON.parse(readFileSync(out, 'utf8'));
        assert.equal(conditions.devBridge, true);
        assert.equal(conditions.urlStateDev, true);
        assert.equal(conditions.freshRequested, explicit ? '0' : null);
        assert.equal(conditions.playRequested, explicit);
        if (explicit) assert.match(conditions.initialSave, /^sha256:/);
        else assert.equal(conditions.initialSave, 'empty');
      }
      const paths = JSON.parse(readFileSync(join(cwd, mode + '-paths.json'), 'utf8'));
      assert.equal(paths.origin, explicit ? 'chosen' : null);
      assert(paths.storage && paths.cache, 'storage and cache must share the save store directory');
      if (explicit) {
        assert.equal(paths.dir, chosen);
        assert.equal(JSON.parse(readFileSync(join(chosen, '_storage.json'), 'utf8')).probe, mode);
        assert.deepEqual([...readFileSync(join(chosen, 'gen-cache', 'probe'))], [3]);
      } else {
        assert.match(paths.dir, /3dog-observe-/);
        assert(!existsSync(paths.dir), 'temporary storage must be removed after shutdown or setup failure');
      }
    }
    console.log('PASS isolated observation storage and cache on both entry paths and setup failure');
  } finally {
    rmSync(cwd, { recursive: true, force: true, maxRetries: 4 });
  }
}

function testAtomicObservationCases() {
  const cwd = mkdtempSync(join(tmpdir(), '3dog-observe-atomic-'));
  try {
    const entry = join(cwd, 'main.mjs');
    writeFileSync(entry, `
import { runGame } from 'threedog-native/core';
const mode = process.env.TEST_MODE || 'ok';
const mutableState = { value: 0 };
let stepCount = 0;

await runGame({ quality: 'low', width: 96, height: 64, gameplay: true }, engine => {
  engine.describe.add('probe', () => mutableState);
  if (mode === 'dispose-module-throw') {
    engine.use({
      name: 'bad-dispose-mod',
      dispose() { throw new Error('injected module dispose failure'); },
    });
  }
  if (mode === 'dispose-reject') {
    const origDispose = engine.dispose.bind(engine);
    engine.dispose = async (...args) => {
      await origDispose(...args);
      throw new Error('injected async dispose rejection');
    };
  }
  engine.onFixed(() => {
    stepCount++;
    mutableState.value = stepCount * 10;
    if (mode === 'early-evicted-render') {
      if (stepCount === 1) {
        engine.faults.softFailed(new Error('early frame-1 render failure'), 'draw');
      } else if (stepCount === 2) {
        for (let i = 0; i < 25; i++) {
          engine.faults.resourceFailed(new Error('noise resource error #' + i));
        }
      }
    }
    if (mode === 'last-frame-shader' && stepCount === 4) {
      engine.renderer.backend.shaderFaults.push(Object.assign(new Error('injected last-frame shader fault'), { code: 'shader-compile-failed' }));
    }
    if (mode === 'early-exit' && stepCount === 2) {
      engine.dispose();
    }
  });
});
`);

    // 1. Clean v2 multi-step observation succeeds and deep-clones each step despite mutableState reuse
    const v2File = join(cwd, 'ok-v2.json');
    const okRes = runSync(cliBin, ['main.mjs', '--frames', '6', '--observe', v2File, '--observe-steps', '2,4,6', '--no-rt', '--no-ddgi', '--no-upscale'], cwd, { TEST_MODE: 'ok', THREEDOG_DEV: '0' });
    assert.equal(okRes.status, 0, okRes.stderr + okRes.stdout);
    assert.equal(existsSync(v2File), true);
    const v2Doc = JSON.parse(readFileSync(v2File, 'utf8'));
    assert.equal(v2Doc.version, 2);
    assert.deepEqual(v2Doc.steps, [2, 4, 6]);
    assert.equal(v2Doc.samples.length, 3);
    assert.deepEqual(v2Doc.samples.map(s => s.record.state.probe.value), [20, 40, 60], 'each sample must be deep-cloned independently');
    assert.equal(v2Doc.samples[0].record.conditions.selectedQuality.preset, 'low');
    for (const { record: { conditions } } of v2Doc.samples) {
      assert.equal(conditions.devBridge, false);
      assert.equal(conditions.urlStateDev, false);
      assert.equal(conditions.freshRequested, null);
      assert.equal(conditions.playRequested, false);
      assert.equal(conditions.noDdgi, true);
      assert.equal(conditions.selectedQuality.ddgiRequested, false);
      assert.equal(conditions.selectedQuality.ddgiSource, '--no-ddgi');
    }
    const noLeftovers = () => assert.deepEqual(readdirSync(cwd).filter(name => name.startsWith('3dog-observe-')), []);
    noLeftovers();
    assert.equal(v2Doc.samples[0].record.conditions.initialSave, 'empty');
    assert.ok(v2Doc.samples[0].record.conditions.initialCamera);
    assert.equal('revision' in v2Doc.samples[0].record.conditions, false);
    const hV2 = handoff(entry, null, v2File);
    assert.deepEqual(hV2.evidence.sampling, { version: 2, frames: 6, steps: [2, 4, 6], shownStep: 6 });
    assert.deepEqual(hV2.evidence.observed.probe, { value: 60 });

    // 2. Existing target file must NOT be overwritten
    const existingFile = join(cwd, 'existing.json');
    const sentinel = '{"keep":"untouched"}\n';
    writeFileSync(existingFile, sentinel);
    const existRes = runSync(runBin, ['main.mjs', '--frames', '4', '--observe', existingFile], cwd, { TEST_MODE: 'ok' });
    assert.notEqual(existRes.status, 0, 'existing observation file must fail');
    assert.equal(readFileSync(existingFile, 'utf8'), sentinel, 'existing file bytes must remain untouched');

    // 3. Invalid --observe-steps combinations must fail without writing output
    const badCombos = [
      ['main.mjs', '--observe', join(cwd, 'bad1.json'), '--observe-steps', '2,4'], // missing --frames
      ['main.mjs', '--frames', '4', '--observe', join(cwd, 'bad2.json'), '--observe-steps', '2,4', '--pixel', '4,4'], // pixel forbidden
      ['main.mjs', '--frames', '6', '--observe', join(cwd, 'bad3.json'), '--observe-steps', '2,2,6'], // duplicate
      ['main.mjs', '--frames', '6', '--observe', join(cwd, 'bad4.json'), '--observe-steps', '2,4'], // last != frames
      ['main.mjs', '--frames', '70', '--observe', join(cwd, 'bad5.json'), '--observe-steps', Array.from({ length: 65 }, (_, i) => i + 1).join(',') + ',70'], // > 64
    ];
    for (let i = 0; i < badCombos.length; i++) {
      const r = runSync(runBin, badCombos[i], cwd, { TEST_MODE: 'ok' });
      assert.notEqual(r.status, 0, `bad combo ${i} should fail`);
      assert.equal(existsSync(join(cwd, `bad${i + 1}.json`)), false);
    }

    // 4. Failure branches that must exit non-zero and NEVER publish a trusted observation file
    const failModes = [
      { mode: 'last-frame-shader', frames: '4', error: /injected last-frame shader fault/ },
      { mode: 'early-evicted-render', frames: '4', error: /early frame-1 render failure/ },
      { mode: 'early-exit', frames: '6', steps: '2,4,6', error: /ended early/ },
      { mode: 'dispose-module-throw', frames: '4', error: /injected module dispose failure/ },
      { mode: 'dispose-reject', frames: '4', steps: '2,4', error: /injected async dispose rejection/ },
    ];
    for (const tc of failModes) {
      const out = join(cwd, `fail-${tc.mode}.json`);
      const args = ['main.mjs', '--frames', tc.frames, '--observe', out, '--no-rt', '--no-upscale'];
      if (tc.steps) args.push('--observe-steps', tc.steps);
      const r = runSync(cliBin, args, cwd, { TEST_MODE: tc.mode });
      assert.notEqual(r.status, 0, `mode ${tc.mode} must exit non-zero`);
      assert.match(r.stderr, tc.error, tc.mode + ': ' + r.stderr.slice(-800));
      noLeftovers();
      assert.equal(existsSync(out), false, `mode ${tc.mode} must NOT publish observation file`);
      console.log(`PASS atomic reject (${tc.mode}): exit=${r.status}, published=false`);
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

await exercise('legacy');
await exercise('option', 30);
await exercise('option');
await exercise('env');
await exercise('flag');
testStringQualityWithOverrides();
testObservationSaveIsolation();
testAtomicObservationCases();
console.log('PASS explicit frames, option, environment, CLI dev sessions, string quality merge, and atomic observation guards');

