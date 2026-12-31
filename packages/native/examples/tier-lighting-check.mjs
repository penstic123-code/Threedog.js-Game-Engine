#!/usr/bin/env node
// Lighting meaning across the quality tiers (scene/tiers.js). One check per review finding (queue.md 11i, JS pass 1):
//   A  every lit material family gets the engine's GI: a Lambert and a Standard sphere of the same colour in a GI-lit room end up within 10 % at medium and high;
//   B  the tier's `lights` row is a runtime lever: stepping the ladder high -> low cuts the shadow-casting local lights with exact shading; on the ray path no tier draws a shadow map (ray shadows on every tier);
//   C  rtSpecular has no step at metalness 0.5: a 0..1 ramp under the ray reflections fades smoothly (no neighbour-vs-middle jump), read against the same row at constant metalness;
//   D  tiers change precision, not the algorithm: a wide outdoor scene gets the per-pixel GI at high and at low, and a metal sphere there is within 10 % between them.
//   E  the lights that hold the exact-shading slots change with the view when slots are fewer than lights (low), all stay exact when they are not (medium: 16 slots, 12 lights);
//      the lights node's shader cache key does not change (no recompile when the camera goes to another room).
//   F  a big scene on tier low gets a sun shadow that covers it (the ray path: ray shadows; the raster path: cascaded sun shadows) even when the game sized its sun's shadow camera for one map (far plane shorter than the cascades' light margin):
//      a box's shadow on a 400 m ground is darker than the lit ground beside it.
// Needs ray hardware (tiers medium / high); skips on the rest.
await import('../src/register.js');
const { presetSettings } = await import('../src/quality.js');
const THREE = await import('three');
const { PMREMGenerator } = THREE;
const { standaloneQuality } = await import('./fixtures/standaloneQuality.mjs');
const { runFrames } = await import('../src/scripted.js');
const { exposureToEv100 } = await import('../../engine/render/units.js');
const { build, SIZE } = await import('../scene/tiers.js');

