// Same pier, lens, materials, sampling requests and motion for both revisions. No reference images or external assets.
// Run in packages/native. The optional second argument multiplies the resolution for the independent reference.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { THREE as T, createEngine, runFrames } from 'threedog-native/core';
import { meter } from '../src/frameMeter.js';
const filtering = process.argv[4] ? { anisotropy: Number(process.argv[4]) } : {};
const dir = process.argv[2] ?? './out/picture';
const scale = Number(process.argv[3] ?? 1), width = 640 * scale, height = 360 * scale;
mkdirSync(dir, { recursive: true });

function dock(flat) {
  const scene = new T.Scene(), camera = new T.PerspectiveCamera(50, width / height, .1, 130);
  const sky = flat ? 0xffe1bb : 0x93cfe2;
  scene.background = new T.Color(sky);
  scene.fog = new T.FogExp2(sky, flat ? .012 : .016);
  const material = (color, opts) => flat ? new T.MeshBasicMaterial({ color, ...opts }) : new T.MeshStandardMaterial({ color, roughness: .75, ...opts });
  const box = new T.BoxGeometry(), cone = new T.ConeGeometry(1, 1, 9), rock = new T.DodecahedronGeometry(1);
  const put = (geo, mat, x, y, z, a, b, c) => {
    const o = new T.Mesh(geo, mat);
    o.position.set(x, y, z); o.scale.set(a, b, c);
    o.castShadow = o.receiveShadow = !flat;
    scene.add(o);
    return o;
  };
  const wood = material(flat ? 0x473559 : 0x423538), paint = material(flat ? 0xee4d49 : 0xc7372e);
  const lime = material(0xfff2d7), slate = material(flat ? 0x534777 : 0x374556);
  const n = 512, bytes = new Uint8Array(n * n * 4);
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    const i = 4 * (x + y * n), u = x % 32, v = y % 128;
    const gap = u < 3 || v < 4;
    const grain = flat ? 0 : 8 * Math.sin(x * 2 + Math.sin(y * .15)) + 5 * Math.cos(x * 6 + y * .02);
    const tint = gap ? .28 : .77 + .21 * Math.sin((x >> 5) * 71 + (y >> 7) * 17);
    bytes[i] = 218 * tint + grain; bytes[i + 1] = 146 * tint + grain; bytes[i + 2] = (flat ? 111 : 84) * tint + grain; bytes[i + 3] = 255;
  }
  const map = new T.DataTexture(bytes, n, n);
  map.colorSpace = T.SRGBColorSpace;
  map.magFilter = T.LinearFilter; map.minFilter = T.LinearMipmapLinearFilter;
  map.generateMipmaps = true; map.wrapS = map.wrapT = T.RepeatWrapping;
  map.repeat.set(1.5, 10); map.needsUpdate = true;
  const deck = put(new T.PlaneGeometry(6, 40), material(0xffffff, { map }), 0, 0, -12, 1, 1, 1);
  deck.rotation.x = -Math.PI / 2;
  const sea = put(box, material(flat ? 0x3ca4ae : 0x17748a), 0, -.8, -22, 180, .2, 130);
  sea.castShadow = false;
  for (const s of [-1, 1]) {
    for (let i = 0; i < 16; i++) {
      const z = 5 - 2.4 * i;
      put(box, wood, 2.84 * s, -.08, z, .17, 2.45, .17);
      put(box, i % 2 ? lime : paint, 2.84 * s, 1.14, z, .19, .16, .19);
    }
    for (const y of [.48, .98]) put(box, wood, 2.84 * s, y, -13, .1, .085, 36);
  }
  const green = material(flat ? 0x206072 : 0x17544c), bright = material(flat ? 0x45917c : 0x338054);
  for (let i = 0; i < 19; i++) {
    const x = i * 1.8 - 16, z = -29 + 2 * Math.cos(i * 21), h = 1.7 + Math.cos(i * 5);
    put(rock, slate, x, 0, z, 2.9, h, 3.2);
    if (Math.abs(x) > 3) put(cone, i % 2 ? green : bright, x, h + 1.2, z, 1.2, 3 + i % 4, 1.2);
  }
  for (let i = 0; i < 11; i++) put(cone, material(i % 2 ? 0x526681 : 0x6988a4), -54 + 10 * i, -2, -63, 16, 19 + 11 * Math.cos(i * 7), 14);
  for (let i = 0; i < 5; i++) put(new T.CylinderGeometry(1.28 - i * .13, 1.41 - i * .13, 1.6, 16), i % 2 ? paint : lime, 0, 1.8 + i * 1.6, -27, 1, 1, 1);
  put(box, wood, 0, 9.04, -27, 2.8, .25, 2.8);
  put(box, new T.MeshBasicMaterial({ color: 0xffcf51 }), 0, 9.65, -27, 1.45, 1.2, 1.45);
  put(cone, paint, 0, 10.9, -27, 1.8, 1.6, 1.8);
  put(box, wood, 0, 12, -27, .08, 1.5, .08);
  put(box, paint, .56, 12.4, -27, 1.12, .58, .08);
  put(new T.SphereGeometry(3.1, 32, 20), new T.MeshBasicMaterial({ color: flat ? 0xff8351 : 0xfff7d9, fog: false }), 14, 11, -42, 1, 1, 1);
  if (!flat) {
    const sun = new T.DirectionalLight(0xffecd0, 3.2);
    sun.position.set(8, 10, -3); sun.castShadow = true;
    Object.assign(sun.shadow.camera, { left: -22, right: 22, top: 22, bottom: -22, near: .1, far: 70 });
    sun.shadow.camera.updateProjectionMatrix(); sun.shadow.mapSize.set(1024, 1024);
    scene.add(sun, new T.HemisphereLight(0xd2e7ff, 0xffd5b1, 1.3));
  }
  function pose(i) {
    camera.position.set(.16 * Math.sin(i * .07), 1.64, 4 - i * .025);
    camera.lookAt(0, 1.72, -27);
  }
  pose(0);
  return { scene, camera, pose, map };
}

