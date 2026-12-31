// Consecutive render-list entries only. Source meshes stay writable and
// pickable, custom render functions keep seeing every original object.
import assert from 'node:assert/strict';
import '../src/register.js';
import { exposureToEv100 } from '../../engine/render/units.js';
const T = await import('three/webgpu');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const r = await new NativeRenderer({ width: 240, height: 240 }).init();
const scene = new T.Scene(), camera = new T.OrthographicCamera(-5, 5, 5, -5, .1, 30);
camera.position.z = 12;
const light = new T.DirectionalLight(0xffffff, 2);
light.position.set(1, 2, 4);
scene.add(light, new T.HemisphereLight(0xffffff, 0x334455, 1));
const geometry = new T.BoxGeometry(.8, .8, .8);
const basic = new T.MeshBasicMaterial({ color: 0x55aaff });
const lit = new T.MeshStandardMaterial({ color: 0x778844 });
const group = new T.Group(), meshes = [];
scene.add(group);
for (let i = 0; i < 100; i++) {
  const m = new T.Mesh(geometry, i < 50 ? basic : lit);
  m.position.set(i % 10 - 4.5, Math.floor(i / 10) - 4.5, 0);
  m.updateMatrix();
  m.matrixAutoUpdate = i >= 50;
  meshes.push(m); group.add(m);
}
let submitted = [], seen = [], callbacks = 0, tintVersion = 0;
const update = r.info.update;
r.info.update = function (o, n, k) {
  if (o.geometry === geometry) submitted.push(k);
  if (o.instanceColor) tintVersion = o.instanceColor.version;
  return update.call(this, o, n, k);
};
function draw(reference = false) {
  submitted = []; seen = []; callbacks = 0;
  if (reference) r.setRenderObjectFunction(function (o, ...args) {
    if (o.geometry === geometry) seen.push(o);
    return this.renderObject(o, ...args);
  });
  try {
    r.beginFrame(); r.render(scene, camera);
    return Buffer.from(r.readPixels());
  } finally { r.setRenderObjectFunction(null); }
}
function compare() {
  const ref = draw(true), originals = seen;
  assert.deepEqual(seen, meshes.filter(m => m.visible));
  assert.equal(r.frame.describe().scene.mergedDraws, 0);
  assert.ok(draw().equals(ref), 'rendered pixels must match independent draws');
  assert.equal(r.frame.describe().scene.mergedDraws, originals.length - submitted.length);
  assert.deepEqual(group.children, meshes);
  for (const m of originals) assert.equal(r.drawnAt.get(m), r.info.frame);
  return ref;
}
async function checkPasses() {
  const { Quality, presetSettings } = await import('../src/quality.js');
  r.shadowMap.enabled = true;
  const q = new Quality(r, { rt: false, ddgi: false, upscaler: 'off', postBuffers: true,
    settings: () => presetSettings('low'), log: false, exposure: { ev100: exposureToEv100(1) } });
  const s = new T.Scene(), c = new T.PerspectiveCamera(55, 1, .1, 70);
  c.position.set(0, 4, 11); c.lookAt(0, 0, 0);
  const sun = new T.DirectionalLight(0xf4f5cc, 2);
  sun.position.set(2, 5, 4); sun.castShadow = true;
  s.add(sun, sun.target, new T.HemisphereLight(0xffffcc, 0x445577, 1));
  const paint = lit.clone();
  paint.color.set(0x12aacc);
  const boxes = [];
  for (let i = 0; i < 84; i++) {
    const o = new T.Mesh(geometry, i % 2 ? paint : lit);
    o.position.set((i % 12 - 5.5) * .84, 0, (Math.floor(i / 12) - 3) * .84);
    o.receiveShadow = o.castShadow = true;
    s.add(o); boxes.push(o);
  }
  function render() { r.beginFrame(); q.render(s, c); return Buffer.from(r.readPixels()); }
  function verify() {
    r.records.enabled = false;
    const ref = render();
    r.records.enabled = true;
    assert.ok(render().equals(ref), 'same pixels with AO and shadows');
  }
  try {
    await q.prepare(s, c);
    render(); render(); verify();
    assert.ok(r.frame.describe().scene.mergedDraws > 50);
    boxes[27].position.y += .6; boxes[45].visible = false;
    verify();
    q.setPostBuffers(['velocity']);
    render(); render(); verify();
    assert.ok(r.frame.describe().scene.velocityMerged > 50, 'stock velocity supports static runs');
    q.setPostBuffers(['velocity', 'metalRough']);
    render(); render(); verify();
    assert.equal(r.frame.describe().scene.mergedDraws, 0, 'custom packed output retains per-object draws');
  } finally { await q.dispose(); paint.dispose(); }
}

