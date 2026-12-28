// Procedural 40 m+ sunlit urban plaza & concrete viaduct overpass scene.
// Tests 3-cascade DDGI transitions (0.75 m underpass -> 1.5 m mid-plaza -> 4.0 m distant facade),
// sky-visibility transitions under a deep 14 m bridge soffit, warm ochre bounce from sunlit facades,
// grounded street furniture, and basalt water channel reflections.
// Zero external assets; Node-safe seeded DataTextures; thick solid walls (>= 0.5 m) with shadowSide = FrontSide.
import * as THREE from 'three/webgpu';
import { skyGround, sceneCamera } from './skyGround.js';
import { makeConcreteNormal, makePaverNormal, makePlasterNormal, makeWaterRippleNormal, dressPlinth } from './proceduralDetail.js';

export const SIZE = { width: 1280, height: 720 };
const SUN_ANGULAR_SIZE = 0.7;

// Strong oblique late-afternoon sunlight slicing diagonally across the plaza toward the overpass soffit
const SUN_DIR = new THREE.Vector3(-0.76, 0.52, 0.39).normalize();

export const CAMERAS = {
  underpass: { pos: [-1.5, 1.85, 14.5], target: [0.5, 2.25, -4.0], fov: 56 },
  plaza: { pos: [-17.5, 3.2, 12.0], target: [1.5, 2.6, -2.5], fov: 54 },
};

function makeSeeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/** Seeded cast-in-place architectural concrete (sRGB DataTexture). */
function makeConcreteTex(repeatX = 6, repeatY = 2) {
  const W = 256, H = 256, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(2087);
  for (let y = 0; y < H; y++) {
    const seamY = y % 64 < 2;
    for (let x = 0; x < W; x++) {
      const seamX = x % 128 < 2;
      const streak = Math.sin(x * 0.14 + Math.sin(y * 0.05) * 1.3) * 0.03;
      const s = seamY || seamX ? 0.74 : 0.96 + streak + (rnd() - 0.5) * 0.04;
      const i = (y * W + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(176 * s)));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(172 * s)));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(166 * s)));
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/** Seeded sandstone plaza pavers (sRGB DataTexture). */
function makePaverTex(repeatX = 12, repeatY = 12) {
  const W = 256, H = 256, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(7723);
  const rows = 8, cols = 4, rh = H / rows, cw = W / cols;
  const tones = Array.from({ length: rows * cols }, () => 0.88 + rnd() * 0.18);
  for (let y = 0; y < H; y++) {
    const r = Math.floor(y / rh), seamY = y % rh < 2;
    const stag = (r % 2) * (cw * 0.5);
    for (let x = 0; x < W; x++) {
      const xs = (x + stag) % W, c = Math.floor(xs / cw), seamX = xs % cw < 2;
      const t = tones[(r * cols + c) % tones.length];
      const s = seamY || seamX ? 0.68 : t + (rnd() - 0.5) * 0.03;
      const i = (y * W + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(156 * s)));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(145 * s)));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(130 * s)));
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

