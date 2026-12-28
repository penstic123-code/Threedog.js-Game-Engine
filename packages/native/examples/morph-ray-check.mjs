#!/usr/bin/env node
// Morph targets in the ray scene: the rays trace a morphing mesh in its posed shape, as three's raster does (low = shadow map, high = rays).
// A flat card floats over a ground slab under a tilted sun; its shadow is the dark pixels, read back as a pixel count and a centroid. Per tier:
//   rest     a relative morph target (+2 along x) at influence 0: the card's own place;
//   moved    the same target at influence 1: the shadow moves 2 m along x;
//   absolute a non-relative target (morphTargetsRelative = false, the card +2 along z) at influence 0.5: three's base weight 1 - sum moves it 1 m along z;
//   skinned  a SkinnedMesh with the +x target at 1 and its bone turned 90 degrees about y: morph first, then skin, so the shadow moves 2 m along -z (skin first would leave it on +x).
// The ray tier must cast each shadow where the shadow map casts it (same centroid within 2 px), and moved / skinned must sit well away from rest.
// Then stationary frames: the deform pass must not run while the influences stay the same.
import '../src/register.js';
import { startRays } from './ray-path.mjs';
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

const W = 160;

function card(kind) {
  const g = new THREE.PlaneGeometry(1, 1).rotateX(-Math.PI / 2);   // flat: its shadow is its outline, no second face behind it
  const n = g.attributes.position.count;
  const target = new Float32Array(n * 3);
  if (kind === 'absolute') {
    target.set(g.attributes.position.array);
    for (let i = 0; i < n; i++) target[i * 3 + 2] += 2;
  } else {
    for (let i = 0; i < n; i++) target[i * 3] = 2;
  }
  g.morphAttributes.position = [new THREE.Float32BufferAttribute(target, 3)];
  g.morphTargetsRelative = kind !== 'absolute';
  const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 1, side: THREE.DoubleSide });
  if (kind !== 'skinned') {
    const m = new THREE.Mesh(g, mat);
    m.morphTargetInfluences[0] = kind === 'rest' ? 0 : kind === 'moved' ? 1 : 0.5;
    return m;
  }
  g.setAttribute('skinIndex', new THREE.Uint16BufferAttribute(new Uint16Array(n * 4), 4));
  const w = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) w[i * 4] = 1;
  g.setAttribute('skinWeight', new THREE.Float32BufferAttribute(w, 4));
  const m = new THREE.SkinnedMesh(g, mat);
  const bone = new THREE.Bone();
  m.add(bone);
  m.bind(new THREE.Skeleton([bone]));
  bone.rotation.y = Math.PI / 2;
  m.morphTargetInfluences[0] = 1;
  return m;
}

// the shadow of one card: dark pixel count, centroid (px), and the pass names of the last frames when `stationary` is asked
async function shadowOf(tier, kind, stationary = false) {
  const engine = createEngine({ tools: true, title: 'morph-ray', name: 'morph-ray', width: W, height: W, headless: true, lights: false, quality: { preset: tier, rt: tier === 'high' } });
  try {
    if (tier === 'high') {
      if (!await startRays(engine)) return null;
    } else {
      await engine.start();
      if (engine.quality.caps.path !== 'raster') throw Error('expected raster control');
    }
    const scene = engine.scene;
    scene.background = new THREE.Color(0x203040);
    const sun = new THREE.DirectionalLight(0xffffff, 3);
    sun.position.set(4, 10, 0.001); sun.castShadow = true;
    Object.assign(sun.shadow.camera, { left: -6, right: 6, top: 6, bottom: -6, near: 1, far: 20 });
    sun.shadow.mapSize.set(1024, 1024);
    scene.add(sun, new THREE.HemisphereLight(0xbbccff, 0x664422, 0.3));
    const ground = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), new THREE.MeshStandardMaterial({ color: 0xcccccc, roughness: 1 }));
    ground.scale.set(12, 0.1, 12); ground.receiveShadow = true;
    scene.add(ground);
    const caster = card(kind);
    caster.position.set(0, 4, 0); caster.castShadow = true;
    scene.add(caster);
    engine.camera.position.set(0, 9, 0.001); engine.camera.up.set(0, 0, -1); engine.camera.lookAt(0, 0, 0); engine.camera.updateMatrixWorld();
    for (let i = 0; i < 16; i++) await engine.dev.step(1 / 60);
    const px = engine.renderer.readPixels();
    // the lit ground is ~0.8 grey, the shadow only the ambient, the white card bright: a pixel is shadow when it is clearly darker than the lit ground
    let dark = 0, sx = 0, sy = 0;
    for (let y = 0; y < W; y++) for (let x = 0; x < W; x++) {
      const o = (y * W + x) * 4;
      if (px[o] + px[o + 1] + px[o + 2] < 3 * 90) { dark++; sx += x; sy += y; }
    }
    let passes = null;
    if (stationary) {
      for (let i = 0; i < 6; i++) await engine.dev.step(1 / 60);
      engine.renderer.readPixels();
      passes = (engine.renderer.frame.describe().passes || []).map(p => p.name);
    }
    return { dark, x: dark ? sx / dark : NaN, y: dark ? sy / dark : NaN, passes };
  } finally { await engine.dispose(); }
}

