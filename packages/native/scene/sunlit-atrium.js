// Procedural double-height sunlit atrium & terrace scene for multi-cascade DDGI, SSR, and AAA lighting benchmarks.
// Zero external assets; Node-safe seeded DataTextures; thick solid walls (>= 0.45 m) with shadowSide = FrontSide.
// Tests 3D multi-story indirect bounce (mezzanine overhang + shaded reading nook), clerestory light shafts,
// terracotta multi-bounce color bleed, grounded furniture contact shadows, indoor vs outdoor metallic reflections,
// and honed basalt reflecting pool.
import * as THREE from 'three/webgpu';
import { skyGround, sceneCamera } from './skyGround.js';
import { makeAshlarNormal, makePlankNormal, makePlasterNormal, makePaverNormal, makeWaterRippleNormal, dressPlinth } from './proceduralDetail.js';

export const SIZE = { width: 1280, height: 720 };
const SUN_ANGULAR_SIZE = 0.7; // degrees, soft solar disc penumbra

// Late-afternoon warm oblique sunlight slicing through the -X clerestory louvers onto the terracotta wall and floor
const SUN_DIR = new THREE.Vector3(-0.84, 0.46, 0.29).normalize();

export const CAMERAS = {
  atrium: { pos: [0.95, 1.85, 3.65], target: [-1.45, 1.85, -2.55], fov: 56 },
  mezzanine: { pos: [4.25, 4.75, 2.85], target: [-3.2, 2.25, -1.85], fov: 58 },
  terrace: { pos: [-13.6, 2.25, 4.15], target: [-1.2, 2.15, -1.45], fov: 54 },
};

function makeSeeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/** Seeded travertine ashlar stone albedo + subtle mortar seams (sRGB DataTexture). */
function makeTravertineTexture(repeatX = 3, repeatY = 2) {
  const W = 256, H = 256, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(7013);
  const rows = 6, cols = 4, rh = H / rows, cw = W / cols;
  const blockTone = [];
  for (let i = 0; i < rows * cols; i++) blockTone.push(0.91 + rnd() * 0.14);
  for (let y = 0; y < H; y++) {
    const r = Math.floor(y / rh), ly = y % rh;
    const seamY = ly < 2;
    const stagger = (r % 2) * (cw * 0.5);
    for (let x = 0; x < W; x++) {
      const xs = (x + stagger) % W;
      const c = Math.floor(xs / cw), lx = xs % cw;
      const seamX = lx < 2;
      const tone = blockTone[(r * cols + c) % blockTone.length];
      const vein = Math.sin(y * 0.42 + Math.sin(x * 0.08 + r) * 2.1) * 0.025 + (rnd() - 0.5) * 0.018;
      const s = seamY || seamX ? 0.72 : tone + vein;
      const i = (y * W + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(218 * s)));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(207 * s)));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(188 * s)));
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

/** Seeded warm oak plank floor texture (sRGB DataTexture). */
function makeOakPlankTexture(repeatX = 4, repeatY = 4) {
  const W = 256, H = 256, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(3347);
  const planks = 10, ph = H / planks;
  const tones = Array.from({ length: planks }, () => 0.84 + rnd() * 0.24);
  for (let y = 0; y < H; y++) {
    const p = Math.floor(y / ph), ly = y % ph;
    const joint = (p * 83 + 41) % W;
    for (let x = 0; x < W; x++) {
      const seam = ly === 0 || Math.abs(x - joint) <= 1;
      const grain = Math.sin(x * 0.08 + p * 1.9 + Math.sin(y * 0.35) * 1.2) * 0.04 + (rnd() - 0.5) * 0.015;
      const s = seam ? 0.54 : tones[p] + grain;
      const i = (y * W + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(168 * s)));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(126 * s)));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(86 * s)));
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

