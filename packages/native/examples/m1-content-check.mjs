// Pure Node regression checks. The loader supplies real Three rigs, with no device or audio output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
import { mkdir, mkdtemp, writeFile, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { installNodePolyfills } from '../src/nodePolyfills.js';
import * as T from 'three';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { Particles } from '../../engine/modules/particles/Particles.js';
import { Audio } from '../../engine/core/audio/Audio.js';
import { playFile } from '../../engine/core/audio/audioVoice.js';
import { parseGltfText } from '../../tools/lib/gltf-source.mjs';
import { sdlDevices } from '../src/input.js';

const hooks = registerHooks({ load(url, ctx, next) {
  if (url.endsWith('/native/src/addon.js')) return { shortCircuit: true, format: 'module', source: 'export const native={queryVideoMemory:()=>({budgetMB:512,usageMB:0})}' };
  return next(url, ctx);
} });
const { NativeAssets } = await import('../src/assets/assets.js');
hooks.deregister();

test('external glTF buffers read asynchronously once per parse, recover after failure and stay fresh', async t => {
  installNodePolyfills();
  const dir = await mkdtemp(join(tmpdir(), '3dog # 50% gltf-'));
  const file = join(dir, 'mesh.gltf'), bin = join(dir, 'mesh #.bin');
  const e = { describe: { add() {} }, faults: { resourceFailed() {} } };
  const a = e.assets = new NativeAssets(e);
  a.open({ bake: false });
  const before = T.Cache.enabled;
  T.Cache.enabled = true;
  t.after(async () => { T.Cache.enabled = before; a.dispose(); await rm(dir, { recursive: true, force: true }); });
  const requests = [], fetch = globalThis.fetch;
  let slow;
  t.mock.method(globalThis, 'fetch', (req, init) => {
    requests.push(req.url ?? req);
    const pending = fetch(req, init);
    if (!slow) return pending;
    const { enter, gate } = slow;
    slow = null;
    return pending.then(async response => { enter.resolve(); await gate.promise; return response; });
  });
  await writeFile(file, JSON.stringify({
    asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ mesh: 0 }],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1 } }] }],
    buffers: [0, 1].map(() => ({ byteLength: 36, uri: 'mesh%20%23.bin?v=1#buffer' })),
    bufferViews: [0, 1].map(buffer => ({ buffer, byteLength: 36 })),
    accessors: [0, 1].map(bufferView => ({ bufferView, componentType: 5126, count: 3, type: 'VEC3', min: [0,0,0], max: [2,2,2] })),
  }));
  const load = () => a.model(file, { raw: true });
  await assert.rejects(load(), /load buffer/);
  requests.length = 0;
  for (const x of [1, 2]) {
    await writeFile(bin, new Float32Array([x,0,0, 0,1,0, 0,0,1]));
    const root = await load();
    assert.equal(root.getObjectByProperty('isMesh', true).geometry.attributes.position.getX(0), x);
    a.release(root);
    assert.equal(requests.length, x);
    assert.match(requests.at(-1), /^file:/);
    assert.equal(T.Cache.get('file:' + requests.at(-1)), undefined);
  }
  const root = await load();
  const enter = Promise.withResolvers(), gate = Promise.withResolvers();
  slow = { enter, gate };
  const previous = a.reload(file);
  await enter.promise;
  try {
    await writeFile(bin, new Float32Array([1,0,0, 0,1,0, 0,0,1]));
    assert.ok(await a.reload(file));
  } finally { gate.resolve(); }
  assert.equal(await previous, false);
  assert.equal(root.getObjectByProperty('isMesh', true).geometry.attributes.position.getX(0), 1);
  a.release(root);
});

