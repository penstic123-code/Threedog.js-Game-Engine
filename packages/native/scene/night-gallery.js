// Procedural zero-sun night gallery & cyber corridor scene for multi-local-light DDGI,
// opposing warm/cool emissive bounce, low-light leak checks, and wet/honed floor SSR reflections.
// Zero external assets; Node-safe seeded DataTextures; thick solid walls (>= 0.45 m) with shadowSide = FrontSide.
import * as THREE from 'three/webgpu';
import { skyGround, sceneCamera } from './skyGround.js';
import { makeTerrazzoRippleNormal, makeConcreteNormal, makePlasterNormal, dressPlinth } from './proceduralDetail.js';

export const SIZE = { width: 1280, height: 720 };

export const CAMERAS = {
  corridor: { pos: [0.0, 1.65, 6.2], target: [0.0, 1.45, -5.0], fov: 56 },
  lounge: { pos: [-3.1, 1.55, 1.2], target: [1.8, 1.35, -3.2], fov: 58 },
};

function makeSeeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/** Seeded dark honed terrazzo / damp slate floor albedo (sRGB DataTexture). */
function makeTerrazzoAlbedo(repeatX = 4, repeatY = 8) {
  const W = 256, H = 256, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(4409);
  for (let y = 0; y < H; y++) {
    const seamY = y % 128 < 2;
    for (let x = 0; x < W; x++) {
      const seamX = x % 128 < 2;
      const chip = rnd() > 0.94 ? 26 + rnd() * 24 : 0;
      const base = seamY || seamX ? 18 : 30 + (rnd() - 0.5) * 6 + chip;
      const i = (y * W + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(base * 0.95)));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(base * 1.00)));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(base * 1.08)));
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