for (const flat of [true, false]) {
  const style = flat ? 'print' : 'sun';
  const { scene, camera, pose, map } = dock(flat);
  const e = createEngine({ scene, camera, width, height, headless: true, saveDir: dir,
    antialias: true, autoExposure: false, ao: false, renderProfile: flat ? 'unlit-flat' : { toneMapping: 'neutral' },
    quality: { ...filtering, preset: 'high', upscaler: 'off', ddgi: false, rt: false, log: false } });
  try {
    await e.start();
    const step = async i => { pose(i); await runFrames(e, 1); };
    const M = meter(e, 30);
    for (let i = 0; i <= (scale === 1 ? 126 : 33); i++) { await step(i % 32); M.take(i); }
    M.save(join(dir, style + '.json'));
    const crops = [];
    for (let i = 0; i < 12; i++) {
      await step(i);
      if (i === 0 || i === 11) e.writePng(join(dir, style + i + '.png'));
      const rgba = e.renderer.readPixels();
      // Central lane, with no moving lights or shadows from the rails.
      for (let y = 213 * scale; y < 292 * scale; y++)
        crops.push(Buffer.from(rgba.subarray(4 * (y * width + 274 * scale), 4 * (y * width + 366 * scale))));
    }
    writeFileSync(join(dir, style + '.rgba'), Buffer.concat(crops));
    assert.equal(map.anisotropy, 1);
    // Also allow this fixture to run unchanged against the pre-refactor renderer.
    const backend = e.renderer.backend;
    if ('materialAnisotropy' in backend) {
      assert.equal(backend.materialAnisotropy, filtering.anisotropy ?? 8);
      const key = opts => backend.updateSampler({ texture: { ...map, ...opts } });
      const expected = filtering.anisotropy ?? 8;
      const authored = expected === 4 ? 8 : 4;
      assert.equal(key({}), key({ anisotropy: expected }));
      assert.notEqual(key({}), key({ anisotropy: authored }));
      assert.equal(key({ magFilter: T.NearestFilter }), key({ magFilter: T.NearestFilter, anisotropy: authored }));
      const pixels = () => Buffer.from(e.renderer.readPixels());
      const on = pixels();
      e.gfx.post.antialias = 'off';
      await step(11);
      assert.equal(e.gfx.post.antialias, 'off');
      assert.ok(!on.equals(pixels()), 'disabling FXAA must change the render');
      e.gfx.post.antialias = 'fxaa';
      await step(11);
      assert.ok(on.equals(pixels()), 're-enabling FXAA restores the same render');
    }
    assert.equal(e.gfx.post.antialias, 'fxaa');
    assert.equal(e.renderer.frame.describe().memory?.aliasViolations, 0);
    console.log(style, e.gfx.post.antialias, e.renderer.frame.describe().memory?.aliasViolations);
  } finally {
    await e.dispose();
    scene.traverse(o => { o.geometry?.dispose(); o.material?.dispose(); });
    map.dispose();
  }
}