export function build(opts = {}) {
  const scene = new THREE.Scene();
  scene.background = scene.environment = skyGround(0x88bceb, 0xc9b092, 1.0);
  scene.userData.sunAngularSize = SUN_ANGULAR_SIZE;

  const camSpec = sceneCamera(CAMERAS, opts.cam, 'CO_CAM', 'underpass');
  const camera = new THREE.PerspectiveCamera(camSpec.fov, SIZE.width / SIZE.height, 0.05, 220);
  camera.position.set(...camSpec.pos);
  camera.lookAt(...camSpec.target);
  camera.updateMatrixWorld();

  const sun = new THREE.DirectionalLight(0xfff0d4, 16.0);
  sun.name = 'sun';
  sun.position.copy(SUN_DIR).multiplyScalar(32);
  sun.target.position.set(0, 1.5, -2);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 2;
  sun.shadow.camera.far = 90;
  sun.shadow.camera.left = -28;
  sun.shadow.camera.right = 28;
  sun.shadow.camera.top = 26;
  sun.shadow.camera.bottom = -26;
  sun.shadow.bias = -0.0004;
  sun.shadow.normalBias = 0.03;
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(sun, sun.target);

  const concTex = makeConcreteTex(6, 2);
  const paverTex = makePaverTex(14, 14);
  const concNorm = makeConcreteNormal(6, 2, 2.8, 2087);
  const paverNorm = makePaverNormal(14, 14, 3.2, 7723);
  const plasterNorm = makePlasterNormal(4, 3, 1.35, 3191);
  const waterNorm = makeWaterRippleNormal(2, 8, 0.45);

  const mats = {
    concrete: new THREE.MeshStandardMaterial({ map: concTex, roughness: 0.86, normalMap: concNorm, normalScale: new THREE.Vector2(0.7, 0.7), metalness: 0.0 }),
    concreteDark: new THREE.MeshStandardMaterial({ color: 0x6e6c67, roughness: 0.88, normalMap: plasterNorm, normalScale: new THREE.Vector2(0.4, 0.4), metalness: 0.0 }),
    paver: new THREE.MeshStandardMaterial({ map: paverTex, roughness: 0.78, normalMap: paverNorm, normalScale: new THREE.Vector2(0.75, 0.75), metalness: 0.0 }),
    ochre: new THREE.MeshStandardMaterial({ color: 0xc97b42, roughness: 0.86, normalMap: plasterNorm, normalScale: new THREE.Vector2(0.55, 0.55), metalness: 0.0 }),
    terracotta: new THREE.MeshStandardMaterial({ color: 0xb95334, roughness: 0.88, normalMap: plasterNorm, normalScale: new THREE.Vector2(0.6, 0.6), metalness: 0.0 }),
    limestone: new THREE.MeshStandardMaterial({ color: 0xd6cfc2, roughness: 0.86, normalMap: plasterNorm, normalScale: new THREE.Vector2(0.5, 0.5), metalness: 0.0 }),
    timber: new THREE.MeshStandardMaterial({ color: 0x4b3626, roughness: 0.70, metalness: 0.0 }),
    bronze: new THREE.MeshStandardMaterial({ color: 0x3b332c, roughness: 0.25, metalness: 0.90 }),
    brass: new THREE.MeshStandardMaterial({ color: 0xdfb766, roughness: 0.18, metalness: 0.94 }),
    steel: new THREE.MeshStandardMaterial({ color: 0xc2c7cc, roughness: 0.20, metalness: 0.92 }),
    waterStrip: new THREE.MeshStandardMaterial({ color: 0x203038, roughness: 0.05, normalMap: waterNorm, normalScale: new THREE.Vector2(0.28, 0.28), metalness: 0.42 }),
  };
  for (const m of Object.values(mats)) m.shadowSide = THREE.FrontSide;

  const addBox = (name, x0, x1, y0, y1, z0, z1, mat, cast = true, receive = true) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), mat);
    m.name = name;
    m.position.set((x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5);
    m.castShadow = cast;
    m.receiveShadow = receive;
    scene.add(m);
    return m;
  };

  // Large 50 m plaza pavement (outer apron extends wider without z-overlap)
  addBox('plaza_ground', -36, 36, -0.5, 0.0, -36, 28, mats.paver, false, true);

  // Overhead concrete viaduct / overpass deck spanning x in [-26, 26], z in [-9, 5] (14 m deep shadow)
  addBox('viaduct_deck', -26, 26, 5.2, 6.4, -9.0, 5.0, mats.concrete);
  addBox('viaduct_parapet_s', -26, 26, 6.4, 7.25, 4.45, 5.0, mats.concreteDark);
  addBox('viaduct_parapet_n', -26, 26, 6.4, 7.25, -9.0, -8.45, mats.concreteDark);
  // Structural transverse girders under the deck
  for (const gz of [-7.5, -4.5, -1.5, 1.5, 4.2]) {
    addBox(`viaduct_girder_${gz}`, -26, 26, 4.82, 5.2, gz - 0.25, gz + 0.25, mats.concreteDark);
  }
  // Heavy paired piers with concrete plinth bases and capitals anchoring the viaduct deck
  for (const px of [-13.5, -6.5, 6.5, 13.5]) {
    addBox(`pier_s_${px}`, px - 0.75, px + 0.75, 0.24, 4.62, 2.2, 3.8, mats.concrete);
    addBox(`pier_s_base_${px}`, px - 0.88, px + 0.88, 0.0, 0.24, 2.08, 3.92, mats.concreteDark);
    addBox(`pier_s_cap_${px}`, px - 0.90, px + 0.90, 4.62, 4.85, 2.05, 3.95, mats.concreteDark);
    addBox(`pier_n_${px}`, px - 0.75, px + 0.75, 0.24, 4.62, -7.8, -6.2, mats.concrete);
    addBox(`pier_n_base_${px}`, px - 0.88, px + 0.88, 0.0, 0.24, -7.92, -6.08, mats.concreteDark);
    addBox(`pier_n_cap_${px}`, px - 0.90, px + 0.90, 4.62, 4.85, -7.95, -6.05, mats.concreteDark);
  }

  // Sunlit east urban facade wall (+X side bounces warm ochre light up into the shaded viaduct soffit)
  addBox('facade_east_ochre', 14.5, 16.0, 0.0, 14.5, -24, 16, mats.ochre);
  addBox('facade_east_terracotta_bay', 13.9, 14.5, 0.0, 12.0, -14.0, -6.0, mats.terracotta);
  addBox('facade_far_north', -24, 24, 0.0, 12.5, -26.0, -24.5, mats.limestone);
  addBox('facade_north_accent', -10, 4, 0.0, 9.5, -24.5, -23.9, mats.ochre);
  // Low west retaining wall framing sunlight without blocking oblique sun rays
  addBox('west_retaining_wall', -22.5, -21.0, 0.0, 2.2, -24, 16, mats.limestone);

  // Dark basalt reflecting water channel running through the underpass into the sunlit plaza
  addBox('channel_rim_w', -3.6, -3.35, 0.0, 0.12, -16, 11, mats.concreteDark);
  addBox('channel_rim_e', -1.85, -1.6, 0.0, 0.12, -16, 11, mats.concreteDark);
  addBox('channel_water', -3.35, -1.85, 0.02, 0.08, -16, 11, mats.waterStrip, false, true);

  // Grounded street bollards & benches
  for (const bz of [-10, -5, 0, 5, 10]) {
    addBox(`bollard_w_${bz}`, -4.6, -4.32, 0.0, 0.82, bz - 0.14, bz + 0.14, mats.bronze);
    // Skip east bollard at z=10 so it does not clip visually in front of bench_sun (z=7.2..9.8).
    if (bz !== 10) addBox(`bollard_e_${bz}`, 2.4, 2.68, 0.0, 0.82, bz - 0.14, bz + 0.14, mats.bronze);
  }
  const addBench = (name, x0, x1, z0, z1) => {
    addBox(`${name}_top`, x0, x1, 0.44, 0.52, z0, z1, mats.timber);
    addBox(`${name}_l`, x0 + 0.1, x0 + 0.25, 0.0, 0.44, z0 + 0.06, z1 - 0.06, mats.concreteDark);
    addBox(`${name}_r`, x1 - 0.25, x1 - 0.1, 0.0, 0.44, z0 + 0.06, z1 - 0.06, mats.concreteDark);
  };
  addBench('bench_shade', 3.4, 4.1, -3.0, -0.4);
  addBench('bench_sun', 3.4, 4.1, 7.2, 9.8);

  // Shaded brushed-steel & brass sculpture under the viaduct (dressed plinth)
  addBox('under_plinth', 0.2, 1.5, 0.05, 1.05, -2.6, -1.3, mats.concreteDark);
  dressPlinth(addBox, 'under_plinth', 0.2, 1.5, 1.1, -2.6, -1.3, mats.limestone, mats.bronze, 0.05, 0.05);
  const underBrass = new THREE.Mesh(new THREE.SphereGeometry(0.45, 36, 28), mats.brass);
  underBrass.name = 'underpass_brass_orb';
  underBrass.position.set(0.85, 1.55, -1.95);
  underBrass.castShadow = underBrass.receiveShadow = true;
  scene.add(underBrass);

  // Sunlit outdoor bronze/steel totem outside the viaduct (dressed plinth)
  addBox('sun_totem_base', 0.25, 1.35, 0.05, 1.1, 7.4, 8.5, mats.limestone);
  dressPlinth(addBox, 'sun_totem_base', 0.25, 1.35, 1.15, 7.4, 8.5, mats.concreteDark, mats.bronze, 0.05, 0.05);
  const sunSteel = new THREE.Mesh(new THREE.SphereGeometry(0.40, 36, 28), mats.steel);
  sunSteel.name = 'sunlit_steel_orb';
  sunSteel.position.set(0.80, 1.55, 7.95);
  sunSteel.castShadow = sunSteel.receiveShadow = true;
  scene.add(sunSteel);

  return { scene, camera, managed: true };
}
