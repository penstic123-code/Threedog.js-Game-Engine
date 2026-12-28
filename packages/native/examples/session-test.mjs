#!/usr/bin/env node
// Verifies Shared Runtime Step 5: unmodified threedog init template on native via bin/run.mjs and full CLI-driven session lifecycle.
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { lookNumbers, assertNotBlank } from '../../tools/picture/look.mjs';
import { decodeImage } from '../../tools/lib/image.mjs';
import { copyTemplates } from '../../tools/lib/scaffold.mjs';
import { isolateTestSession } from './fixtures/tempProject.mjs';
isolateTestSession();

const nativeDir = resolve(import.meta.dirname, '..');
const repoRoot = resolve(nativeDir, '../..');
const cliBin = resolve(repoRoot, 'packages/tools/bin/threedog.mjs');
const runBin = resolve(nativeDir, 'bin/run.mjs');

const tmpRoot = mkdtempSync(join(tmpdir(), 'native-session-test-'));
const blankDir = join(tmpRoot, 'blank');
const gameDir = join(tmpRoot, 'game');
const saveBlank = join(tmpRoot, 'save-blank');
const saveGame = join(tmpRoot, 'save-game');
const saveTier = join(tmpRoot, 'save-tier');

function runCliRaw(args, cwd) {
  const r = spawnSync(process.execPath, [cliBin, ...args], {
    cwd,
    encoding: 'utf8',
    timeout: 30000,
  });
  return r;
}

function runCli(args, cwd) {
  console.log(`$ threedog ${args.join(' ')}`);
  const r = runCliRaw(args, cwd);
  if (r.stdout) process.stdout.write(r.stdout);
  if (r.stderr) process.stderr.write(r.stderr);
  if (r.status !== 0) {
    throw new Error(`CLI failed (exit ${r.status}): threedog ${args.join(' ')}`);
  }
  return r.stdout;
}

function runJs(expr, cwd) {
  const out = runCli(['js', '--json', expr], cwd);
  const parsed = JSON.parse(out);
  if (!parsed.ok) throw new Error(`threedog js failed: ${parsed.text}`);
  const prefix = '✓ ';
  const body = parsed.text.startsWith(prefix) ? parsed.text.slice(prefix.length) : parsed.text;
  try {
    return JSON.parse(body);
  } catch {
    return body;
  }
}

// 60 s: a hardware-GPU launch compiles the full tier's pipelines before the dev bridge comes up (about 16 s on an RTX card at high); what this waits for is the bridge, not a start-time budget
async function waitForDevJson(child, dir, logs, timeoutMs = 60000) {
  const devJson = join(dir, '.threedog/dev.json');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`game exited early (code ${child.exitCode}):\n${logs.out}\n${logs.err}`);
    }
    if (existsSync(devJson)) {
      try {
        const info = JSON.parse(readFileSync(devJson, 'utf8'));
        if (info.pid === child.pid && info.port && info.token) return info;
      } catch { /* half-written, retry */ }
    }
    await new Promise(r => setTimeout(r, 100));
  }
  throw new Error(`timed out waiting for ${devJson}:\n${logs.out}\n${logs.err}`);
}

