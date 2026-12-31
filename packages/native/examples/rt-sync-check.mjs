#!/usr/bin/env node
// The ray scene sync (raytracing.js updateRaytracingScene) keeps its resident tables and the TLAS right across edits, one frame after each:
// a material colour change, a texture swap, an attribute rebuild, a mesh added and removed, transparency toggled. Table contents are read back from the GPU and
// compared with what the scene says (instance record words, material record), and the picture's ray shadow appears / disappears with the mesh. Also: at steady state
// no getHeapIndex call, at most one buildTLAS call and no allocation per frame in the sync. Skipped where the adapter has no ray tracing.
import '../src/register.js';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector';
import { execFileSync } from 'node:child_process';
const THREE = await import('three');
const { describeRaytracingScene, describeRayDiagnostics, updateRaytracingScene, disposeRaytracing } = await import('../src/raytracing.js');
const { getRTUniforms } = await import('../src/rtNodes.js');
const { RenderWorld } = await import('../src/scene/renderWorld.js');
const { SceneWorld } = await import('../src/scene/world.js');
const { ResidentScenes } = await import('../src/scene/resident.js');

// Real scene collection and table sync, with a CPU spy at the device boundary.
// An equal-sized replacement can overwrite every slot without moving the next batch.
async function checkInstanceSlots() {
  let id = 0, builds = 0, writes = 0, failWrite = false, tlas, words, transforms;
  let failStride = 0, failAttribute = false;
  const shapes = [];
  let refits = 0;
  const attrs = new WeakMap(), buffers = new Set();
  const backend = {
    device: { limits: { maxComputeWorkgroupsPerDimension: 65535 } },
    _sync() {}, _stream: { dispatch() {} },
    get(a) { if (!attrs.has(a)) attrs.set(a, { id: ++id }); return attrs.get(a); },
    native: {
      createStorageBuffer: () => ++id, createStorageView: () => ++id,
      createShader: () => ++id, createComputePipeline: () => ++id, beginNode() {}, endNode() {},
      updateBLAS() { refits++; },
      createSampler: () => ++id, getHeapIndex: handle => handle,
      createBuffer(size, kind, stride) {
        if (stride === failStride) throw Error('buffer growth failed');
        buffers.add(++id);
        return id;
      },
      createBLAS(desc) { shapes.push(desc); return desc.vertexBuffer; }, compactBLAS() {}, release(handle) { buffers.delete(handle); },
      buildTLAS(count, xf, blas, flags) {
        if (count !== null) { builds++; tlas = [xf[3], blas[0], flags[0]]; transforms = xf.slice(0, count * 12); }
        return 1;
      },
      writeBuffer(handle, offset, data) {
        assert.ok(buffers.has(handle), 'retry wrote to a released buffer');
        if (handle !== describeRaytracingScene(backend).instBufId) return;
        if (failWrite) throw Error('instance upload failed');
        writes++;
        words = new Uint32Array(data.slice().buffer);
      },
    },
  };
  const renderer = backend.renderer = {
    _geometries: { has: () => true },
    _attributes: {
      has: attr => attrs.has(attr), get: attr => backend.get(attr),
      update(attr) {
        if (failAttribute) throw Error('attribute upload failed');
        backend.get(attr).version = attr.version;
      },
      delete(attr) { attrs.delete(attr); },
    },
    backend, info: { frame: 0 }, raytracing: { probes: true }, coordinateSystem: THREE.WebGPUCoordinateSystem,
    xr: { enabled: false }, getMRT() {}, setMRT() {}, getRenderTarget() {}, setRenderTarget() {},
    getActiveMipmapLevel() {}, getActiveCubeFace() {}, render() {},
  };
  const scene = new THREE.Scene();
  const a = new THREE.InstancedMesh(new THREE.BoxGeometry(), new THREE.MeshBasicMaterial(), 1);
  const b = new THREE.InstancedMesh(new THREE.PlaneGeometry(), new THREE.MeshBasicMaterial(), 1);
  a.position.x = 3; b.position.x = 8; a.castShadow = true;
  scene.add(a, b);
  const sync = () => updateRaytracingScene(renderer, scene);
  const next = () => { renderer.info.frame++; sync(); };
  const verify = mesh => {
    const position = backend.get(mesh.geometry.attributes.position).id;
    assert.deepEqual(tlas, [mesh.position.x, position, (mesh.castShadow ? 3 : 1) << 8], 'wrong TLAS slot owner');
    assert.equal(words[0], position, 'wrong hit-shading vertex stream');
    assert.equal(describeRaytracingScene(backend).matCount, 1);
  };
  try {
    for (const mesh of [a, b, a]) {
      a.material.visible = mesh === a; b.material.visible = mesh === b;
      next(); verify(mesh);
    }
    for (let i = 0; i < 10; i++) next(); // settle BLAS compaction
    const stable = [writes, builds];
    next(); sync();
    assert.deepEqual([writes, builds], stable, 'steady slots must not be uploaded or rebuilt');
    const size = shapes.length;
    a.geometry.attributes.position.needsUpdate = true;
    failAttribute = true;
    assert.throws(next, /attribute upload failed/);
    failAttribute = false;
    sync(); next();
    assert.equal(shapes.length, size + 1, 'edited position rebuilds once, including after an upload failure');
    a.geometry.index.needsUpdate = true;
    next();
    assert.equal(shapes.length, size + 2, 'edited indices invalidate the cached BLAS');
    a.geometry.attributes.normal.needsUpdate = true;
    next();
    assert.equal(shapes.length, size + 2, 'shading-only edit must not rebuild static triangles');
    for (let i = 0; i < 10; i++) next();
    const priorBuilds = builds;
    a.geometry.setDrawRange(3, 5);
    next();
    assert.ok(builds > priorBuilds, 'a rebuilt static BLAS may reuse its numeric handle, but the TLAS must update');
    assert.equal(shapes.at(-1).indexCount, 3, 'only complete visible triangles');
    assert.notEqual(shapes.at(-1).indexBuffer, backend.get(a.geometry.index).id, 'nonzero start rebases triangle zero');
    a.geometry.setDrawRange(0, Infinity);
    next();
    assert.equal(shapes.at(-1).indexBuffer, backend.get(a.geometry.index).id, 'restoring the full mesh reuses the original index');
    const original = a.material, otherSlot = new THREE.MeshBasicMaterial();
    a.material = [original, otherSlot];
    original.visible = false;
    next();
    assert.equal(shapes.at(-1).indexCount, 6, 'only the second box group has a visible slot');
    assert.notEqual(shapes.at(-1).indexBuffer, backend.get(a.geometry.index).id);
    original.visible = true;
    next();
    assert.equal(describeRaytracingScene(backend).matCount, 2, 'both opaque groups shade independently');
    original.transparent = true;
    next();
    assert.equal(describeRaytracingScene(backend).matCount, 1, 'transparent first group cannot hide the second');
    original.transparent = false;
    otherSlot.userData.raytrace = false;
    next();
    verify(a);
    a.material = original;
    otherSlot.dispose();
    next();
    a.material.visible = false; b.material.visible = true;
    failWrite = true;
    assert.throws(next, /instance upload failed/);
    failWrite = false;
    sync(); verify(b); // retry the same scene in the same renderer frame
    a.material.visible = true; b.material.visible = false;
    next(); verify(a);
    const other = new THREE.Scene();
    other.add(b); b.material.visible = true;
    updateRaytracingScene(renderer, other); verify(b);
    sync(); verify(a); // different scenes, same renderer frame
    a.setColorAt(0, new THREE.Color(0xff0000));
    a.material.roughnessNode = { value: 0.25 };
    a.material.needsUpdate = true;
    next();
    const diag = describeRayDiagnostics(backend);
    assert.equal(diag.ignoredInstanceColors, 1);
    assert.deepEqual(diag.ignoredNodes.list[0].estimated, ['roughnessNode']);
    diag.ignoredNodes.list[0].slots.length = 0;
    assert.deepEqual(describeRayDiagnostics(backend).ignoredNodes.list[0].slots, ['roughnessNode']);
    updateRaytracingScene(renderer, other);
    assert.equal(describeRayDiagnostics(backend).ignoredNodes.count, 0);
    assert.equal(describeRayDiagnostics(backend).derivedMaterials.length, 0);
    sync();
    assert.equal(describeRayDiagnostics(backend).ignoredNodes.count, 1);
    const { matStride, instStride } = describeRaytracingScene(backend);
    for (const stride of [matStride, instStride]) {
      const large = new THREE.Scene();
      if (stride === matStride) {
        for (let i = 0; i < 17; i++) large.add(new THREE.Mesh(a.geometry, a.material.clone()));
      } else large.add(new THREE.InstancedMesh(a.geometry, a.material, 65));
      failStride = stride;
      assert.throws(() => updateRaytracingScene(renderer, large), /buffer growth failed/);
      failStride = 0;
      sync(); verify(a);
      for (const mesh of large.children) {
        if (mesh.isInstancedMesh) mesh.dispose();
        else mesh.material.dispose();
      }
    }
    // Same device frame, different publication. A late write must refresh
    // the affected TLAS rows without advancing the temporal noise sample.
    const root = new THREE.Scene(), group = new THREE.Group();
    const box = new THREE.Mesh(a.geometry, new THREE.MeshStandardMaterial());
    const otherBox = new THREE.Mesh(a.geometry, new THREE.MeshBasicMaterial());
    root.add(group);
    group.add(box, otherBox);
    const pool = new ResidentScenes(), db = pool.get(root);
    const c = renderer.renderWorld = db.contract = new RenderWorld(root);
    const world = new SceneWorld({}, null, db);
    const stats = { rayScans: 0, raysReused: 0, rayPatches: 0 };
    renderer.drawingPipeline = renderer._nativeDrawing = { worldFor: () => world };
    renderer._worldViews = { stats };
    const publish = () => updateRaytracingScene(renderer, root);
    try {
      c.beginFrame();
      publish();
      const sample = getRTUniforms().frameIndex.value;
      c.edit(box).setTransform({ position: new THREE.Vector3(7, 0, 0) });
      publish();
      assert.equal(tlas[0], 7, 'same-frame pose');
      assert.equal(getRTUniforms().frameIndex.value, sample);
      assert.equal(stats.rayPatches, 1);
      c.edit(group).setTransform({ position: new THREE.Vector3(3, 0, 0) });
      renderer.info.frame++;
      c.beginFrame();
      // A raster consumer can already have propagated the parent pose.
      // Ray rows must consume that output without a second JS branch walk.
      assert.ok(world.update(root));
      let rereads = 0;
      Object.defineProperty(group, 'isMesh', { configurable: true, get() { rereads++; return false; } });
      try { publish(); } finally { delete group.isMesh; }
      assert.equal(rereads, 0, 'ray synchronization walked the parent again');
      assert.equal(tlas[0], 10);
      assert.equal(stats.rayScans, 1, 'moving all members still preserves membership');
      assert.equal(stats.rayPatches, 3);
      const scans = stats.rayScans;
      backend._samplerGeneration = 1;
      publish();
      assert.equal(stats.rayScans, scans + 1, 'same-frame sampler replacement');
      c.edit(box).setVisible(false);
      publish();
      assert.equal(tlas[0], 3);
      c.edit(box).setVisible(true);
      publish();
      assert.equal(tlas[0], 10);
      const instances = new THREE.InstancedMesh(a.geometry, box.material, 2);
      group.add(instances);
      c.beginFrame();
      publish();
      const before = stats.rayScans;
      c.edit(instances).setInstances(1, Float32Array.from(new THREE.Matrix4().makeTranslation(11, 0, 0).elements));
      c.beginFrame();
      renderer.info.frame++;
      publish();
      assert.equal(transforms[3 * 12 + 3], 14);
      assert.equal(stats.rayScans, before, 'an instance write keeps unaffected geometry and rows');
      c.edit(group).setTransform({ position: new THREE.Vector3(8, 0, 0) });
      c.beginFrame();
      publish();
      assert.equal(transforms[3 * 12 + 3], 19);
      assert.equal(stats.rayScans, before);
      const patched = transforms;
      c.invalidate('verify against full import');
      c.beginFrame();
      publish();
      assert.equal(stats.rayScans, before + 1);
      assert.deepEqual(transforms, patched);
      instances.dispose();
      const { SceneGather } = await import('../src/scene/gather.js');
      const g = new SceneGather(db);
      const skin = new THREE.BoxGeometry(), positions = skin.attributes.position;
      const weights = new Float32Array(positions.count * 4);
      for (let i = 0; i < weights.length; i += 4) weights[i] = 1;
      skin.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(weights.length), 4));
      skin.setAttribute('skinWeight', new THREE.Float32BufferAttribute(weights, 4));
      skin.morphAttributes.position = [positions.clone()];
      const actor = new THREE.Group(), bone = new THREE.Bone(), skeleton = new THREE.Skeleton([bone]);
      const body = new THREE.SkinnedMesh(skin, box.material), coat = new THREE.SkinnedMesh(skin, otherBox.material);
      body.bind(skeleton);
      coat.bind(skeleton);
      actor.add(body, coat, bone);
      root.add(actor);
      for (let i = 0; i < 128; i++) root.add(new THREE.Mesh(a.geometry, box.material));
      const animate = () => { c.beginFrame(); renderer.info.frame++; publish(); g.collect(root); };
      animate();
      assert.equal(c.fallback, null, 'a standard shared skeleton does not invalidate a static sibling');
      const registered = stats.rayScans;
      actor.position.x = 2;
      bone.position.y = 1;
      body.boundingSphere = null;
      coat.boundingSphere = null;
      animate();
      assert.equal(bone.matrixWorld.elements[12], 2);
      assert.equal(bone.matrixWorld.elements[13], 1);
      assert.equal(body.bindMatrixInverse.elements[12], -2);
      assert.equal(g.spheres[g.slots[g.indices.get(coat)] * 8 + 1], coat.boundingSphere.center.y);
      assert.equal(refits, 2);
      assert.equal(stats.rayScans, registered);
      assert.equal(c.stats.rayVisits, 0);
      assert.ok(c.stats.worldReads <= 4 && c.stats.rasterReads <= 2);
      body.morphTargetInfluences[0] = .5;
      animate();
      assert.equal(refits, 3);
      assert.equal(stats.rayScans, registered);
      animate();
      assert.equal(refits, 3);
      root.remove(actor);
      animate();
      assert.equal(stats.rayScans, registered + 1);
      skeleton.dispose();
      skin.dispose();
    } finally { c.dispose(); pool.dispose(); box.material.dispose(); otherBox.material.dispose(); }
  } finally {
    disposeRaytracing(backend);
    for (const m of [a, b]) { m.dispose(); m.geometry.dispose(); for (const mat of [m.material].flat()) mat.dispose(); }
  }
  console.log('ok   instance slots survive visibility changes, same-frame scene switches, publication, upload and growth failures');
}
if (process.argv.includes('--cpu-only')) { await checkInstanceSlots(); process.exit(0); }
// The spy and real device return different handle shapes. Run both, but keep
// the allocation profile independent of the spy's inline caches.
execFileSync(process.execPath, [import.meta.filename, '--cpu-only'], { stdio: 'inherit' });
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { native } = await import('../src/addon.js');

