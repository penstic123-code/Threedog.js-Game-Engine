// gpuCull page (tests/specs/gpu-cull.mjs): 10000 instances in a 100 x 100 grid, the camera sees about half of them.
// gpuCull needs only a renderer and a camera, so it works with any game's own renderer. The engine below exists only because the test
// runner waits for window.engine; the WebGL2 renderer it draws with is the one the refusal check uses.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { createEngine } from '../../index.js';
import { gpuCull } from '../../render/fx/index.js';

const canvas = () => document.createElement('canvas');
const COLS = 100, COUNT = COLS * COLS;

/** An InstancedMesh of boxes on the x/z plane, x from -50 to 49, and a camera looking along -z (so z decides what is in front of it) */
function scene() {
  const mesh = new TG.InstancedMesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new TG.MeshBasicNodeMaterial(), COUNT);
  const m = new THREE.Matrix4();
  for (let i = 0; i < COUNT; i++) { m.makeTranslation((i % COLS) - COLS / 2, 0, -Math.floor(i / COLS)); mesh.setMatrixAt(i, m); }
  const camera = new THREE.OrthographicCamera(-25, 25, 25, -25, 0.1, 1000);   // x in [-25, 25]: half of the columns; z in [-100, 0] all in the depth range
  camera.position.set(0, 0, 0.5);
  const sc = new THREE.Scene(); sc.add(mesh);
  return { mesh, camera, sc };
}

/** Shadow case: the same camera, and a 20 x 20 grid of boxes only BEHIND it (z from 2 to 21), so the camera alone keeps none of them.
 * A sun behind the camera throws their shadows forward into the view; a point light at (0, 0, 10) reaches the boxes near it. */
const SH = 20, SH_COUNT = SH * SH;
function behind({ castShadow = true } = {}) {
  const mesh = new TG.InstancedMesh(new THREE.BoxGeometry(0.5, 0.5, 0.5), new TG.MeshBasicNodeMaterial(), SH_COUNT);
  mesh.castShadow = castShadow;
  const m = new THREE.Matrix4();
  for (let i = 0; i < SH_COUNT; i++) { m.makeTranslation((i % SH) - SH / 2, 0, 2 + Math.floor(i / SH)); mesh.setMatrixAt(i, m); }
  const camera = new THREE.OrthographicCamera(-25, 25, 25, -25, 0.1, 1000);
  camera.position.set(0, 0, 0.5);
  camera.updateProjectionMatrix();
  const sun = new THREE.DirectionalLight(0xffffff, 1); sun.castShadow = true;
  const lamp = new THREE.PointLight(0xffffff, 1, 3.2); lamp.castShadow = true; lamp.position.set(0, 0, 10);
  // a spot with distance 0 (unlimited): its shadow camera's far (3) is a flat depth along the axis, so a box off the axis is further than 3 in a straight line
  const spot = new THREE.SpotLight(0xffffff, 1, 0, Math.PI / 3); spot.castShadow = false; spot.position.set(0, 0, 10); spot.target.position.set(0, 0, 0);
  spot.shadow.camera.far = 3;
  return { mesh, camera, sun, lamp, spot };
}
/** How many boxes of behind() a light of range `range` at (0, 0, 10) reaches: centre distance minus the box's bounding radius within the range */
function lampReach(range) {
  const r = Math.sqrt(3) * 0.25;
  let n = 0;
  for (let i = 0; i < SH_COUNT; i++) { const x = (i % SH) - SH / 2, z = 2 + Math.floor(i / SH) - 10; if (Math.hypot(x, z) - r <= range) n++; }
  return n;
}

const gl2 = new TG.WebGPURenderer({ canvas: document.getElementById('view'), antialias: false, forceWebGL: true /* kept */ });
const engine = window.engine = createEngine({ renderer: gl2, pixelRatio: 1, adaptiveResolution: false, ui: { loading: false }, saveKey: 'test-gpu-cull', urlState: false });
await engine.start();
engine.dev.halt();

