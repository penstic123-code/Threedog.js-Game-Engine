#!/usr/bin/env node
// The emitter table on the GPU (src/emitters.js, synced by raytracing.js): what the shaders will read is read back and compared byte for byte with what the CPU says.
// Checked after the first frame and after each edit (a mesh moved, an emissive intensity changed, a glowing mesh added, one removed):
//   mesh records      the uploaded records equal the CPU store's; each names its instance (found by scene order), the instance's triangle count, a transform slot
//   mesh alias        equals buildAliasTable over the CPU powers
//   triangle alias    each mesh's run equals an alias built here from the geometry's triangle areas (Triangle.getArea), cells shifted to the run's start
//   transforms        each slot holds the mesh's world matrix, row-major 3x4, as float32
//   instance table    flag 32 (bufs.w) is set on exactly the instances of the meshes that must be in the table: the glowing ones, not the dark mesh, the instanced one,
//                     the glow stand-in or the transparent one
//   uniforms          the heap indices and counts the ray uniforms carry are the table's buffers
// and describe's `emitters` names what was left out and why. No picture is drawn with the table (nothing reads it yet). Skipped where the adapter has no ray tracing.
import '../src/register.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { describeRaytracingScene, updateRaytracingScene, getEmitterTable, describeEmitters } = await import('../src/raytracing.js');
const { isRayMesh, XF_FROM } = await import('../src/raySceneRules.js');
const { buildAliasTable } = await import('../src/lightStore.js');
const { getRTUniforms } = await import('../src/rtNodes.js');
const { glowOf } = await import('../../engine/modules/lights/sources.js');
const { native } = await import('../src/addon.js');

const renderer = await new NativeRenderer({ width: 96, height: 96 }).init();
if (!renderer.info.raytracing.supported) { console.log(`skip: raytracing unsupported on ${renderer.backend.adapter}`); await renderer.dispose(); process.exit(0); }
renderer.raytracing = { shadows: true, reflections: false, sunAngularSize: 0 };
const backend = renderer.backend;

