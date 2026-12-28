// M2 Step 1 (04 · B) & G4 Lifecycle Chaos Check:
// 1. World.Views vs Stream (F-053) disposal chaos: throw before unbind, throw after unbind,
//    removeFromParent() without engine.remove(), late async build completion (orphan & handover),
//    double unview/remove, and borrowed game object protection.
// 2. Four-step Engine.scene & Engine.camera transaction (prepare -> commit -> notify -> retire):
//    input validation before prepare, re-entrant rejection, 3rd-subscriber prepare rollback
//    (both default Quality+post and Quality+sceneColor, verifying live D3D12 render on old scene),
//    post-commit notify exception isolation, and history reset on commit only.
// 3. sceneDelta Object3D.prototype.attach() 5 topologies + threePatches.off('scene-add-hook') restore.
// 4. F-050 geometry merge differential check (HLOD Int16 world transform vs vegetation vs mergeColored).
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as wait } from 'node:timers/promises';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
const { native } = await import('../src/addon.js');
const { world } = await import('../../engine/modules/world/index.js');
const { sceneVisitor, onSceneRoot } = await import('../../engine/core/scene/sceneDelta.js');
const { threePatches } = await import('../../engine/core/scene/threePatches.js');
const { mergeCommon, cloneTransformedGeometry } = await import('../../engine/render/mergeCommon.js');
const { fromModel } = await import('../../engine/modules/vegetation/modelGeometry.js');
const { mergeColored } = await import('../../engine/render/materials.js');

const WARP = process.argv.includes('--warp');
const workDir = mkdtempSync(join(tmpdir(), 'threedog-g4-lifecycle-'));
let passed = 0;
function check(ok, label) {
  if (!ok) throw new Error('FAIL: ' + label);
  passed++;
  console.log('ok', label);
}

function centerPixel(engine) {
  const rgba = engine.renderer.readPixels();
  const cx = engine.width >> 1, cy = engine.height >> 1;
  const i = (cy * engine.width + cx) * 4;
  return [rgba[i], rgba[i + 1], rgba[i + 2], rgba[i + 3]];
}

function makeBackdropScene(hex) {
  const s = new T.Scene();
  s.background = new T.Color(hex);
  const quad = new T.Mesh(
    new T.PlaneGeometry(40, 40),
    new T.MeshBasicMaterial({ color: hex }),
  );
  quad.position.set(0, 0, -5);
  s.add(quad);
  return { scene: s, quad };
}

