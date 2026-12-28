// Fog page (tests/specs/fog.mjs): the fog module's shader against numbers worked out on the CPU. A big unlit white plane faces the camera at a known distance, so
// its centre pixel is 255 * the fog's transmittance there (the fog albedo is black unless a check wants scattered light). ?demo=1 leaves a foggy scene running to look at.
// forceWebGL: true is what ordinary runs get (WebGPURenderer's WebGL2 backend); packages/tools/real-webgpu.mjs rewrites it to real WebGPU.
import * as THREE from 'three';
import * as TG from 'three/webgpu';
import { positionWorld, cameraPosition } from 'three/tsl';
import { createEngine } from '../../index.js';
import { fog, sky } from '@threedog/kits/open-world';
import { mountShadowFade } from '../../render/shadowFade.tsl.js';
import { sunShape } from '../../render/fx/sunVisibility.tsl.js';
import { drawnShadowMap } from '../../render/threeCompat.js';

const W = 256, H = 192;
// ?reversed=1: a reversed depth buffer, as the engine's own renderer makes (core/engine/browserHost.js): the shadow maps' depth runs 1 at near
const renderer = new TG.WebGPURenderer({ canvas: document.getElementById('view'), antialias: false, forceWebGL: true, reversedDepthBuffer: new URLSearchParams(location.search).has('reversed') });
renderer.toneMapping = THREE.NoToneMapping;   // the pixel is the transmittance: no curve between the plane and the readback
const engine = window.engine = createEngine({ renderer, pixelRatio: 1, adaptiveResolution: false, lights: false, autoExposure: false, ui: { loading: false }, saveKey: 'test-fog', urlState: false });
const demo = new URLSearchParams(location.search).get('demo');

const cam = engine.camera;
Object.assign(cam, { fov: 8, near: 0.1, far: 1000, aspect: W / H }); cam.updateProjectionMatrix();
const rt = new TG.RenderTarget(W, H);
const unlit = (color, o = {}) => new THREE.MeshBasicMaterial({ color, toneMapped: false, ...o });
const white = new THREE.Mesh(new THREE.PlaneGeometry(60, 60), unlit(0xffffff));
engine.scene.add(white);

/** Aim the camera from `from` at `to` and stand the plane across the view at `to`: the centre pixel then sees the fog along exactly that segment */
function aim(from, to, plane = white) {
  cam.position.set(...from); cam.lookAt(...to); cam.updateMatrixWorld();
  plane.position.set(...to); plane.lookAt(cam.position); plane.updateMatrixWorld();
  return new THREE.Vector3(...to).distanceTo(cam.position);
}
async function frame() {
  for (let i = 0; i < 4; i++) { engine.gfx.renderOnce(rt); await new Promise(requestAnimationFrame); }
  return new Uint8Array(await renderer.readRenderTargetPixelsAsync(rt, 0, 0, W, H));
}
// the target holds sRGB bytes: the middle 5x5 pixels back to linear light (0-255 = 0-1), all three channels (the plane is grey: they agree)
const linear = b => { const c = b / 255; return 255 * (c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4); };
const centre = px => { let s = 0, n = 0; for (let y = H / 2 - 2; y < H / 2 + 3; y++) for (let x = W / 2 - 2; x < W / 2 + 3; x++) { const i = (y * W + x) * 4; s += linear(px[i]) + linear(px[i + 1]) + linear(px[i + 2]); n += 3; } return +(s / n).toFixed(2); };
const diff = (a, b) => { let s = 0; for (let i = 0; i < a.length; i += 4) s += Math.abs(a[i] - b[i]) + Math.abs(a[i + 1] - b[i + 1]) + Math.abs(a[i + 2] - b[i + 2]); return +(s / (a.length / 4 * 3) / 255 * 100).toFixed(3); };   // mean % of full range
/** transmittance along from -> to by stepping the density rho * e^(-k max(0, y - h)): the closed form in the shader must agree */
function numeric(from, to, rho, k, h) {
  const a = new THREE.Vector3(...from), b = new THREE.Vector3(...to), n = 20000, L = a.distanceTo(b);
  let tau = 0; for (let i = 0; i < n; i++) { const y = a.y + (b.y - a.y) * (i + 0.5) / n; tau += rho * Math.exp(-k * Math.max(0, y - h)) * L / n; }
  return Math.exp(-tau);
}

await engine.start();
engine.dev.halt();
const U = engine.gfx.uniforms;

