// M3-3 (Task 5) verification: NativeHot queue hardening + transactional material hot reload.
// Covers all 6 mandatory Promise-controlled sequences with zero sleeps.
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import '../src/register.js';
import { pngFromPixels } from '../../tools/lib/pngBuild.mjs';

const { createEngine, runFrames, THREE: T } = await import('threedog-native/core');
const TSL = await import('three/tsl');

const defer = () => {
  let resolve, reject;
  const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
};

const tmpDir = join(tmpdir(), `threedog-hot-tx-${process.pid}-${Date.now()}`);
mkdirSync(tmpDir, { recursive: true });
const matFile = join(tmpDir, 'box-mat.mjs');
writeFileSync(matFile, `
import { MeshBasicMaterial } from 'three/webgpu';
export function createMaterial() { return new MeshBasicMaterial({ color: 0xcc2222 }); }
`);

// One author operation spans visible copies, hidden restore targets and ordinary peers.
async function checkScopedReload(e, readCenter) {
  const file = join(tmpDir, 'shared-mat.mjs');
  writeFileSync(file, "import { MeshStandardMaterial } from 'three/webgpu'; export function createMaterial() { return new MeshStandardMaterial({ color: 0x2244bb }); }");
  const source = await e.hot.loadMaterial(file);
  const watch = m => {
    let count = 0;
    m.addEventListener('dispose', () => count++);
    return () => count;
  };
  const reload = (m, verify) => e.hot._reloadMaterial(file, { importFn: async () => ({ createMaterial: () => m }), verify });
  const make = color => new T.MeshStandardMaterial({ color });
  const group = new T.Group(), geo = new T.BoxGeometry(0.9, 0.9, 0.9);
  const other = new T.MeshBasicMaterial(), borrowed = [source, other, source, other, source, other];
  const front = new T.Mesh(geo, source), array = new T.InstancedMesh(geo, borrowed, 2);
  array.setColorAt(0, new T.Color(0xffffff));
  const sourceMatrix = watch(array.instanceMatrix), sourceColor = watch(array.instanceColor);
  const peer = new T.Mesh(geo, source), light = new T.AmbientLight(0xffffff, 2);
  front.position.z = 2;
  array.position.x = 5;
  peer.position.x = -5;
  group.add(front, array);
  e.scene.add(group, light);
  const local = e.gfx.terms.overrideDiffuseResponse({ bands: 3 }, { root: group });
  const original = front.material, disposed = watch(source), lost = watch(original);
  const start = await readCenter();
  const entry = e.hot._materials.get(file), version = entry.version;
  const unchanged = async () => {
    assert.equal(entry.version, version);
    assert.equal(front.material, original);
    assert.equal(array.material[2], original);
    assert.equal(disposed() + lost(), 0);
    assert.deepEqual(await readCenter(), start);
  };
  try {
    assert.equal(array.material[0], original);
    const unlit = new T.MeshBasicMaterial(), rejected = watch(unlit);
    assert.equal((await reload(unlit)).reason, 'unverifiable-variant');
    assert.equal(rejected(), 1);
    assert.equal((await reload(original)).reason, 'unverifiable-variant');
    group.remove(array);
    assert.equal((await reload(make(0xff00ff))).reason, 'unverifiable-variant');
    group.add(array);
    await unchanged();

    let freed, proxies;
    const failed = make(0xff00ff), discarded = watch(failed);
    const result = await reload(failed, ({ scene }) => {
      const variants = scene.children.filter(o => o.isMesh && !Array.isArray(o.material)).map(o => o.material);
      assert.ok(variants.includes(failed));
      freed = watch(variants.find(m => m !== failed));
      proxies = scene.children.filter(o => o.isInstancedMesh).map(o => {
        assert.equal(o.count, 1);
        assert.equal(o.instanceMatrix, array.instanceMatrix);
        assert.equal(o.instanceColor, array.instanceColor);
        return watch(o);
      });
      throw Error('forced verify failure');
    });
    assert.equal(result.reason, 'verify-error');
    assert.equal(discarded(), 1);
    assert.equal(freed(), 1);
    assert.deepEqual(proxies.map(read => read()), [1, 1]);
    assert.equal(sourceMatrix() + sourceColor(), 0);
    await unchanged();

    // Array callbacks skip deleted slots. Neither commit nor remove may
    // resurrect a material group hidden while verification was in flight.
    assert.equal((await reload(make(0xffffff), () => { delete array.material[2]; })).reason, 'slot-changed');
    assert.ok(!Object.hasOwn(array.material, 2));
    array.material[2] = original;
    await unchanged();

    assert.equal((await reload(make(0xFFFFFF), () => { e.scene.add(peer); })).reason, 'slot-changed');
    await unchanged();
    let material = peer.material;
    Object.defineProperty(peer, 'material', { configurable: true, get: () => material,
      set(m) { material = m; if (m !== source) throw Error('forced setter failure'); } });
    const partial = make(0xff00ff), aborted = watch(partial);
    await assert.rejects(reload(partial), /forced setter failure/);
    assert.equal(material, source);
    assert.equal(aborted(), 1);
    e.scene.remove(peer);
    await unchanged();

    const orange = make(0xcc5522), retired = watch(orange);
    const first = await reload(orange);
    assert.equal(first.replaced, 2); // all owners locally covered
    assert.equal(disposed(), 1);
    assert.equal(lost(), 1);
    assert.equal(front.material, array.material[2]);
    assert.notEqual(front.material, orange);
    assert.equal(front.material.color.getHex(), orange.color.getHex());
    assert.equal(borrowed[0], source);
    assert.equal(array.material[1], other);
    const pixel = await readCenter();
    assert.ok(start[2] > start[0] && pixel[0] > pixel[2]);
    const fresh = watch(front.material);
    array.material[2] = other;
    local.remove();
    local.remove();
    assert.equal(fresh(), 1);
    assert.equal(front.material, orange);
    assert.deepEqual(array.material, [orange, other, other, other, orange, other]);
    const green = make(0x228844);
    const second = await reload(green);
    assert.equal(second.replaced, 2);
    assert.equal(retired(), 1);
    assert.equal(front.material, green);
    assert.equal(array.material[0], green);
    assert.equal(array.material[2], other);
    const last = await readCenter();
    assert.ok(last[1] > last[0]);
    const a = e.gfx.terms.overrideDiffuseResponse({ bands: 4 }, { mesh: front });
    const b = e.gfx.terms.overrideDiffuseResponse(false, { mesh: array });
    assert.equal((await reload(make(0x445566), () => a.remove())).reason, 'slot-changed');
    assert.equal(front.material, green);
    assert.notEqual(array.material[0], green);
    const next = make(0x224466);
    assert.equal((await reload(next)).replaced, 2);
    b.remove();
    assert.equal(array.material[0], next);
    assert.equal(front.material, next);
    const sparse = e.gfx.terms.overrideDiffuseResponse({ bands: 2 }, { mesh: array });
    delete array.material[4];
    sparse.remove();
    assert.ok(!Object.hasOwn(array.material, 4));
    assert.equal(array.material[0], next);
    array.material[4] = next;
    assert.equal(sourceMatrix() + sourceColor(), 0);
    console.log('ok   local response: rejection, rollback, two edits and remove', start, pixel, last);
  } finally {
    local.remove();
    e.scene.remove(group, peer, light);
    array.dispose();
    geo.dispose();
    other.dispose();
  }
}

