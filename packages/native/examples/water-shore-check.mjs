import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

const mode = process.argv[2];
assert.ok(mode === undefined || mode === '--baseline-only', 'Expected --baseline-only or no mode');
const checkout = resolve(import.meta.dirname, '../../..');
const fromRepo = path => import(pathToFileURL(join(checkout, path)).href);
await fromRepo('packages/native/src/register.js');
const { THREE, createEngine, runFrames } = await fromRepo('packages/native/src/core.js');
const { water } = await fromRepo('packages/engine/modules/water/Water.js');
const { applyEffects } = await fromRepo('packages/engine/render/materials.js');
const { exposureToEv100 } = await fromRepo('packages/engine/render/units.js');
const { writePng } = await fromRepo('packages/native/src/png.js');

const WIDTH = 416, HEIGHT = 256, NEAR = 0.1, FAR = 10.9;
const LIMIT = 6, SHALLOW = 0xcacaca, DEEP = 0x292929, BANK = 0xd63b72;
const OUT = resolve(import.meta.dirname, '../out/m0-rebuild-24', mode ? 'water-before' : 'water-after');
const cases = [
  { name: 'shallow', bedY: -0.25 },
  { name: 'deep', bedY: -1.25 },
  { name: 'missing', bedY: -80 },
  { name: 'foreground', bedY: -0.25, bank: true },
  { name: 'restored', bedY: -0.25 },
];
const rows = [];
for (const projection of ['perspective', 'orthographic']) {
const scene = new THREE.Scene();
scene.background = new THREE.Color(0x143e54);
const perspective = new THREE.PerspectiveCamera(46, WIDTH / HEIGHT, NEAR, FAR);
const ortho = new THREE.OrthographicCamera(-5, 5, 5 * HEIGHT / WIDTH, -5 * HEIGHT / WIDTH, NEAR, FAR);
const start = new THREE.Vector3(-0.72, 3.4, 6.5);
const end = new THREE.Vector3(0.72, 3.4, 5.7);
const center = new THREE.Vector3(0, 0, 0);
const witness = new THREE.Vector3(2.5, 0, 0);
const nearBank = new THREE.Vector3(1.9, 0, 0);
const ray = new THREE.Raycaster();
const patchRadius = 2;

const materialSet = new Set();

function horizontal(name, width, height, hex) {
  const geometry = new THREE.PlaneGeometry(width, height).rotateX(-Math.PI / 2);
  const material = new THREE.MeshBasicMaterial({ color: hex });
  materialSet.add(material);
  const mesh = new THREE.Mesh(geometry, material);
  mesh.name = name;
  mesh.userData.static = false;
  scene.add(mesh);
  return mesh;
}

function srgb(hex) {
  const c = new THREE.Color(hex).getRGB({}, THREE.SRGBColorSpace);
  return [c.r, c.g, c.b].map(value => Math.round(255 * value));
}

function palette(thickness) {
  const ratio = Math.max(0, Math.min(1, thickness / LIMIT));
  const color = new THREE.Color(SHALLOW).lerp(new THREE.Color(DEEP), ratio);
  const c = color.getRGB({}, THREE.SRGBColorSpace);
  return [c.r, c.g, c.b].map(value => Math.round(255 * value));
}

function diff(a, b) {
  return Math.max(...a.map((value, i) => Math.abs(value - b[i])));
}

const bed = horizontal('pond-bed', 38, 38, 0xb78d60);
const bank = horizontal('foreground-jetty', 1.35, 1.7, BANK);
// Center the jetty over the center ray at neutral pose. It stays fixed in world space.
bank.position.set(0, 1.4, 1.4 * 6.1 / 3.4);
bank.visible = false;
const shore = horizontal('dry-shore', 4, 16, 0x5d7559);
shore.position.set(-8, 0.08, 0);

mkdirSync(OUT, { recursive: true });
const engine = createEngine({
  title: 'U5 water shore', name: 'm0-u5-water-shore',
  width: WIDTH, height: HEIGHT, headless: true, picture: false, lights: false,
  autoExposure: false, antialias: false, ao: false, argv: [],
  saveDir: join(OUT, 'save'),
  quality: {
    preset: 'low', rt: false, ddgi: false, postBuffers: false, upscaler: 'off',
    exposure: { ev100: exposureToEv100(1) }, log: false,
  },
});

function project(world, camera) {
  const p = world.clone().project(camera);
  return [Math.floor((p.x + 1) * WIDTH / 2), Math.floor((1 - p.y) * HEIGHT / 2)];
}

function sample(camera, rgba, point, state, mode, label) {
  const [x, y] = project(point, camera);
  assert.ok(x >= patchRadius && y >= patchRadius && x < WIDTH - patchRadius && y < HEIGHT - patchRadius,
    label + ' sample outside viewport');
  const actual = [0, 0, 0], expected = [0, 0, 0];
  let n = 0, maxError = 0;
  for (let dy = -patchRadius; dy <= patchRadius; dy++) {
    for (let dx = -patchRadius; dx <= patchRadius; dx++) {
      const col = x + dx, row = y + dy;
      ray.setFromCamera(new THREE.Vector2(2 * (col + 0.5) / WIDTH - 1, 1 - 2 * (row + 0.5) / HEIGHT), camera);
      const waterHit = -ray.ray.origin.y / ray.ray.direction.y;
      const bedHit = (state.bedY - ray.ray.origin.y) / ray.ray.direction.y;
      const bankHit = (bank.position.y - ray.ray.origin.y) / ray.ray.direction.y;
      const p = ray.ray.at(bankHit, new THREE.Vector3());
      const covered = state.bank && bankHit > 0 && bankHit < waterHit
        && Math.abs(p.x - bank.position.x) < 1.35 / 2 && Math.abs(p.z - bank.position.z) < 1.7 / 2;
      const expectsBank = state.bank && point === center;
      assert.equal(Boolean(covered), Boolean(expectsBank), label + ' CPU witness left its expected region');
      const bedPoint = ray.ray.at(bedHit, new THREE.Vector3());
      const bedDepth = -bedPoint.applyMatrix4(camera.matrixWorldInverse).z;
      if (!expectsBank && state.name !== 'missing') {
        const floorPoint = ray.ray.at(bedHit, new THREE.Vector3());
        assert.ok(bedHit > waterHit && bedDepth < FAR && Math.abs(floorPoint.x) < 19 && Math.abs(floorPoint.z) < 19,
          label + ' expected submerged geometry in the sampled ray');
      }
      if (state.name === 'missing') {
        const waterDepth = -ray.ray.at(waterHit, new THREE.Vector3()).applyMatrix4(camera.matrixWorldInverse).z;
        const viewCosine = -ray.ray.direction.clone().transformDirection(camera.matrixWorldInverse).z;
        assert.ok(bedDepth > FAR, label + ' no-hit bed was not beyond clipping');
        assert.ok((FAR - waterDepth) / viewCosine < LIMIT, label + ' the far-plane gap alone would pass the no-hit assertion');
      }
      const target = covered ? srgb(BANK) : palette(bedDepth >= FAR ? LIMIT : bedHit - waterHit);
      const i = (row * WIDTH + col) * 4;
      const value = [rgba[i], rgba[i + 1], rgba[i + 2]];
      if (covered || mode === 'scene') maxError = Math.max(maxError, diff(value, target));
      for (let c = 0; c < 3; c++) {
        actual[c] += value[c];
        expected[c] += target[c];
      }
      n++;
    }
  }
  return { actual: actual.map(sum => sum / n), expected: expected.map(sum => sum / n), maxError };
}

async function frame() {
  const count = engine.renderCount;
  await runFrames(engine, 1);
  assert.equal(engine.renderCount, count + 1, 'a submitted Native frame is required for every sample');
  const pixels = new Uint8Array(engine.renderer.readPixels());
  assert.equal(pixels.length, WIDTH * HEIGHT * 4);
  return pixels;
}

function makeWaterMaterial(waterView, mode) {
  if (mode === 'scene') {
    waterView.setShader({ depthColor: { by: 'scene', shallow: SHALLOW, deep: DEEP, curve: 1, maxDistance: LIMIT } });
  } else {
    waterView.setShader({ depthColor: { by: 'view', shallow: SHALLOW, deep: DEEP, curve: 1 } });
  }
  // Transparent draw ordering, fully visible authored color, no optical features beyond the one under test.
  const material = new THREE.MeshBasicMaterial({ transparent: true, opacity: 1, depthWrite: false });
  materialSet.add(material);
  return applyEffects(material, { engine, clouds: false, patches: waterView.patches });
}

async function compare(camera, waterView, shading, projection) {
  camera.position.copy(start);
  camera.lookAt(center);
  camera.updateMatrixWorld(true);
  engine.camera = camera;
  await engine.quality.prepare(scene, camera);

  const modes = mode === '--baseline-only' ? ['view'] : ['view', 'scene'];
  for (const by of modes) {
    waterView.material = shading[by];
    for (let pose = 0; pose <= 8; pose++) {
      camera.position.lerpVectors(start, end, pose / 8);
      camera.lookAt(center);
      camera.updateMatrixWorld(true);
      const shot = {};
      for (const state of cases) {
        bed.position.y = state.bedY;
        bank.visible = !!state.bank;
        const pixels = await frame();
        if (pose === 0 || pose === 8) {
          writePng(join(OUT, [projection, by, pose, state.name].join('-') + '.png'), pixels, WIDTH, HEIGHT);
        }
        const label = [projection, by, pose, state.name].join('/');
        const values = {};
        for (const [key, point] of Object.entries({ center, nearBank, witness })) {
          values[key] = sample(camera, pixels, point, state, by, label + '/' + key);
          assert.ok(values[key].maxError <= 6, label + '/' + key + ' ' + JSON.stringify(values[key]));
        }
        shot[state.name] = values;
        rows.push({ projection, by, pose, case: state.name, camera: camera.position.toArray(), values });
      }

      const rgb = (state, point = 'center') => shot[state][point].actual;
      assert.ok(diff(rgb('shallow'), rgb('restored')) <= 2, 'available depth did not recover immediately');
      assert.ok(diff(rgb('shallow', 'nearBank'), rgb('foreground', 'nearBank')) <= 2, 'jetty contaminated neighboring water');
      assert.ok(diff(rgb('shallow', 'witness'), rgb('foreground', 'witness')) <= 2, 'jetty changed unrelated water');
      if (by === 'scene') {
        assert.ok(rgb('shallow')[0] - rgb('deep')[0] >= 18, 'water color did not follow bottom height');
        assert.ok(rgb('deep')[0] - rgb('missing')[0] >= 12, 'no-hit was confused with a finite bed hit');
      } else {
        assert.ok(diff(rgb('shallow'), rgb('deep')) <= 2 && diff(rgb('deep'), rgb('missing')) <= 2,
          'view-only baseline unexpectedly reacted to bottom geometry');
      }
    }
  }
}

try {
  engine.scene = scene;
  const selected = projection === 'perspective' ? perspective : ortho;
  engine.camera = selected;
  engine.use(water({ sea: false, ripples: false }));
  await engine.start();
  engine.renderer.toneMapping = THREE.NoToneMapping;
  engine.renderer.toneMappingExposure = 1;
  assert.equal(engine.renderer.backend.isNativeBackend, true);
  assert.equal(engine.renderer.reversedDepthBuffer, true);
  assert.equal(engine.quality.caps.path, 'raster');
  assert.equal(engine.gfx.post.active, false);
  const waterView = engine.gfx.water;
  const { body } = engine.ground.addWater({ position: [0, 0, 0], level: 0.1, halfWidth: 6, halfDepth: 8 });
  const surface = waterView.bodies.get(body);
  assert.equal(surface.position.y, 0);
  waterView.uniforms.uWave.value = 0;
  waterView.uniforms.uFresnel.value = 0;

  const shading = { view: makeWaterMaterial(waterView, 'view') };
  if (mode !== '--baseline-only') shading.scene = makeWaterMaterial(waterView, 'scene');
  await compare(selected, waterView, shading, projection);

  const takeover = new THREE.MeshBasicMaterial({ color: 0x4545da, transparent: true, depthWrite: false });
  materialSet.add(takeover);
  waterView.material = takeover;
  const afterSwap = await frame();
  const [x, y] = project(center, selected);
  assert.ok(diff(Array.from(afterSwap.slice((y * WIDTH + x) * 4, (y * WIDTH + x) * 4 + 3)), srgb(0x4545da)) <= 4,
    'unpatched author material must take over the visible output with no depth tint');
  assert.equal(surface.material, takeover);
  assert.equal(engine.gfx.post.active, false);
  console.log('U5 Native raster water shore: ' + rows.length + ' passing motion/geometry comparisons');
} finally {
  writeFileSync(join(OUT, 'water-shore-results.json'), JSON.stringify({ limitMeters: LIMIT, rows }, null, 2));
  await engine.dispose();
  for (const mat of materialSet) mat.dispose();
  for (const mesh of [bed, bank, shore]) mesh.geometry.dispose();
}
}
