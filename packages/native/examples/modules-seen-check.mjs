#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// Step 4 verification: all 3.x modules + engine.data save/load, INSPECT-SEEN 15 items + RT shadow range audit,
// expectations pass/fail evaluation, and headless devBridge UI-composited shot.
import '../src/register.js';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isolateTestSession } from './fixtures/tempProject.mjs';

isolateTestSession();
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');
const { lookNumbers, assertNotBlank } = await import('../../tools/picture/look.mjs');
const { decodeImage } = await import('../../tools/lib/image.mjs');

const { parse } = await import('../../tools/expect/file.mjs');
const { PAGE_FACTS, assemble, seenTargets } = await import('../../tools/expect/facts.mjs');
const { evaluate, lines } = await import('../../tools/expect/evaluate.mjs');
const { checkResults } = await import('../../tools/expect/spec.mjs');
const { pictureNumbers } = await import('../../tools/picture/numbers.mjs');

const {
  openWorld, presets, content, calendar, sky, fog, weather, terrain, vegetation, water, triggers,
  characters, interactions, dialogue, inventory, pickups, quests, hud, photo, ambience, settings, debug,
} = await import('@threedog/kits');
const {
  world, colliders, rigid, level, particles, decals, swarm, nav, hlod, lightPool, grids, music,
  followRig, firstPersonRig, fixedRig, topDownRig, shotRig, flow, timeline,
} = await import('../../engine/index.js');

const tempSaveA = mkdtempSync(join(tmpdir(), 'native-mod-save-a-'));
const tempSaveB = mkdtempSync(join(tmpdir(), 'native-mod-save-b-'));
const tempBridgeRoot = mkdtempSync(join(tmpdir(), 'native-mod-bridge-'));
const tempBridgeSave = mkdtempSync(join(tmpdir(), 'native-mod-bsave-'));
const tempHwSave = mkdtempSync(join(tmpdir(), 'native-mod-hw-'));
const engines = [];
const track = e => { engines.push(e); return e; };

function buildSeenScene(E, { wideGround = false } = {}) {
  const scene = E.scene, cam = E.camera, R = E.renderer;
  E.dev.halt();
  const fog0 = scene.fog, shadows0 = R.shadowMap.enabled;
  scene.fog = null;
  R.shadowMap.enabled = true;
  cam.position.set(0, 5, 8);
  cam.lookAt(0, 5, 0);
  cam.updateMatrixWorld(true);

  const others = scene.children.filter(o => o.visible);
  const G = new THREE.Group();
  G.name = 'seen-root';
  for (const o of others) o.visible = false;
  scene.add(G);

  const std = () => new THREE.MeshStandardMaterial();
  const add = (name, o, x, y, z) => { o.name = name; o.position.set(x, y, z); G.add(o); return o; };
  const hero = add('seen-hero', new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), std()), 0, 5, 0);
  hero.castShadow = true;
  const ground = add('seen-ground', new THREE.Mesh(new THREE.PlaneGeometry(wideGround ? 120 : 40, wideGround ? 120 : 40), std()), 0, 0, 0);
  ground.rotation.x = -Math.PI / 2;
  ground.receiveShadow = true;
  const sun = add('seen-sun', new THREE.DirectionalLight(0xffffff, 2), 30, 10, 0);
  sun.castShadow = true;
  sun.target.position.set(0, 0, 0);
  G.add(sun.target);
  Object.assign(sun.shadow.camera, { left: -20, right: 20, top: 20, bottom: -20 });
  sun.shadow.camera.updateProjectionMatrix();
  const torch = add('seen-torch', new THREE.PointLight(0xffaa66, 5, 6), 0, 8, 0);
  scene.updateMatrixWorld(true);

  return {
    G, hero, ground, sun, torch, std, add,
    cleanup() {
      scene.fog = fog0;
      R.shadowMap.enabled = shadows0;
      scene.remove(G);
      for (const o of others) o.visible = true;
      E.dev._unhalt();
    },
  };
}