async function reload(t) {
  let nextFailure;
  let stride = 1, boneName = 'Arm';
  t.mock.method(GLTFLoader.prototype, 'parseAsync', async bytes => {
    if (nextFailure) { const pending = nextFailure; nextFailure = null; pending.enter(); return pending.wait; }
    const scene = new T.Group(), bone = new T.Bone(), skin = new T.SkinnedMesh(new T.BufferGeometry(), new T.MeshStandardMaterial());
    bone.name = boneName;
    scene.add(bone, skin);
    skin.bind(new T.Skeleton([bone]));
    return { scene, parser: { json: parseGltfText(bytes) }, animations: !stride ? [] : [new T.AnimationClip('move', 1, [new T.NumberKeyframeTrack('Arm.position[x]', [0, 1], [0, stride])])] };
  });
  const e = { describe: { add() {} }, faults: { resourceFailed() {} }, _onAnimate: () => ({ remove() {} }) };
  const a = e.assets = new NativeAssets(e);
  a.open({ bake: false });
  const file = fileURLToPath(new URL('../../engine/public/models/batch-repeats.gltf', import.meta.url));
  const load = () => a.model(file, { raw: true, batch: false });
  const roots = [await load(), await load()];
  const anims = roots.map((o, i) => {
    const anim = a.animate(o, { states: { walk: { clip: 'move' } } });
    anim.go('walk');
    anim.mixer.update((i + 1) / 4);
    return anim;
  });
  t.after(() => { for (const root of roots) a.release(root); a.dispose(); });
  const oldBones = roots.map(o => o.getObjectByProperty('isSkinnedMesh', true).skeleton);
  for (const sk of oldBones) sk.computeBoneTexture();
  stride = 2;
  await a.reload(file);
  for (const sk of oldBones) assert.ok(!sk.boneTexture);
  return { roots, anims, async race() {
      const entered = Promise.withResolvers(), old = Promise.withResolvers();
      nextFailure = { enter: entered.resolve, wait: old.promise };
      const first = a.reload(file);
      await entered.promise;
      assert.ok(await a.reload(file));
      old.reject(new Error('superseded'));
      assert.equal(await first, false);
    }, reloadAgain: () => a.reload(file),
    renameBone() { boneName = 'Other'; return a.reload(file); },
    incompatible() { stride = 0; return a.reload(file); } };
}
test('reloaded copies have independent bones and shared geometry', async t => {
  const { roots } = await reload(t);
  const [l, r] = roots.map(o => o.getObjectByProperty('isSkinnedMesh', true));
  assert.equal(l.geometry, r.geometry);
  assert.ok(l.skeleton !== r.skeleton);
  assert.ok(r.skeleton.bones[0] === roots[1].getObjectByName('Arm'));
});
test('live animators sample new clips at independent playback times', async t => {
  const { roots, anims } = await reload(t);
  for (const [i, anim] of anims.entries()) {
    anim.mixer.update(0.125);
    assert.equal(roots[i].getObjectByName('Arm').position.x, (i + 1) / 2 + 0.25);
  }
});
test('removing a live clip keeps both previous rigs running', async t => {
  const { roots, anims, incompatible } = await reload(t);
  const previous = roots.map(o => o.getObjectByName('Arm'));
  assert.equal(await incompatible(), false);
  for (const [i, anim] of anims.entries()) {
    assert.ok(roots[i].getObjectByName('Arm') === previous[i]);
    anim.update(0.125);
    assert.equal(previous[i].position.x, (i + 1) / 2 + 0.25);
  }
});
test('held rig blocks the whole swap, release resumes sync and preserves per-copy flags', async t => {
  const { roots, anims, reloadAgain } = await reload(t);
  const held = anims[1].hold();
  const old = roots[0].getObjectByName('Arm');
  assert.equal(await reloadAgain(), false);
  assert.ok(roots[0].getObjectByName('Arm') === old);
  held.remove();
  anims[0].sync('walk', 0.35);
  roots[0].getObjectByProperty('isSkinnedMesh', true).userData.leftOnly = true;
  assert.equal(await reloadAgain(), true);
  assert.ok(roots[0].getObjectByName('Arm') !== old);
  assert.equal(roots[1].getObjectByProperty('isSkinnedMesh', true).userData.leftOnly, undefined);
  anims[0].update(0.1);
  assert.ok(Math.abs(roots[0].getObjectByName('Arm').position.x - 0.7) < 1e-6);
});
test('a same-name clip with a removed target cannot take over a live rig', async t => {
  const { roots, renameBone } = await reload(t);
  const old = roots[0].getObjectByName('Arm');
  assert.equal(await renameBone(), false);
  assert.ok(roots[0].getObjectByName('Arm') === old);
});
function particles() {
  const camera = new T.PerspectiveCamera(60, 1, 0.1, 100);
  const p = new Particles({ camera, scene: new T.Scene(), time: {}, gfx: { post: { sceneScale: 1 } },
    renderer: { getPixelRatio: () => 1, getSize: v => v.set(400, 400) }, mod: { get: () => ({ value: () => true }) }, _runtime: { adopt() {}, release() {} } });
  const uScale = { value: 0 };
  p.effects.set('dust', { o: { rate: 1 }, uniforms: { uScale }, update() {} });
  return { camera, p, uScale };
}
test('paused emitters still release detached subtrees', () => {
  const { p } = particles(), group = new T.Group(), child = new T.Group();
  p.engine.scene.add(group.add(child));
  p.attach('dust', child).active = false;
  p.update(0.1);
  assert.equal(p.emitters.size, 1);
  group.removeFromParent();
  p.update(0.1);
  assert.equal(p.emitters.size, 0);
});
test('particle scale matches the camera projection after zoom', () => {
  const { p, camera, uScale } = particles();
  p.update(0);
  const before = uScale.value;
  camera.zoom = 2; camera.updateProjectionMatrix(); p.update(0);
  assert.ok(Math.abs(uScale.value - 2 * before) < 1e-6);
});
test('primary clicks survive chords, drag and blur do not click', () => {
  let count = 0;
  const dev = sdlDevices({ renderer: { domElement: { dispatchEvent() { count++; } } } });
  const input = { pointer: {}, look: { dx: 0, dy: 0 }, _keyDown() {}, _keyUp() {} };
  const controller = new AbortController();
  dev.attach(input, controller.signal);
  const send = (type, button, x = 0) => dev.handle({ type, x, y: 0, button, code: 'Mouse' + button });
  try {
    send('mousedown', 2); send('mousemove', 2, 12); send('mousedown', 0, 12); send('mouseup', 0, 12);
    assert.equal(count, 1); assert.equal(input.pointer.clicked, true); assert.equal(input.pointer.down, true);
    input.pointer.clicked = false; send('mouseup', 2, 12);
    assert.equal(input.pointer.clicked, false);
    send('mousedown', 0); send('mousedown', 2); send('mouseup', 0); send('mouseup', 2);
    assert.equal(count, 2);
    send('mousedown', 0); send('mousemove', 0, 20); send('mouseup', 0, 20);
    send('mousedown', 0); send('blur'); send('mouseup', 0);
    assert.equal(count, 2);
    input.pointer.clicked = false;
    input.swallowLockClick = () => true;
    send('mousedown', 0); assert.equal(input.pointer.down, false); send('mouseup', 0);
    assert.equal(count, 3); assert.equal(input.pointer.clicked, false);
  } finally { controller.abort(); }
});
test('removal during decode cancels a pending descendant voice before allocation', async () => {
  const a = Object.assign(Object.create(Audio.prototype), { engine: {}, ctx: {}, _spatial: new Set(), _init() {},
    load: async () => ({}), _bus() { assert.fail('allocated after removal'); } });
  const root = new T.Group(), child = new T.Group();
  root.add(child);
  const pending = playFile(a, 'motor', { at: child, loop: true });
  a.forget(root);
  assert.equal(await pending, null);
  assert.equal(a._pendingSpatial.size, 0);
  a.load = async () => { throw Error('decode failed'); };
  await assert.rejects(playFile(a, 'motor', { at: child }), /decode failed/);
  assert.equal(a._pendingSpatial.size, 0);
});