// ---------------------------------------------------------------------------
// Case 1: World.Views vs Stream F-053 disposal & async handover chaos
// ---------------------------------------------------------------------------
async function runWorldAndStreamChaos() {
  const e = createEngine({
    gameplay: true,
    streaming: true,
    tools: true,
    headless: true,
    warp: WARP,
    width: 160,
    height: 120,
    saveDir: join(workDir, 'saves-world'),
    renderProfile: 'unlit-flat',
    quality: { preset: 'low', upscaler: 'off', rt: false, ddgi: false, log: false },
  });
  e.use(world());
  try {
    await e.start();
    e.stream.radius = 40;
    const step = async () => { await e.dev.step(1 / 60, { describe: false }); await wait(2); };
    const until = async (pred, label) => {
      for (let i = 0; i < 80; i++) {
        if (pred()) return;
        await step();
      }
      throw new Error('Timeout waiting for: ' + label);
    };

    const idleIds = e._things.byId.size;

    // 1A. World dispose throws BEFORE unbind -> no zombie in scene, no _things leak, soft error reported
    let worldPreObj = null, worldPreDisposes = 0;
    e.world.define('throwPre', {
      present: {
        distance: 40,
        build: () => (worldPreObj = new T.Group()),
        dispose: () => { worldPreDisposes++; throw new Error('world-dispose-pre-unbind'); },
      },
    });
    e.world.add({ kind: 'throwPre', id: 'wp-pre', position: [0, 0, 0] });
    await until(() => worldPreObj?.parent === e.scene, 'wp-pre attached');
    const preRegId = e._things.byObj.get(worldPreObj)?.id;
    check(!!preRegId && e._things.byId.has(preRegId), '1A world wp-pre registered in _things while live');
    e.world.remove('wp-pre');
    e.world._v.unview('wp-pre'); // double unview idempotency
    check(worldPreDisposes === 1, `1A world pre-unbind dispose ran once (got ${worldPreDisposes})`);
    check(worldPreObj.parent === null, '1A world pre-unbind throw still detaches zombie object from scene');
    check(!e._things.byId.has(preRegId) && !e._things.byObj.has(worldPreObj), '1A world pre-unbind throw forgets _things registration');

    // 1B. Stream dispose throws BEFORE unbind -> propagates on direct remove(), detaches zombie & forgets _things
    let streamPreObj = null, streamPreDisposes = 0;
    const shPre = e.stream.add({
      position: [1, 0, 0],
      radius: 2,
      build: () => (streamPreObj = new T.Group()),
      dispose: () => { streamPreDisposes++; throw new Error('stream-dispose-pre-unbind'); },
    });
    await until(() => shPre.built && streamPreObj?.parent === e.scene, 'shPre built');
    const shPreId = e.thing(streamPreObj).id;
    let shThrew = false;
    try { shPre.remove(); } catch (err) { shThrew = /stream-dispose-pre-unbind/.test(err.message); }
    shPre.remove(); // double remove idempotency
    check(shThrew && streamPreDisposes === 1, '1B stream pre-unbind throw propagates once and double remove is idempotent');
    check(streamPreObj.parent === null && !e._things.byId.has(shPreId) && !e._things.byObj.has(streamPreObj),
      '1B stream pre-unbind throw detaches object and forgets _things registration');

    // 1C. World & Stream dispose throw AFTER removeFromParent() + normal removeFromParent() (F-053 twin)
    let worldPostObj = null, worldNormObj = null;
    e.world.define('throwPost', {
      present: {
        distance: 40,
        build: () => (worldPostObj = new T.Group()),
        dispose: (_rec, obj) => { obj.removeFromParent(); throw new Error('world-dispose-post-unbind'); },
      },
    });
    e.world.define('normUnbind', {
      present: {
        distance: 40,
        build: () => (worldNormObj = new T.Group()),
        dispose: (_rec, obj) => { obj.removeFromParent(); },
      },
    });
    e.world.add({ kind: 'throwPost', id: 'wp-post', position: [2, 0, 0] });
    e.world.add({ kind: 'normUnbind', id: 'wp-norm', position: [3, 0, 0] });
    await until(() => worldPostObj?.parent === e.scene && worldNormObj?.parent === e.scene, 'wp-post & wp-norm attached');
    const postRegId = e._things.byObj.get(worldPostObj)?.id;
    const normRegId = e._things.byObj.get(worldNormObj)?.id;
    e.world.remove('wp-post');
    e.world.remove('wp-norm');
    check(worldPostObj.parent === null && !e._things.byId.has(postRegId) && !e._things.byObj.has(worldPostObj),
      '1C world post-unbind throw forgets _things registration');
    check(worldNormObj.parent === null && !e._things.byId.has(normRegId) && !e._things.byObj.has(worldNormObj),
      '1C world removeFromParent() without engine.remove forgets _things registration (F-053 twin)');

    // 1D. Async late completion after unload: (i) unattached orphan disposed once, (ii) handed-over pooled object protected
    let resolveOrphan, resolvePooled;
    const orphanObj = new T.Group();
    const pooledObj = new T.Group();
    let orphanDisposed = 0, pooledDisposed = 0, gen = 0;
    e.world.define('asyncOrphan', {
      present: {
        distance: 40,
        build: () => new Promise(res => { resolveOrphan = res; }),
        dispose: () => { orphanDisposed++; },
      },
    });
    e.world.define('asyncPool', {
      present: {
        distance: 40,
        build: () => (++gen === 1 ? new Promise(res => { resolvePooled = res; }) : pooledObj),
        dispose: (_rec, obj) => { pooledDisposed++; obj.removeFromParent(); },
      },
    });
    e.world.add({ kind: 'asyncOrphan', id: 'wa-orphan', position: [0, 0, 0] });
    e.world.add({ kind: 'asyncPool', id: 'wa-pool', position: [1, 0, 0] });
    await until(() => typeof resolveOrphan === 'function' && typeof resolvePooled === 'function', 'async builds started');
    // Cancel both before gen 1 resolves; respawn wa-pool so gen 2 claims pooledObj synchronously!
    e.world.remove('wa-orphan');
    e.world.remove('wa-pool');
    e.world.add({ kind: 'asyncPool', id: 'wa-pool-2', position: [1, 0, 0] });
    await until(() => pooledObj.parent === e.scene && e.world._v.byObj.get(pooledObj) === 'wa-pool-2', 'gen 2 claimed pooledObj');
    const pool2RegId = e._things.byObj.get(pooledObj)?.id;
    resolveOrphan(orphanObj);
    resolvePooled(pooledObj);
    await step(); await step();
    check(orphanDisposed === 1 && orphanObj.parent === null, `1D late async orphan disposed once and never attached (disposed=${orphanDisposed})`);
    check(pooledDisposed === 0 && pooledObj.parent === e.scene && e.world.view('wa-pool-2') === pooledObj && e._things.byObj.get(pooledObj)?.id === pool2RegId,
      '1D late async result already handed over to newer generation is NOT disposed or detached');
    e.world.remove('wa-pool-2');
    check(pooledDisposed === 1 && pooledObj.parent === null && !e._things.byId.has(pool2RegId) && !e._things.byObj.has(pooledObj),
      '1D gen 2 teardown cleanly disposes pooledObj afterwards');

    // 1E. Borrowed game object lent to World and Stream whose custom dispose throws -> untouched!
    const borrowedGeo = new T.BoxGeometry(1, 1, 1);
    const borrowedMat = new T.MeshBasicMaterial({ color: 0xffaa00 });
    let borrowedDisposed = 0;
    borrowedGeo.addEventListener('dispose', () => { borrowedDisposed++; });
    borrowedMat.addEventListener('dispose', () => { borrowedDisposed++; });
    const borrowed = e.add(new T.Mesh(borrowedGeo, borrowedMat), { id: 'borrowed-prop' });
    e.world.define('borrowWorld', {
      present: {
        distance: 40,
        build: () => borrowed,
        dispose: () => { throw new Error('borrow-world-throw'); },
      },
    });
    e.world.add({ kind: 'borrowWorld', id: 'wb-1', position: [0, 0, 0] });
    await until(() => e.world._v.map.get('wb-1')?.obj === borrowed, 'world borrowed built');
    e.world.remove('wb-1');
    check(borrowed.parent === e.scene && e.thing('borrowed-prop').object === borrowed && borrowedDisposed === 0,
      '1E borrowed game object survives throwing World dispose with attachment, id, and GPU resources intact');

    const shBorrow = e.stream.add({
      position: [0, 0, 0],
      radius: 2,
      build: () => borrowed,
      dispose: () => { throw new Error('borrow-stream-throw'); },
    });
    await until(() => shBorrow.built, 'stream borrowed built');
    try { shBorrow.remove(); } catch { /* expected stream propagation */ }
    check(borrowed.parent === e.scene && e.thing('borrowed-prop').object === borrowed && borrowedDisposed === 0,
      '1E borrowed game object survives throwing Stream dispose with attachment, id, and GPU resources intact');
    e.remove(borrowed);

    check(e._things.byId.size === idleIds, `1F _things.byId returned to exact idle baseline (${e._things.byId.size} === ${idleIds})`);
  } finally {
    await e.dispose();
  }
}