function startGame(entryFile, dir, saveDir, extraArgs = []) {
  const logs = { out: '', err: '' };
  const child = spawn(
    process.execPath,
    [runBin, entryFile, '--dev', '--headless', '--width', '320', '--height', '180', '--save-dir', saveDir, ...extraArgs],
    { cwd: nativeDir, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  child.stdout.on('data', c => { logs.out += c; });
  child.stderr.on('data', c => { logs.err += c; });
  return { child, logs, dir };
}

async function stopGame(handle) {
  if (!handle) return;
  const { child, dir } = handle;
  if (child.exitCode === null) {
    child.kill('SIGTERM');
    await new Promise(r => {
      const t = setTimeout(() => { try { child.kill('SIGKILL'); } catch {} r(); }, 3000);
      child.once('exit', () => { clearTimeout(t); r(); });
    });
  }
  const devJson = join(dir, '.threedog/dev.json');
  if (existsSync(devJson)) {
    try {
      const info = JSON.parse(readFileSync(devJson, 'utf8'));
      if (info.pid === child.pid) rmSync(devJson, { force: true });
    } catch { /* ignore */ }
  }
}

async function pollJs(expr, cwd, pred, label, timeoutMs = 8000) {
  const deadline = Date.now() + timeoutMs;
  let last;
  while (Date.now() < deadline) {
    last = runJs(expr, cwd);
    if (pred(last)) return last;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`Timed out waiting for ${label}; last=${JSON.stringify(last)}`);
}

let activeGame = null;

try {
  // Part A: Unmodified blank threedog init template on native.
  copyTemplates(blankDir, { name: 'tplblank' });
  activeGame = startGame(join(blankDir, 'main.js'), blankDir, saveBlank, ['--warp']);
  await waitForDevJson(activeGame.child, blankDir, activeGame.logs);

  const rsBlank = runJs('engine.dev.runState', blankDir);
  assert.equal(rsBlank.state, 'title-frozen', 'unmodified template boots onto title-frozen');

  const stepBlank = runCliRaw(['step', '0.5'], blankDir);
  assert.notEqual(stepBlank.status, 0, 'step while title-frozen must return non-zero');
  assert.match(stepBlank.stdout, /Stepped 0 of 0\.5|frozen|title/i, 'step on title screen reports frozen/short');

  const blankTitleShot = join(tmpRoot, 'blank-title.png');
  runCli(['shot', '--live', blankTitleShot, '--no-picture'], blankDir);
  const imgTitle = await decodeImage(readFileSync(blankTitleShot));
  assert.equal(imgTitle.width, 320);
  assert.equal(imgTitle.height, 180);
  assertNotBlank(lookNumbers(imgTitle.data), 'blank title shot');

  const blankPlayShot = join(tmpRoot, 'blank-play.png');
  runCli(['shot', '--live', blankPlayShot, '--play', '--no-picture'], blankDir);
  const imgPlay = await decodeImage(readFileSync(blankPlayShot));
  assert.equal(imgPlay.width, 320);
  assert.equal(imgPlay.height, 180);
  assertNotBlank(lookNumbers(imgPlay.data), 'blank --play sky gradient shot');

  const blankPost = runJs("engine.describe().render.post.map(p => ({ name: p.name, on: p.on, held: p.held ?? null }))", blankDir);
  assert.ok(blankPost.some(p => p.name === 'ao'), `expected 'ao' in blank template post list, got ${JSON.stringify(blankPost)}`);
  assert.ok(blankPost.some(p => p.name === 'bloom'), `expected 'bloom' in blank template post list, got ${JSON.stringify(blankPost)}`);

  await stopGame(activeGame);
  activeGame = null;
  console.log('[session-test] Part A ok');

  // Part B: Full playthrough lifecycle on scaffolded template with walking + engine.data.
  copyTemplates(gameDir, { name: 'tplwalk' });
  const mainPath = join(gameDir, 'main.js');
  let mainSrc = readFileSync(mainPath, 'utf8');
  mainSrc = mainSrc.replace(
    "import { createEngine, world } from 'threedog';",
    "import { createEngine, world, colliders, followRig } from 'threedog';\nimport { characters, hud } from '@threedog/kits/rpg';",
  );
  mainSrc = mainSrc.replace(
    'engine.use(world(), settings({ freezeWorld: true }));',
    [
      'engine.use(world(), colliders(), characters(), hud(), settings({ freezeWorld: true }));',
      'engine.cameras.add(followRig());',
      'engine.hero = engine.players.add({ body: { ...presets.player.thirdPerson, spawn: [0, 0, 0] } }).character;',
      "engine.data.define.component('Marker', { tag: 'i32' });",
    ].join('\n'),
  );
  writeFileSync(mainPath, mainSrc, 'utf8');

  activeGame = startGame(mainPath, gameDir, saveGame, ['--warp']);
  await waitForDevJson(activeGame.child, gameDir, activeGame.logs);

  // 1. Title Frozen
  const s1 = runJs('({ runState: engine.dev.runState, tick: engine.time.tick })', gameDir);
  assert.equal(s1.runState.state, 'title-frozen');
  assert.equal(s1.tick, 0);

  const stepTitle = runCliRaw(['step', '0.5'], gameDir);
  assert.notEqual(stepTitle.status, 0, 'step while title-frozen must report short');
  assert.match(stepTitle.stdout, /Stepped 0 of 0\.5|frozen|title/i);
  assert.equal(runJs('engine.time.tick', gameDir), 0);

  // 2. Title -> Start (press Enter without --for)
  runCli(['press', 'Enter'], gameDir);
  const started = await pollJs(
    'await engine.ui.wait(); return { playing: engine.session.playing, titleOpen: engine.ui.isOpen("title"), frozen: engine.time.frozen };',
    gameDir,
    v => v.playing === true && v.titleOpen === false && v.frozen === false,
    'Start button to begin playthrough',
  );
  assert.equal(started.playing, true);

  // 3. Play & Walk
  const p0 = runJs('[engine.hero.position.x, engine.hero.position.z]', gameDir);
  runCli(['press', 'KeyD', '--for', '1'], gameDir);
  runCli(['step', '0.2'], gameDir);
  const walked = runJs(
    '({ playing: engine.session.playing, frozen: engine.time.frozen, tick: engine.time.tick, pos: [engine.hero.position.x, engine.hero.position.z] })',
    gameDir,
  );
  assert.equal(walked.playing, true);
  assert.equal(walked.frozen, false);
  assert.ok(walked.tick > 30, `expected tick > 30 after walking, got ${walked.tick}`);
  assert.ok(Math.hypot(walked.pos[0] - p0[0], walked.pos[1] - p0[1]) > 0.5, 'player should move after KeyD --for 1');

  // 4. Spawn runtime world record + ECS entity and Save
  const saved = runJs(
    "engine.world.add({ id: 'loot1', kind: 'crate', position: [2, 0, -2] }); engine.data.spawn({ Marker: { tag: 42 } }); await engine.saves.save('manual1'); return { tick: engine.time.tick, worldCount: engine.world.records.size, dataCount: engine.data.count, pos: [engine.hero.position.x, engine.hero.position.z] };",
    gameDir,
  );
  assert.equal(saved.dataCount, 1);

  // Diverge from manual1 with more movement and unsaved entities.
  runCli(['press', 'KeyW', '--for', '0.5'], gameDir);
  const diverged = runJs(
    "engine.world.add({ id: 'loot2', kind: 'crate', position: [-2, 0, 2] }); engine.data.spawn({ Marker: { tag: 99 } }); return { worldCount: engine.world.records.size, dataCount: engine.data.count };",
    gameDir,
  );
  assert.equal(diverged.worldCount, saved.worldCount + 1);
  assert.equal(diverged.dataCount, saved.dataCount + 1);

  // 5. Esc Pause & Settings Quality Change
  runCli(['press', 'Escape'], gameDir);
  const paused = await pollJs(
    'await engine.ui.wait(); return { open: engine.ui.isOpen("settings"), descOpen: engine.describe("settings").settings.open, frozen: engine.time.frozen, owners: engine.dev.runState.owners };',
    gameDir,
    v => v.open === true && v.descOpen === true && v.frozen === true,
    'Escape to open settings and freeze world',
  );
  assert.ok(paused.owners.includes('settings'));

  const stepPaused = runCliRaw(['step', '0.2'], gameDir);
  assert.notEqual(stepPaused.status, 0, 'step while paused in settings must report short');
  assert.match(stepPaused.stdout, /settings|frozen/i);

  const qRes = runJs(
    "engine.settings.set('quality', 'medium'); await engine.ui.wait(); return { q: engine.settings.get('quality'), key: engine.saves.storageKey('settings') };",
    gameDir,
  );
  assert.equal(qRes.q, 'medium');
  const storageJson = JSON.parse(readFileSync(join(saveGame, '_storage.json'), 'utf8'));
  assert.equal(JSON.parse(storageJson[qRes.key]).values.quality, 'medium', '_storage.json must persist quality');

  // 6. Back to Title -> Continue (press Enter on Title when Continue is first button)
  const atTitle = runJs(
    'engine.ui.close("settings"); await engine.session.quit(); await engine.ui.wait(); return { state: engine.dev.runState.state, titleOpen: engine.ui.isOpen("title"), firstSlot: engine.saves.list()[0]?.slot };',
    gameDir,
  );
  assert.equal(atTitle.state, 'title-frozen');
  assert.equal(atTitle.titleOpen, true);
  assert.equal(atTitle.firstSlot, 'manual1');

  runCli(['press', 'Enter'], gameDir);
  const continued = await pollJs(
    'await engine.ui.wait(); return { playing: engine.session.playing, titleOpen: engine.ui.isOpen("title"), worldCount: engine.world.records.size, hasLoot1: !!engine.world.get("loot1"), hasLoot2: !!engine.world.get("loot2"), dataCount: engine.data.count, pos: [engine.hero.position.x, engine.hero.position.z] };',
    gameDir,
    v => v.playing === true && v.titleOpen === false,
    'Title Continue button to load manual1',
  );
  assert.equal(continued.worldCount, saved.worldCount, 'worldCount matches manual1');
  assert.equal(continued.hasLoot1, true, 'saved loot1 restored');
  assert.equal(continued.hasLoot2, false, 'unsaved loot2 discarded');
  assert.equal(continued.dataCount, saved.dataCount, 'ECS dataCount matches manual1');
  assert.ok(Math.hypot(continued.pos[0] - saved.pos[0], continued.pos[1] - saved.pos[1]) < 1e-4, 'player position restored');

  // 7. Back to Title -> New Game (ArrowDown selects Start, Enter starts fresh)
  const atTitle2 = runJs(
    'await engine.session.quit(); await engine.ui.wait(); return { state: engine.dev.runState.state, titleOpen: engine.ui.isOpen("title") };',
    gameDir,
  );
  assert.equal(atTitle2.state, 'title-frozen');
  assert.equal(atTitle2.titleOpen, true);

  runCli(['press', 'ArrowDown'], gameDir);
  runCli(['press', 'Enter'], gameDir);
  const newGame = await pollJs(
    'await engine.ui.wait(); return { playing: engine.session.playing, titleOpen: engine.ui.isOpen("title"), tick: engine.time.tick, hasLoot1: !!engine.world.get("loot1"), dataCount: engine.data.count };',
    gameDir,
    v => v.playing === true && v.titleOpen === false,
    'Title Start button to begin new game',
  );
  assert.equal(newGame.tick, 0, 'new game resets tick to 0');
  assert.equal(newGame.hasLoot1, false, 'new game clears previous playthrough world entities');
  assert.equal(newGame.dataCount, 0, 'new game clears previous playthrough ECS entities');

  await stopGame(activeGame);
  activeGame = null;
  console.log('[session-test] Part B ok');

  // Part C: Next-launch quality tier verification via _storage.json on hardware GPU (when > 'low').
  activeGame = startGame(join(blankDir, 'main.js'), blankDir, saveTier, ['--play']);
  await waitForDevJson(activeGame.child, blankDir, activeGame.logs);
  const launch1 = runJs(
    "const maxTier = engine.quality?.caps?.ceiling ?? 'low'; const path = engine.quality?.caps?.path; const tier = engine.gfx.quality.get('shadows'); const post = engine.describe().render.post.map(p => ({ name: p.name, on: p.on, held: p.held ?? null })); engine.settings.set('quality', 'low'); return { maxTier, path, tier, post };",
    blankDir,
  );
  await stopGame(activeGame);
  activeGame = null;

  activeGame = startGame(join(blankDir, 'main.js'), blankDir, saveTier, ['--play']);
  await waitForDevJson(activeGame.child, blankDir, activeGame.logs);
  const launch2 = runJs(
    "return { tier: engine.gfx.quality.get('shadows'), quality: engine.settings.get('quality') };",
    blankDir,
  );
  await stopGame(activeGame);
  activeGame = null;

  assert.equal(launch2.tier, 'low', 'second launch must apply stored low quality tier');
  assert.equal(launch2.quality, 'low', 'second launch keeps quality setting at low');
  if (launch1.maxTier !== 'low') {
    assert.notEqual(launch2.tier, launch1.tier, `expected next-launch tier change (${launch1.tier} -> ${launch2.tier})`);
    const ao1 = launch1.post.find(p => p.name === 'ao');
    const bloom1 = launch1.post.find(p => p.name === 'bloom');
    // the engine's ao effect drives Quality's GTAO on the raster path (on, not held); only the ray path holds it, because per-pixel ray GI already carries the occlusion
    if (launch1.path === 'rays') assert.ok(ao1 && ao1.on === false && typeof ao1.held === 'string' && /ray GI/.test(ao1.held), `expected 'ao' held by the ray path on ${launch1.tier}, got ${JSON.stringify(ao1)}`);
    else assert.ok(ao1 && ao1.on === true && ao1.held === null, `expected 'ao' on (driving Quality's GTAO) on raster ${launch1.tier}, got ${JSON.stringify(ao1)}`);
    assert.ok(bloom1 && bloom1.on === true, `expected 'bloom' active on ${launch1.tier}, got ${JSON.stringify(bloom1)}`);
  }
  console.log(`[session-test] Part C ok (tier ${launch1.tier} -> ${launch2.tier}, maxTier=${launch1.maxTier})`);

  console.log('[session-test] PASS');
} finally {
  await stopGame(activeGame);
  rmSync(tmpRoot, { recursive: true, force: true });
}