test('obsolete load errors cannot overwrite a newer rig', async t => { await (await reload(t)).race(); });

async function reloadFixture(t, packaged = false) {
  const { WorkBudget } = await import('../src/workBudget.js');
  const dir = await mkdtemp(join(tmpdir(), '3dog-reload-'));
  const e = { ready: true, _looping: true, page: { visible: true }, _runtime: {}, renderer: { backend: { _pendingPipelines: new Set() } },
    describe: { add() {} }, faults: { resourceFailed() {} } };
  const a = e.assets = new NativeAssets(e), budget = e._runtime.workBudget = new WorkBudget(e, 2);
  t.after(async () => { budget.dispose(); a.dispose(); await rm(dir, { recursive: true, force: true }); });
  const write = async (name, version) => {
    const path = join(dir, name);
    await writeFile(path, JSON.stringify({ asset: { version: '2.0' }, scene: 0, scenes: [{ nodes: [0] }], nodes: [{ name: version }] }));
    return path;
  };
  if (packaged) {
    const entries = {};
    for (const [name, hash] of [['Tree', '1111111111111111'], ['tree', '2222222222222222']]) {
      const folder = join('baked', hash);
      await mkdir(join(dir, folder), { recursive: true });
      await write(join(folder, 'model.glb'), name);
      await writeFile(join(dir, folder, 'report.json'), JSON.stringify({ vram: {}, lods: { files: [] }, textures: [] }));
      entries[name + '.gltf'] = { hash };
    }
    await writeFile(join(dir, 'baked', 'index.json'), JSON.stringify({ entries }));
  }
  a.open({ root: dir, bake: false });
  return { a, budget, write, dir };
}