window.fogRun = async () => {
  const out = {};
  // ---- zero fog: a lit scene and the sky dome, drawn with no fog module and with fog({ density: 0 }), is the same picture
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x70604a }));
  const sun = new THREE.DirectionalLight(0xfff0d0, 2); sun.position.set(30, 40, 20);
  const hemi = new THREE.HemisphereLight(0x99bbee, 0x443322, 1);
  const lit = [ground, sun, sun.target, hemi];
  white.visible = false; engine.scene.add(...lit);
  engine.use(sky({ time: 0.4 }));
  aim([0, 2, 10], [0, 2.5, -50]); cam.fov = 60; cam.updateProjectionMatrix();
  await frame();
  const bare = await frame();
  engine.use(fog({ density: 0 }));
  await frame();
  const none = await frame();
  engine.gfx.fog.set({ density: 0.05, end: 400 });
  await frame();
  const dense = await frame();
  out.zero = { diff: diff(bare, none), withFog: diff(bare, dense) };
  engine.gfx.fog.density = 0;
  engine.scene.remove(...lit); engine.gfx.sky.dome.visible = false; white.visible = true; cam.fov = 8; cam.updateProjectionMatrix();

  // ---- the fog's number: density 0.01, level, black albedo: transmittance e^(-0.01 * 20) at 20 m
  engine.gfx.fog.set({ density: 0.01, falloff: 0, albedo: 0x000000, ambient: 0, height: 0 });
  aim([0, 0, 0], [0, 0, -20]); white.visible = true;
  U.uWeatherFog.value = 1;
  out.base = { pixel: centre(await frame()), want: +(255 * Math.exp(-0.2)).toFixed(1) };
  // ---- weather: fog weather 0.25 makes the density four times (e^-0.8); the floor holds below 0.1 (a signal of 0 or 0.05 is the same as 0.1: e^-2)
  U.uWeatherFog.value = 0.25;
  out.weather = { pixel: centre(await frame()), want: +(255 * Math.exp(-0.8)).toFixed(1), effective: engine.describe().fog.density.effective };
  const floor = {};
  for (const w of [0.1, 0.05, 0]) { U.uWeatherFog.value = w; floor[w] = centre(await frame()); }
  out.floor = { pixels: floor, want: +(255 * Math.exp(-2)).toFixed(1) };
  U.uWeatherFog.value = 1;
  // ---- the shared value: a cutscene doubling fogDensity doubles the optical depth (e^-0.4)
  const h = engine.mod('fogDensity', { owner: 'cutscene', layer: 'system', mul: 2 });
  out.shared = { pixel: centre(await frame()), want: +(255 * Math.exp(-0.4)).toFixed(1), described: engine.describe().shared.fogDensity?.value ?? null };
  h.remove();

  // ---- height: density thins above `height`; rays rising through it, falling through it and level inside it
  engine.gfx.fog.set({ density: 0.03, falloff: 0.2, height: 4 });
  out.height = {};
  const rays = { rising: [[0, 1, 0], [0, 9, -15]], falling: [[0, 10, 0], [0, -2, -12]], levelAbove: [[0, 8, 0], [0, 8, -25]], levelBelow: [[0, 2, 0], [0, 2, -25]], steepUp: [[0, 0, 0], [0, 30, -5]] };
  for (const [name, [from, to]] of Object.entries(rays)) {
    aim(from, to);
    out.height[name] = { pixel: centre(await frame()), want: +(255 * numeric(from, to, 0.03, 0.2, 4)).toFixed(1) };
  }
  aim([0, 0, 0], [0, 0, -20]);

  // ---- scattered light and the additive branch: white albedo and a sky light give the fog a colour; a black plane shows it, a black additive plane gains none
  engine.scene.add(hemi); engine.gfx.fog.set({ density: 0.02, falloff: 0, height: 0, albedo: 0xffffff, ambient: 1 });
  white.material.color.set(0x000000);
  const plain = centre(await frame());
  white.material = unlit(0x000000, { blending: THREE.AdditiveBlending, transparent: true });
  const additive = centre(await frame());
  engine.gfx.fog.set({ density: 0 });
  const additiveNoFog = centre(await frame());
  engine.gfx.fog.set({ density: 0.02 });
  white.material = unlit(0xffffff); engine.scene.remove(hemi);
  out.scatter = { plain, additive, additiveNoFog };

  // ---- describe().fog says what is drawn and why it is not volumetric
  const d = engine.describe().fog;
  out.describe = { mode: d.mode, volumetric: d.volumetric, why: d.why, keys: Object.keys(d), color: d.color, adapter: renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2' };
  out.gfx = { volumetric: engine.gfx.fog.volumetric, color: engine.gfx.fog.color.isColor, node: engine.scene.fogNode === engine.gfx.fog.node, fogColor: engine.scene.fogNode.fogColor === engine.gfx.fog.color,
    points: { density: engine.mod.has('fogDensity'), volumetric: engine.mod.has('fog.enabled'), dotted: engine.mod.has('fog.density') } };
  // a typo and a bad value are refused by name
  const err = f => { try { f(); return null; } catch (e) { return `${e.code ?? ''} ${e.message}`; } };
  out.refused = { typo: err(() => engine.gfx.fog.set({ densty: 1 })), negative: err(() => engine.gfx.fog.set({ density: -1 })), option: err(() => fog({ falloff: -1 })) };
  // leaving: the node comes off the scene and the dome loses its fog layer
  engine.unuse('fog');
  out.removed = { fogNode: engine.scene.fogNode ?? null, has: engine.has('fog') };

  // ---- either install order fogs the dome: how far a dense fog moves the dome's centre pixel from the same dome at density 0, sky before fog and fog before sky
  white.visible = false;
  cam.position.set(0, 0, 0); cam.lookAt(0, 3, -100); cam.updateMatrixWorld();
  const domeMove = async () => {
    engine.gfx.sky.dome.visible = true; engine.gfx.fog.set({ density: 0, end: 400 });
    // the physical sky is in scene units (a clear sky is 5-20): the 8-bit readback below would clip dome and fog alike, so the sky is turned down into the 0-1 range
    const ldr = engine.gfx.sky.override({ name: 'readback range', sky: { gain: 0.03 } });
    engine.dev.step(1 / 30);   // one engine frame: the sky and the fog take each other's values (the fog colour is made from the sky light)
    const clear = await frame();
    engine.gfx.fog.set({ density: 0.02, albedo: 0xffffff, ambient: 1 });
    const d = diff(clear, await frame());
    ldr.remove();
    return d;
  };
  engine.use(fog({ density: 0 }));
  const skyThenFog = await domeMove();
  engine.unuse('fog'); engine.unuse('sky');
  engine.use(fog({ density: 0 })); engine.use(sky({ time: 0.4 }));
  const fogThenSky = await domeMove();
  out.order = { skyThenFog, fogThenSky };
  return out;
};
// ---- a roofed room on the WebGL2 path (tests/specs/fog-sun-shadow.mjs): the sun straight overhead, one 2 x 2 m hole in the roof. Black unlit walls, so a pixel
// is the fog's in-scatter alone. The camera at the front wall looks at the back wall 9.5 m off: straight ahead its ray crosses the shaft under the hole (2 of
// its 9.5 m are sunlit), turned aside it passes beside the shaft through air the roof shades (none sunlit). Run on a fresh page: it turns shadows on.
// o: { vsm } three's VSM shadow type (its depth texture has no compare function); { cascades: { fade } } the sun's maps are 2 cascades instead of one map;
// { preset } the quality preset (the fog's samples follow its 'gfx.fog' level; a headless page reads as low); { long } a 200 m view whose first 19.5 m
// run under a roof and the rest in the sun (how the samples are weighted along the ray); { sky } the fog's toEnd straight up through the hole; { levels } the
// shaft again at each of the low, medium and high presets; { resize } the shaft again after engine.gfx.shadows.setMapSize gives the sun a new map
window.fogRoomRun = async (o = {}) => {
  renderer.shadowMap.enabled = true;
  if (o.vsm) renderer.shadowMap.type = THREE.VSMShadowMap;
  engine.gfx.quality.rebase({ preset: o.preset ?? 'high' });
  white.visible = false;
  const black = unlit(0x000000), room = new THREE.Group();
  const slab = (w, h, d, x, y, z) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), black); m.position.set(x, y, z); m.castShadow = true; room.add(m); return m; };
  slab(12, 0.2, 12, 0, -0.1, -5);                                           // floor, x -6..6, z -11..1
  // a lit, shadow-receiving floor: three draws a light's shadow map only for a material that reads it (black, so it adds no light to the readback)
  Object.assign(room.children.at(-1), { material: new THREE.MeshStandardMaterial({ color: 0x000000 }), receiveShadow: true });
  // the sun's strength keeps every reading under the readback's 255: the long view and the sky see much more lit air than the room
  const strength = o.long ? 6 : o.sky ? 4 : 20, density = o.long ? 0.02 : 0.05;
  const IN_SCATTER = 255 * strength / (4 * Math.PI);   // albedo 1 * the sun * phase(g = 0) in the readback's 0-255: times (T(a) - T(b)) for a lit stretch a..b
  const sun = new THREE.DirectionalLight(0xffffff, strength); sun.name = 'sun'; sun.castShadow = true;
  sun.shadow.mapSize.setScalar(1024);
  if (o.long) {
    // a 10 x 20 m roof over the first 20 m of the view (z 0..-20), open sky from there to the black wall at z = -200; the shadow box covers all 200 m
    slab(10, 0.4, 20, 0, 4.2, -10);
    const wall = slab(60, 60, 0.2, 0, 2, -200); wall.castShadow = false;
    sun.position.set(0, 60, -100); sun.target.position.set(0, 0, -100);
    Object.assign(sun.shadow.camera, { left: -10, right: 10, top: 110, bottom: -110, near: 1, far: 100 });
  } else {
    slab(0.2, 4, 12, -5.1, 2, -5); slab(0.2, 4, 12, 5.1, 2, -5);              // side walls at x = +-5
    slab(10, 4, 0.2, 0, 2, -10.1); slab(10, 4, 0.2, 0, 2, 0.1);               // back wall z = -10, front wall z = 0
    // the roof at y 4.0-4.4, x -5..5, z -10..0, with the hole at x -1..1, z -6..-4
    slab(10, 0.4, 4, 0, 4.2, -2); slab(10, 0.4, 4, 0, 4.2, -8); slab(4, 0.4, 2, -3, 4.2, -5); slab(4, 0.4, 2, 3, 4.2, -5);
    sun.position.set(0, 60, -5); sun.target.position.set(0, 0, -5);
    Object.assign(sun.shadow.camera, { left: -8, right: 8, top: 8, bottom: -8, near: 1, far: 100 });
  }
  engine.scene.add(room, sun, sun.target);
  if (!o.cascades) mountShadowFade(sun);   // the engine sun's one map fades at its box edge: the fog's program is built for that
  if (o.cascades) engine.gfx.shadows.add({ kind: 'cascades', light: sun, count: 2, maxFar: o.long ? 220 : 30, fade: o.cascades.fade });
  engine.use(fog({ density, falloff: 0, height: 0, albedo: 0xffffff, ambient: 0, anisotropy: 0, end: 1000 }));
  const node0 = engine.gfx.fog.node;   // built at install, before the sun's map exists
  const settle = () => { for (let i = 0; i < 3; i++) engine.dev.step(1 / 30, { render: true }); };   // the module finds the sun and its shadow map (drawn by the first render)
  const look = async (from, to) => { cam.position.set(...from); cam.lookAt(...to); cam.updateMatrixWorld(); settle(); return centre(await frame()); };
  const out = {};
  const T = t => Math.exp(-density * t);
  if (o.long) {
    out.long = await look([0, 2, -0.5], [0, 2, -200]);
    // the true in-scatter: sunlit from 19.5 m (the roof's end) to the wall at 199.5 m; the plain mean of the visibility over the reach would give (1 - T(r)) * 0.9
    out.truth = +(IN_SCATTER * (T(19.5) - T(199.5))).toFixed(1);
  } else if (o.sky) {
    // a plane 6 m above the roof draws toEnd(view direction) and nothing else (no fog of its own, casts no shadow): seen through the hole it is the sky's fog
    const dome = new THREE.Mesh(new THREE.PlaneGeometry(40, 40).rotateX(Math.PI / 2), new TG.MeshBasicNodeMaterial({ fog: false, toneMapped: false }));
    dome.material.colorNode = engine.gfx.fog.toEnd(positionWorld.sub(cameraPosition).normalize()).rgb;
    dome.position.set(0, 10, -5); engine.scene.add(dome);
    out.hole = await look([0, 2, -5], [0, 10, -5.001]);
    room.visible = false;
    out.open = await look([0, 2, -5], [0, 10, -5.001]);
  } else {
    out.shaft = await look([0, 2, -0.5], [0, 2, -10]);
    out.beside = await look([0, 2, -0.5], [3.5, 2, -10]);
    // the unshadowed in-scatter over the 9.5 m to the back wall, the sun at a right angle to the view; the shaft alone: lit from 3.5 to 5.5 m along the ray
    out.open = +(IN_SCATTER * (1 - T(9.5))).toFixed(1);
    out.truth = +(IN_SCATTER * (T(3.5) - T(5.5))).toFixed(1);
    // one map in three's compare mode is the shape the fog is built for before any map exists: the first map and a new one (setMapSize makes a new render
    // target) swap into the same program
    out.sameNode = { firstMap: engine.gfx.fog.node === node0 };
    if (o.resize) {
      const was = sun.shadow.map;
      engine.gfx.shadows.setMapSize(sun, 512);
      out.resized = { shaft: await look([0, 2, -0.5], [0, 2, -10]), newMap: sun.shadow.map !== was };
      out.sameNode.resized = engine.gfx.fog.node === node0;
    }
    if (o.leak) {
      // each setMapSize frees the sun's old map and makes a new one; the fog's slot must not keep the freed depth texture bound, or three uploads it again at the
      // next frame and nothing frees that copy (one texture leaked per size change). Same size, same texture count: after 512 and after 1024 the count is the same each round
      const counts = [];
      for (const size of [512, 1024, 512, 1024, 512, 1024]) {
        engine.gfx.shadows.setMapSize(sun, size);
        await look([0, 2, -0.5], [0, 2, -10]); settle();
        counts.push(renderer.info.memory.textures);
      }
      out.textureCounts = counts;
      // the box edge's fade is part of the program's shape: a map that fades and one that does not are two programs, and the fog follows the ground's fade
      out.shapes = { fading: sunShape({ shadows: [sun.shadow] }), plain: sunShape({ shadows: [{ map: sun.shadow.map }] }) };
      // the guard on the private store drawnShadowMap reads: a three that moves it turns this red before the leak comes back unseen
      const map = sun.shadow.map;
      out.store = { has: typeof renderer._textures?.has === 'function', drawn: drawnShadowMap(renderer, sun.shadow) === map };
      map.dispose();
      out.store.freed = drawnShadowMap(renderer, sun.shadow) === null;
    }
    if (o.levels) {
      out.levels = {};
      for (const preset of ['low', 'medium', 'high']) {
        engine.gfx.quality.rebase({ preset });
        const shaft = await look([0, 2, -0.5], [0, 2, -10]);
        out.levels[preset] = { shaft, samples: engine.describe().fog.analyticSun?.samples ?? null };
      }
    }
  }
  out.adapter = renderer.backend.isWebGPUBackend ? 'webgpu' : 'webgl2';
  out.reversed = !!renderer.reversedDepthBuffer;
  const f = engine.describe().fog;
  out.fog = { mode: f.mode, sun: f.sun, analyticSun: f.analyticSun };
  // the switch: density 0, then the volume's switch (fog.enabled) off, each take the samples to 0
  engine.gfx.fog.density = 0; settle(); out.samplesNoDensity = engine.describe().fog.analyticSun?.samples ?? null;
  engine.gfx.fog.density = density;
  const off = engine.mod('fog.enabled', { owner: 'test', set: false }); settle(); out.samplesOff = engine.describe().fog.analyticSun?.samples ?? null;
  off.remove();
  return out;
};
if (demo) {
  // a picture to look at: sky dome, lit ground, a row of boxes going away; ?demo=off is the same scene with no fog to compare
  renderer.setSize(1280, 720, false); Object.assign(cam, { fov: 60, aspect: 1280 / 720, far: 4000 }); cam.updateProjectionMatrix();
  engine.scene.remove(white);
  renderer.toneMapping = THREE.ACESFilmicToneMapping;   // the checks above read raw numbers with no curve; a picture to look at needs one, or the sky (HDR, above 1) clips to white
  engine.use(sky({ time: 0.45 }));
  if (demo !== 'off') engine.use(fog({ density: 0.012, falloff: 0.05 }));
  const ground = new THREE.Mesh(new THREE.PlaneGeometry(4000, 4000).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x70604a }));
  const sun = new THREE.DirectionalLight(0xfff0d0, 2.5); sun.position.set(-60, 70, -40); engine.scene.add(ground, sun, new THREE.HemisphereLight(0xaaccff, 0x554433, 0.6));
  for (let i = 0; i < 40; i++) { const m = new THREE.Mesh(new THREE.BoxGeometry(6, 12 + (i % 5) * 4, 6), new THREE.MeshStandardMaterial({ color: 0xc0c0c0 })); m.position.set((i % 2 ? 14 : -14) + Math.sin(i) * 4, 8, -20 - i * 30); engine.scene.add(m); }
  cam.position.set(0, 4, 10); cam.lookAt(0, 14, -400);
  for (let i = 0; i < 6; i++) { engine.gfx.renderOnce(); await new Promise(requestAnimationFrame); }
}
window.ready = true;
