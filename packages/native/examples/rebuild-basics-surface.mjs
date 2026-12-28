import assert from 'node:assert/strict';

const width = 480, height = 270;
const screen = [0, 0, width, height];
const pixel = (x, y) => (y * width + x) * 4;
const brightness = (data, i) => (data[i] + data[i + 1] + data[i + 2]) / 3;

function difference(a, b, [x0, y0, x1, y1] = screen) {
  assert.equal(a.length, width * height * 4);
  assert.equal(b.length, a.length);
  let sum = 0, changed = 0;
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const i = pixel(x, y);
    const d = Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]);
    sum += d;
    changed += d > 9;
  }
  return { mae: sum / (3 * (x1 - x0) * (y1 - y0)), changed };
}

function region(T, camera, xyz, dx, dy = dx) {
  camera.updateMatrixWorld();
  const p = new T.Vector3(...xyz).project(camera);
  const x = Math.floor((p.x + 1) * width / 2), y = Math.floor((1 - p.y) * height / 2);
  return [x - dx, y - dy, x + dx, y + dy];
}

function stats(data, [x0, y0, x1, y1]) {
  const values = [], bands = new Map();
  for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) {
    const value = brightness(data, pixel(x, y));
    values.push(value);
    const bin = Math.round(value);
    bands.set(bin, (bands.get(bin) ?? 0) + 1);
  }
  values.sort((a, b) => a - b);
  return {
    mean: values.reduce((a, b) => a + b, 0) / values.length,
    p10: values[Math.floor(values.length * .1)],
    p95: values[Math.floor(values.length * .95)],
    p99: values[Math.floor(values.length * .99)],
    interiorBands: [...bands].filter(([, n]) => n >= values.length * .06).sort((a, b) => a[0] - b[0]),
  };
}

function perspective(T, scene, eye, aim) {
  scene.background = new T.Color(0x202938);
  const camera = new T.PerspectiveCamera(38, width / height, .1, 60);
  camera.position.set(...eye);
  camera.lookAt(...aim);
  return camera;
}

function studioLight(T, position) {
  const light = new T.DirectionalLight(0xffffff, 3.2);
  light.position.set(...position);
  return light;
}

function beveledBox(T) {
  const outline = new T.Shape();
  outline.moveTo(-.42, -.42);
  outline.lineTo(.42, -.42);
  outline.lineTo(.42, .42);
  outline.lineTo(-.42, .42);
  outline.closePath();
  return new T.ExtrudeGeometry(outline, {
    depth: .84, steps: 1, bevelThickness: .08, bevelSize: .08, bevelSegments: 4,
  }).translate(0, 0, -.42);
}

function environmentMap(T) {
  const w = 64, h = 32, data = new Float32Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const softbox = x >= 41 && x < 53 && y >= 8 && y < 19 ? 2.5 : 0;
    const fill = y < h / 2 ? .17 : .045;
    data.set([fill + softbox, fill * 1.2 + softbox * .93, fill * 1.5 + softbox * .78, 1], (y * w + x) * 4);
  }
  const env = new T.DataTexture(data, w, h, T.RGBAFormat, T.FloatType);
  env.mapping = T.EquirectangularReflectionMapping;
  env.colorSpace = T.LinearSRGBColorSpace;
  env.needsUpdate = true;
  return env;
}