const renderer = await new NativeRenderer({ width: 160, height: 160 }).init();
if (!renderer.info.raytracing.supported) { console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`); await renderer.dispose(); process.exit(0); }
renderer.shadowMap.enabled = true;
renderer.raytracing = { shadows: true, reflections: false, sunAngularSize: 0 };
const backend = renderer.backend;

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x203040);
const sun = new THREE.DirectionalLight(0xffffff, 3);
sun.castShadow = true;
sun.position.set(6, 10, 0);   // from the +x side: the box's shadow falls on the floor at -x, clear of the box seen from above
scene.add(sun, new THREE.HemisphereLight(0xbbccff, 0x664422, 0.4));
const floor = new THREE.Mesh(new THREE.PlaneGeometry(8, 8).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 0.9 }));
floor.receiveShadow = true;
const boxMat = new THREE.MeshStandardMaterial({ color: 0xff2020, roughness: 0.6 });
const box = new THREE.Mesh(new THREE.BoxGeometry(1.5, 1.5, 1.5), boxMat);
box.position.set(0, 1.5, 0);
box.castShadow = true;
scene.add(floor, box);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
camera.position.set(0, 9, 0);
camera.up.set(0, 0, -1);   // screen right = +x
camera.lookAt(0, 0, 0);
camera.updateMatrixWorld();

const frame = () => { renderer.beginFrame(); updateRaytracingScene(renderer, scene); renderer.render(scene, camera); };   // no engine: the loop owns the ray-traced scene
const picture = () => { frame(); return Uint8Array.from(renderer.readPixels()); };
const meanDiff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) for (let c = 0; c < 3; c++) s += Math.abs(a[i + c] - b[i + c]); return s / (a.length / 4 * 3) / 255; };
// the floor pixel at x = -1.8 (the box's shadow, outside the box's silhouette): dark in shadow, floor-grey when rays see no occluder
const shadowLum = px => { const o = (80 * 160 + 46) * 4; return (px[o] + px[o + 1] + px[o + 2]) / 3; };
let lit = 0, shadowed = 0;
const inShadow = px => shadowLum(px) < (lit + shadowed) / 2;

const readTable = (bufId, stride, count) => { const out = new Uint8Array(stride * count); native.readBuffer(bufId, 0, out.length, out); return { u: new Uint32Array(out.buffer), f: new Float32Array(out.buffer) }; };
const tables = () => { frame(); const d = describeRaytracingScene(backend); return { d, inst: readTable(d.instBufId, d.instStride, d.instCount), mat: readTable(d.matBufId, d.matStride, d.matCount) }; };
const heapOfAttr = attr => native.getHeapIndex(backend.get(attr).id);
const instOf = (t, mesh, order) => ({ pos: t.inst.u[order * 8], idx: t.inst.u[order * 8 + 2], mat: t.inst.u[order * 8 + 5], flags: t.inst.u[order * 8 + 3] });

// 1. baseline: both meshes in the table, box shadow under the box
boxMat.transparent = true;   // out of the ray scene: the floor without the box's shadow
lit = shadowLum(picture());
boxMat.transparent = false;
let t = tables();
check(t.d.instCount === 2, `two meshes in the instance table (got ${t.d.instCount})`);
shadowed = shadowLum(picture());
check(lit > shadowed + 40, `ray shadow of the box on the floor (luminance ${shadowed.toFixed(0)}, lit ${lit.toFixed(0)})`);

// 2. material change shows in the material record on the next frame
const boxRow = () => { t = tables(); const k = instOf(t, box, 1).mat; return t.mat.f.subarray(k * 24, k * 24 + 4); };
boxMat.color.set(0x2040ff);
let row = boxRow();
check(Math.abs(row[0] - boxMat.color.r) < 1e-6 && Math.abs(row[2] - boxMat.color.b) < 1e-6, 'material colour change reaches the material table next frame');
boxMat.roughness = 0.25;
t = tables();
check(Math.abs(t.mat.f[instOf(t, box, 1).mat * 24 + 8] - 0.25) < 1e-6, 'roughness change reaches the table');

// 3. texture swap: the map's heap index in the record follows the texture
const texA = new THREE.DataTexture(new Uint8Array([255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255, 255, 255, 255, 255]), 2, 2);
const texB = new THREE.DataTexture(new Uint8Array([10, 20, 30, 255, 40, 50, 60, 255, 70, 80, 90, 255, 99, 99, 99, 255]), 2, 2);
texA.needsUpdate = texB.needsUpdate = true;
boxMat.map = texA; boxMat.needsUpdate = true;
t = tables();
let k = instOf(t, box, 1).mat;
check(t.mat.u[k * 24 + 16] === heapOfAttr(texA) && t.mat.u[k * 24 + 22] & 1, 'texture on a material: record holds its heap index and the map flag');
boxMat.map = texB;
t = tables();
k = instOf(t, box, 1).mat;
check(t.mat.u[k * 24 + 16] === heapOfAttr(texB) && texA !== texB, 'texture swap: record holds the new texture heap index');
boxMat.map = null; boxMat.needsUpdate = true;
t = tables();
check((t.mat.u[instOf(t, box, 1).mat * 24 + 22] & 1) === 0, 'texture removed: map flag cleared');

// 4. attribute rebuild: dispose the geometry (the backend drops its buffers), the next frame reads the new buffers; shadow still right
const oldPos = instOf(tables(), box, 1).pos;
box.geometry.dispose();
t = tables();
const newPos = instOf(t, box, 1).pos;
check(newPos === heapOfAttr(box.geometry.attributes.position), `attribute rebuild: record follows the new position buffer (heap ${oldPos} -> ${newPos})`);
check(instOf(t, box, 1).idx === heapOfAttr(box.geometry.index), 'attribute rebuild: index buffer heap index follows');
check(inShadow(picture()), 'attribute rebuild: ray shadow still cast by the rebuilt geometry');

// 5. transparency toggled: the mesh leaves / returns to the ray scene next frame (box stays drawn, only its shadow goes)
boxMat.transparent = true; boxMat.opacity = 1;
const clear = picture();
check(describeRaytracingScene(backend).instCount === 1, 'transparent mesh is out of the instance table');
check(!inShadow(clear), `no ray shadow once the box is transparent (luminance ${shadowLum(clear).toFixed(0)})`);
boxMat.transparent = false;
check(inShadow(picture()) && describeRaytracingScene(backend).instCount === 2, 'opaque again: shadow back, two instances');

// 6. mesh added and removed
const box2 = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0x40ff40 }));
box2.position.set(2.5, 1, 0); box2.castShadow = true;
scene.add(box2);
t = tables();
check(t.d.instCount === 3, 'mesh added: three instances');
const o2 = 2;
check(t.inst.u[o2 * 8] === heapOfAttr(box2.geometry.attributes.position), 'added mesh: record holds its position buffer');
scene.remove(box2);
t = tables();
check(t.d.instCount === 2, 'mesh removed: two instances');
box.visible = false;
const hidden = picture();
check(!inShadow(hidden), 'hidden mesh casts no ray shadow');
box.visible = true;
check(inShadow(picture()), 'visible again: shadow back');
// the same geometry under a second material is its own record but shares the geometry's buffers
const twin = new THREE.Mesh(box.geometry, new THREE.MeshStandardMaterial({ color: 0xffff00 }));
twin.position.set(-2.5, 1, 0);
scene.add(twin);
t = tables();
check(t.d.instCount === 3 && t.inst.u[2 * 8] === t.inst.u[1 * 8] && t.inst.u[2 * 8 + 5] !== t.inst.u[1 * 8 + 5], 'two meshes on one geometry: same buffers, own material rows');
scene.remove(twin);

// 7. steady state: calls into native and allocations per frame
for (let i = 0; i < 4; i++) frame();   // BLAS compaction settles (a few frames after the last new BLAS)
const counts = new Map();
const wrapped = [];
for (const name of ['getHeapIndex', 'buildTLAS']) {
  const fn = native[name];
  counts.set(name, 0);
  native[name] = function (...a) { counts.set(name, counts.get(name) + 1); return fn.apply(this, a); };
  wrapped.push([name, fn]);
}
const N = 20;
for (let i = 0; i < N; i++) frame();
for (const [name, fn] of wrapped) native[name] = fn;
check(counts.get('getHeapIndex') === 0, `steady state: getHeapIndex calls per frame ${counts.get('getHeapIndex') / N}`);
check(counts.get('buildTLAS') <= N, `steady state: buildTLAS calls per frame ${counts.get('buildTLAS') / N}`);
// 8. no allocation inside the sync: V8 sampling heap profiler, allocations attributed to raytracing.js / lightStore.js functions
// Measured twice, so both halves of "no per-mesh or per-material allocation" are tested: 500 meshes on one shared material, then 500 meshes with a material each.
// (With one material only, a per-material cost of one boxed number is 16 bytes a frame and passes any sane threshold; 500 materials make it 8000.)
const sampleBytes = async makeMaterial => {
  for (const m of scene.children.filter(o => o.userData.syncProbe)) scene.remove(m);
  for (let i = 0; i < 500; i++) {
    const m = new THREE.Mesh(box.geometry, makeMaterial ? makeMaterial() : boxMat);
    m.userData.syncProbe = true;
    m.position.set((i % 25) * 0.2 - 2.5, 3, (i / 25 | 0) * 0.2 - 2);
    scene.add(m);
  }
  for (let i = 0; i < 3; i++) frame();
  for (let i = 0; i < 3000; i++) { renderer.info.frame++; updateRaytracingScene(renderer, scene); }   // let V8 optimize the sync: unoptimized code boxes every double it computes
  // two samples, the smaller counts: V8 tiers a function up some time after it is hot (the JIT compiles on another thread), and a sample taken just before
  // that lands runs the unoptimized code, which boxes every double (one run in ten showed 90 bytes a frame in syncHand that way, a third of a second later 0).
  // That extra only ever adds. A real per-mesh or per-material allocation is in both samples, so the minimum keeps it.
  let best = null;
  for (let pass = 0; pass < 2; pass++) {
    const s = new Session();
    s.connect();
    const post = (m, p) => new Promise((res, rej) => s.post(m, p, (e, r) => (e ? rej(e) : res(r))));
    await post('HeapProfiler.startSampling', { samplingInterval: 32, includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
    const M = 200;
    for (let i = 0; i < M; i++) { renderer.info.frame++; updateRaytracingScene(renderer, scene); }
    const { profile } = await post('HeapProfiler.stopSampling');
    s.disconnect();
    let bytes = 0;
    const where = new Map();
    const walk = n => {
      if (/raytracing\.js|lightStore\.js/.test(n.callFrame.url)) { const k = `${n.callFrame.functionName}:${n.callFrame.lineNumber + 1}`; bytes += n.selfSize; where.set(k, (where.get(k) || 0) + n.selfSize); }
      n.children.forEach(walk);
    };
    walk(profile.head);
    if (!best || bytes / M < best.perFrame) best = { perFrame: bytes / M, where: [...where].filter(([, v]) => v).map(([k, v]) => `${k} ${v}`).join(', ') };
  }
  return best;
};
const shared = await sampleBytes(null);
// what is left is a few boxed numbers (uniform fields that hold both integers and doubles), the same for 5 meshes or 500: nothing scales with meshes
check(shared.perFrame < 128, `no per-mesh allocation in the ray scene sync (${shared.perFrame.toFixed(1)} bytes/frame sampled${shared.where ? ': ' + shared.where : ''})`);
const own = await sampleBytes(() => boxMat.clone());
// 500 more materials: one boxed number each would add 8000 bytes a frame, sampling noise is a few dozen
check(own.perFrame - shared.perFrame < 500, `no per-material allocation in the ray scene sync (${own.perFrame.toFixed(1)} bytes/frame with 500 materials, ${shared.perFrame.toFixed(1)} with one${own.where ? ': ' + own.where : ''})`);
// 9. light pool: a pool source is one record in the light table; its real three light (userData.lightPoolReal) must not be synced again as a hand light,
// or hit shading and ReSTIR count the same light twice
{
  const { createLightPool } = await import('../src/lightPool.js');
  const { lightStoreOf } = await import('../src/lightStore.js');
  const store = lightStoreOf(scene);
  frame();
  const before = store.n;
  const pool = createLightPool(scene, { point: 1 });
  pool.add({ x: 0, y: 1, z: 0 }, { type: 'point', intensity: 10, distance: 8 });
  for (let i = 0; i < 6; i++) { pool.update(0.1, camera); frame(); }
  check(pool.lights[0].intensity > 0 && pool.lights[0].userData.lightPoolReal, 'pool: its real light is lit and tagged lightPoolReal');
  check(store.n === before + 1, `pool: light table count = hand lights + pool sources (${before} + 1, got ${store.n})`);
  // a glow stand-in's material is marked while the source is live (the emitter table must not count that light twice), and unmarked once, however often remove() runs
  {
    const { isGlowMaterial } = await import('../../engine/modules/lights/sources.js');
    const mat = new THREE.MeshStandardMaterial({ emissive: 0xffaa55, emissiveIntensity: 2 });
    const a = pool.add({ x: 1, y: 1, z: 0 }, { type: 'point', intensity: 5, distance: 6, glow: mat }), b = pool.add({ x: 2, y: 1, z: 0 }, { type: 'point', intensity: 5, distance: 6, glow: mat });
    check(isGlowMaterial(mat), 'pool: a glow stand-in material is marked');
    a.remove(); a.remove();
    check(isGlowMaterial(mat), 'pool: still marked while another source drives it, and a second remove() does not count twice');
    b.remove();
    check(!isGlowMaterial(mat) && mat.emissiveIntensity === 2, 'pool: unmarked and restored after the last source is removed');
  }
  pool.dispose?.();
}
await renderer.dispose();
process.exit(failed ? 1 : 0);