// Compare actual motion vectors against an independent camera that always
// sees the originals. Check each component even when a run becomes ineligible.
async function checkMotion() {
  const { mrt, output, velocity } = await import('three/tsl');
  const target = new T.RenderTarget(128, 64, { count: 2, type: T.HalfFloatType });
  target.textures[0].name = 'output';
  target.textures[1].name = 'velocity';
  const s = new T.Scene(), a = new T.OrthographicCamera(-4, 4, 2, -2, .1, 30);
  a.position.z = 5;
  const b = a.clone(), geo = new T.BoxGeometry(.5, .5, .5), m = new T.MeshBasicMaterial();
  const boxes = Array.from({ length: 32 }, (_, i) => {
    const o = new T.Mesh(geo, m);
    o.position.set(i % 8 - 3.5, (i >> 3) - 1.5, 0);
    s.add(o);
    return o;
  });
  const ordered = (o, ...args) => r.renderObject(o, ...args);
  async function read(c, reference) {
    // Both cameras belong to the same frame. A second beginFrame would
    // retire the optimized camera's pool while rendering the reference.
    if (reference) r.beginFrame();
    r.setRenderObjectFunction(reference ? ordered : null);
    r.render(s, c);
    return r.readRenderTargetPixelsAsync(target, 0, 0, 128, 64, 1);
  }
  async function compareVelocity(label, merged, moving) {
    b.position.copy(a.position);
    const ref = await read(b, true), data = await read(a, false);
    if (label === 'pan') {
      // Orthographic width 8, shift 1/8. The expected vx is -1/32
      // (half 0xa800). The standalone shader rounds one face to 0xa7ff
      // even with records disabled. Only that adjacent value is valid.
      let covered = 0;
      for (let i = 0; i < data.length; ++i) {
        if (i % 4 === 0 && ref[i] !== 0) {
          assert.ok(ref[i] === 0xa800 || ref[i] === 0xa7ff);
          assert.equal(data[i], 0xa800, 'merged pan matches analytic velocity');
          ++covered;
        } else assert.equal(data[i], ref[i], 'coverage and other components stay exact');
      }
      assert.equal(covered, 32 * 8 * 8);
    } else assert.ok(data.every((v, i) => v === ref[i]), label + ' matches original velocity pixels');
    assert.equal(data.some((v, i) => i % 4 < 2 && (v & 0x7fff) !== 0), moving, label + ' visible motion');
    assert.equal(r.frame.describe().scene.velocityMerged > 0, merged, label + ' merge decision');
  }
  try {
    r.setRenderTarget(target); r.setMRT(mrt({ output, velocity }));
    await compareVelocity('initial', true, false);
    a.position.x = .125;
    await compareVelocity('pan', true, true);
    boxes[9].position.y += .125;
    await compareVelocity('one object moves', false, true);
    // Sorting may retire the old proxy for one frame before rejoining.
    await read(b, true); await read(a, false);
    await compareVelocity('stationary again', true, false);
    boxes[2].visible = false;
    await compareVelocity('instance slots changed', false, false);
    await compareVelocity('new slots settled', true, false);
  } finally {
    r.setRenderObjectFunction(null); r.setRenderTarget(null); r.setMRT(null);
    target.dispose(); geo.dispose(); m.dispose();
  }
}