test('packaged model keys remain distinct without source files', async t => {
  const { a, dir } = await reloadFixture(t, true);
  const first = await a.model('Tree.gltf'), second = await a.model('tree.gltf');
  assert.ok(first.getObjectByName('Tree'));
  assert.ok(second.getObjectByName('tree'));
  assert.notEqual(a.recordOf(join(dir, 'Tree.gltf')), a.recordOf(join(dir, 'tree.gltf')));
  assert.equal(a.recordOf(join(dir, 'TREE.gltf')), null);
  a.release(first); a.release(second);
});

test('model spelling and watcher casing agree on the same live source only', async t => {
  const { a, write } = await reloadFixture(t);
  const file = await write('Tree.gltf', 'first');
  const second = await write('tree.gltf', 'second');
  const same = JSON.parse(await readFile(file, 'utf8')).nodes[0].name === 'second';
  const lower = await a.model(second), upper = await a.model(file);
  assert.ok(upper.getObjectByName(same ? 'second' : 'first'));
  assert.equal(a.recordOf(second).source, second);
  assert.equal(a.tasks().length, same ? 1 : 2);
  assert.equal(a.recordOf(second).copies.size, same ? 2 : 1);
  assert.equal(a.recordOf(second) === a.recordOf(file), same);
  await write('tree.gltf', 'updated');
  assert.equal(await a.reload(second), true);
  assert.ok(lower.getObjectByName('updated'));
  assert.ok(upper.getObjectByName(same ? 'updated' : 'first'));
  a.release(lower); a.release(upper);
  assert.equal(a.recordOf(file), null);
  assert.equal(a.recordOf(second), null);
  const again = await a.model(file);
  assert.equal(a.recordOf(file).source, file);
  a.release(again);
});

test('a live reload can supersede a blocked parse without publishing the old result', async t => {
  const { a, budget, write } = await reloadFixture(t);
  const file = await write('model.gltf', 'old'), root = await a.model(file);
  const parse = GLTFLoader.prototype.parseAsync, entered = Promise.withResolvers(), gate = Promise.withResolvers();
  t.mock.method(GLTFLoader.prototype, 'parseAsync', async function (...args) {
    entered.resolve(); await gate.promise;
    return parse.apply(this, args);
  }, { times: 1 });
  const old = a.reload(file);
  await entered.promise;
  try {
    await write('model.gltf', 'new');
    const next = a.reload(file);
    assert.equal(budget.describe().activeModels, 2);
    assert.equal(await next, true);
  } finally { gate.resolve(); }
  assert.equal(await old, false);
  assert.ok(root.getObjectByName('new'));
  assert.equal(budget.describe().activeModels, 0);
  const { models } = budget.describe();
  assert.equal(models.requested, 3);
  assert.equal(models.started, 3);
  assert.equal(models.completed, 3);
  assert.equal(models.published, 2, 'late result cannot be counted as published');
  assert.equal(models.discarded, 1);
  a.release(root);
});

