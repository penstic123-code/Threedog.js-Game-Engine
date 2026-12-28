// Native imported meshes borrow project edits. Reloaded copies share one set of source resources.
import { tempProject } from './fixtures/tempProject.mjs';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { createEngine, THREE as T } from 'threedog-native/core';
const { GLTFLoader } = await import('three/addons/loaders/GLTFLoader.js');
const tmpDir = tempProject('3dog-owner-');
const e = createEngine({ headless: true, warp: true, width: 96, height: 64, assets: { bake: false },
  saveDir: join(tmpDir, 'saves'), renderProfile: 'unlit-flat', quality: { preset: 'low', rt: false, ddgi: false, upscaler: 'off', log: false } });
const file = join(tmpDir, 'part.obj');
writeFileSync(file, 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
const watch = r => {
  let count = 0;
  r.addEventListener('dispose', () => count++);
  return () => count;
};
const mesh = root => root.getObjectByProperty('isMesh', true);
const load = () => e.assets.model(file, { raw: true, batch: false });
const map = new T.Texture(), paint = new T.MeshStandardMaterial({ map }), detail = new T.BoxGeometry();
const borrowed = [paint, map, detail].map(watch);
let teardown;
try {
  await e.start();
  // A project can remove a parent with several file copies in one traversal.
  const pending = load();
  assert.equal(e.loading.get(file, 'model').phase, 'reading');
  assert.ok(e.loading.view().pending.some(t => t.name === file));
  const group = new T.Group(), left = await pending, right = await load();
  const freed = [left, right].map(o => watch(mesh(o).geometry));
  group.add(left, right);
  e.scene.add(group);
  assert.equal(e.loading.get(file, 'model').phase, 'done');
  e.remove(group);
  assert.equal(e.loading.get(file, 'model'), null);
  assert.equal(e.assets.tasks().length, 0);
  assert.equal(e.assets.release(left), undefined);
  assert.deepEqual(freed.map(read => read()), [1, 1]);
  const a = await load(), b = await load();
  const original = watch(mesh(a).material);
  mesh(a).material = paint;
  a.add(new T.Mesh(detail, paint));
  await e.assets.reload(file);
  const source = mesh(a);
  assert.equal(source.material, mesh(b).material);
  assert.equal(source.geometry, mesh(b).geometry);
  const material = watch(source.material), geometry = watch(source.geometry);
  e.assets.release(a);
  const first = [material(), geometry()];
  e.assets.release(b);
  const last = [material(), geometry()];
  const c = await load();
  const detached = watch(mesh(c).geometry);
  mesh(c).removeFromParent();
  e.assets.release(c);
  const counts = { original: original(), borrowed: borrowed.map(f => f()), first, last, detached: detached() };
  console.log(JSON.stringify(counts));
  assert.deepEqual(counts, { original: 1, borrowed: [0, 0, 0], first: [0, 0], last: [1, 1], detached: 1 });
  const earlier = await load(), inflight = load();
  e.assets.release(earlier);
  const later = await inflight;
  const tracked = e.assets.release(later);
  const target = await load();
  const gate = Promise.withResolvers(), queued = Promise.withResolvers();
  const stages = [];
  const old = e.assets.reload(file, { defer: fn => { queued.resolve(); return gate.promise.then(fn); }, onStage: s => stages.push(s) });
  await queued.promise;
  await e.assets.reload(file);
  const latest = mesh(target);
  gate.resolve();
  const stale = await old;
  const result = { tracked, stale, stages, kept: latest === mesh(target) };
  console.log(JSON.stringify(result));
  e.assets.release(target);
  assert.deepEqual(result, { tracked: true, stale: false, stages: [], kept: true });
  // Hold only the first parsed copy until a new file has already replaced the live one.
  const gltf = join(tmpDir, 'name.gltf');
  const write = name => writeFileSync(gltf, JSON.stringify({ asset: { version: '2.0' }, scene: 0,
    scenes: [{ nodes: [0] }], nodes: [{ name }] }));
  write('oldPart');
  const firstCopy = await e.assets.model(gltf, { raw: true });
  const parsed = Promise.withResolvers(), resume = Promise.withResolvers();
  const parse = GLTFLoader.prototype.parseAsync;
  GLTFLoader.prototype.parseAsync = async function (...args) {
    GLTFLoader.prototype.parseAsync = parse;
    const data = await parse.apply(this, args);
    parsed.resolve();
    await resume.promise;
    return data;
  };
  try {
    const delayed = e.assets.model(gltf, { raw: true });
    await Promise.race([parsed.promise, delayed.then(() => { throw Error('load bypassed the parser gate'); })]);
    write('newPart');
    await e.assets.reload(gltf);
    resume.resolve();
    const slow = await delayed;
    const names = [firstCopy, slow].map(obj => obj.children[0].children[0].name);
    console.log(JSON.stringify({ names }));
    assert.deepEqual(names, ['newPart', 'newPart']);
    e.assets.release(firstCopy);
    e.assets.release(slow);
  } finally {
    resume.resolve();
    GLTFLoader.prototype.parseAsync = parse;
  }
  const live = await load(), unused = await load();
  e.scene.add(live);
  const liveG = watch(mesh(live).geometry), unusedM = watch(mesh(unused).material);
  mesh(live).material = paint;

  // M2 Step 7 (Task 3): Second-copy staging failure must roll back the entire record atomically.
  // Both copy 1, copy 2, and the source must stay on the old version with 0 premature disposes.
  const atomicFile = join(tmpDir, 'atomic.obj');
  writeFileSync(atomicFile, 'v 0 0 0\nv 1 0 0\nv 0 1 0\nf 1 2 3\n');
  const atomicA = await e.assets.model(atomicFile, { batch: false });
  const atomicB = await e.assets.model(atomicFile, { batch: false });
  const oldGeoA = mesh(atomicA).geometry, oldGeoB = mesh(atomicB).geometry;
  const oldMatA = mesh(atomicA).material, oldMatB = mesh(atomicB).material;
  assert.equal(oldGeoA, oldGeoB, 'non-raw copies share source geometry');
  const oldGeoDisposed = watch(oldGeoA), oldMatDisposed = watch(oldMatA);
  // Edit only copy A with a cloned material; copy B must remain completely isolated.
  const clonedMatA = oldMatA.clone();
  clonedMatA.color.setHex(0x11ff22);
  mesh(atomicA).material = clonedMatA;
  assert.notEqual(mesh(atomicA).material, mesh(atomicB).material, 'single-copy material edit must not mutate copy B');
  assert.equal(mesh(atomicB).material, oldMatB);
  const clonedDisposed = watch(clonedMatA);

  // Inject failure on copy #2 during reload: must reject, keep old source + copy A + copy B intact
  await assert.rejects(
    () => e.assets.reload(atomicFile, {
      _stageCopy(scene, _copy, idx) {
        if (idx === 1) throw new Error('injected second-copy staging failure');
        return scene.clone(true);
      },
    }),
    /injected second-copy staging failure/,
  );
  assert.equal(mesh(atomicA).geometry, oldGeoA, 'copy 1 geometry must stay intact after copy 2 rollback');
  assert.equal(mesh(atomicB).geometry, oldGeoB, 'copy 2 geometry must stay intact after copy 2 rollback');
  assert.equal(mesh(atomicA).material, clonedMatA, 'copy 1 custom material must stay intact after rollback');
  assert.equal(mesh(atomicB).material, oldMatB, 'copy 2 material must stay intact after rollback');
  assert.equal(oldGeoDisposed(), 0, 'old geometry must NOT be disposed on rollback');
  assert.equal(oldMatDisposed(), 0, 'old material must NOT be disposed on rollback');
  assert.equal(clonedDisposed(), 0, 'borrowed cloned material must NEVER be disposed');
  e.assets.release(atomicA);
  assert.equal(oldGeoDisposed(), 0, 'releasing copy A keeps shared geometry alive for copy B');
  e.assets.release(atomicB);
  assert.equal(oldGeoDisposed(), 1, 'releasing last copy disposes shared geometry exactly once');
  assert.equal(e.assets.release(atomicB), undefined, 'duplicate release is idempotent (0 extra disposes)');
  assert.equal(oldGeoDisposed(), 1);
  assert.equal(clonedDisposed(), 0);
  clonedMatA.dispose();

  // Once the tree has changed, throwing scene observers cannot leave siblings on the old model.
  const pair = await Promise.all([0, 1].map(() => e.assets.model(atomicFile, { batch: false })));
  const previous = watch(mesh(pair[0]).geometry), published = [];
  const onRemove = () => { throw new Error('injected removed observer'); };
  pair[0].children[0].addEventListener('removed', onRemove);
  writeFileSync(atomicFile, 'v 0 0 0\nv 3 0 0\nv 0 1 0\nf 1 2 3\n');
  assert.equal(await e.assets.reload(atomicFile, { onStage: stage => published.push(stage) }), true);
  assert.deepEqual(published, ['raw']);
  assert.equal(mesh(pair[0]).geometry, mesh(pair[1]).geometry);
  assert.equal(mesh(pair[0]).geometry.attributes.position.getX(1), 3);
  const retired = watch(mesh(pair[0]).geometry);
  for (const obj of pair) e.assets.release(obj);
  assert.equal(previous(), 1);
  assert.equal(retired(), 1);

  const walk = join(tmpDir, 'walk.fbx');
  writeFileSync(walk, `; FBX 7.4.0 project file
FBXHeaderExtension:  {
	FBXVersion: 7400
}
GlobalSettings:  {
	Properties70:  {
		P: "UnitScaleFactor", "double", "Number", "",1
	}
}
Objects:  {
	Model: 100, "Model::Mover", "Null" {
		Version: 232
		Properties70:  {
			P: "Lcl Translation", "Lcl Translation", "", "A",0,0,0
		}
	}
	AnimationStack: 200, "AnimStack::Walk", "" {
	}
	AnimationLayer: 201, "AnimLayer::Base", "" {
	}
	AnimationCurveNode: 202, "AnimCurveNode::T", "" {
	}
	AnimationCurve: 203, "AnimCurve::X", "" {
		KeyTime: *2 {
			a: 0,46186158000
		}
		KeyValueFloat: *2 {
			a: 0,100
		}
	}
}
Connections:  {
	C: "OO",100,0
	C: "OO",201,200
	C: "OO",202,201
	C: "OP",202,100,"Lcl Translation"
	C: "OP",203,202,"d|X"
}
`);
  const actor = await e.assets.model(walk, { raw: true, batch: false });
  assert.equal(actor.animations[0]?.name, 'Walk');
  assert.equal(await e.assets.reload(walk), true);
  assert.equal(actor.animations[0]?.tracks[0]?.name, 'Mover.position');
  e.assets.release(actor);
  console.log('PASS observer failure, sibling replacement, lease retirement and raw FBX animation');

  const lastFile = await e.assets.model(atomicFile, { batch: false });
  const lastGeometry = watch(mesh(lastFile).geometry), lastMaterial = watch(mesh(lastFile).material);
  live.removeFromParent();   // file-provider teardown owns both roots, without the scene traversal
  mesh(live).geometry.addEventListener('dispose', () => { throw new Error('injected first file disposal'); });
  teardown = () => [liveG(), unusedM(), ...borrowed.map(f => f()), lastGeometry(), lastMaterial()];
} finally {
  await e.dispose();
  const released = teardown?.();
  console.log(JSON.stringify({ released }));
  map.dispose();
  paint.dispose();
  detail.dispose();
  if (released) assert.deepEqual(released, [1, 1, 0, 0, 0, 1, 1]);
}
