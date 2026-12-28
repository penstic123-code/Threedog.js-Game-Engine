#!/usr/bin/env node
import { startRays } from './ray-path.mjs';
// What the shadow sees, per tier (low = shadow map, high = rays): src/raySceneRules.js is the one owner of the membership rule, so both must agree.
//   1. a mesh with castShadow = false casts no shadow;
//   2. a transparent + alphaTest cut-out card casts a cut-out shadow (about half of the solid one, the right half of its map is clear);
//   3. a BatchedMesh whose only instance sits far away leaves no phantom shadow at the origin (the ray scene must not put its merged local geometry at the object matrix).
// Looking straight down at a ground slab; the sun is tilted and the white caster floats high so its shadow lands beside it, clear of the caster in the picture: the shadow is the dark pixels.
import '../src/register.js';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

const W = 160, SUN = [4, 10, 0.001], CARD_Y = 4, GROUND_TOP = 0.05;

// The solid card's shadow in pixels from geometry alone: a ray through each pixel centre that misses the card and lands on the ground is in the
// hard shadow when the ray from that ground point toward the sun crosses the 1 x 1 card. Independent of the engine's default fov: read from the camera
function hardShadowPixels(camera) {
  const rc = new THREE.Raycaster(), ndc = new THREE.Vector2(), sun = new THREE.Vector3(...SUN).normalize(), p = new THREE.Vector3();
  const onCard = q => Math.abs(q.x) <= 0.5 && Math.abs(q.z) <= 0.5;
  let n = 0;
  for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
    ndc.set((x + 0.5) / W * 2 - 1, 1 - (y + 0.5) / W * 2);
    rc.setFromCamera(ndc, camera);
    const { origin: o, direction: d } = rc.ray;
    if (onCard(p.copy(o).addScaledVector(d, (CARD_Y - o.y) / d.y))) continue;   // the card itself covers this pixel
    p.copy(o).addScaledVector(d, (GROUND_TOP - o.y) / d.y);
    if (onCard(p.addScaledVector(sun, (CARD_Y - p.y) / sun.y))) n++;
  }
  return n;
}

// returns the number of shadowed ground pixels, and the hard-edged count geometry predicts for the solid card
async function shadowPixels(tier, kind) {
  const engine = createEngine({ tools: true, title: 'rt-raymask', name: 'rt-raymask', width: W, height: W, headless: true, lights: false, quality: { preset: tier, rt: tier === 'high', upscaler: 'off' } });
  try {
    if (tier === 'low') await engine.start();
    else if (!await startRays(engine)) return null;
    const scene = engine.scene;
    scene.background = new THREE.Color(0x203040);
    const sun = new THREE.DirectionalLight(0xffffff, 3);
    sun.position.set(...SUN); sun.castShadow = true;
    Object.assign(sun.shadow.camera, { left: -4, right: 4, top: 4, bottom: -4, near: 1, far: 20 });
    sun.shadow.mapSize.set(1024, 1024);
    scene.add(sun, new THREE.HemisphereLight(0xbbccff, 0x664422, 0.3));
    const box = new THREE.BoxGeometry(1, 1, 1);
    const card = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);   // a flat card: its shadow is its own alpha, no second face behind it
    const ground = new THREE.Mesh(box, new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 1 }));
    ground.scale.set(8, 0.1, 8); ground.receiveShadow = true;
    scene.add(ground);
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, side: THREE.DoubleSide });
    if (kind === 'vertex') {
      card.deleteAttribute('uv');
      const colors = [];
      for (const x of [-.5, .5, -.5, .5]) colors.push(1, 1, 1, x + .5);
      card.setAttribute('color', new THREE.Float32BufferAttribute(colors, 4));
      Object.assign(mat, { vertexColors: true, alphaTest: 0.5 });
    }
    if (kind === 'cutout') {
      // 2x1 map: left texel opaque, right texel alpha 0
      const tex = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255, 255, 255, 255, 0]), 2, 1);
      tex.magFilter = tex.minFilter = THREE.NearestFilter; tex.needsUpdate = true;
      Object.assign(mat, { map: tex, transparent: true, alphaTest: 0.5 });
    }
    if (kind === 'batched') {
      const b = new THREE.BatchedMesh(1, 24, 36, new THREE.MeshStandardMaterial({ color: 0xcc4444 }));
      b.castShadow = true;
      const g = b.addGeometry(new THREE.BoxGeometry(1, 1, 1));
      const i = b.addInstance(g);
      b.setMatrixAt(i, new THREE.Matrix4().makeTranslation(30, 4, 30));   // far outside the picture and the shadow frustum
      scene.add(b);
    } else {
      const caster = new THREE.Mesh(card, mat);
      caster.position.set(0, CARD_Y, 0); caster.castShadow = kind !== 'noCast';
      scene.add(caster);
    }
    engine.camera.position.set(0, 7, 0.001); engine.camera.up.set(0, 0, -1); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld();
    for (let i = 0; i < 16; i++) await engine.dev.step(1 / 60);
    const path = engine.quality.caps.path;
    if (path !== (tier === 'high' ? 'rays' : 'raster')) throw new Error('unexpected shadow path');
    console.log(tier, kind, path);
    const px = engine.renderer.readPixels();
    // the ground is lit ~0.8 grey and the shadow is the ambient only: a pixel is shadowed when it is clearly darker than the lit ground, measured over the whole picture (the white caster and the lit ground are bright)
    let dark = 0;
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) { const o = (y * W + x) * 4; if (px[o] + px[o + 1] + px[o + 2] < 3 * 90) dark++; }
    return { dark, expected: hardShadowPixels(engine.camera) };
  } finally { await engine.dispose(); }
}

let failed = false;
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) failed = true; };
for (const tier of ['low', 'high']) {
  const first = await shadowPixels(tier, 'solid');
  if (!first) continue;
  const { dark: solid, expected } = first;
  const vertex = (await shadowPixels(tier, 'vertex')).dark;
  const noCast = (await shadowPixels(tier, 'noCast')).dark;
  const cutout = (await shadowPixels(tier, 'cutout')).dark;
  const batched = (await shadowPixels(tier, 'batched')).dark;
  console.log(`${tier}: dark pixels solid ${solid} (geometry ${expected}) vertex ${vertex} noCast ${noCast} cutout ${cutout} batched ${batched}`);
  // the soft edge (penumbra, PCF) moves where the dark test cuts the edge by about a pixel along the ~90 px perimeter of a ~440 px square: 25% either way
  ok(solid > expected * 0.75 && solid < expected * 1.25, `${tier}: the solid caster casts the shadow geometry predicts`);
  ok(noCast < solid * 0.05, `${tier}: castShadow=false casts none`);
  ok(vertex > solid * 0.3 && vertex < solid * 0.7, `${tier}: RGBA vertex alpha without UV cuts half the shadow`);
  ok(cutout > solid * 0.3 && cutout < solid * 0.7, `${tier}: the cut-out card casts about half the solid shadow`);
  ok(batched < solid * 0.05, `${tier}: a far BatchedMesh leaves no phantom shadow`);
}
process.exit(failed ? 1 : 0);