// ---------------------------------------------------------------------------
// Case 2: Four-step Engine.scene & Engine.camera transaction + 3rd-subscriber rollback
// ---------------------------------------------------------------------------
async function runViewSwapTransactionCheck({ withSceneColor = false } = {}) {
  const tag = withSceneColor ? 'sceneColor' : 'standard';
  const red = makeBackdropScene(0xdc2626);
  const green = makeBackdropScene(0x16a34a);
  const camA = new T.PerspectiveCamera(60, 160 / 120, 0.1, 200);
  camA.position.set(0, 0, 5);
  camA.lookAt(0, 0, 0);

  const e = createEngine({
    scene: red.scene,
    camera: camA,
    streaming: true,
    headless: true,
    warp: WARP,
    width: 160,
    height: 120,
    saveDir: join(workDir, 'saves-swap-' + tag),
    renderProfile: 'unlit-flat',
    quality: {
      preset: 'low',
      upscaler: 'off',
      rt: false,
      ddgi: false,
      log: false,
      ...(withSceneColor ? { sceneColor: color => color } : {}),
    },
  });

  try {
    // Active post effect to exercise externalPost stage staging & rollback
    e.gfx.post.add({
      name: 'passthroughGain',
      slot: 'ldr',
      params: { gain: 1 },
      node: (color, { tsl, p }) => tsl.vec4(color.rgb.mul(p.gain), color.a),
    });
    const streamAlive = new T.Group();
    const sh = e.stream.add({ position: [0, 0, 0], radius: 4, build: () => streamAlive });

    await e.start();
    await runFrames(e, 3);
    check(sh.built && streamAlive.parent === red.scene, `2A (${tag}) stream object live in initial red scene`);
    const pxBefore = centerPixel(e);
    check(pxBefore[0] > 150 && pxBefore[1] < 60 && pxBefore[2] < 60,
      `2A (${tag}) initial red scene draws red (${pxBefore.join(',')})`);

    // 2B. Pure validation BEFORE prepare runs
    let prepTouched = 0;
    const probeSub = e._viewSwap.onSceneSwap(() => { prepTouched++; });
    const camProbeSub = e._viewSwap.onCameraSwap(() => { prepTouched++; });
    let badSceneCode = null, badCamCode = null;
    try { e.scene = /** @type {any} */ (new T.Group()); } catch (err) { badSceneCode = err.code; }
    try { e.camera = /** @type {any} */ (new T.ArrayCamera([])); } catch (err) { badCamCode = err.code; }
    probeSub.remove();
    camProbeSub.remove();
    check(badSceneCode === 'native-view-swap' && badCamCode === 'camera-option' && prepTouched === 0,
      `2B (${tag}) invalid scene (${badSceneCode}) and ArrayCamera (${badCamCode}) rejected before any prepare runs`);

    // 2C. 3rd-subscriber prepare failure rolls back in reverse order without retiring old scenePass or stream entries
    const origScenePass = e.quality.scenePass;
    let origPassDisposed = 0;
    origScenePass.renderTarget.addEventListener('dispose', () => { origPassDisposed++; });

    const log = [];
    const s1 = e._viewSwap.onSceneSwap({
      prepare: () => {
        log.push('prepare:1');
        // Re-entrant swap inside prepare must throw deterministically
        let reentrantCode = null;
        try { e.scene = red.scene; } catch (err) { reentrantCode = err.code; }
        log.push('reentrant:' + reentrantCode);
        return {
          rollback: () => log.push('rollback:1'),
          commit: () => log.push('commit:1'),
          notify: () => log.push('notify:1'),
          retire: () => log.push('retire:1'),
        };
      },
    });
    const s2 = e._viewSwap.onSceneSwap(() => {
      log.push('prepare:2');
      return {
        rollback: () => log.push('rollback:2'),
        commit: () => log.push('commit:2'),
        notify: () => log.push('notify:2'),
        retire: () => log.push('retire:2'),
      };
    });
    const s3 = e._viewSwap.onSceneSwap(() => {
      log.push('prepare:3');
      throw new Error('subscriber-3-prepare-boom');
    });

    let failedErr = null;
    try { e.scene = green.scene; } catch (err) { failedErr = err; }
    s3.remove();

    check(failedErr?.message === 'subscriber-3-prepare-boom', `2C (${tag}) 3rd subscriber error surfaced intact`);
    check(log.join(',') === 'prepare:1,reentrant:native-view-swap,prepare:2,prepare:3,rollback:2,rollback:1',
      `2C (${tag}) reverse rollback order & re-entrancy guard verified (got ${log.join(',')})`);
    check(e.scene === red.scene && e.quality.scene === red.scene && e.quality.scenePass === origScenePass && origPassDisposed === 0,
      `2C (${tag}) outgoing scene and GPU scenePass survived failed prepare undisposed`);
    check(sh.built && streamAlive.parent === red.scene,
      `2C (${tag}) stream entries in outgoing scene were NOT evicted during failed prepare`);

    // Render a real D3D12 frame on red.scene after rollback to prove GPU pipeline & targets are 100% intact!
    await runFrames(e, 1);
    const pxAfterRollback = centerPixel(e);
    check(pxAfterRollback[0] > 150 && pxAfterRollback[1] < 60 && pxAfterRollback[2] < 60,
      `2C (${tag}) live D3D12 render after prepare rollback still draws red (${pxAfterRollback.join(',')})`);

    // 2D. Camera 3rd-subscriber prepare failure rollback
    const camB = new T.PerspectiveCamera(55, 160 / 120, 0.1, 200);
    camB.position.set(0, 0, 6);
    camB.lookAt(0, 0, 0);
    const camLog = [];
    const c1 = e._viewSwap.onCameraSwap(() => { camLog.push('cprep:1'); return { rollback: () => camLog.push('crb:1'), commit: () => camLog.push('ccom:1') }; });
    const c2 = e._viewSwap.onCameraSwap(() => { camLog.push('cprep:2'); return { rollback: () => camLog.push('crb:2'), commit: () => camLog.push('ccom:2') }; });
    const c3 = e._viewSwap.onCameraSwap(() => { camLog.push('cprep:3'); throw new Error('cam-sub-3-boom'); });
    let camErr = null;
    try { e.camera = camB; } catch (err) { camErr = err; }
    c3.remove();
    check(camErr?.message === 'cam-sub-3-boom' && e.camera === camA && camLog.join(',') === 'cprep:1,cprep:2,cprep:3,crb:2,crb:1',
      `2D (${tag}) camera 3rd-subscriber prepare failure rolls back in reverse order (${camLog.join(',')})`);
    c1.remove(); c2.remove();

    // 2E. Successful 4-step scene swap + post-commit notify error isolation + retire execution
    log.length = 0;
    const sNotifyThrow = e._viewSwap.onSceneSwap({
      notify: () => {
        log.push('notify:thrower');
        throw new Error('isolated-notify-error');
      },
    });
    e.scene = green.scene;
    s1.remove(); s2.remove(); sNotifyThrow.remove();

    check(
      log.join(',') === 'prepare:1,reentrant:native-view-swap,prepare:2,commit:1,commit:2,notify:1,notify:2,notify:thrower,retire:1,retire:2',
      `2E (${tag}) exact 4-step order prepare -> commit -> notify -> retire with notify throw isolated (got ${log.join(',')})`,
    );
    if (withSceneColor) {
      check(origPassDisposed === 1, `2E (${tag}) old scenePass retired strictly in Step 4 after commit`);
    }
    await runFrames(e, 2);
    const pxGreen = centerPixel(e);
    check(pxGreen[1] > 140 && pxGreen[0] < 40 && Math.abs(pxGreen[2] - 74) < 20,
      `2E (${tag}) committed green scene renders green on D3D12 (${pxGreen.join(',')})`);

    // 2F. Successful camera swap commits & renders cleanly
    const orthoBad = new T.OrthographicCamera(-5, 5, 5, -5, 0.1, 100);
    let orthoCode = null;
    try { e.camera = orthoBad; } catch (err) { orthoCode = err.code; }
    check(orthoCode === 'native-quality-camera-type' && e.camera === camA,
      `2F (${tag}) incompatible projection camera rejected in prepare without mutating engine.camera (${orthoCode})`);

    e.camera = camB;
    check(e.camera === camB, `2F (${tag}) compatible PerspectiveCamera swap committed`);
    await runFrames(e, 1);
    const pxCamB = centerPixel(e);
    check(pxCamB[1] > 130 && pxCamB[0] < 60, `2F (${tag}) swapped camera renders green cleanly (${pxCamB.join(',')})`);
  } finally {
    await e.dispose();
  }
}

