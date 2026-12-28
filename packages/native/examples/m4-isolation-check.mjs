// M4-2 verification: heavy RT isolation (@threedog/native-rt), legacy brick GI retirement on Native default,
// sectionHomes split, single-Three compatibility, and missing optional RT graceful error.
import assert from 'node:assert/strict';
import { statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import '../src/register.js';

const nativeRoot = resolve(import.meta.dirname, '..');
const repoRoot = resolve(nativeRoot, '../..');
const { createEngine, THREE } = await import('../src/core.js');
const { hasGiPass, hasRtFeature } = await import('../src/gi/registry.js');

// 1. Default Native engine (raster + ddgi) must NOT load heavy RT passes or legacy brick GI
{
  const e = createEngine({ headless: true, warp: true, width: 96, height: 64, quality: { preset: 'low', rt: false, upscaler: 'off', ddgi: false } });
  try {
    await e.start();
    assert.equal(hasGiPass('ddgi'), true, 'ddgi pass must be registered in default Native core');
    assert.equal(hasGiPass('rtgi'), false, 'rtgi must NOT be registered on default raster path');
    assert.equal(hasGiPass('restir'), false, 'restir must NOT be registered on default raster path');
    assert.equal(hasRtFeature('regir'), false, 'regir must NOT be registered on default raster path');
    assert.equal(hasRtFeature('rrGuides'), false, 'rrGuides must NOT be registered on default raster path');
    assert.equal(e.gfx.gi.off, 'retired-on-native-default', 'Native default must use retired noop brick GI facade');
    assert.deepEqual(e.gfx.gi.info(), []);
    assert.equal(e.gfx.gi.poolInfo(), null);
    // Calling set({ auto: false }) on retired facade must stay a safe no-op
    e.gfx.gi.set({ auto: false });
    assert.equal(e.gfx.gi.off, 'retired-on-native-default');
  } finally {
    await e.dispose();
  }
}

// 2. Packed mode without brickGi: true rejects legacy brick GI add() / set({ auto: true }) cleanly
{
  const prev = process.env.THREEDOG_PACKED;
  process.env.THREEDOG_PACKED = '1';
  const e = createEngine({ headless: true, warp: true, width: 64, height: 64, quality: { preset: 'low', rt: false, upscaler: 'off', ddgi: false } });
  try {
    assert.throws(
      () => e.gfx.gi.set({ auto: true }),
      err => err?.code === 'native-brick-gi-retired',
      'packed Native without brickGi:true must throw native-brick-gi-retired',
    );
    assert.throws(
      () => e.gfx.gi.add({ kind: 'volume', box: { min: [-1, 0, -1], max: [1, 1, 1] } }),
      err => err?.code === 'native-brick-gi-retired',
      'packed Native add() without brickGi:true must throw native-brick-gi-retired',
    );
  } finally {
    await e.dispose();
    if (prev === undefined) delete process.env.THREEDOG_PACKED;
    else process.env.THREEDOG_PACKED = prev;
  }
}

// 3. Missing optional @threedog/native-rt (simulated via THREEDOG_NATIVE_RT_DISABLE=1)
{
  const runSub = (code, extraEnv = {}) => spawnSync(
    process.execPath,
    ['--import', pathToFileURL(join(nativeRoot, 'src/register.js')).href, '--input-type=module', '-e', code],
    { cwd: repoRoot, encoding: 'utf8', env: { ...process.env, THREEDOG_NATIVE_RT_DISABLE: '1', ...extraEnv } },
  );
  // 3a. Raster path runs cleanly without @threedog/native-rt
  const okRun = runSub(`
    import { createEngine } from 'threedog-native/core';
    const e = createEngine({ headless: true, warp: true, width: 64, height: 64, quality: { preset: 'low', rt: false, upscaler: 'off', ddgi: false } });
    await e.start();
    await e.dispose();
    console.log('RASTER_OK');
  `);
  assert.equal(okRun.status, 0, `raster must work without @threedog/native-rt:\n${okRun.stderr}`);
  assert.match(okRun.stdout, /RASTER_OK/);

  // 3b. Explicit heavy RT (giPass: 'rtgi' or dlss-rr) fails cleanly with native-rt-unavailable
  const rtRun = runSub(`
    import { ensureNativeRt } from '${pathToFileURL(join(nativeRoot, 'src/gi/rtLoader.js')).href}';
    try {
      ensureNativeRt('rt');
      process.exit(2);
    } catch (err) {
      if (err?.code === 'native-rt-unavailable') { console.log('RT_UNAVAILABLE_OK'); process.exit(0); }
      console.error(err);
      process.exit(3);
    }
  `);
  assert.equal(rtRun.status, 0, `missing @threedog/native-rt must throw native-rt-unavailable:\n${rtRun.stderr}`);
  assert.match(rtRun.stdout, /RT_UNAVAILABLE_OK/);
}

// 4. Compatibility forward: importing @threedog/native-rt and threedog-native/gi works and shares single Three
{
  const rtMod = await import('@threedog/native-rt');
  assert.equal(typeof rtMod.registerNativeRtPasses, 'function');
  assert.equal(hasGiPass('rtgi'), true);
  assert.equal(hasGiPass('restir'), true);
  assert.equal(hasRtFeature('regir'), true);
  assert.equal(hasRtFeature('rrGuides'), true);
  const rootMod = await import('threedog-native');
  assert.equal(rootMod.THREE.Vector3, THREE.Vector3, 'root and core entries must share single Three');
}

// 5. sectionHomes split: sectionHomes.generated.js < 4 KB and threedog/metadata still re-exports it
{
  const homesPath = join(repoRoot, 'packages/engine/core/inspect/sectionHomes.generated.js');
  const metaPath = join(repoRoot, 'packages/engine/core/inspect/metadata.generated.js');
  const homesSize = statSync(homesPath).size;
  const metaSize = statSync(metaPath).size;
  assert.ok(homesSize > 200 && homesSize < 4096, `sectionHomes.generated.js should be tiny, got ${homesSize} B`);
  assert.ok(metaSize > 100000, `metadata.generated.js should hold full metadata, got ${metaSize} B`);
  const { sectionHomes: direct } = await import('threedog/section-homes');
  const { sectionHomes: compat } = await import('threedog/metadata');
  assert.deepEqual(direct, compat, 'threedog/section-homes and threedog/metadata must export identical sectionHomes');
  assert.equal(direct.quests, 'quests()');
  console.log(`sectionHomes split OK: ${homesSize} B vs metadata ${metaSize} B`);
}

// 6. @threedog/tools npm pack --dry-run excludes all 55 repo-only rules
{
  const r = spawnSync('npm.cmd', ['pack', '--dry-run', '--json', '--ignore-scripts'], {
    cwd: join(repoRoot, 'packages/tools'),
    encoding: 'utf8',
    shell: true,
  });
  assert.equal(r.status, 0, `npm pack --dry-run failed: ${r.stderr}`);
  const packed = JSON.parse(r.stdout)[0].files.map(f => f.path);
  const packedRules = packed.filter(p => /^rules\/R\d+/.test(p));
  assert.equal(packedRules.length, 10, `expected only 10 game:true rules in @threedog/tools pack, got ${packedRules.length}: ${packedRules.join(', ')}`);
  console.log(`@threedog/tools pack rules OK: ${packedRules.length} game rules (55 repo-only rules excluded)`);
}

console.log('PASS m4-isolation-check (M4-2)');