/** Seeded damp floor roughness map (~0.08..0.32) for crisp SSR + specular variation (linear). */
function makeWetFloorRoughness(repeatX = 4, repeatY = 8) {
  const W = 256, H = 256, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(6217);
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const u = (x / W) * Math.PI * 2;
      const v = (y / H) * Math.PI * 2;
      const puddle = Math.sin(u * 2.0 + Math.cos(v * 3.0) * 0.8) * 0.5 + 0.5;
      const r = 0.08 + puddle * 0.22 + (rnd() - 0.5) * 0.03;
      const byte = Math.min(255, Math.max(12, Math.round(r * 255)));
      const i = (y * W + x) * 4;
      data[i] = data[i + 1] = data[i + 2] = byte;
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(repeatX, repeatY);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

/** Seeded board-formed architectural concrete albedo (sRGB DataTexture). */
function makeConcreteAlbedo(repeatX = 4, repeatY = 2) {
  const W = 256, H = 256, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(9181);
  const panels = 4, pw = W / panels;
  const tones = Array.from({ length: panels }, () => 0.90 + rnd() * 0.16);
  for (let y = 0; y < H; y++) {
    const hSeam = y % 128 === 0;
    for (let x = 0; x < W; x++) {
      const p = Math.floor(x / pw);
      const vSeam = x % pw === 0;
      const fine = (rnd() - 0.5) * 0.04;
      const s = hSeam || vSeam ? 0.68 : tones[p] + fine;
      const i = (y * W + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(138 * s)));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(136 * s)));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(134 * s)));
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
  // Dark night sky: NO directional sun anywhere in this scene.
  scene.background = scene.environment = skyGround(0x060b16, 0x050608, 0.25);

  const camSpec = sceneCamera(CAMERAS, opts.cam, 'NG_CAM', 'corridor');
  const camera = new THREE.PerspectiveCamera(camSpec.fov, SIZE.width / SIZE.height, 0.05, 120);
  camera.position.set(...camSpec.pos);
  camera.lookAt(...camSpec.target);
  camera.updateMatrixWorld();

  const floorTex = makeTerrazzoAlbedo(4, 8);
  const floorRough = makeWetFloorRoughness(4, 8);
  const concTex = makeConcreteAlbedo(4, 2);
  const floorNorm = makeTerrazzoRippleNormal(4, 8, 1.85, 4409);
  const concNorm = makeConcreteNormal(4, 2, 2.6, 9181);
  const plasterNorm = makePlasterNormal(3, 2, 1.25, 5501);

  const mats = {
    floor: new THREE.MeshStandardMaterial({ map: floorTex, roughness: 1.0, roughnessMap: floorRough, normalMap: floorNorm, normalScale: new THREE.Vector2(0.45, 0.45), metalness: 0.24 }),
    concrete: new THREE.MeshStandardMaterial({ map: concTex, roughness: 0.86, normalMap: concNorm, normalScale: new THREE.Vector2(0.65, 0.65), metalness: 0.0 }),
    plasterWarm: new THREE.MeshStandardMaterial({ color: 0xc9c2b8, roughness: 0.88, normalMap: plasterNorm, normalScale: new THREE.Vector2(0.45, 0.45), metalness: 0.0 }),
    crimson: new THREE.MeshStandardMaterial({ color: 0x9b2c2a, roughness: 0.82, normalMap: plasterNorm, normalScale: new THREE.Vector2(0.55, 0.55), metalness: 0.0 }),
    walnut: new THREE.MeshStandardMaterial({ color: 0x4b3526, roughness: 0.46, metalness: 0.0 }),
    bronze: new THREE.MeshStandardMaterial({ color: 0x352f29, roughness: 0.24, metalness: 0.90 }),
    brass: new THREE.MeshStandardMaterial({ color: 0xdcb464, roughness: 0.16, metalness: 0.96 }),
    obsidian: new THREE.MeshStandardMaterial({ color: 0x16181c, roughness: 0.08, metalness: 0.18 }),
    cyanPanel: new THREE.MeshStandardMaterial({ color: 0x154448, emissive: 0x2de2e6, emissiveIntensity: 6.0, roughness: 0.2 }),
    amberPanel: new THREE.MeshStandardMaterial({ color: 0x4a2a10, emissive: 0xff8a2b, emissiveIntensity: 5.5, roughness: 0.2 }),
    tungstenShade: new THREE.MeshStandardMaterial({ color: 0xfff0d4, emissive: 0xffa95c, emissiveIntensity: 3.2, roughness: 0.78 }),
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

  // Enclosed museum gallery shell: x in [-4.5, 4.5], y in [0, 4.4], z in [-8.5, 8.0], walls >= 0.45 m thick
  const T = 0.48;
  addBox('gallery_floor', -4.5 - T, 4.5 + T, -T, 0.0, -8.5 - T, 8.0 + T, mats.floor, false, true);
  addBox('gallery_ceiling', -4.5 - T, 4.5 + T, 4.4, 4.4 + T, -8.5 - T, 8.0 + T, mats.concrete);
  addBox('wall_west', -4.5 - T, -4.5, 0.0, 4.4, -8.5 - T, 8.0 + T, mats.concrete);
  addBox('wall_east', 4.5, 4.5 + T, 0.0, 4.4, -8.5 - T, 8.0 + T, mats.concrete);
  addBox('wall_north_end', -4.5 - T, 4.5 + T, 0.0, 4.4, -8.5 - T, -8.5, mats.plasterWarm);
  addBox('wall_south_back', -4.5 - T, 4.5 + T, 0.0, 4.4, 8.0, 8.0 + T, mats.concrete);

  // Architectural ceiling baffles & side pilasters for rich shadow rhythm
  for (let z = -6.0; z <= 5.0; z += 2.75) {
    addBox(`baffle_${z.toFixed(2)}`, -4.5, 4.5, 4.02, 4.4, z - 0.14, z + 0.14, mats.bronze);
  }
  for (const z of [-4.2, -0.4, 3.2]) {
    addBox(`pilaster_w_${z}`, -4.5, -3.95, 0.0, 4.02, z - 0.24, z + 0.24, mats.plasterWarm);
    addBox(`pilaster_e_${z}`, 3.95, 4.5, 0.0, 4.02, z - 0.24, z + 0.24, mats.plasterWarm);
  }

  // Crimson sculpture niche at the far north end (warm tungsten key)
  addBox('niche_back_crimson', -2.2, 2.2, 0.0, 3.9, -8.5, -8.25, mats.crimson);
  addBox('niche_frame_l', -2.65, -2.2, 0.0, 4.02, -8.5, -7.7, mats.bronze);
  addBox('niche_frame_r', 2.2, 2.65, 0.0, 4.02, -8.5, -7.7, mats.bronze);

  // Hero plinths & metallic/obsidian reference spheres (dressed with recessed bronze toe-kicks & stepped caps)
  addBox('hero_plinth_center', -0.55, 0.55, 0.045, 1.005, -6.7, -5.6, mats.plasterWarm);
  dressPlinth(addBox, 'hero_plinth_center', -0.55, 0.55, 1.05, -6.7, -5.6, mats.concrete, mats.bronze);
  const brassHero = new THREE.Mesh(new THREE.SphereGeometry(0.38, 36, 28), mats.brass);
  brassHero.name = 'hero_brass_sphere';
  brassHero.position.set(0.0, 1.43, -6.15);
  brassHero.castShadow = brassHero.receiveShadow = true;
  scene.add(brassHero);

  addBox('plinth_west_dark', -2.45, -1.75, 0.04, 0.81, -3.2, -2.5, mats.plasterWarm);
  dressPlinth(addBox, 'plinth_west_dark', -2.45, -1.75, 0.85, -3.2, -2.5, mats.concrete, mats.bronze, 0.04, 0.04);
  const obsidianOrb = new THREE.Mesh(new THREE.SphereGeometry(0.28, 32, 24), mats.obsidian);
  obsidianOrb.name = 'west_obsidian_sphere';
  obsidianOrb.position.set(-2.10, 1.13, -2.85);
  obsidianOrb.castShadow = obsidianOrb.receiveShadow = true;
  scene.add(obsidianOrb);

  addBox('plinth_east_brass', 1.75, 2.45, 0.04, 0.81, -3.2, -2.5, mats.plasterWarm);
  dressPlinth(addBox, 'plinth_east_brass', 1.75, 2.45, 0.85, -3.2, -2.5, mats.concrete, mats.bronze, 0.04, 0.04);
  const eastBrass = new THREE.Mesh(new THREE.SphereGeometry(0.26, 32, 24), mats.brass);
  eastBrass.name = 'east_brass_sphere';
  eastBrass.position.set(2.10, 1.11, -2.85);
  eastBrass.castShadow = eastBrass.receiveShadow = true;
  scene.add(eastBrass);

  // Opposing emissive lightboxes (cyan on west, warm amber on east)
  addBox('cyan_frame', -4.5, -4.32, 0.72, 3.08, -3.7, -0.9, mats.bronze);
  addBox('cyan_panel', -4.32, -4.24, 0.84, 2.96, -3.56, -1.04, mats.cyanPanel, false, false);

  addBox('amber_frame', 4.32, 4.5, 0.72, 3.08, -3.7, -0.9, mats.bronze);
  addBox('amber_panel', 4.24, 4.32, 0.84, 2.96, -3.56, -1.04, mats.amberPanel, false, false);

  // Grounded gallery benches & dark bronze stanchion rails flush on the floor
  const addBench = (name, x0, x1, z0, z1) => {
    addBox(`${name}_seat`, x0, x1, 0.42, 0.50, z0, z1, mats.walnut);
    addBox(`${name}_leg_a`, x0 + 0.08, x0 + 0.16, 0.0, 0.42, z0 + 0.08, z1 - 0.08, mats.bronze);
    addBox(`${name}_leg_b`, x1 - 0.16, x1 - 0.08, 0.0, 0.42, z0 + 0.08, z1 - 0.08, mats.bronze);
  };
  addBench('bench_fore_w', -2.6, -1.1, 0.6, 1.25);
  addBench('bench_fore_e', 1.1, 2.6, 0.6, 1.25);
  addBox('rail_low_n', -1.8, 1.8, 0.72, 0.78, -5.05, -4.99, mats.bronze);
  addBox('rail_post_l', -1.8, -1.73, 0.0, 0.78, -5.06, -4.98, mats.bronze);
  addBox('rail_post_r', 1.73, 1.8, 0.0, 0.78, -5.06, -4.98, mats.bronze);

  // Suspended warm tungsten pendant fixture over the hero plinth
  addBox('pendant_rod', -0.02, 0.02, 3.05, 4.4, -6.17, -6.13, mats.bronze, false, false);
  addBox('pendant_shade', -0.34, 0.34, 2.86, 3.06, -6.49, -5.81, mats.tungstenShade, false, false);

  // Local lights (strictly zero directional sun)
  const nicheLight = new THREE.PointLight(0xffa95c, 26.0, 14.0, 2);
  nicheLight.name = 'niche_tungsten';
  nicheLight.position.set(0.0, 2.75, -5.9);
  nicheLight.castShadow = true;
  nicheLight.shadow.mapSize.set(512, 512);
  nicheLight.shadow.bias = -0.002;
  scene.add(nicheLight);

  const cyanLight = new THREE.PointLight(0x38d8e8, 18.0, 12.0, 2);
  cyanLight.name = 'cyan_fill';
  cyanLight.position.set(-3.65, 1.9, -2.3);
  cyanLight.castShadow = true;
  cyanLight.shadow.mapSize.set(512, 512);
  cyanLight.shadow.bias = -0.002;
  scene.add(cyanLight);

  const amberLight = new THREE.PointLight(0xff8e33, 18.0, 12.0, 2);
  amberLight.name = 'amber_fill';
  amberLight.position.set(3.65, 1.9, -2.3);
  amberLight.castShadow = true;
  amberLight.shadow.mapSize.set(512, 512);
  amberLight.shadow.bias = -0.002;
  scene.add(amberLight);

  const lobbyFill = new THREE.PointLight(0xffcfa0, 10.0, 11.0, 2);
  lobbyFill.name = 'lobby_practical';
  lobbyFill.position.set(0.0, 3.7, 2.2);
  lobbyFill.castShadow = false;
  scene.add(lobbyFill);

  return { scene, camera, managed: true };
}