export async function surfaces({ T, shot, report }) {
  // Project resources are temporary. Each shot uses the same backend and budget across A/B.
  const failures = [];
  function verify(value, reason) { if (!value) failures.push(new Error(reason)); }
  const owned = new Set();
  const own = value => (owned.add(value), value);
  const mesh = (scene, g, m) => {
    const object = new T.Mesh(own(g), own(m));
    scene.add(object);
    return object;
  };
  const settings = { antialias: false };
  const shadowSwitch = shadows => e => { e.renderer.shadowMap.enabled = shadows; };
  const fxaa = e => { e.gfx.post.antialias = 'fxaa'; };
  try {
    {
      const scene = new T.Scene();
      const camera = perspective(T, scene, [3.1, 2.3, 4.5], [0, .55, 0]);
      const light = studioLight(T, [-2, 4, 1.5]);
      light.castShadow = true;
      light.shadow.mapSize.set(1024, 1024);
      Object.assign(light.shadow.camera, { left: -3, right: 3, bottom: -3, top: 3, near: .5, far: 10 });
      light.shadow.camera.updateProjectionMatrix();
      light.shadow.normalBias = .015;
      scene.add(light);
      const box = mesh(scene, new T.BoxGeometry(), new T.MeshStandardMaterial({ color: 0xc35944, roughness: .24 }));
      box.position.y = .5;
      box.castShadow = box.receiveShadow = true;
      const floor = mesh(scene, new T.PlaneGeometry(8, 8), new T.MeshStandardMaterial({ color: 0xbfc2c5, roughness: .87 }));
      floor.rotation.x = -Math.PI / 2;
      floor.receiveShadow = true;
      const take = (mode, after) => shot(`01-cube-${mode}`, { scene, camera, options: settings, after });
      const plain = await take('plain');
      const sharp = await take('project-sharp', shadowSwitch(true));
      const filtered = await take('engine-fxaa', e => { shadowSwitch(true)(e); fxaa(e); });
      const unshadowed = await take('project-shadow-off', shadowSwitch(false));
      const restore = await take('project-shadow-restored', shadowSwitch(true));
      const sharpGeometry = box.geometry;
      box.geometry = own(beveledBox(T));
      const bevel = await take('project-bevel', shadowSwitch(true));
      box.geometry = sharpGeometry;
      const contact = region(T, camera, [.7, 0, -.45], 9);
      const base = region(T, camera, [0, .52, 0], 70, 62);
      const shadowDrop = stats(unshadowed, contact).mean - stats(sharp, contact).mean;
      const edgeDelta = difference(sharp, filtered);
      const centerDelta = difference(sharp, filtered, region(T, camera, [.5, .45, .15], 5));
      const geometryDelta = difference(sharp, bevel, base);
      const restored = difference(sharp, restore);
      await report('01-cube', { plainVsProject: difference(plain, sharp), contact, shadowDrop,
        edgeDelta, centerDelta, geometryDelta, restored,
        sharpHighlight: stats(sharp, base), beveledHighlight: stats(bevel, base) });
      verify(shadowDrop > 4, 'the authored directional light darkens the contact region with shadows on');
      verify(edgeDelta.changed > 20 && centerDelta.mae < 2, 'FXAA affects edges and preserves a flat face interior');
      verify(geometryDelta.changed > 80, 'author bevel alters the shape and highlight response');
      verify(restored.mae < .15, 'reenabling shadows restores the held camera image');
    }

    {
      const scene = new T.Scene();
      const camera = perspective(T, scene, [0, .2, 7], [0, 0, 0]);
      scene.add(studioLight(T, [-3, 4, 5]));
      const env = own(environmentMap(T));
      const geo = new T.SphereGeometry(.76, 64, 40);
      const balls = [[.15, 0], [.8, 0], [.15, 1]].map(([roughness, metalness], i) => {
        const ball = mesh(scene, geo, new T.MeshStandardMaterial({ color: 0xbcbcbc, roughness, metalness }));
        ball.position.x = (i - 1) * 1.86;
        return ball;
      });
      const take = mode => shot(`02-spheres-${mode}`, { scene, camera, options: settings });
      const plain = await take('plain-direct');
      scene.environment = env;
      const shared = await take('engine-scene-environment');
      scene.environment = null;
      for (const ball of balls) ball.material.envMap = env;
      const project = await take('project-material-environment');
      balls[2].material.envMap = null;
      const localOff = await take('project-metal-environment-off');
      for (const ball of balls) ball.material.envMap = null;
      const restore = await take('project-restored');
      const areas = balls.map(ball => region(T, camera, ball.position.toArray(), 24));
      const materials = areas.map(area => ({
        direct: stats(plain, area), sharedEnvironment: stats(shared, area),
        environmentContribution: difference(plain, shared, area),
        materialOverride: difference(project, localOff, area),
      }));
      const sharedVsMaterial = difference(shared, project), restored = difference(plain, restore);
      await report('02-spheres', { materials, sharedVsMaterial, restored });
      verify(materials.every(m => m.environmentContribution.mae > 1), 'the same map contributes to all materials');
      verify(Math.abs(materials[0].direct.p99 - materials[1].direct.p99) > 4, 'roughness changes the direct highlight distribution');
      verify(Math.abs(materials[2].sharedEnvironment.mean - materials[0].sharedEnvironment.mean) > 3,
        'metalness changes the response of the same base color under the same lighting');
      verify(materials[2].materialOverride.mae > 3 && materials.slice(0, 2).every(m => m.materialOverride.mae < .25),
        'local environment removal affects only the intended material');
      verify(sharedVsMaterial.mae < .5 && restored.mae < .15, 'shared and local map routes agree, and removing both restores plain light');
    }

    {
      const scene = new T.Scene();
      const camera = perspective(T, scene, [0, .25, 4], [0, 0, 0]);
      scene.add(studioLight(T, [-5, 4, 0]));
      const color = 0x50a8ac;
      const flat = own(new T.MeshBasicMaterial({ color }));
      const lit = own(new T.MeshStandardMaterial({ color, roughness: .65 }));
      const ramp = own(new T.DataTexture(new Uint8Array([
        42, 42, 42, 255, 128, 128, 128, 255, 225, 225, 225, 255,
      ]), 3, 1));
      ramp.magFilter = ramp.minFilter = T.NearestFilter;
      ramp.needsUpdate = true;
      const toon = own(new T.MeshToonMaterial({ color, gradientMap: ramp }));
      const object = mesh(scene, new T.SphereGeometry(1, 64, 40), flat);
      const take = (mode, material, after, frames) => {
        object.material = material;
        return shot(`07-style-${mode}`, { scene, camera, options: settings, after, frames });
      };
      const a = await take('plain-flat', flat);
      const b = await take('plain-lit', lit);
      const c = await take('project-three-tone', toon);
      const aa = await take('engine-flat', flat, fxaa);
      const bb = await take('engine-lit', lit, fxaa);
      const cc = await take('engine-three-tone', toon, fxaa);
      const restore = await take('project-restore-flat', flat, undefined, 12);
      const center = region(T, camera, [0, 0, .7], 70);
      const styles = [a, b, c].map(frame => stats(frame, center));
      const comparisons = [[a, aa], [b, bb], [c, cc]].map(([direct, filtered]) => ({
        full: difference(direct, filtered), core: difference(direct, filtered, center),
      }));
      const separations = [difference(a, b, center), difference(a, c, center), difference(b, c, center)];
      const restored = difference(a, restore);
      await report('07-styles', { styles, comparisons, separations, restored,
        motion: 'fixed camera and geometry, settled frames per style' });
      verify(styles[0].p95 - styles[0].p10 < 1 && styles[1].p95 - styles[1].p10 > 10,
        'flat authored color is uniform and lit authored color responds to the same light');
      assert.equal(styles[2].interiorBands.length, 3, 'nearest-sampled author ramp keeps three discrete interior tones');
      verify(separations.every(d => d.mae > 3), 'three styles are visibly distinct over the same geometry');
      verify(comparisons.every(({ full, core }) => full.changed > 15 && core.mae < 2.5),
        'optional edge filtering preserves the authored interior response for every style');
      verify(restored.mae < .15 && object.material === flat, 'restoring project material and removing FXAA recovers flat image');
    }
    if (failures.length) throw new AggregateError(failures, "surface invariants");
  } finally {
    for (const value of owned) value.dispose();
  }
}