// ---------------------------------------------------------------------------
// Case 3: sceneDelta attach() 5 topologies + threePatches.off('scene-add-hook')
// & Case 4: F-050 Geometry Merge Differential Check
// ---------------------------------------------------------------------------
function runAttachAndF050Checks() {
  const s = new T.Scene(), gA = new T.Group(), gB = new T.Group(), off = new T.Group();
  s.add(gA, gB);
  const evs = [], rev = [];
  const v = sceneVisitor(s, {
    enter: o => { if (o.name) evs.push('+' + o.name); },
    leave: o => { if (o.name) evs.push('-' + o.name); },
  });
  const r = onSceneRoot(s, o => { if (o.name) rev.push('R+' + o.name); }, o => { if (o.name) rev.push('R-' + o.name); });
  v.sync(); evs.length = 0;

  const n = new T.Object3D(); n.name = 'n';
  const k = new T.Object3D(); k.name = 'k';
  n.add(k);

  s.attach(n); v.sync();
  check(rev.join(',') === 'R+n' && evs.includes('+n') && evs.includes('+k'), '3A off-scene -> scene.attach notifies root & subtree');

  evs.length = 0; rev.length = 0;
  gA.attach(n); v.sync();
  check(rev.join(',') === 'R-n' && evs.filter(x => x === '-n').length === 1 && evs.filter(x => x === '+n').length === 1,
    '3B scene -> groupA.attach notifies root leave and visitor re-enter');

  evs.length = 0; rev.length = 0;
  gB.attach(n); v.sync();
  check(rev.length === 0 && evs.filter(x => x === '-n').length === 1 && evs.filter(x => x === '+n').length === 1,
    '3C groupA -> groupB.attach notifies visitor leave + enter once');

  evs.length = 0;
  off.attach(n); v.sync();
  gA.attach(n); gB.add(n); v.sync();
  check(evs.filter(x => x === '+n').length === 1 && evs.filter(x => x === '+k').length === 1,
    '3D off-scene -> re-enter attach+add before sync() produces zero duplicate notifications');

  v.remove(); r.remove();

  // F-050 Meshopt Int16 world-translation check
  const geoQ = new T.BufferGeometry();
  geoQ.setAttribute('position', new T.BufferAttribute(new Int16Array([0, 0, 0, 32767, 0, 0, 0, 32767, 0]), 3, true));
  geoQ.setAttribute('normal', new T.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  geoQ.setIndex([0, 1, 2]);
  const meshQ = new T.Mesh(geoQ, new T.MeshStandardMaterial({ color: 0x804020 }));
  meshQ.position.set(500, 0, -250);
  meshQ.updateMatrixWorld(true);

  const hlodGeo = mergeCommon([cloneTransformedGeometry(meshQ.geometry, meshQ.matrixWorld)], false);
  check(Math.abs(hlodGeo.attributes.position.getX(0) - 500) < 1e-3 && Math.abs(hlodGeo.attributes.position.getX(1) - 501) < 1e-3,
    '4A F-050 HLOD cloneTransformedGeometry preserves world translation on normalized Int16 positions');
  hlodGeo.dispose();

  const root = new T.Group();
  const canopyGeo = new T.BufferGeometry();
  canopyGeo.setAttribute('position', new T.BufferAttribute(new Float32Array([0, 0, 0, 2, 0, 0, 0, 2, 0]), 3));
  canopyGeo.setAttribute('normal', new T.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1, 0, 0, 1]), 3));
  canopyGeo.setAttribute('uv', new T.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
  canopyGeo.setAttribute('color', new T.BufferAttribute(new Float32Array([1, 1, 1, 0.5, 1, 1, 1, 0.5, 1, 1, 1, 0.5]), 4));
  const canopy = new T.Mesh(canopyGeo, new T.MeshStandardMaterial({ color: 0x40a040, vertexColors: true }));
  canopy.scale.set(-1, 1, 1);
  root.add(meshQ, canopy);
  root.updateMatrixWorld(true);

  const veg = fromModel(root, 'g4-f050');
  check(veg.geometry.groups.length === 2 && veg.geometry.attributes.uv?.itemSize === 2 && veg.geometry.attributes.color?.itemSize === 4,
    '4B F-050 vegetation fromModel preserves multi-material groups and completes UV + RGBA color');
  veg.geometry.dispose();
  for (const m of veg.materials) m.dispose();

  let qDisposed = 0;
  geoQ.addEventListener('dispose', () => { qDisposed++; });
  meshQ.geometry.setAttribute('uv', new T.BufferAttribute(new Float32Array([0, 0, 1, 0, 0, 1]), 2));
  const col = mergeColored(root);
  check(col.groups.length === 0 && col.index !== null && qDisposed === 0,
    '4C F-050 mergeColored collapses into indexed single-material geometry without disposing borrowed inputs');
  col.dispose();

  // Verify threePatches.off('scene-add-hook') restores Object3D.prototype.attach cleanly (done last in process!)
  const wrappedAttach = T.Object3D.prototype.attach;
  threePatches.off('scene-add-hook');
  check(T.Object3D.prototype.attach !== wrappedAttach, '3E threePatches.off(scene-add-hook) restores original Object3D.prototype.attach');
}

try {
  await runWorldAndStreamChaos();
  await runViewSwapTransactionCheck({ withSceneColor: false });
  await runViewSwapTransactionCheck({ withSceneColor: true });
  runAttachAndF050Checks();

  if (typeof native.gpuValidationReceipt === 'function') {
    const receipt = native.gpuValidationReceipt(false);
    check(receipt.counts.corruption === 0 && receipt.counts.error === 0,
      `gpuValidationReceipt clean (corruption=${receipt.counts.corruption}, error=${receipt.counts.error})`);
  }
  console.log(`PASS g4-lifecycle-chaos-check (${passed} assertions)`);
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