window.gpuCullTest = async () => {
  const out = { backend: null };
  // a. WebGL2 backend: refused by name
  const a = scene(), cullGl2 = gpuCull(a.mesh, a.camera);
  try { cullGl2.update(gl2); out.gl2 = 'no error'; } catch (e) { out.gl2 = { code: e.code, fix: !!e.fix, message: e.message }; }
  try { await cullGl2.readVisibleCount(gl2); out.gl2Read = 'no error'; } catch (e) { out.gl2Read = e.code; }

  // b. real WebGPU, when this machine has it (a --gpu run)
  const adapter = await navigator.gpu?.requestAdapter();
  const gpu = adapter ? new TG.WebGPURenderer({ canvas: canvas(), antialias: false }) : null;
  if (gpu) await gpu.init();
  if (!gpu?.backend?.isWebGPUBackend) { out.backend = 'webgl2'; return out; }
  out.backend = 'webgpu';
  const b = scene(), original = b.mesh.geometry, matrices = b.mesh.instanceMatrix;
  const parent = new THREE.Group(); parent.add(b.mesh);
  const sibling = new TG.InstancedMesh(original, b.mesh.material, 1);
  const cull = gpuCull(b.mesh, b.camera);
  out.isolated = !sibling.geometry.indirect && !!b.mesh.geometry.indirect;
  b.camera.updateProjectionMatrix();
  cull.update(gpu);
  out.half = await cull.readVisibleCount(gpu);
  b.camera.position.set(1000, 0, 0.5);   // every instance now outside the view
  cull.update(gpu);
  out.none = await cull.readVisibleCount(gpu);
  b.camera.position.set(0, 0, 0.5);
  cull.update(gpu);
  out.again = await cull.readVisibleCount(gpu);   // the counter is reset every update, not accumulated
  out.keepsMatrixOwner = b.mesh.instanceMatrix.isStorageInstancedBufferAttribute === true;
  parent.position.x = 200;
  cull.update(gpu);
  out.translated = await cull.readVisibleCount(gpu);
  b.mesh.position.x = -200;
  cull.update(gpu);
  out.returned = await cull.readVisibleCount(gpu);
  b.mesh.geometry.setDrawRange(3, 6);
  cull.update(gpu);
  out.args = Array.from(new Uint32Array(await gpu.getArrayBufferAsync(b.mesh.geometry.indirect)));
  out.prefix = [];
  for (const count of [100, 0, COUNT]) {
    b.mesh.count = count;
    cull.update(gpu);
    out.prefix.push(await cull.readVisibleCount(gpu));
  }
  cull.dispose(); cull.dispose();
  out.restored = b.mesh.geometry === original && b.mesh.instanceMatrix === matrices && b.mesh.frustumCulled;
  const next = gpuCull(b.mesh, b.camera);
  cull.dispose(); next.update(gpu);
  out.rebuilt = await next.readVisibleCount(gpu);
  next.dispose();
  const material = sibling.material;
  sibling.material = [material, material];
  try { gpuCull(sibling, b.camera); } catch (err) { out.groups = err.code; }
  sibling.material = material;
  material.wireframe = true;
  try { gpuCull(sibling, b.camera); } catch (err) { out.lines = err.code; }
  material.wireframe = false;
  out.untouched = sibling.geometry === original && !sibling.cullSourceMatrix;
  const lights = [], late = gpuCull(sibling, b.camera, { shadowLights: lights });
  lights.push(new THREE.DirectionalLight());
  try { late.update(gpu); } catch (err) { out.changedLights = err.code; }
  lights.pop();
  sibling.geometry.setAttribute('extra', new THREE.InstancedBufferAttribute(new Float32Array(1), 1));
  try { late.update(gpu); } catch (err) { out.lateAttribute = err.code; }
  sibling.geometry.deleteAttribute('extra');
  sibling.setColorAt(0, new THREE.Color(0xff0000));
  try { late.update(gpu); } catch (err) { out.lateColor = err.code; }
  late.dispose();
  try { gpuCull(sibling, b.camera); } catch (err) { out.color = err.code; }
  sibling.dispose();

  // c. shadows: a castShadow mesh names the lights whose shadow passes draw it, and the cull keeps what casts into the view
  try { gpuCull(behind().mesh, b.camera); out.noLights = 'no error'; } catch (e) { out.noLights = e.code; }
  const s = behind(), sc = gpuCull(s.mesh, s.camera, { shadowLights: [s.sun, s.lamp, s.spot] });
  s.lamp.castShadow = false;
  s.sun.position.set(0, 3, 10); s.sun.target.position.set(0, 0, 0);   // behind the camera, low: shadows run forward (-z) into the view
  sc.update(gpu); out.mapOff = await sc.readVisibleCount(gpu);   // the renderer draws no shadow maps (three's default): camera only
  gpu.shadowMap.enabled = true;
  sc.update(gpu); out.sunBehind = await sc.readVisibleCount(gpu);
  s.sun.position.set(0, 3, -10);   // in front of the camera: shadows run backwards, away from the view
  sc.update(gpu); out.sunAhead = await sc.readVisibleCount(gpu);
  // the sweep ends at the shadow camera's far: a sun straight along -z with far 10 reaches the view (near plane z = 0.4) from z <= 10.4 + r only
  s.sun.position.set(0, 0, 10); s.sun.shadow.camera.far = 10;
  sc.update(gpu); out.sunShort = await sc.readVisibleCount(gpu);
  out.sunShortWant = SH * [...Array(SH).keys()].filter(row => 2 + row <= 0.4 + Math.sqrt(3) * 0.25 + 10).length;
  s.sun.shadow.camera.far = 500; s.sun.position.set(0, 3, 10);
  s.sun.castShadow = false; s.lamp.castShadow = true;
  sc.update(gpu); out.lamp = await sc.readVisibleCount(gpu); out.lampWant = lampReach(3.2);
  s.lamp.castShadow = false; s.spot.castShadow = true;
  // the box at (3, 0, 8) is 2 deep along the axis (< far 3) and 56 degrees off it (inside the 60 degree cone), 3.6 away: it casts and must be kept
  sc.update(gpu); out.spot = await sc.readVisibleCount(gpu); out.spotWant = lampReach(3 / Math.cos(Math.PI / 3)); out.spotFlat = lampReach(3);
  s.spot.castShadow = false;
  sc.update(gpu); out.allOff = await sc.readVisibleCount(gpu);
  s.lamp.castShadow = true; s.mesh.castShadow = false;   // the mesh itself casts no shadow: camera only
  sc.update(gpu); out.meshOff = await sc.readVisibleCount(gpu);
  sc.dispose();

  // partly kept: a camera 10 wide (x in [-5, 5]); the sun behind it throws shadows straight forward, so only the columns that overlap x in [-5, 5] cast into it
  const n = behind(), narrow = new THREE.OrthographicCamera(-5, 5, 25, -25, 0.1, 1000);
  narrow.position.set(0, 0, 0.5); narrow.updateProjectionMatrix();
  n.sun.position.set(0, 3, 10);
  const nc = gpuCull(n.mesh, narrow, { shadowLights: [n.sun] });
  nc.update(gpu); out.narrow = await nc.readVisibleCount(gpu);
  out.narrowWant = SH * [...Array(SH).keys()].map(c => c - SH / 2).filter(x => Math.abs(x) - Math.sqrt(3) * 0.25 <= 5).length;
  nc.dispose();
  // Non-uniform scale after instance rotation: no single column reaches the visible rim.
  const edge = new TG.InstancedMesh(new TG.SphereGeometry(1), new TG.MeshBasicMaterial(), 1);
  edge.setMatrixAt(0, new TG.Matrix4().makeRotationZ(Math.PI / 4));
  edge.scale.set(4, 1, 1);
  edge.position.x = 8.4;
  edge.castShadow = true;
  const light = new TG.PointLight(0xffffff, 1, 1);
  light.position.x = 4.9;
  const ec = gpuCull(edge, narrow, { shadowLights: [light] });
  const count = async () => { ec.update(gpu); return ec.readVisibleCount(gpu); };
  out.rim = [await count()];
  edge.position.x = 9.5;
  out.rim.push(await count());
  light.castShadow = true;
  out.rim.push(await count());
  light.position.x = 0;
  out.rim.push(await count());
  ec.dispose(); edge.geometry.dispose(); edge.material.dispose(); edge.dispose();
  gpu.dispose();
  return out;
};
window.ready = true;