try {
  // 1. All 3.x modules + engine.data coexisting on native (install, step, save/load, photo, camera switching)
  const eAll = track(createEngine({
    title: 'Step4 All Modules',
    name: 'step4-all-modules',
    width: 320,
    height: 180,
    headless: true,
    warp: true,
    lights: false,
    data: true, tools: true, state: true, gameplay: true, streaming: true, audio: {},
    saveDir: tempSaveA,
    argv: ['--play'],
  }));

  eAll.use(
    world(),
    content(),
    calendar(),
    sky(),
    fog(),
    weather(),
    terrain({ chunkSize: 64, viewDistance: 51, height: () => 0 }),
    vegetation(),
    water(),
    colliders(),
    rigid(),
    level({ part: true, scene: new THREE.Group() }),
    triggers(),
    particles(),
    decals(),
    swarm(),
    nav(),
    hlod(),
    lightPool(),
    grids(),
    characters(),
    interactions({ ...presets.interactions.nearest }),
    dialogue(),
    inventory(),
    pickups(),
    quests(),
    flow({ start: 'playing' }),
    timeline(),
    hud(),
    photo(),
    ambience(),
    music(),
    settings({ freezeWorld: true }),
    debug(),
  );

  // Verify DebugPanel stub and canvas EventTarget compatibility before start().
  assert.equal(eAll.has('debugPanel'), true, 'debug() stub should install cleanly on Node/native');
  assert.equal(typeof eAll.renderer.domElement.addEventListener, 'function');
  assert.equal(typeof eAll.renderer.domElement.toDataURL, 'function');

  // Spawn entities in BOTH engine.world (3.x module) and engine.data (native ECS) simultaneously.
  eAll.data.define.component('Vel', { x: 'f32' });
  const eid = eAll.data.spawn({ Vel: { x: 4 } });

  await eAll.start();
  const everyday = eAll.cameras.add(followRig());
  eAll.world.add({ id: 'crate1', kind: 'crate', position: [2, 0, -3] });
  await eAll.dev.step(10 / 60);
  await eAll.saves.save('m1');

  // Mutate both engine.world and engine.data, then reload save 'm1'.
  eAll.world.move('crate1', [9, 0, -3]);
  eAll.world.add({ id: 'crate2', kind: 'crate', position: [5, 0, 0] });
  eAll.data.columns.Vel.x[eid] = 99;
  eAll.data.spawn({ Vel: { x: 12 } });
  assert.equal(eAll.data.count, 2);

  await eAll.session.load('m1');
  assert.equal(eAll.world.get('crate1')?.position?.x, 2, 'world module record must restore on load');
  assert.equal(eAll.world.get('crate2'), undefined, 'new world module record must vanish on load');
  assert.equal(eAll.data.count, 1, 'post-save data ECS entity must vanish on load');
  assert.equal(eAll.data.columns.Vel.x[eid], 4, 'data ECS component value must restore without colliding with world module');

  // Verify photo.take(), photo.take op, and photo.subject() on native.
  const subjectBox = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x33aa66 }));
  subjectBox.name = 'photo-target';
  subjectBox.position.set(0, 1, -2);
  eAll.scene.add(subjectBox);
  const viewHold = eAll.cameras.add(shotRig({ position: [0, 1, 2], lookAt: [0, 1, -2] }), { priority: 200, blend: 0 });
  await eAll.dev.step(1 / 60);

  const shot = eAll.photo.take();
  assert.ok(shot.url.startsWith('data:image/png;base64,'), 'photo.take() must return a PNG data URL');
  assert.ok(shot.url.length > 'data:image/png;base64,'.length + 32, 'photo.take() PNG must be non-empty');
  assert.equal(eAll.photo.album.length, 1, 'photo.take() must append to photo.album');
  assert.equal(eAll.photo.subject()?.name, 'photo-target', 'photo.subject() must identify centered named object');
  const opShot = eAll.ops.run('photo.take');
  assert.equal(opShot.ok, true, 'photo.take op must succeed on native');
  assert.equal(eAll.photo.album.length, 2);
  await eAll.ui.wait(10000);
  viewHold.remove();

  // Verify cameras of every kind take the view in turn (the highest priority is live) and give it back.
  for (const [rig, kind] of [[firstPersonRig(), 'firstPerson'], [topDownRig(), 'topDown'], [fixedRig({ position: [0, 3, 8], lookAt: [0, 0, 0] }), 'fixed']]) {
    const h = eAll.cameras.add(rig, { priority: 10, blend: 0 });
    await eAll.dev.step(1 / 60);
    assert.equal(eAll.cameras.live(), h);
    assert.equal(eAll.describe().camera.type, kind);
    if (kind === 'firstPerson') assert.equal(eAll.describe().camera.pointerLock.supported, false, 'headless pointerLock.supported must be false');
    h.remove();
  }
  await eAll.dev.step(1 / 60);
  assert.equal(eAll.cameras.live(), everyday);

  // Verify openWorld() on a fresh engine skips debugPanel in Node/native.
  const eOpen = track(createEngine({
    title: 'Step4 OpenWorld',
    name: 'step4-openworld',
    width: 160,
    height: 120,
    headless: true,
    warp: true,
    tools: true, gameplay: true, streaming: true, audio: {},
    saveDir: tempSaveB,
    argv: ['--play'],
  }));
  eOpen.use(openWorld({ camera: 'follow', terrain: false, vegetation: false, water: false }));
  assert.equal(eOpen.has('debugPanel'), false, 'openWorld() must skip debugPanel on Node/native');
  await eOpen.start();
  await eOpen.dev.step(2 / 60);

  // 2. INSPECT-SEEN 15 items on native (14 core assertions + item #15 shadow range audit).
  const SEEN_FACTS = ['found', 'drawn', 'inView', 'screen', 'visible', 'lit', 'shadow'];
  const sc = buildSeenScene(eAll, { wideGround: false });
  const S = () => eAll.dev.inspect.seen('seen-hero');
  const pick = (s, ...k) => Object.fromEntries(k.map(n => [n, n.startsWith('why.') ? s.why[n.slice(4)]?.code ?? null : s[n]]));

  const base = pick(S(), 'found', 'drawn', 'inView', 'screen', 'visible', 'lit', 'shadow');
  const baseKeys = Object.keys(S()).filter(k => !['target', 'why', 'text', 'lights'].includes(k));
  const torchOn = S().lights['seen-torch'];
  const textLine = S().text.split('\n')[0];
  const byObject = eAll.dev.inspect.seen(sc.hero).found;
  assert.ok(base.found && base.drawn && base.inView && base.screen > 0.003 && base.visible === 1 && base.lit === 2 && base.shadow === 1 && torchOn === 1);
  assert.deepEqual(baseKeys, SEEN_FACTS);
  assert.ok(byObject && /^seen-hero: ✓ drawn/.test(textLine));

  const wall = sc.add('seen-wall', new THREE.Mesh(new THREE.BoxGeometry(6, 6, 0.2), sc.std()), 0, 5, 4);
  eAll.scene.updateMatrixWorld(true);
  const cov = S();
  assert.ok(cov.visible < 0.2 && cov.why.visible?.code === 'seen-covered' && /seen-wall/.test(cov.why.visible?.text ?? '') && cov.screen > 0.003);
  wall.material.transparent = true;
  wall.material.opacity = 0.5;
  assert.equal(S().visible, 1);
  sc.G.remove(wall);

  const away = sc.add('seen-away', new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), sc.std()), 800, 5, 0);
  eAll.scene.updateMatrixWorld(true);
  const rAway = pick(eAll.dev.inspect.seen('seen-away'), 'inView', 'screen', 'visible', 'drawn', 'why.inView', 'why.visible');
  assert.ok(!rAway.inView && rAway.screen === 0 && rAway.visible === 0 && !rAway.drawn && rAway['why.inView'] === 'outside-frustum' && rAway['why.visible'] === 'outside-frustum');
  sc.G.remove(away);

  sc.hero.visible = false;
  const rHidden = pick(S(), 'drawn', 'why.drawn', 'screen');
  assert.ok(!rHidden.drawn && rHidden['why.drawn'] === 'hidden-self' && rHidden.screen === 0);
  sc.hero.visible = true;

  const rNope = pick(eAll.dev.inspect.seen('seen-nope'), 'found', 'drawn', 'screen', 'why.found', 'why.visible');
  assert.ok(!rNope.found && !rNope.drawn && rNope.screen === 0 && rNope['why.found'] === 'seen-not-found' && rNope['why.visible'] === 'seen-not-found');

  sc.ground.receiveShadow = false;
  const rRecOff = pick(S(), 'shadow', 'why.shadow');
  assert.ok(rRecOff.shadow === 0 && rRecOff['why.shadow'] === 'seen-receiver-off');
  sc.ground.receiveShadow = true;

  sc.hero.castShadow = false;
  const rCastOff = pick(S(), 'shadow', 'why.shadow');
  assert.ok(rCastOff.shadow === 0 && rCastOff['why.shadow'] === 'seen-caster-off');
  sc.hero.castShadow = true;

  eAll.renderer.shadowMap.enabled = false;
  const rShadowsOff = pick(S(), 'shadow', 'why.shadow');
  assert.ok(rShadowsOff.shadow === 0 && rShadowsOff['why.shadow'] === 'seen-shadows-off');
  eAll.renderer.shadowMap.enabled = true;

  sc.ground.position.y = -1000;
  sc.ground.visible = false;
  eAll.scene.updateMatrixWorld(true);
  const rNoRec = pick(S(), 'shadow', 'why.shadow');
  assert.ok(rNoRec.shadow === 0 && rNoRec['why.shadow'] === 'seen-shadow-no-receiver');
  sc.ground.visible = true;
  sc.ground.position.y = 0;

  sc.torch.distance = 1;
  const rTorchFar = S();
  assert.ok(rTorchFar.lights['seen-torch'] === 0 && rTorchFar.why['lights.seen-torch']?.code === 'seen-light-out-of-range');
  sc.torch.distance = 6;
  sc.torch.castShadow = true;

  const lid = sc.add('seen-lid', new THREE.Mesh(new THREE.BoxGeometry(3, 0.2, 3), sc.std()), 0, 6.5, 0);
  lid.castShadow = true;
  eAll.scene.updateMatrixWorld(true);
  assert.equal(S().lights['seen-torch'], 1, 'a non-receiver ignores the shadow');
  sc.hero.receiveShadow = true;
  const rBlocked = S();
  assert.ok(rBlocked.lights['seen-torch'] === 0 && rBlocked.why['lights.seen-torch']?.code === 'seen-light-blocked' && /seen-lid/.test(rBlocked.why['lights.seen-torch']?.text ?? '') && rBlocked.lights['seen-sun'] === 1);
  sc.G.remove(lid);
  sc.torch.castShadow = false;

  const m0 = sc.hero.material;
  sc.hero.material = new THREE.MeshBasicMaterial();
  const rUnlit = pick(S(), 'lit', 'why.lit');
  assert.ok(rUnlit.lit === 0 && rUnlit['why.lit'] === 'seen-unlit-material');
  sc.hero.material = m0;

  // Item #15 (WARP shadow-map): move hero to (25, 5, 25) outside sun.shadow.camera [-20, 20] while ground stays under it.
  sc.ground.scale.set(3, 3, 1);
  sc.hero.position.set(25, 5, 25);
  eAll.camera.position.set(25, 5, 33);
  eAll.camera.lookAt(25, 5, 25);
  eAll.camera.updateMatrixWorld(true);
  eAll.scene.updateMatrixWorld(true);
  assert.equal(!!eAll.quality?.levers?.rtShadow, false, 'WARP must use shadow maps (rtShadow === false)');
  const rWarpRange = pick(S(), 'shadow', 'why.shadow');
  assert.equal(rWarpRange.shadow, 0, 'WARP shadow-map out of [-20,20] ortho box must report shadow 0');
  assert.equal(rWarpRange['why.shadow'], 'seen-shadow-out-of-range', 'WARP out-of-range reason code must be seen-shadow-out-of-range');
  sc.cleanup();

  // Dispose WARP engines before testing hardware RT GPU (single RT renderer owner per process).
  await eAll.dispose();
  await eOpen.dispose();
  engines.length = 0;

  // Item #15 (Hardware RT GPU): if DXR 1.1 is supported at quality: 'high', rtShadow bypasses fixed shadow-camera clipping.
  let hwRtChecked = false;
  const eHwProbe = track(createEngine({
    title: 'Step4 HW RT Probe',
    name: 'step4-hw-rt',
    width: 160,
    height: 120,
    headless: true,
    warp: false,
    tools: true, quality: { preset: 'auto', rt: true },
    lights: false,
    saveDir: tempHwSave,
    argv: ['--play'],
  }));
  if (await startRays(eHwProbe)) {
    const scHw = buildSeenScene(eHwProbe, { wideGround: true });
    scHw.hero.position.set(25, 5, 25);
    eHwProbe.camera.position.set(25, 5, 33);
    eHwProbe.camera.lookAt(25, 5, 25);
    eHwProbe.camera.updateMatrixWorld(true);
    eHwProbe.scene.updateMatrixWorld(true);
    await eHwProbe.dev.step(1 / 60);
    const sHw = eHwProbe.dev.inspect.seen('seen-hero');
    assert.equal(eHwProbe.quality.levers.rtShadow, true);
    assert.equal(sHw.shadow, 1, 'RT directional shadows on hardware GPU must not clip at ortho shadow-camera bounds');
    scHw.cleanup();
    hwRtChecked = true;
  }
  await eHwProbe.dispose();
  engines.length = 0;

  // 3. devBridge headless UI shot + expectations pass/fail verification.
  assert.equal(globalThis.window, undefined, 'globalThis.window must remain undefined before devBridge');
  const eBridge = track(createEngine({
    title: 'Step4 Bridge',
    name: 'step4-bridge',
    width: 320,
    height: 180,
    headless: true,
    warp: true,
    dev: true, tools: true,
    devRoot: tempBridgeRoot,
    lights: false,
    saveDir: tempBridgeSave,
    argv: ['--play'],
  }));
  eBridge.use(hud());
  eBridge.scene.background = new THREE.Color(0x203050);
  const bGround = new THREE.Mesh(new THREE.PlaneGeometry(40, 40), new THREE.MeshStandardMaterial({ color: 0x557755 }));
  bGround.name = 'seen-ground';
  bGround.rotation.x = -Math.PI / 2;
  bGround.receiveShadow = true;
  const bHero = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 1.5), new THREE.MeshStandardMaterial({ color: 0xddaa44 }));
  bHero.name = 'seen-hero';
  bHero.position.set(0, 2, 0);
  bHero.castShadow = true;
  const bSun = new THREE.DirectionalLight(0xffffff, 2.5);
  bSun.name = 'seen-sun';
  bSun.position.set(10, 12, 8);
  bSun.castShadow = true;
  bSun.target.position.set(0, 0, 0);
  const bHemi = new THREE.HemisphereLight(0xffffff, 0x444466, 0.8);
  eBridge.scene.add(bGround, bHero, bSun, bSun.target, bHemi);
  eBridge.camera.position.set(0, 3, 6);
  eBridge.camera.lookAt(0, 2, 0);
  eBridge.camera.updateMatrixWorld(true);

  await eBridge.start();
  assert.equal(globalThis.window, undefined, 'startDevBridge must not leak globalThis.window at startup');
  assert.equal(globalThis.location, undefined, 'startDevBridge must not leak globalThis.location at startup');

  eBridge.hud.add({ kind: 'counter', id: 'score', label: 'Score', value: 77 });
  await eBridge.dev.step(2 / 60);
  await eBridge.ui.wait(15000);

  const bridgeCmd = async body => {
    const res = await fetch(`${eBridge.devBridge.origin}/__threedog/cmd`, {
      method: 'POST',
      headers: { 'x-threedog-token': eBridge.devBridge.token },
      body: JSON.stringify(body),
    });
    const j = await res.json();
    assert.equal(j.ok, true, `devBridge ${body.op} failed: ${j.error}`);
    return j.value;
  };

  // Capture composited HUD shot via devBridge op: 'shot' and compare against pure 3D toDataURL().
  const shotB64 = await bridgeCmd({ op: 'shot' });
  const shotBuf = Buffer.from(shotB64, 'base64');
  assert.equal(shotBuf.subarray(0, 4).toString('hex'), '89504e47', 'devBridge shot must return valid PNG bytes');
  const decodedShot = await decodeImage(shotBuf);
  assert.equal(decodedShot.width, 320);
  assert.equal(decodedShot.height, 180);
  const pure3dBuf = Buffer.from(eBridge.renderer.domElement.toDataURL('image/png').split(',')[1], 'base64');
  const pure = await decodeImage(pure3dBuf);
  assert.equal(pure.width, decodedShot.width);
  assert.equal(pure.height, decodedShot.height);
  // The only overlay is the top-left counter. Ignore compression and alpha.
  let inCounter = 0, elsewhere = 0;
  for (let y = 0; y < pure.height; y++) for (let x = 0; x < pure.width; x++) {
    const i = 4 * (y * pure.width + x);
    if (pure.data[i] === decodedShot.data[i] && pure.data[i + 1] === decodedShot.data[i + 1] && pure.data[i + 2] === decodedShot.data[i + 2]) continue;
    if (x < pure.width / 2 && y < pure.height / 2) inCounter++;
    else elsewhere++;
  }
  assert.ok(inCounter > 0 && inCounter > elsewhere, `expected a local HUD change, got ${inCounter} inside and ${elsewhere} outside`);
  assertNotBlank(lookNumbers(decodedShot.data), 'composited shot');
  const shotNums = pictureNumbers(decodedShot.data, decodedShot.width);
  assert.ok(shotNums.luminance >= 0.01, `expected shot.luminance >= 0.01, got ${shotNums.luminance}`);

  // Evaluate passing expectations via devBridge PAGE_FACTS.
  const passText = [
    JSON.stringify({ value: 'seen.seen-hero.visible', min: 0.9, point: 'hero', why: 'hero should be clearly visible on screen' }),
    JSON.stringify({ value: 'seen.seen-hero.shadow', is: 1, point: 'hero', why: 'hero should cast a visible shadow on ground' }),
    JSON.stringify({ value: 'hud.counters.score', is: 77, point: 'hero', why: 'HUD score counter must start at seventy-seven' }),
    JSON.stringify({ value: 'shot.luminance', min: 0.01, point: 'hero', why: 'rendered frame must not be pitch black' }),
  ].join('\n');
  const parsedPass = parse(passText);
  assert.deepEqual(parsedPass.problems, []);
  const passFactsRaw = await bridgeCmd({
    op: 'eval',
    src: PAGE_FACTS.toString(),
    arg: seenTargets(parsedPass.entries),
  });
  assert.equal(globalThis.window, undefined, 'devBridge eval must restore globalThis.window afterwards');
  assert.equal(globalThis.location, undefined, 'devBridge eval must restore globalThis.location afterwards');

  const passFacts = assemble({ ...passFactsRaw, picture: shotNums, backend: 'native-d3d12' });
  const passResults = evaluate(parsedPass.entries, passFacts, { point: 'hero' });
  assert.equal(passResults.filter(r => r.status !== 'holds').length, 0, `expected all 4 expectations to hold: ${JSON.stringify(passResults)}`);
  const passLines = lines(passResults, { point: 'hero' });
  assert.equal(passLines[0], 'Expectations: 4 hold at hero');

  // Place seen-wall in front of seen-hero and verify failing expectations output [seen-covered], Fix:, and Why:.
  const bWall = new THREE.Mesh(new THREE.BoxGeometry(6, 6, 0.2), new THREE.MeshStandardMaterial({ color: 0x333333 }));
  bWall.name = 'seen-wall';
  bWall.position.set(0, 2, 3);
  eBridge.scene.add(bWall);
  eBridge.scene.updateMatrixWorld(true);

  const failText = [
    JSON.stringify({ value: 'seen.seen-hero.visible', min: 0.9, point: 'hero', why: 'hero should stay uncovered in the hero view' }),
    JSON.stringify({ value: 'hud.counters.score', min: 100, point: 'hero', why: 'score should reach one hundred after pickup' }),
  ].join('\n');
  const parsedFail = parse(failText);
  assert.deepEqual(parsedFail.problems, []);
  const failFactsRaw = await bridgeCmd({
    op: 'eval',
    src: PAGE_FACTS.toString(),
    arg: seenTargets(parsedFail.entries),
  });
  const failFacts = assemble({ ...failFactsRaw, picture: shotNums, backend: 'native-d3d12' });
  const failResults = evaluate(parsedFail.entries, failFacts, { point: 'hero' });
  assert.equal(failResults.filter(r => r.status === 'fails').length, 2, 'both failing expectations must fail');

  const failLines = lines(failResults, { point: 'hero' }).join('\n');
  assert.match(failLines, /\[seen-covered\]/);
  assert.match(failLines, /Fix:/);
  assert.match(failLines, /Why: "hero should stay uncovered in the hero view"/);
  assert.match(failLines, /Why: "score should reach one hundred after pickup"/);

  const checks = [];
  checkResults(failResults, { point: 'hero', check: (name, ok, detail) => checks.push({ name, ok, detail }) });
  assert.equal(checks.length, 2);
  assert.equal(checks.every(c => !c.ok), true);
  assert.match(checks[0].detail, /\[seen-covered\]/);

  console.log(`[modules-seen-check] ok (modules+data=pass, seen=15/15${hwRtChecked ? '+hwRT' : ''}, devBridge-ui-shot=pass, expect=4pass/2fail)`);
} finally {
  for (const e of engines) {
    try { await e.dispose(); } catch { /* ignore cleanup errors */ }
  }
  for (const d of [tempSaveA, tempSaveB, tempBridgeRoot, tempBridgeSave, tempHwSave]) {
    rmSync(d, { recursive: true, force: true });
  }
}
process.exit(0);