/** Seeded roughness variation map (linear DataTexture). */
function makeRoughnessMap(base = 0.82, amp = 0.14, seed = 8821) {
  const W = 128, H = 128, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(seed);
  for (let i = 0; i < W * H; i++) {
    const v = Math.min(255, Math.max(0, Math.round((base + (rnd() - 0.5) * amp) * 255)));
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v;
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 3);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function build(opts = {}) {
  const scene = new THREE.Scene();
  scene.background = scene.environment = skyGround(0x8abce9, 0xcab092, 1.0);
  scene.userData.sunAngularSize = SUN_ANGULAR_SIZE;

  const camSpec = sceneCamera(CAMERAS, opts.cam, 'SA_CAM', 'atrium');
  const camera = new THREE.PerspectiveCamera(camSpec.fov, SIZE.width / SIZE.height, 0.05, 180);
  camera.position.set(...camSpec.pos);
  camera.lookAt(...camSpec.target);
  camera.updateMatrixWorld();

  // Warm key sunlight slicing diagonally through the -X clerestory and pergola louvers
  const sun = new THREE.DirectionalLight(0xfff0d2, 16.5);
  sun.name = 'sun';
  sun.position.copy(SUN_DIR).multiplyScalar(22);
  sun.target.position.set(-1.5, 1.2, -1.0);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 2;
  sun.shadow.camera.far = 52;
  sun.shadow.camera.left = -13;
  sun.shadow.camera.right = 13;
  sun.shadow.camera.top = 13;
  sun.shadow.camera.bottom = -13;
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.02;
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(sun, sun.target);

  // Materials with explicit FrontSide shadow casting on thick solid architecture
  const travTex = makeTravertineTexture(3, 2);
  const travFloorTex = makeTravertineTexture(5, 4);
  const oakTex = makeOakPlankTexture(4, 4);
  const plasterRough = makeRoughnessMap(0.86, 0.12, 5501);
  const floorRough = makeRoughnessMap(0.46, 0.16, 6113);
  const ashlarNorm = makeAshlarNormal(3, 2, 3.0, 7013);
  const ashlarFloorNorm = makeAshlarNormal(5, 4, 2.4, 7013);
  const oakNorm = makePlankNormal(4, 4, 10, 2.4, 3347);
  const plasterNorm = makePlasterNormal(3, 3, 1.35, 5501);
  const paverNorm = makePaverNormal(6, 6, 3.0, 7723);
  const waterNorm = makeWaterRippleNormal(3, 3, 0.55);

  const mats = {
    travertine: new THREE.MeshStandardMaterial({ map: travTex, roughness: 1.0, roughnessMap: plasterRough, normalMap: ashlarNorm, normalScale: new THREE.Vector2(0.75, 0.75), metalness: 0.0 }),
    travertineFloor: new THREE.MeshStandardMaterial({ map: travFloorTex, roughness: 1.0, roughnessMap: floorRough, normalMap: ashlarFloorNorm, normalScale: new THREE.Vector2(0.55, 0.55), metalness: 0.08 }),
    travertineDark: new THREE.MeshStandardMaterial({ color: 0x9b9487, roughness: 0.88, normalMap: plasterNorm, normalScale: new THREE.Vector2(0.45, 0.45), metalness: 0.0 }),
    terracotta: new THREE.MeshStandardMaterial({ color: 0xc25835, roughness: 0.86, normalMap: plasterNorm, normalScale: new THREE.Vector2(0.65, 0.65), metalness: 0.0 }),
    terracottaPave: new THREE.MeshStandardMaterial({ color: 0xb67152, roughness: 0.88, normalMap: paverNorm, normalScale: new THREE.Vector2(0.7, 0.7), metalness: 0.0 }),
    oak: new THREE.MeshStandardMaterial({ map: oakTex, roughness: 0.46, normalMap: oakNorm, normalScale: new THREE.Vector2(0.55, 0.55), metalness: 0.0 }),
    walnut: new THREE.MeshStandardMaterial({ color: 0x4b3526, roughness: 0.42, normalMap: oakNorm, normalScale: new THREE.Vector2(0.3, 0.3), metalness: 0.0 }),
    timberBeam: new THREE.MeshStandardMaterial({ color: 0x3f2d21, roughness: 0.72, metalness: 0.0 }),
    linen: new THREE.MeshStandardMaterial({ color: 0xd9d1c3, roughness: 0.94, metalness: 0.0 }),
    rug: new THREE.MeshStandardMaterial({ color: 0x4d5963, roughness: 0.96, metalness: 0.0 }),
    brass: new THREE.MeshStandardMaterial({ color: 0xdfb766, roughness: 0.18, metalness: 0.94 }),
    bronze: new THREE.MeshStandardMaterial({ color: 0x3d352e, roughness: 0.28, metalness: 0.88 }),
    basalt: new THREE.MeshStandardMaterial({ color: 0x26282c, roughness: 0.16, metalness: 0.12 }),
    poolWater: new THREE.MeshStandardMaterial({ color: 0x24343c, roughness: 0.06, normalMap: waterNorm, normalScale: new THREE.Vector2(0.35, 0.35), metalness: 0.38 }),
    glazedVase: new THREE.MeshStandardMaterial({ color: 0x246a76, roughness: 0.08, metalness: 0.0 }),
    ceramic: new THREE.MeshStandardMaterial({ color: 0xe3ddd0, roughness: 0.74, metalness: 0.0 }),
    bookRed: new THREE.MeshStandardMaterial({ color: 0x8a2c26, roughness: 0.84, metalness: 0.0 }),
    bookGold: new THREE.MeshStandardMaterial({ color: 0xc2984b, roughness: 0.78, metalness: 0.0 }),
    lampShade: new THREE.MeshStandardMaterial({ color: 0xfff0d4, emissive: 0xffb366, emissiveIntensity: 2.2, roughness: 0.82 }),
    foliage: new THREE.MeshStandardMaterial({ color: 0x375938, roughness: 0.82, metalness: 0.0 }),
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

  // ---- Outer ground & sunlit courtyard terrace (no overlap at x = -6.45)
  addBox('terrace_ground', -18.5, -6.45, -0.4, 0.0, -6.5, 6.0, mats.terracottaPave, false, true);
  addBox('terrace_horizon', -50.0, 50.0, -0.45, -0.02, -50.0, 50.0, mats.terracottaPave, false, true);

  // Dark honed basalt reflecting pool on the terrace
  addBox('pool_rim_n', -11.7, -7.6, 0.0, 0.14, 0.42, 0.62, mats.travertineDark);
  addBox('pool_rim_s', -11.7, -7.6, 0.0, 0.14, 3.58, 3.78, mats.travertineDark);
  addBox('pool_rim_w', -11.7, -11.5, 0.0, 0.14, 0.62, 3.58, mats.travertineDark);
  addBox('pool_rim_e', -7.8, -7.6, 0.0, 0.14, 0.62, 3.58, mats.travertineDark);
  addBox('pool_surface', -11.5, -7.8, 0.02, 0.09, 0.62, 3.58, mats.poolWater, false, true);

  // Outdoor brass sculpture & terracotta planter
  addBox('ext_plinth', -9.15, -8.45, 0.0, 0.88, -1.95, -1.25, mats.travertineDark);
  const extOrb = new THREE.Mesh(new THREE.SphereGeometry(0.28, 32, 24), mats.brass);
  extOrb.name = 'ext_brass_orb';
  extOrb.position.set(-8.8, 1.16, -1.6);
  extOrb.castShadow = extOrb.receiveShadow = true;
  scene.add(extOrb);
  addBox('ext_planter', -10.8, -9.6, 0.0, 0.62, -3.5, -2.3, mats.terracotta);
  addBox('ext_bush_1', -10.62, -9.78, 0.62, 1.48, -3.32, -2.48, mats.foliage);
  addBox('ext_bush_2', -10.48, -9.92, 1.48, 2.02, -3.18, -2.62, mats.foliage);

  // Terrace pergola louvers casting crisp shadows across the courtyard opening
  addBox('pergola_post_nw', -11.75, -11.4, 0.0, 5.4, -4.35, -4.0, mats.travertine);
  addBox('pergola_post_sw', -11.75, -11.4, 0.0, 5.4, 3.8, 4.15, mats.travertine);
  addBox('pergola_beam_w', -11.8, -11.35, 5.4, 5.68, -4.45, 4.25, mats.timberBeam);
  for (let i = 0; i < 9; i++) {
    const z = -3.8 + i * 0.94;
    addBox(`pergola_louver_${i}`, -11.55, -6.45, 5.45, 5.66, z - 0.09, z + 0.09, mats.timberBeam);
  }

  // ---- Main double-height atrium shell (thick solid walls >= 0.45 m)
  addBox('atrium_floor', -6.45, 6.45, -0.4, 0.0, -5.95, 4.95, mats.travertineFloor, false, true);
  addBox('atrium_roof', -6.45, 6.45, 6.4, 6.88, -5.95, 4.95, mats.travertine);
  addBox('wall_north', -6.45, 6.45, 0.0, 6.4, -5.95, -5.5, mats.travertine);
  addBox('wall_south', -6.45, 6.45, 0.0, 6.4, 4.5, 4.95, mats.travertine);
  addBox('wall_east', 6.0, 6.45, 0.0, 6.4, -5.5, 4.5, mats.travertine);

  // West clerestory window wall (-X) with architectural piers, mullions, and transom
  addBox('wall_west_n', -6.45, -6.0, 0.0, 6.4, -5.5, -4.2, mats.travertine);
  addBox('wall_west_s', -6.45, -6.0, 0.0, 6.4, 3.2, 4.5, mats.travertine);
  addBox('wall_west_lintel', -6.45, -6.0, 5.65, 6.4, -4.2, 3.2, mats.travertine);
  addBox('mullion_v1', -6.38, -6.06, 0.0, 5.65, -1.85, -1.55, mats.bronze);
  addBox('mullion_v2', -6.38, -6.06, 0.0, 5.65, 0.65, 0.95, mats.bronze);
  addBox('transom_h1', -6.38, -6.06, 3.05, 3.25, -4.2, 3.2, mats.bronze);

  // Terracotta feature wall on the sunlit north side with slim bronze shadow-reveal side trims
  addBox('terracotta_feature', -5.65, -2.05, 0.0, 6.38, -5.5, -5.36, mats.terracotta);
  addBox('terracotta_trim_l', -5.71, -5.65, 0.0, 6.38, -5.5, -5.32, mats.bronze);
  addBox('terracotta_trim_r', -2.05, -1.99, 0.0, 6.38, -5.5, -5.32, mats.bronze);

  // Coffered timber ceiling beams across the double-height atrium
  for (let i = 0; i < 4; i++) {
    const z = -3.8 + i * 2.35;
    addBox(`ceil_beam_${i}`, -6.0, 6.0, 6.02, 6.4, z - 0.14, z + 0.14, mats.timberBeam);
  }

  // ---- Second-floor cantilevered mezzanine gallery (true 3D multi-story lighting test!)
  addBox('mezz_slab', 1.45, 6.0, 2.92, 3.24, -5.5, 4.5, mats.travertine);
  addBox('mezz_oak_top', 1.45, 6.0, 3.24, 3.28, -5.5, 4.5, mats.oak, false, true);
  addBox('mezz_divider_n', 1.45, 1.72, 0.0, 2.92, -5.5, -2.35, mats.travertine);
  addBox('mezz_rail_top', 1.48, 1.56, 4.18, 4.25, -5.45, 4.45, mats.bronze);
  for (let z = -5.1; z <= 4.3; z += 0.55) {
    addBox(`mezz_baluster_${z.toFixed(2)}`, 1.50, 1.54, 3.28, 4.18, z - 0.02, z + 0.02, mats.bronze);
  }
  // Mezzanine bookshelf backdrop & warm oak credenza
  addBox('mezz_credenza', 4.85, 5.95, 3.28, 4.12, -4.6, -1.8, mats.walnut);
  addBox('mezz_accent_vase', 5.2, 5.42, 4.12, 4.55, -3.4, -3.18, mats.glazedVase);

  // ---- Ground-floor reading nook under mezzanine overhang (shaded, warm practical sconce!)
  addBox('nook_oak_floor', 1.45, 6.0, 0.0, 0.02, -5.5, 4.5, mats.oak, false, true);
  addBox('nook_sofa_base', 3.45, 4.45, 0.02, 0.42, -3.2, -0.8, mats.linen);
  addBox('nook_sofa_back', 4.22, 4.48, 0.42, 0.88, -3.2, -0.8, mats.linen);
  addBox('nook_sofa_arm_n', 3.45, 4.45, 0.42, 0.68, -3.2, -2.98, mats.linen);
  addBox('nook_sofa_arm_s', 3.45, 4.45, 0.42, 0.68, -1.02, -0.8, mats.linen);
  addBox('nook_sconce_shade', 5.76, 5.98, 2.02, 2.34, -2.18, -1.82, mats.lampShade, false, false);
  addBox('nook_sconce_bracket', 5.84, 6.0, 1.88, 2.02, -2.06, -1.94, mats.bronze);
  const nookLight = new THREE.PointLight(0xffb468, 22.0, 12.0, 2);
  nookLight.name = 'nook_sconce_light';
  nookLight.position.set(5.55, 2.15, -2.0);
  nookLight.castShadow = true;
  nookLight.shadow.mapSize.set(512, 512);
  nookLight.shadow.bias = -0.002;
  scene.add(nookLight);

  // ---- Central atrium hero grouping (grounded contact shadows + specular/diffuse hierarchy)
  addBox('atrium_rug', -3.7, 0.35, 0.0, 0.022, -2.35, 1.25, mats.rug, false, true);
  // Low walnut coffee table with 4 crisp legs flush on rug
  const tx = -1.65, tz = -0.55, tw = 1.95, td = 1.05, topY = 0.48, thick = 0.055;
  addBox('coffee_top', tx - tw / 2, tx + tw / 2, topY - thick, topY, tz - td / 2, tz + td / 2, mats.walnut);
  for (const [dx, dz] of [[-0.86, -0.42], [0.86, -0.42], [-0.86, 0.42], [0.86, 0.42]]) {
    addBox(`coffee_leg_${dx}_${dz}`, tx + dx - 0.04, tx + dx + 0.04, 0.022, topY - thick, tz + dz - 0.04, tz + dz + 0.04, mats.timberBeam);
  }
  const vase = new THREE.Mesh(new THREE.CylinderGeometry(0.095, 0.12, 0.36, 24), mats.glazedVase);
  vase.name = 'atrium_vase';
  vase.position.set(tx - 0.48, topY + 0.18, tz - 0.12);
  vase.castShadow = vase.receiveShadow = true;
  scene.add(vase);
  const bowl = new THREE.Mesh(new THREE.CylinderGeometry(0.14, 0.09, 0.12, 24), mats.ceramic);
  bowl.name = 'atrium_bowl';
  bowl.position.set(tx + 0.38, topY + 0.06, tz + 0.16);
  bowl.castShadow = bowl.receiveShadow = true;
  scene.add(bowl);
  addBox('book_1', tx + 0.04, tx + 0.36, topY, topY + 0.042, tz - 0.28, tz - 0.02, mats.bookRed);
  addBox('book_2', tx + 0.08, tx + 0.32, topY + 0.042, topY + 0.078, tz - 0.24, tz - 0.06, mats.bookGold);

  // Indoor material reference spheres in shaded zone (brushed brass + honed basalt) on dressed plinths
  addBox('hero_plinth_a', -0.75, 0.05, 0.045, 0.855, -4.15, -3.35, mats.travertineDark);
  dressPlinth(addBox, 'hero_plinth_a', -0.75, 0.05, 0.90, -4.15, -3.35, mats.travertine, mats.bronze);
  const inBrass = new THREE.Mesh(new THREE.SphereGeometry(0.25, 32, 24), mats.brass);
  inBrass.name = 'indoor_brass_orb';
  inBrass.position.set(-0.35, 1.15, -3.75);
  inBrass.castShadow = inBrass.receiveShadow = true;
  scene.add(inBrass);

  addBox('hero_plinth_b', 0.20, 0.88, 0.04, 0.64, -4.10, -3.42, mats.travertine);
  dressPlinth(addBox, 'hero_plinth_b', 0.20, 0.88, 0.68, -4.10, -3.42, mats.travertineDark, mats.bronze, 0.04, 0.04);
  const inBasalt = new THREE.Mesh(new THREE.SphereGeometry(0.20, 28, 20), mats.basalt);
  inBasalt.name = 'indoor_basalt_orb';
  inBasalt.position.set(0.54, 0.88, -3.76);
  inBasalt.castShadow = inBasalt.receiveShadow = true;
  scene.add(inBasalt);

  return { scene, camera, managed: true };
}