try {
  if (r.backend._stream.step) {
    r.render(scene, camera); // keep this renderer on implicit frames until the offscreen case is tested
    r.readPixels();
    assert.equal(submitted.length, meshes.length, 'debug stepping keeps one command per object');
    assert.equal(r.frame.describe().scene.optimizations.paths.runs.status, 'diagnostic');
    r.backend._stream.step = false; // exercise merging with D3D12 validation still active
  }
  // Render-to-texture applications can issue top-level renders forever
  // without ever opening a screen frame. Retire obsolete materials there too.
  const target = new T.RenderTarget(128, 128);
  r.setRenderTarget(target);
  try {
    for (let i = 0; i < 7; i++) {
      const m = basic.clone();
      for (let j = 0; j < 50; j++) meshes[j].material = m;
      r.render(scene, camera);
      m.dispose();
    }
    assert.ok(r._meshRuns.pools.size <= 3, 'retire expired offscreen runs');
  } finally {
    for (let j = 0; j < 50; j++) meshes[j].material = basic;
    r.setRenderTarget(null);
    target.dispose();
  }
  const original = compare();
  assert.deepEqual(submitted, [50, 50], 'one call per compatible run');
  // The quality profile can leave a descriptor installed when RT is off,
  // or trace probes against the original tree while rasterizing these runs.
  r.raytracing = { shadows: false, reflections: false, probes: false };
  assert.ok(compare().equals(original));
  assert.deepEqual(submitted, [50, 50], 'a dormant ray configuration does not disable merging');
  if (r.info.raytracing.supported) {
    const { updateRaytracingScene, describeRayDiagnostics } = await import('../src/raytracing.js');
    r.raytracing = { probes: true };
    r.beginFrame();
    updateRaytracingScene(r, scene);
    assert.ok(compare().equals(original));
    assert.deepEqual(submitted, [50, 50], 'probe geometry is independent of raster runs');
    assert.equal(describeRayDiagnostics(r.backend).meshCount, meshes.length);
  }
  r.raytracing = null;
  assert.equal(new T.Raycaster(new T.Vector3(-4.5, -4.5, 10), new T.Vector3(0, 0, -1))
    .intersectObject(scene)[0].object, meshes[0]);
  // Alternating colors stay in painter order. The source colors, roughness
  // and disposal of one mesh must never affect a different mesh.
  const palette = [basic.clone(), lit.clone()];
  palette[0].color.set(0xd53015);
  palette[1].color.set(0x1212aa);
  for (let i = 1; i < meshes.length; i += 2) meshes[i].material = palette[i < 50 ? 0 : 1];
  const mixed = compare();
  assert.ok(!mixed.equals(original));
  assert.deepEqual(submitted, [50, 50], 'instance colors preserve alternating paints');
  const previous = tintVersion;
  draw();
  assert.equal(tintVersion, previous, 'unchanged colors do not re-upload');
  palette[0].color.set(0x44cc22);
  palette[1].roughness = .35;
  const rough = compare();
  assert.ok(!rough.equals(mixed));
  assert.equal(submitted[0], 50);
  assert.equal(submitted.length, 51, 'unequal roughness cannot share a draw');
  lit.roughness = .35;
  compare();
  assert.deepEqual(submitted, [50, 50]);
  palette[0].opacity = .2;
  palette[1].emissive.set(0x121212);
  compare();
  assert.equal(submitted.length, 100, 'opacity and emissive are separate inputs');
  for (let i = 1; i < meshes.length; i += 2) meshes[i].material = i < 50 ? basic : lit;
  for (const m of palette) m.dispose();
  meshes[2].visible = false;
  meshes[50].position.x += .2;
  group.position.x = .1;
  assert.ok(!compare().equals(original));
  assert.deepEqual(submitted, [49, 50]);
  // Two top-level views without a frame advance can use different order and
  // transforms. No buffer per render, and no overwrite of the earlier view.
  const a = new T.RenderTarget(240, 240), b = new T.RenderTarget(240, 240);
  try {
    let handles;
    r.beginFrame();
    for (let i = 0; i < 8; i++) {
      group.position.x = i % 2 ? .25 : 0;
      r.setRenderTarget(i % 2 ? b : a);
      r.render(scene, camera);
      if (i === 3) handles = r.frame.describe().memory.handles;
    }
    assert.equal(r.frame.describe().memory.handles, handles, 'repeated views reuse buffers');
    const pixels = async target => Buffer.from(await r.readRenderTargetPixelsAsync(target, 0, 0, 240, 240));
    const left = await pixels(a), right = await pixels(b);
    assert.ok(!left.equals(right));
  } finally {
    r.setRenderTarget(null);
    a.dispose(); b.dispose();
  }
  // Three copies coverage and displacement flags onto the override.
  const override = lit.clone();
  meshes[0].onAfterRender = () => { scene.overrideMaterial = override; };
  draw();
  assert.equal(submitted.length, 99, 'a callback changed the override during the pass');
  scene.overrideMaterial = null;
  override.dispose();
  delete meshes[0].onAfterRender;
  meshes[25].onBeforeRender = () => { callbacks++; };
  meshes[72].scale.x = -1;
  compare();
  assert.equal(callbacks, 1);
  assert.ok(submitted.includes(1), 'custom callbacks and reflected objects stay separate');
  group.userData.batch = false;
  compare();
  assert.equal(submitted.length, 99, 'honour explicit opt out');
  const optOut = r.frame.describe().scene.optimizations.paths.runs.reasons.find(x => x.code === 'batchDisabled');
  assert.equal(optOut?.example.id, group.id, 'the report points to the ancestor owning the veto');
  delete group.userData.batch;
  basic.transparent = true; basic.needsUpdate = true;
  draw();
  assert.ok(submitted.filter(n => n === 1).length >= 49);
  await checkMotion();
  await checkPasses();
  assert.equal(r.frame.describe().memory.aliasViolations, 0);
  console.log('Native mesh runs OK');
} finally {
  geometry.dispose(); basic.dispose(); lit.dispose();
  await r.dispose();
}