let failed = false;
const check = (ok, msg) => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${msg}`); if (!ok) failed = true; };
const lin = v => { v /= 255; return v > 0.04045 ? ((v + 0.055) / 1.055) ** 2.4 : v / 12.92; };

async function open(mode, tier) {
  const built = build({ mode });
  let engine;
  try {
    engine = standaloneQuality({ headless: true, lights: false, width: SIZE.width, height: SIZE.height, quality: { preset: tier, rt: true, log: false, exposure: { ev100: exposureToEv100(1) } } });
    await engine.start();
    if (engine.quality.caps.path !== 'rays') {
      await engine.dispose();
      console.log('skip: no ray path available');
      process.exit(failed ? 1 : 0);
    }
  } catch (e) {
    if (/not available|unsupported/.test(e.message)) { console.log(`skip: ${e.message}`); process.exit(failed ? 1 : 0); }
    throw e;
  }
  if (built.scene.userData.envScene) {   // the outdoor sky as the IBL source: the same colour as the background
    const pmrem = new PMREMGenerator(engine.renderer);
    built.scene.environment = pmrem.fromScene(built.scene.userData.envScene, 0.04).texture;
  }
  engine.scene = built.scene; engine.camera = built.camera;
  await engine.quality.prepare(built.scene, built.camera);
  return { engine, ...built };
}

/** mean linear luminance of the (2r+1)^2 pixels around each probe's projection, after N frames (the denoiser settles) */
async function measure(mode, tier, frames = 40, r = 5) {
  const o = await open(mode, tier);
  await runFrames(o.engine, frames);
  const px = o.engine.renderer.readPixels(), out = {}, v = new THREE.Vector3();
  for (const [name, p] of Object.entries(o.probes)) {
    v.copy(p).project(o.camera);
    const cx = Math.round((v.x * 0.5 + 0.5) * SIZE.width), cy = Math.round((1 - (v.y * 0.5 + 0.5)) * SIZE.height);
    let s = 0, n = 0;
    for (let y = cy - r; y <= cy + r; y++) for (let x = cx - r; x <= cx + r; x++) {
      const i = (y * SIZE.width + x) * 4;
      s += 0.2126 * lin(px[i]) + 0.7152 * lin(px[i + 1]) + 0.0722 * lin(px[i + 2]); n++;
    }
    out[name] = s / n;
  }
  const info = { tier: o.engine.quality.tier, gi: o.engine.quality.describe().levers.gi };
  await o.engine.dispose();
  return { lum: out, ...info };
}

const selection = process.argv.slice(2).filter(a => a === '--only' || a.startsWith('--only='));
if (selection.length && (selection.length !== 1 || !/^--only=[A-F]$/.test(selection[0]))) throw Error('expected --only=A through --only=F');
const only = selection[0]?.slice(7);

if (!only || only === 'A') for (const tier of ['medium', 'high']) {
  const { lum, gi } = await measure('gi', tier);
  const ratio = lum.lambert / lum.standard;
  console.log(`   A ${tier} (gi ${gi}): lambert ${lum.lambert.toFixed(4)}, standard ${lum.standard.toFixed(4)}`);
  check(Math.abs(ratio - 1) < 0.1, `A ${tier}: Lambert / Standard indirect brightness ${ratio.toFixed(3)} (want within 10 %)`);
}

if (!only || only === 'B') {
  const o = await open('lights', 'auto');
  const q = o.engine.quality;
  if (q.caps.path !== 'rays') { console.log('skip B: no ray path here'); }
  else {
    // a shadow map being drawn = ShadowNode.updateShadow (a point light's cube counts once)
    let maps = 0;
    const lights = []; o.scene.traverse(l => { if (l.isPointLight) lights.push(l); });
    const { default: ShadowNode } = await import('three/src/nodes/lighting/ShadowNode.js');
    const upd = ShadowNode.prototype.updateShadow;
    ShadowNode.prototype.updateShadow = function (...a) { maps++; return upd.apply(this, a); };
    const setPreset = (q, name) => { q.settingsSource = () => presetSettings(name); q._apply(); };
    let cur = 'high';
    setPreset(q, cur);
    const seen = [];
    const visit = async () => {
      await runFrames(o.engine, 3);
      maps = 0;
      await runFrames(o.engine, 3);
      const d = q.lighting?.describe();
      seen.push({ tier: cur, analytic: d?.analytic, slots: d?.analyticSlots, maps: maps / 3 });
      console.log(`   B ${cur}: analytic ${d?.analytic} of ${lights.length} (slots ${d?.analyticSlots}), shadow-map renders per frame ${maps / 3}`);
    };
    await visit();
    for (const p of ['medium', 'low']) { cur = p; setPreset(q, p); await visit(); }
    const hi = seen[0], lo = seen.at(-1);
    check(!!q.lighting && lo.tier === 'low' && lo.slots === 4 && lo.analytic === 4 && hi.analytic > lo.analytic, `B ${hi.tier} -> low: shadow-casting lights with exact shading ${hi.analytic} -> ${lo.analytic}`);
    check(seen.every(t => t.analytic === Math.min(lights.length, t.slots)), `B every tier keeps min(lights, its slots) exact: ${seen.map(t => `${t.tier} ${t.analytic}/${t.slots}`).join(', ')}`);
    check(seen.every(t => t.maps === 0), `B no tier of the ray path draws a shadow map (${seen.map(t => `${t.tier} ${t.maps}`).join(', ')})`);
    ShadowNode.prototype.updateShadow = upd;
  }
  await o.engine.dispose();
}

if (!only || only === 'C') for (const tier of ['high']) {
  const ramp = (await measure('metals', tier, 40, 3)).lum, flat = (await measure('metalsFlat', tier, 40, 3)).lum;
  // The light on a sphere also depends on where in the row it sits (the walls it reflects, the room's light falling off towards the sides: the same spheres at one
  // constant metalness are 25 % brighter in the middle than at the ends). That ripple is not a metalness effect and a flat ramp makes it look like a bump, so each sphere is
  // divided by the sphere at its position with a constant metalness: the ripple cancels and only what metalness does is left.
  const L = Array.from({ length: 11 }, (_, i) => ramp[`m${i}`] / flat[`m${i}`]);
  const range = Math.max(...L) - Math.min(...L);
  // deviation of each sphere from the mean of its two neighbours, against the whole ramp's range: a step shows as a spike at 0.5
  const dev = L.map((v, i) => i && i < 10 ? Math.abs(v - (L[i - 1] + L[i + 1]) / 2) / range : 0);
  console.log(`   C ${tier}: ramp / constant-metalness ${L.map(v => v.toFixed(3)).join(' ')}`);
  console.log(`   C ${tier}: deviation from neighbours ${dev.map(v => v.toFixed(3)).join(' ')}`);
  check(dev[5] < 0.12 && dev[4] < 0.12 && dev[6] < 0.12, `C ${tier}: no step at metalness 0.5 (max neighbour deviation there ${Math.max(dev[4], dev[5], dev[6]).toFixed(3)} of the ramp's range)`);
}