let failed = false;
const ok = (c, m) => { console.log(`${c ? 'ok  ' : 'FAIL'} ${m}`); if (!c) failed = true; };
const fmt = s => `${s.dark} px at (${s.x.toFixed(1)}, ${s.y.toFixed(1)})`;
const KINDS = ['rest', 'moved', 'absolute', 'skinned'];
const got = {};
for (const tier of ['low', 'high']) {
  got[tier] = {};
  for (const kind of KINDS) {
    const result = await shadowOf(tier, kind, tier === 'high' && kind === 'moved');
    if (!result && kind === 'rest') process.exit(77);
    if (!result) throw Error('lost ray support during comparison');
    got[tier][kind] = result;
  }
  for (const kind of KINDS) console.log(`${tier} ${kind}: ${fmt(got[tier][kind])}`);
}
if (got.low && got.high) {
  for (const kind of KINDS) {
    const l = got.low[kind], h = got.high[kind];
    ok(h.dark > 200 && l.dark > 200, `${kind}: both tiers cast a shadow (low ${l.dark}, high ${h.dark})`);
    ok(Math.hypot(l.x - h.x, l.y - h.y) < 2, `${kind}: the ray shadow sits where the shadow map's does (low ${l.x.toFixed(1)},${l.y.toFixed(1)} high ${h.x.toFixed(1)},${h.y.toFixed(1)})`);
    ok(Math.abs(h.dark - l.dark) < 0.15 * l.dark, `${kind}: same shadow size (low ${l.dark}, high ${h.dark})`);
  }
  const r = got.high.rest, mv = got.high.moved, ab = got.high.absolute, sk = got.high.skinned;
  // screen: +x world = +x px, -z world = -y px (camera up is -z)
  ok(mv.x - r.x > 25 && Math.abs(mv.y - r.y) < 2, `moved: the ray shadow follows the +x target (dx ${(mv.x - r.x).toFixed(1)} px, dy ${(mv.y - r.y).toFixed(1)})`);
  ok(ab.y - r.y > 12 && Math.abs(ab.x - r.x) < 2, `absolute: base weight 1 - sum moves the ray shadow half way along +z (dy ${(ab.y - r.y).toFixed(1)} px, half of moved's ${(mv.x - r.x).toFixed(1)})`);
  ok(Math.abs((ab.y - r.y) * 2 - (mv.x - r.x)) < 3, `absolute: half the distance of the relative target at influence 1`);
  ok(r.y - sk.y > 25 && Math.abs(sk.x - r.x) < 2, `skinned: morph then skin turns the +x target to -z (dx ${(sk.x - r.x).toFixed(1)}, dy ${(sk.y - r.y).toFixed(1)} px)`);
  const passes = mv.passes;
  ok(!passes.includes('rt.deform') && !passes.includes('blas-update'), `stationary morph mesh skips rt.deform and blas-update (${passes.join(', ')})`);
}
process.exit(failed ? 1 : 0);