test('model reloads share the source budget, release before publication and skip stale work', async t => {
  const { a, budget, write } = await reloadFixture(t);
  const files = await Promise.all(['a', 'b', 'c'].map(n => write(n + '.gltf', n)));
  const roots = await Promise.all(files.map(f => a.model(f)));
  const parse = GLTFLoader.prototype.parseAsync, entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let calls = 0;
  t.mock.method(GLTFLoader.prototype, 'parseAsync', async function (...args) {
    calls++;
    if (calls === 1) { entered.resolve(); await gate.promise; }
    return parse.apply(this, args);
  });
  const publishing = Promise.withResolvers(), commit = Promise.withResolvers();
  const first = a.reload(files[0], { defer: async fn => { publishing.resolve(); await commit.promise; fn(); } });
  await entered.promise;
  const stale = a.reload(files[1]), latest = a.reload(files[1]), third = a.reload(files[2]);
  const during = budget.describe();
  gate.resolve();
  await publishing.promise;
  try {
    assert.deepEqual(await Promise.all([stale, latest, third]), [false, true, true]);
    assert.equal(during.activeModels, 1);
    assert.equal(during.queuedModels, 3);
    assert.equal(calls, 3);
    assert.equal(budget.describe().activeModels, 0);
    assert.equal(budget.describe().models.publishing, 1);
    assert.equal(budget.describe().models.cancelled, 1);
  } finally { commit.resolve(); await first; }
  assert.equal(budget.describe().models.published, 6);
  for (const root of roots) a.release(root);
});

test('a raw handout rechecks its source after an intervening reload at delivery', async t => {
  const { a, budget, write } = await reloadFixture(t);
  const file = await write('handoff.gltf', 'old'), root = await a.model(file);
  const request = budget.model.bind(budget);
  let once = true;
  budget.model = async (...args) => {
    const result = await request(...args);
    if (once) {
      once = false;
      await write('handoff.gltf', 'new');
      assert.ok(await a.reload(file));
    }
    return result;
  };
  const raw = await a.model(file, { raw: true });
  assert.ok(root.getObjectByName('new'));
  assert.ok(raw.getObjectByName('new'));
  a.release(root); a.release(raw);
});

test('live model loads share slots, cached requests join, explicit reload stays independently resumable', async t => {
  const { WorkBudget } = await import('../src/workBudget.js');
  const e = { ready: true, _looping: true, page: { visible: true }, _runtime: {}, renderer: { backend: { _pendingPipelines: new Set() } },
    describe: { add() {} }, faults: { resourceFailed() {} }, _onAnimate: () => ({ remove() {} }) };
  const a = e.assets = new NativeAssets(e);
  const budget = e._runtime.workBudget = new WorkBudget(e, 2);
  a.open({ bake: false });
  t.after(() => { budget.dispose(); a.dispose(); });
  const file = fileURLToPath(new URL('../../engine/public/models/batch-repeats.gltf', import.meta.url));
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  let calls = 0;
  t.mock.method(GLTFLoader.prototype, 'parseAsync', async bytes => {
    if (!calls++) { entered.resolve(); await gate.promise; }
    return { scene: new T.Group(), parser: { json: parseGltfText(bytes) }, animations: [] };
  });
  const loads = [a.model(file), a.model(file), a.model(file, { raw: true })];
  await entered.promise;
  try {
    assert.equal(budget.describe().activeModels, 1);
    assert.equal(budget.describe().queuedModels, 1);
  } finally { gate.resolve(); }
  const roots = await Promise.all(loads);
  assert.equal(calls, 2);
  assert.equal(budget.describe().activeModels, 0);
  assert.equal(budget.describe().models.requested, 2, 'shared source admission belongs to one read');
  const paused = Promise.withResolvers();
  const prior = budget.model(() => paused.promise);
  const newer = a.model(file, { raw: true });
  try { assert.ok(await a.reload(file)); }
  finally { paused.resolve(); }
  await prior;
  roots.push(await newer);
  assert.equal(calls, 4, 'queued raw model skips the superseded generation before decoding');
  for (const root of roots) a.release(root);
});