let failed = false;
const check = (ok, msg) => { if (!ok) { failed = true; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x101820);
const sun = new THREE.DirectionalLight(0xffffff, 1);
sun.position.set(3, 8, 2);
scene.add(sun);
const std = (o) => new THREE.MeshStandardMaterial({ color: 0x999999, roughness: 0.7, ...o });
const mk = (name, geom, mat, expect, pos, Cls = THREE.Mesh) => {
  const m = Cls === THREE.InstancedMesh ? new THREE.InstancedMesh(geom, mat, 2) : new Cls(geom, mat);
  m.name = name; m.userData.expect = expect; m.position.set(...pos);
  return m;
};
const floor = mk('floor', new THREE.PlaneGeometry(10, 10).rotateX(-Math.PI / 2), std(), false, [0, 0, 0]);
const dark = mk('dark', new THREE.BoxGeometry(1, 1, 1), std(), false, [3, 0.5, 0]);
const lampA = mk('lampA', new THREE.BoxGeometry(1, 0.5, 2), std({ emissive: 0xffaa55, emissiveIntensity: 3 }), true, [-2, 1, 1]);
lampA.rotation.set(0.3, 0.7, 0.1); lampA.scale.set(1.5, 1, 0.8);
const lampB = mk('lampB', new THREE.PlaneGeometry(2, 1), std({ emissive: 0x55aaff, emissiveIntensity: 1 }), true, [1, 2.5, -1]);
const lampC = mk('lampC', new THREE.SphereGeometry(0.4, 8, 6), std({ emissive: 0xffffff, emissiveIntensity: 5 }), true, [0, 1.5, 2]);   // indexed
const nonIndexed = mk('lampNI', new THREE.BoxGeometry(0.5, 0.5, 0.5).toNonIndexed(), std({ emissive: 0x88ff88, emissiveIntensity: 2 }), true, [2, 0.3, 2]);
const inst = mk('instanced', new THREE.BoxGeometry(0.3, 0.3, 0.3), std({ emissive: 0xff0000 }), false, [-3, 0.3, -3], THREE.InstancedMesh);
const stand = mk('standIn', new THREE.SphereGeometry(0.2, 6, 4), std({ emissive: 0xffff00, emissiveIntensity: 2 }), false, [3, 2, 3]);
glowOf(stand.material);
const glass = mk('glassLamp', new THREE.BoxGeometry(0.3, 0.3, 0.3), std({ emissive: 0xff00ff, transparent: true, opacity: 0.4 }), false, [-3, 2, 3]);
scene.add(floor, dark, lampA, lampB, lampC, nonIndexed, inst, stand, glass);
const camera = new THREE.PerspectiveCamera(50, 1, 0.1, 50);
camera.position.set(0, 6, 8); camera.lookAt(0, 0.5, 0); camera.updateMatrixWorld();

// the ray scene is synced as the engine does at tier high: per-pixel GI is compiled in (a stand-in object; only its presence is read by the sync), so the table is built.
// The picture is drawn without it: rendering with the stand-in would need a real GI.
const GI = { rays: true, perPixel: {} };
const frame = () => { renderer.beginFrame(); renderer.engineGI = GI; updateRaytracingScene(renderer, scene); renderer.engineGI = null; renderer.render(scene, camera); };
const read = (id, bytes) => { const out = new Uint8Array(bytes); native.readBuffer(id, 0, bytes, out); return out; };
const same = (a, b) => { if (a.length !== b.length) return false; for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; };
const tri = new THREE.Triangle();

function verify(label) {
  frame();
  const e = getEmitterTable(backend), n = e.table.count;
  const order = [];   // the instance table's order = the traversal order of the instances rays see
  scene.traverseVisible(o => {
    if (!o.isMesh || !isRayMesh(o)) return;
    const k = o.isInstancedMesh ? Math.max(0, o.count | 0) : 1;
    for (let j = 0; j < k; j++) order.push(o);
  });
  const want = order.filter(m => m.userData.expect);
  check(n === want.length, `${label}: ${n} mesh records for ${want.length} glowing meshes`);
  // mesh records and alias, as uploaded
  const rec = read(e.meshGpu.lightBufId, n * 64);
  check(same(rec, new Uint8Array(e.store.raw.buffer, 0, n * 64)), `${label}: mesh records equal the CPU store byte for byte`);
  const rf = new Float32Array(rec.buffer);
  check(same(read(e.meshGpu.aliasBufId, n * 16), buildAliasTable(Array.from(e.store.power.subarray(0, n)))), `${label}: mesh alias equals buildAliasTable(power)`);
  const ids = new Set();
  let runs = 0, wrong = [];
  const triBytes = e.totalTris ? read(e.triBufId, e.totalTris * 16) : new Uint8Array(0), xfBytes = read(e.xfBufId, e.xfCap * 48);
  const xfF = new Float32Array(xfBytes.buffer);
  for (let p = 0; p < n; p++) {
    const instIdx = rf[p * 16], base = rf[p * 16 + 1], cnt = rf[p * 16 + 2], slot = rf[p * 16 + 4];
    const mesh = order[instIdx];
    if (!mesh || !mesh.userData.expect || ids.has(instIdx)) { wrong.push(`record ${p} names instance ${instIdx}`); continue; }
    ids.add(instIdx);
    const g = mesh.geometry, pos = g.attributes.position, idx = g.index, tris = Math.floor((idx ? idx.count : pos.count) / 3);
    if (cnt !== tris) wrong.push(`${mesh.name} triangle count ${cnt} != ${tris}`);
    // triangle alias run: built here from the geometry
    const areas = new Float32Array(tris);
    for (let t = 0; t < tris; t++) { const k = t * 3; tri.setFromAttributeAndIndices(pos, idx ? idx.getX(k) : k, idx ? idx.getX(k + 1) : k + 1, idx ? idx.getX(k + 2) : k + 2); areas[t] = tri.getArea(); }
    const exp = buildAliasTable(areas), eu = new Uint32Array(exp.buffer, exp.byteOffset, exp.length / 4);
    for (let t = 0; t < tris; t++) eu[t * 4 + 1] += base;
    if (!same(triBytes.subarray(base * 16, (base + tris) * 16), exp)) wrong.push(`${mesh.name} triangle alias run differs`);
    runs += tris;
    // transform slot
    const m = mesh.matrixWorld.elements;
    for (let j = 0; j < 12; j++) if (xfF[slot * 12 + j] !== Math.fround(m[XF_FROM[j]])) { wrong.push(`${mesh.name} transform differs at ${j}`); break; }
  }
  check(wrong.length === 0 && runs === e.totalTris, `${label}: each record's instance, triangle count, triangle alias run and transform match the scene${wrong.length ? ' (' + wrong.join('; ') + ')' : ''}`);
  // the instance table: flag 32 exactly where the table has the mesh
  const d = describeRaytracingScene(backend), instBytes = read(d.instBufId, d.instCount * d.instStride), iu = new Uint32Array(instBytes.buffer);
  let bad = [];
  for (let i = 0; i < d.instCount; i++) {
    const flagged = (iu[i * 8 + 3] & 32) !== 0;
    if (flagged !== !!order[i].userData.expect) bad.push(`${order[i].name}: flag ${flagged}`);
  }
  check(d.instCount === order.length && bad.length === 0, `${label}: instance flag 32 only on the registered instances${bad.length ? ' (' + bad.join('; ') + ')' : ''}`);
  // the uniforms
  const u = getRTUniforms();
  const total = Array.from(e.store.power.subarray(0, n)).reduce((a, b) => a + b, 0);
  check(u.emitMeshTotal.value === n && u.emitMeshIdx.value === native.getHeapIndex(e.meshGpu.lightBufId) && u.emitMeshAliasIdx.value === native.getHeapIndex(e.meshGpu.aliasBufId)
    && u.emitTriAliasIdx.value === native.getHeapIndex(e.triBufId) && u.emitXfIdx.value === native.getHeapIndex(e.xfBufId) && Math.abs(u.emitPowerTotal.value - total) <= 1e-4 * Math.max(1, total),
  `${label}: ray uniforms hold the table's heap indices, count and power`);
}

verify('first frame');
const dsc = describeEmitters(backend);
const reasons = Object.fromEntries(dsc.dropped.map(x => [x.name, x.reason]));
check(dsc.built && dsc.meshes === 4 && reasons.instanced === 'instanced' && reasons.standIn === 'glow stand-in' && !('glassLamp' in reasons) && !('dark' in reasons),
  `describe: ${dsc.meshes} meshes, ${dsc.tris} triangles, left out ${JSON.stringify(reasons)}`);

lampA.position.x += 1.5; lampA.rotation.y += 0.4; lampA.updateMatrixWorld();
verify('a lamp moved');
const sel1 = getEmitterTable(backend).selections;
lampB.material.emissiveIntensity = 0;
verify('intensity through 0');
lampB.material.emissiveIntensity = 7;
verify('intensity back up');
check(getEmitterTable(backend).selections === sel1, 'moves and intensity changes do not choose the set again');

const lampD = mk('lampD', new THREE.CylinderGeometry(0.2, 0.2, 1, 8), std({ emissive: 0xff5555, emissiveIntensity: 4 }), true, [-1, 0.5, -2]);
scene.add(lampD);
verify('a glowing mesh added');
scene.remove(lampC);
verify('a glowing mesh removed');
scene.remove(dark);
verify('an ordinary mesh removed');
check(getEmitterTable(backend).selections === sel1 + 2, 'only the glowing adds and removes chose the set again');

await renderer.dispose();
process.exit(failed ? 1 : 0);
