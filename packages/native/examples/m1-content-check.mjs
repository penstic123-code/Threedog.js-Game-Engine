// Pure Node regression checks. The loader supplies real Three rigs, with no device or audio output.
import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { fileURLToPath } from 'node:url';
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