async function runTests() {
  const e = createEngine({
    headless: true, width: 96, height: 64, saveDir: join(tmpDir, 'save'),
    warp: process.argv.includes('--warp'), renderProfile: 'unlit-flat', tools: true,
    quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false },
  });
  const readCenter = async () => {
    await runFrames(e, 1);
    const px = e.renderer.readPixels();
    const idx = ((32 * 96) + 48) * 4;
    return [px[idx], px[idx + 1], px[idx + 2]];
  };

  try {
    e.scene.background = new T.Color(0x000000);
    e.camera.position.set(0, 0, 3);
    e.camera.lookAt(0, 0, 0);

    const initialMat = await e.hot.loadMaterial(matFile);
    let initialDisposed = 0;
    initialMat.addEventListener('dispose', () => { initialDisposed++; });
    const meshA = new T.Mesh(new T.BoxGeometry(2, 2, 2), initialMat);
    const sharedArray = [initialMat, new T.MeshBasicMaterial({ color: 0x111111 })];
    const meshArr1 = new T.Mesh(new T.BoxGeometry(0.4, 0.4, 0.4), sharedArray);
    meshArr1.position.set(-2.5, 0, 0);
    const meshArr2 = new T.Mesh(new T.BoxGeometry(0.4, 0.4, 0.4), sharedArray);
    meshArr2.position.set(2.5, 0, 0);
    const inst = new T.InstancedMesh(new T.BoxGeometry(0.2, 0.2, 0.2), initialMat, 2);
    inst.position.set(0, 2.5, 0);
    // Also attach a real SkinnedMesh variant to verify SkinnedMesh offscreen proxy compilation.
    const skinGeo = new T.PlaneGeometry(0.4, 0.4, 2, 2);
    const vCount = skinGeo.attributes.position.count;
    skinGeo.setAttribute('skinIndex', new T.Uint16BufferAttribute(new Uint16Array(vCount * 4), 4));
    const sw = new Float32Array(vCount * 4);
    for (let i = 0; i < vCount; i++) sw[i * 4] = 1;
    skinGeo.setAttribute('skinWeight', new T.Float32BufferAttribute(sw, 4));
    const bone = new T.Bone();
    const skinned = new T.SkinnedMesh(skinGeo, initialMat);
    skinned.add(bone);
    skinned.bind(new T.Skeleton([bone]));
    skinned.position.set(0, -2.5, 0);
    e.scene.add(meshA, meshArr1, meshArr2, inst, skinned);

    await e.start();
    const redPx = await readCenter();
    assert.ok(redPx[0] > 150 && redPx[1] < 60, `expected initial red box, got ${JSON.stringify(redPx)}`);

    // Sequence 1: A normal -> B compile failure.
    let matADisposed = 0;
    const matA = new T.MeshBasicMaterial({ color: 0x22cc22 });
    matA.addEventListener('dispose', () => { matADisposed++; });
    // Also verify a throwing onSwap listener does NOT fail or roll back the committed swap.
    const badListenerSub = e.hot.onSwap(() => { throw new Error('listener boom'); });
    const resA = await e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => matA }),
    });
    badListenerSub.remove();
    assert.equal(resA.applied, true, `resA expected applied=true, got ${JSON.stringify(resA)}`);
    assert.equal(resA.replaced, 5);
    assert.equal(initialDisposed, 1, 'old material disposed once on commit');
    assert.equal(meshA.material, matA);
    assert.equal(inst.material, matA);
    assert.equal(skinned.material, matA);
    // Shared material array must be cloned per object, never mutated in place!
    assert.equal(sharedArray[0], initialMat, 'original shared array must not be mutated in place');
    assert.notEqual(meshArr1.material, meshArr2.material, 'shared arrays must be cloned per object');
    assert.equal(meshArr1.material[0], matA);
    assert.equal(meshArr2.material[0], matA);
    const greenPx = await readCenter();
    assert.ok(greenPx[1] > 150 && greenPx[0] < 60, `expected green box after A, got ${JSON.stringify(greenPx)}`);

    // Sequence 4 (interleaved): pre-seed unrelated live shaderFault and verify B compile failure leaves it untouched.
    const backend = e.renderer.backend;
    const liveFault = new Error('unrelated-live-shader-fault');
    backend.shaderFaults.push(liveFault);

    // Sequence 1b (REAL DXC failure — NO custom verify mock!): invalid HLSL intrinsic fails real DXC compile under compile scope,
    // AND a second reload with the same bad shader key hits Three's cached-failed pipeline and is STILL rejected!
    const badMatFn = TSL.wgslFn('vec3 brokenMat( vec3 c ) { return bogus_mat_dxc_intrinsic_xyz( c ); }');
    let matBDisposed = 0;
    const matB = new T.MeshBasicNodeMaterial();
    matB.colorNode = badMatFn(TSL.vec3(1, 0, 1));
    matB.addEventListener('dispose', () => { matBDisposed++; });
    const resB = await e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => matB }),
    });
    assert.equal(resB.applied, false, 'real DXC material compile failure must reject swap');
    assert.equal(resB.reason, 'compile-fault');
    assert.equal(matBDisposed, 1, 'failed candidate B must be disposed');
    assert.equal(matADisposed, 0, 'live material A must not be disposed');
    assert.equal(meshA.material, matA);
    assert.deepEqual(backend.shaderFaults, [liveFault], 'unrelated live fault must never be cleared or polluted');
    backend.shaderFaults.length = 0;
    assert.deepEqual(await readCenter(), greenPx, 'live picture stays on A after real DXC B failure');

    // A good sibling is not evidence for an edited array slot with no active group.
    const unusedFile = join(tmpDir, 'unused-slot.mjs');
    writeFileSync(unusedFile, "import { MeshBasicMaterial } from 'three/webgpu'; export function createMaterial() { return new MeshBasicMaterial(); }");
    const unused = await e.hot.loadMaterial(unusedFile);
    const geometry = new T.BoxGeometry();
    geometry.clearGroups();
    geometry.addGroup(0, 36, 0);
    const single = new T.Mesh(geometry, [matA, unused]);
    e.scene.add(single);
    try {
      const invalid = new T.MeshBasicNodeMaterial();
      invalid.colorNode = badMatFn(TSL.vec3(1, 0, 1));
      const rejected = await e.hot._reloadMaterial(unusedFile, { importFn: async () => ({ createMaterial: () => invalid }) });
      assert.equal(rejected.reason, 'compile-fault', 'a valid sibling cannot mask an invalid unused slot');
      assert.equal(single.material[1], unused);
    } finally { e.scene.remove(single); geometry.dispose(); unused.dispose(); }

    // Second attempt with identical broken shader key hits Three's cached-failed pipeline path.
    let matBCachedDisposed = 0;
    const matBCached = new T.MeshBasicNodeMaterial();
    matBCached.colorNode = badMatFn(TSL.vec3(1, 0, 1));
    matBCached.addEventListener('dispose', () => { matBCachedDisposed++; });
    const resBCached = await e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => matBCached }),
    });
    assert.equal(resBCached.applied, false, 'cached previously-failed material pipeline must still be rejected');
    assert.equal(resBCached.reason, 'compile-fault');
    assert.equal(matBCachedDisposed, 1);
    assert.equal(backend.shaderFaults.length, 0);
    assert.deepEqual(await readCenter(), greenPx);

    // Sequence 2: B2 starts first (paused on Promise) -> C starts later & finishes/commits first -> B2 finishes late & is discarded.
    const gateB2 = defer();
    let matB2Disposed = 0, matCDisposed = 0;
    const matB2 = new T.MeshBasicMaterial({ color: 0xcccc22 });
    matB2.addEventListener('dispose', () => { matB2Disposed++; });
    const matC = new T.MeshBasicMaterial({ color: 0x2244dd });
    matC.addEventListener('dispose', () => { matCDisposed++; });

    const seenUrls = [];
    const pB2 = e.hot._reloadMaterial(matFile, {
      importFn: async url => { seenUrls.push(url); await gateB2.promise; return { createMaterial: () => matB2 }; },
    });
    const pC = e.hot._reloadMaterial(matFile, {
      importFn: async url => { seenUrls.push(url); return { createMaterial: () => matC }; },
    });
    const resC = await pC;
    assert.equal(resC.applied, true);
    assert.equal(meshA.material, matC);
    assert.equal(matADisposed, 1);
    assert.notEqual(seenUrls[0], seenUrls[1], 'rapid back-to-back reloads must allocate distinct requestId URLs');
    const bluePx = await readCenter();
    assert.ok(bluePx[2] > 150 && bluePx[0] < 60, `expected blue box after C, got ${JSON.stringify(bluePx)}`);

    gateB2.resolve();
    const resB2 = await pB2;
    assert.equal(resB2.applied, false);
    assert.equal(resB2.reason, 'superseded');
    assert.equal(matB2Disposed, 0, 'superseded before createMaterial never allocates draft');
    assert.equal(meshA.material, matC);
    assert.equal(matCDisposed, 0);
    assert.deepEqual(await readCenter(), bluePx);

    // Sequence 3: Project mutates a slot during verification -> entire batch aborted cleanly.
    const gateSlot = defer(), inVerify = defer();
    let matSlotDisposed = 0;
    const matSlot = new T.MeshBasicMaterial({ color: 0xff00ff });
    matSlot.addEventListener('dispose', () => { matSlotDisposed++; });
    const projectOverride = new T.MeshBasicMaterial({ color: 0x555555 });
    const pSlot = e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => matSlot }),
      verify: async () => { inVerify.resolve(); await gateSlot.promise; },
    });
    await inVerify.promise;
    const onFrame = e.renderer.onFrame;
    let frames = 0;
    e.renderer.onFrame = (...args) => { frames++; onFrame?.(...args); };
    const duringVerify = e.renderer.onFrame;
    await runFrames(e, 1);
    const liveFrame = e.renderer.info.frame;
    meshArr1.material = projectOverride;
    gateSlot.resolve();
    const resSlot = await pSlot;
    assert.equal(e.renderer.info.frame, liveFrame, 'verification cannot rewind a concurrent frame');
    assert.ok(frames > 0 && e.renderer.onFrame === duringVerify, 'verification cannot replace a live frame handler');
    e.renderer.onFrame = onFrame;
    assert.equal(resSlot.applied, false);
    assert.equal(resSlot.reason, 'slot-changed');
    assert.equal(matSlotDisposed, 1, 'aborted candidate must be disposed');
    assert.equal(meshA.material, matC, 'other slots must remain untouched when batch aborts');
    assert.equal(meshArr1.material, projectOverride, 'project override must not be overwritten');
    assert.equal(matCDisposed, 0);
    // Restore meshArr1 back to matC for remaining checks.
    meshArr1.material = matC;
    projectOverride.dispose();

    // A borrowed draft is no longer ours to release if game code binds it
    // while compilation is in flight.
    let borrowedDisposed = 0;
    const borrowed = new T.MeshBasicMaterial();
    borrowed.addEventListener('dispose', () => borrowedDisposed++);
    const adopted = await e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => borrowed }),
      verify: () => { meshArr1.material = borrowed; },
    });
    assert.equal(adopted.reason, 'slot-changed');
    assert.equal(borrowedDisposed, 0);
    assert.equal(meshArr1.material, borrowed);
    meshArr1.material = matC;
    borrowed.dispose();

    // Same-instance candidate (factory returns existing matC): must NOT dispose live matC on discard or commit.
    const resSame = await e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => matC }),
    });
    assert.equal(resSame.applied, true);
    assert.equal(matCDisposed, 0, 'candidate === oldMat must never be disposed');

    // Unverifiable variant (customDraw object) rejected cleanly without replacing live material.
    meshA.userData.customDraw = true;
    let unvDisposed = 0;
    const matUnv = new T.MeshBasicMaterial({ color: 0xabcdef });
    matUnv.addEventListener('dispose', () => { unvDisposed++; });
    const resUnv = await e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => matUnv }),
    });
    delete meshA.userData.customDraw;
    assert.equal(resUnv.applied, false);
    assert.equal(resUnv.reason, 'unverifiable-variant');
    assert.equal(unvDisposed, 1);
    assert.equal(meshA.material, matC);

    // Sequence 5a: Scene swap mid-verification discards candidate cleanly.
    const gateScene = defer();
    let matSceneDisposed = 0;
    const matScene = new T.MeshBasicMaterial({ color: 0x00ffff });
    matScene.addEventListener('dispose', () => { matSceneDisposed++; });
    const pScene = e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => matScene }),
      verify: async () => { await gateScene.promise; },
    });
    await Promise.resolve();
    await Promise.resolve();
    const prevScene = e.scene;
    const altScene = new T.Scene();
    e.scene = altScene;
    gateScene.resolve();
    const resScene = await pScene;
    assert.equal(resScene.applied, false);
    assert.equal(resScene.reason, 'scene-changed');
    assert.equal(matSceneDisposed, 1);
    e.scene = prevScene;

    // Sequence 5b: Device-lost error during verification propagates directly (never swallowed).
    let matLostDisposed = 0;
    const matLost = new T.MeshBasicMaterial({ color: 0x999999 });
    matLost.addEventListener('dispose', () => { matLostDisposed++; });
    await assert.rejects(
      e.hot._reloadMaterial(matFile, {
        importFn: async () => ({ createMaterial: () => matLost }),
        verify: () => { throw Object.assign(new Error('NativeBackend: device-removed: lost'), { code: 'native-device-removed' }); },
      }),
      err => err?.code === 'native-device-removed',
    );
    assert.equal(matLostDisposed, 1);

    await checkScopedReload(e, readCenter);

    const png = join(tmpDir, 'hot.png');
    const put = red => writeFileSync(png, pngFromPixels(1, 1, Buffer.from([red, 2, 3, 255])));
    put(10);
    const texture = await e.hot.loadTexture(png);
    let swaps = 0;
    const sub = e.hot.onSwap(event => { if (event.kind === 'texture') swaps++; });
    try {
      put(20);
      const first = e.hot._onTextureChange(png);
      put(30);
      await Promise.all([first, e.hot._onTextureChange(png)]);
      assert.equal(swaps, 1);
      assert.equal(texture.image.data[0], 30);
      writeFileSync(png, 'incomplete');
      await assert.rejects(e.hot._onTextureChange(png));
      assert.equal(texture.image.data[0], 30);
      put(40);
      await e.hot._onTextureChange(png);
      assert.equal(swaps, 2);
      assert.equal(texture.image.data[0], 40);
    } finally { sub.remove(); texture.dispose(); }

    // Sequence 6: Queue error isolation (first item throws -> second item still runs) + idempotent close() settling waiters & queued items once.
    const ran = [];
    const q1 = e.hot._enqueue(() => { ran.push('q1'); throw new Error('q1 boom'); });
    const q2 = e.hot._enqueue(() => { ran.push('q2'); return 'ok-q2'; });
    await assert.rejects(q1, /q1 boom/);
    assert.equal(await q2, 'ok-q2');
    assert.deepEqual(ran, ['q1', 'q2'], 'second queued item must still run after first item throws');

    // Verify close() settles both waitForSwap waiter and queued items exactly once, and cleans up mid-flight candidate.
    const gateClose = defer();
    let matCloseDisposed = 0;
    const matClose = new T.MeshBasicMaterial({ color: 0x333333 });
    matClose.addEventListener('dispose', () => { matCloseDisposed++; });
    const pCloseMat = e.hot._reloadMaterial(matFile, {
      importFn: async () => ({ createMaterial: () => matClose }),
      verify: async () => { await gateClose.promise; },
    });
    const waiterP = e.hot.waitForSwap('material', 10000);
    // Enqueue a task synchronously before its macrotask drain starts so close() cancels a genuinely queued item.
    const queuedP = e.hot._enqueue(() => 'should-not-run');
    await Promise.resolve();
    e.hot.close();
    e.hot.close(); // idempotent!
    assert.throws(() => e.hot.watch(tmpDir), err => err.code === 'native-hot-closed');
    gateClose.resolve();
    await assert.rejects(waiterP, err => err?.code === 'native-hot-closed');
    await assert.rejects(queuedP, err => err?.code === 'native-hot-closed');
    const resCloseMat = await pCloseMat;
    assert.equal(resCloseMat.applied, false);
    assert.equal(resCloseMat.reason, 'closed');
    assert.equal(matCloseDisposed, 1, 'in-flight candidate must clean itself up after close()');

    console.log('ok   all 6 material hot-transaction sequences + queue hardening verified');
  } finally {
    await e.dispose();
    rmSync(tmpDir, { recursive: true, force: true });
  }
}

await runTests();
console.log('PASS material-hot-transaction-check');