if (!only || only === 'D') {
  const hi = await measure('outdoor', 'high', 40, 3), lo = await measure('outdoor', 'low', 40, 3);
  console.log(`   D high (gi ${hi.gi}) ${hi.lum.metal.toFixed(4)}, low (gi ${lo.gi}) ${lo.lum.metal.toFixed(4)}`);
  check(hi.gi === 'per-pixel' && lo.gi === 'per-pixel', `D the wide scene has the per-pixel GI at high and low (gi ${hi.gi} / ${lo.gi})`);
  check(hi.lum.metal / lo.lum.metal > 0.9 && hi.lum.metal / lo.lum.metal < 1.1, `D outdoor metal sphere high / low ${(hi.lum.metal / lo.lum.metal).toFixed(3)} (want 0.9 - 1.1: one algorithm, the tiers differ in resolution only)`);
}
if (!only || only === 'E') for (const tier of ['medium', 'low']) {
  const o = await open('lights', tier);
  const node = o.engine.renderer.lighting.getNode(o.scene);
  await runFrames(o.engine, 4);
  const key0 = node.customCacheKey(), set0 = [...node.analytic].map(l => l.id).sort((a, b) => a - b).join();
  // the other end of the room: a different set of the 12 lights is nearest now
  o.camera.position.set(-1.7, 1.5, -1.6); o.camera.lookAt(1.5, 1.2, 1.5); o.camera.updateMatrixWorld();
  await runFrames(o.engine, 4);
  const key1 = node.customCacheKey(), set1 = [...node.analytic].map(l => l.id).sort((a, b) => a - b).join();
  // Slots follow the view only where they are scarce. The medium preset leaves lightShadows at its top level (render/graphics.js PRESETS), so its slots (16) outnumber
  // the room's 12 lights: then every light is exact wherever the camera stands, and the right outcome is the full set before and after the move.
  const nLights = []; o.scene.traverse(l => { if (l.isPointLight) nLights.push(l); });
  const slots = o.engine.quality.lighting.analyticSlots;
  if (slots < nLights.length) check(set0 !== set1, `E ${tier}: the camera move changed which lights are exact (${set0} -> ${set1}; slots ${slots} of ${nLights.length} lights)`);
  else check(node.analytic.size === nLights.length && set0 === set1, `E ${tier}: slots ${slots} >= ${nLights.length} lights, every light stays exact through the camera move (${set0} -> ${set1})`);
  check(key0 === key1, `E ${tier}: the shader cache key stayed the same (${key0} -> ${key1})`);
  await o.engine.dispose();
}
if (!only || only === 'F') {
  const scene = new THREE.Scene(), camera = new THREE.PerspectiveCamera(50, SIZE.width / SIZE.height, 0.1, 500);
  const mat = new THREE.MeshStandardMaterial({ color: 0xcccccc });
  const ground = new THREE.Mesh(new THREE.BoxGeometry(400, 0.2, 400), mat), box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), mat);
  box.position.set(0, 1.1, 0);
  for (const m of [ground, box]) { m.castShadow = m.receiveShadow = true; scene.add(m); }
  const sun = new THREE.DirectionalLight(0xffffff, 3);
  sun.position.set(-20, 30, 0); sun.target.position.set(0, 0, 0); sun.castShadow = true;
  // Leave the projection at its default so the wide scene can select cascades.
  scene.add(sun, sun.target, new THREE.HemisphereLight(0x8899aa, 0x445566, 0.3));
  camera.position.set(8, 12, 14); camera.lookAt(2.5, 0, 0); camera.updateMatrixWorld();
  let engine;
  try { engine = standaloneQuality({ headless: true, lights: false, width: SIZE.width, height: SIZE.height, quality: { preset: 'low', rt: false, log: false, exposure: { ev100: exposureToEv100(1) } } }); await engine.start(); }
  catch (e) { if (/not available|unsupported/.test(e.message)) { console.log(`skip F: ${e.message}`); process.exit(failed ? 1 : 0); } throw e; }
  engine.scene = scene; engine.camera = camera;
  await engine.quality.prepare(scene, camera);
  await runFrames(engine, 10);
  const px = engine.renderer.readPixels(), v = new THREE.Vector3();
  const at = (x, z) => { v.set(x, 0.1, z).project(camera); const cx = Math.round((v.x * 0.5 + 0.5) * SIZE.width), cy = Math.round((1 - (v.y * 0.5 + 0.5)) * SIZE.height), i = (cy * SIZE.width + cx) * 4; return lin(px[i + 1]); };
  const shadowed = at(1.8, 0), lit = at(1.8, 6);   // the sun is at -X (30 up, 20 over), so the box's shadow runs 1 to 2.5 m past its +X face
  console.log(`   F low: cascades ${engine.gfx.shadows.csm?.cascades ?? 'none'}; ground in the box's shadow ${shadowed.toFixed(4)}, lit ${lit.toFixed(4)}`);
  check((engine.quality.caps.path === 'rays' || !!engine.gfx.shadows.csm) && shadowed < lit * 0.6, `F low (${engine.quality.caps.path} path): the sun shadow darkens the ground behind the box (${(shadowed / lit).toFixed(2)} of the lit ground, want < 0.6)`);
  await engine.dispose();
}
process.exit(failed ? 1 : 0);
