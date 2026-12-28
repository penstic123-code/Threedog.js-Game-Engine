// Procedural courtyard gallery hall scene for lighting, GI, shadow and specular diagnostics.
// Zero external assets; seeded procedural textures run identically in Node and browsers.
// Geometry: solid thick walls (>= 0.35 m), tall colonnaded -X opening onto a sunlit terracotta courtyard,
// coffered ceiling beams, partial divider wall forming a deep shadowed alcove, oak reading table & chairs,
// brushed brass / dark bronze indoor metals and glazed ceramic vessel for specular leak checks.
import * as THREE from 'three/webgpu';
import { skyGround, sceneCamera } from './skyGround.js';
import { makePlankNormal, makePlasterNormal, makePaverNormal, dressPlinth } from './proceduralDetail.js';

export const SIZE = { width: 1280, height: 720 };
const SUN_ANGULAR_SIZE = 0.8; // degrees, soft solar disc penumbra for ray shadows

// Oblique warm daylight shining from -X/+Z courtyard through the tall colonnade onto the table, floor and plinth
const SUN_DIR = new THREE.Vector3(-0.86, 0.44, 0.26).normalize();
const SUN_DIR_ALT = new THREE.Vector3(-0.78, 0.24, 0.58).normalize();
const _sunDir = new THREE.Vector3();

export const CAMERAS = {
  hall: { pos: [3.25, 1.72, 2.95], target: [-1.85, 1.22, -0.85], fov: 56 },
  exterior: { pos: [-11.8, 2.15, 4.8], target: [-3.5, 1.45, -1.6], fov: 54 },
  transition: { pos: [-5.2, 1.68, 2.55], target: [0.6, 1.35, -2.1], fov: 58 },
  alcove: { pos: [1.85, 1.55, 1.65], target: [2.55, 1.35, -3.6], fov: 54 },
};

// Shared probe coordinates for quantitative GI readAt transects (low tier: s = 1.5 m, B = 6 m, shift = 0.75 m -> brick seam at 0.75 m)
export const PROBE_POINTS = {
  backWallZ: -4.45,
  backWallNormal: [0, 0, 1],
  dividerWallX: 1.15,
  dividerWallNormal: [-1, 0, 0],
  ceilingY: 3.78,
  floorY: 0.01,
  alcovePoint: [2.55, 1.35, -4.42],
  nearWindowFloor: [-3.1, 0.01, 0.0],
  midFloorShade: [0.4, 0.01, -2.6],
  underTableFloor: [-1.15, 0.01, -0.25],
};

function makeSeeded(seed) {
  let s = seed >>> 0;
  return () => ((s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 4294967296);
}

/** Procedural oak plank albedo texture (Node-safe DataTexture, sRGB). */
function makeOakTexture() {
  const W = 256, H = 256, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(4201);
  const planks = 8, ph = H / planks;
  const tones = [];
  for (let p = 0; p < planks; p++) tones.push(0.88 + rnd() * 0.22);
  for (let y = 0; y < H; y++) {
    const p = Math.floor(y / ph), ly = y % ph;
    const seamY = ly === 0 || ly === ph - 1;
    const tone = tones[p];
    const joint = Math.floor(((p * 97 + 31) % W));
    for (let x = 0; x < W; x++) {
      const seamX = Math.abs(x - joint) <= 1;
      const grain = Math.sin(x * 0.09 + p * 2.3 + Math.sin(y * 0.35) * 1.4) * 0.045
        + Math.sin(y * 0.8 + p * 5.1) * 0.025;
      const shade = seamY || seamX ? 0.56 : tone + grain;
      const i = (y * W + x) * 4;
      data[i] = Math.min(255, Math.max(0, Math.round(176 * shade)));
      data[i + 1] = Math.min(255, Math.max(0, Math.round(132 * shade)));
      data[i + 2] = Math.min(255, Math.max(0, Math.round(92 * shade)));
      data[i + 3] = 255;
    }
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(3, 3);
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.needsUpdate = true;
  return tex;
}

/** Procedural subtle plaster roughness variation texture (linear, Node-safe). */
function makePlasterRoughness(base = 0.88, amp = 0.08) {
  const W = 128, H = 128, data = new Uint8Array(W * H * 4);
  const rnd = makeSeeded(9137);
  for (let i = 0; i < W * H; i++) {
    const v = Math.min(255, Math.max(0, Math.round((base + (rnd() - 0.5) * amp) * 255)));
    data[i * 4] = data[i * 4 + 1] = data[i * 4 + 2] = v;
    data[i * 4 + 3] = 255;
  }
  const tex = new THREE.DataTexture(data, W, H, THREE.RGBAFormat);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(2, 2);
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  return tex;
}

export function build(opts = {}) {
  const sunMove = !!opts.sunMove;
  const noLamp = !!opts.noLamp;
  const scene = new THREE.Scene();
  // Fallback sky when --physical-sky is not supplied; staticDaylight replaces both when enabled
  scene.background = scene.environment = skyGround(0x8ec0ec, 0xc8aa8c, 1.0);
  scene.userData.sunAngularSize = SUN_ANGULAR_SIZE;

  const camSpec = sceneCamera(CAMERAS, opts.cam, 'CH_CAM', 'hall');
  const camera = new THREE.PerspectiveCamera(camSpec.fov, SIZE.width / SIZE.height, 0.05, 160);
  camera.position.set(...camSpec.pos);
  camera.lookAt(...camSpec.target);
  camera.updateMatrixWorld();

  // Authored directional sunlight with tight frustum around the hall and courtyard opening
  const sun = new THREE.DirectionalLight(0xfff1d6, 15.0);
  sun.name = 'sun';
  sun.position.copy(SUN_DIR).multiplyScalar(18);
  sun.target.position.set(-1.0, 0.8, -0.5);
  sun.castShadow = true;
  sun.shadow.mapSize.set(2048, 2048);
  sun.shadow.camera.near = 2;
  sun.shadow.camera.far = 42;
  sun.shadow.camera.left = -9.5;
  sun.shadow.camera.right = 9.5;
  sun.shadow.camera.top = 9.5;
  sun.shadow.camera.bottom = -9.5;
  sun.shadow.bias = -0.0003;
  sun.shadow.normalBias = 0.02;
  sun.shadow.camera.updateProjectionMatrix();
  scene.add(sun, sun.target);

  // Materials
  const oakTex = makeOakTexture();
  const plasterRough = makePlasterRoughness(0.90, 0.07);
  const oakNormal = makePlankNormal(3, 3, 8, 2.5, 4201);
  const plasterNormal = makePlasterNormal(2, 2, 1.4, 9137);
  const paverNormal = makePaverNormal(6, 6, 3.0, 4299);
  const mats = {
    limestone: new THREE.MeshStandardMaterial({ color: 0xd8d3c8, roughness: 1.0, roughnessMap: plasterRough, normalMap: plasterNormal, normalScale: new THREE.Vector2(0.55, 0.55), metalness: 0.0 }),
    limestoneDark: new THREE.MeshStandardMaterial({ color: 0xb5afa3, roughness: 0.92, normalMap: plasterNormal, normalScale: new THREE.Vector2(0.45, 0.45), metalness: 0.0 }),
    terracotta: new THREE.MeshStandardMaterial({ color: 0xc25d3a, roughness: 0.88, normalMap: plasterNormal, normalScale: new THREE.Vector2(0.65, 0.65), metalness: 0.0 }),
    terracottaFloor: new THREE.MeshStandardMaterial({ color: 0xb96a48, roughness: 0.86, normalMap: paverNormal, normalScale: new THREE.Vector2(0.75, 0.75), metalness: 0.0 }),
    oakFloor: new THREE.MeshStandardMaterial({ map: oakTex, roughness: 0.52, normalMap: oakNormal, normalScale: new THREE.Vector2(0.65, 0.65), metalness: 0.0 }),
    oakFurniture: new THREE.MeshStandardMaterial({ color: 0x9c6e44, roughness: 0.46, normalMap: oakNormal, normalScale: new THREE.Vector2(0.35, 0.35), metalness: 0.0 }),
    darkTimber: new THREE.MeshStandardMaterial({ color: 0x4c3728, roughness: 0.72, metalness: 0.0 }),
    rug: new THREE.MeshStandardMaterial({ color: 0x566470, roughness: 0.96, metalness: 0.0 }),
    brass: new THREE.MeshStandardMaterial({ color: 0xd8b162, roughness: 0.20, metalness: 0.92 }),
    bronze: new THREE.MeshStandardMaterial({ color: 0x4f4338, roughness: 0.26, metalness: 0.88 }),
    glazedVase: new THREE.MeshStandardMaterial({ color: 0x2c6c78, roughness: 0.08, metalness: 0.0 }),
    bookRed: new THREE.MeshStandardMaterial({ color: 0x8f2d27, roughness: 0.85, metalness: 0.0 }),
    bookCream: new THREE.MeshStandardMaterial({ color: 0xe6decb, roughness: 0.90, metalness: 0.0 }),
    lampShade: new THREE.MeshStandardMaterial({ color: 0xfff0d4, emissive: 0xffb366, emissiveIntensity: 1.8, roughness: 0.82 }),
    ceramic: new THREE.MeshStandardMaterial({ color: 0xdfd8cb, roughness: 0.76, metalness: 0.0 }),
    foliage: new THREE.MeshStandardMaterial({ color: 0x3b5d3a, roughness: 0.82, metalness: 0.0 }),
  };

  // Cast shadows from sun-facing front faces on solid thick architecture to prevent Three.js BackSide shadow culling from leaking light through flush beam/wall/ceiling seams.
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

  const T = 0.35; // wall/slab thickness keeps backface leaks and shadow peter-panning out

  // ---- Interior gallery hall: x in [-4, 4], y in [0, 3.8], z in [-4.5, 3.5]
  addBox('floor_hall', -4 - T, 4 + T, -T, 0, -4.5 - T, 3.5 + T, mats.oakFloor);
  addBox('ceiling_hall', -4 - T, 4 + T, 3.8, 3.8 + T, -4.5 - T, 3.5 + T, mats.limestone);
  addBox('wall_east', 4.0, 4.0 + T, 0, 3.8, -4.5 - T, 3.5 + T, mats.limestone);
  addBox('wall_south_behind_cam', -4 - T, 4 + T, 0, 3.8, 3.5, 3.5 + T, mats.limestone);
  // North (-Z) wall: neutral limestone on alcove side, warm terracotta feature wall on the sunlit left-center bay
  addBox('wall_north_terracotta', -4.0, 1.15, 0, 3.8, -4.5 - T, -4.5, mats.terracotta);
  addBox('wall_north_alcove', 1.15, 4.0, 0, 3.8, -4.5 - T, -4.5, mats.limestone);

  // Partial divider wall creating the deep shadowed alcove (x in [1.15, 4.0], z in [-4.5, -1.85])
  addBox('wall_divider', 1.15, 1.48, 0, 3.8, -4.5, -1.85, mats.limestone);
  // Dark timber baseboard along interior walls
  addBox('base_north_l', -4.0, 1.15, 0, 0.14, -4.5, -4.46, mats.darkTimber);
  addBox('base_north_r', 1.48, 4.0, 0, 0.14, -4.5, -4.46, mats.darkTimber);
  addBox('base_divider', 1.11, 1.15, 0, 0.14, -4.5, -1.85, mats.darkTimber);

  // Coffered timber ceiling beams with wall corbel brackets
  for (const bz of [-3.2, -1.6, 0.0, 1.6, 3.0]) {
    addBox(`beam_${bz}`, -4.0, 4.0, 3.48, 3.8, bz - 0.10, bz + 0.10, mats.darkTimber);
    addBox(`beam_corbel_w_${bz}`, -4.0, -3.76, 3.30, 3.48, bz - 0.11, bz + 0.11, mats.darkTimber);
    addBox(`beam_corbel_e_${bz}`, 3.76, 4.0, 3.30, 3.48, bz - 0.11, bz + 0.11, mats.darkTimber);
  }

  // ---- West (-X) colonnaded window wall: opening z in [-2.35, 2.35], y in [0.28, 3.32]
  addBox('wall_west_sill', -4 - T, -4.0, 0, 0.28, -4.5 - T, 3.5 + T, mats.limestone);
  addBox('wall_west_lintel', -4 - T, -4.0, 3.32, 3.8, -4.5 - T, 3.5 + T, mats.limestone);
  addBox('wall_west_north_pier', -4 - T, -4.0, 0.28, 3.32, -4.5 - T, -2.35, mats.limestone);
  addBox('wall_west_south_pier', -4 - T, -4.0, 0.28, 3.32, 2.35, 3.5 + T, mats.limestone);
  // Stone mullions and transom bar (cast crisp geometric sun shafts onto the table & floor)
  addBox('mullion_n', -4 - T, -4.0, 0.28, 3.32, -0.84, -0.66, mats.limestoneDark);
  addBox('mullion_s', -4 - T, -4.0, 0.28, 3.32, 0.66, 0.84, mats.limestoneDark);
  addBox('transom', -4 - T, -4.0, 2.18, 2.34, -2.35, 2.35, mats.limestoneDark);
  addBox('window_ledge', -4 - T - 0.05, -3.90, 0.24, 0.30, -2.42, 2.42, mats.limestoneDark);

  // ---- Outdoor sunlit courtyard (outside -X opening)
  addBox('ground_courtyard', -28, -4.0, -0.35, 0.0, -18, 18, mats.terracottaFloor);
  addBox('ground_outer_surround', -40, 40, -0.45, -0.35, -40, 40, mats.limestoneDark);
  // Low stone courtyard parapet walls framing the horizon outside the colonnade
  addBox('parapet_west', -13.5, -13.0, 0, 1.05, -7.5, 7.5, mats.limestone);
  addBox('parapet_north', -13.5, -4.35, 0, 1.05, -7.5, -7.0, mats.limestone);
  addBox('parapet_south', -13.5, -4.35, 0, 1.05, 7.0, 7.5, mats.limestone);
  // Tall terracotta courtyard planter/column visible through the left pane, clear of the sun path
  addBox('courtyard_pillar', -9.2, -8.3, 0, 3.6, -5.2, -4.3, mats.terracotta);
  addBox('courtyard_bench', -7.2, -6.2, 0, 0.48, -2.4, -0.8, mats.limestone);

  // Shaded timber pergola over the north courtyard edge (overhang/eave + outdoor sky-shadow contrast)
  addBox('pergola_col_w', -9.5, -9.12, 0, 3.25, -3.0, -2.62, mats.limestone);
  addBox('pergola_col_e', -5.4, -5.02, 0, 3.25, -6.45, -6.07, mats.limestone);
  addBox('pergola_col_ne', -9.5, -9.12, 0, 3.25, -6.45, -6.07, mats.limestone);
  addBox('pergola_beam_s', -9.55, -4.35, 3.25, 3.48, -2.96, -2.66, mats.darkTimber);
  addBox('pergola_beam_n', -9.55, -4.35, 3.25, 3.48, -6.42, -6.12, mats.darkTimber);
  for (let px = -9.1; px <= -4.6; px += 0.75) {
    addBox(`pergola_slat_${px.toFixed(2)}`, px - 0.06, px + 0.06, 3.48, 3.62, -6.55, -2.55, mats.darkTimber);
  }

  // Low stone steps descending from the colonnade threshold into the courtyard
  addBox('step_upper', -4.78, -4.35, 0.0, 0.24, -2.35, 2.35, mats.limestoneDark);
  addBox('step_lower', -5.22, -4.78, 0.0, 0.12, -2.55, 2.55, mats.limestoneDark);

  // Outdoor metallic bollard/orb (sky reflection baseline vs shaded indoor brass lamp)
  addBox('ext_bollard_base', -7.85, -7.45, 0.0, 0.72, 1.55, 1.95, mats.bronze);
  const extOrb = new THREE.Mesh(new THREE.SphereGeometry(0.18, 28, 20), mats.brass);
  extOrb.name = 'ext_brass_orb';
  extOrb.position.set(-7.65, 0.90, 1.75);
  extOrb.castShadow = extOrb.receiveShadow = true;
  scene.add(extOrb);

  // Terracotta planter with stylized dark-green foliage blocks (clear of main sun shaft)
  addBox('planter_box', -8.6, -7.5, 0.0, 0.62, -1.8, -0.7, mats.terracotta);
  addBox('planter_bush_1', -8.45, -7.65, 0.62, 1.28, -1.65, -0.85, mats.foliage);
  addBox('planter_bush_2', -8.32, -7.78, 1.28, 1.72, -1.52, -0.98, mats.foliage);

  // ---- Foreground woven rug (slightly raised to avoid z-fighting)
  addBox('rug_hall', -2.7, 0.9, 0.0, 0.018, -1.7, 1.4, mats.rug, false, true);

  // ---- Hero oak reading table + 4 crisp legs resting flush on rug/floor
  const tx = -1.15, tz = -0.25, tw = 1.9, td = 1.05, topY = 0.78, thick = 0.055;
  addBox('table_top', tx - tw / 2, tx + tw / 2, topY - thick, topY, tz - td / 2, tz + td / 2, mats.oakFurniture);
  for (const [dx, dz] of [[-0.84, -0.42], [0.84, -0.42], [-0.84, 0.42], [0.84, 0.42]]) {
    addBox(`table_leg_${dx}_${dz}`, tx + dx - 0.045, tx + dx + 0.045, 0.018, topY - thick, tz + dz - 0.045, tz + dz + 0.045, mats.darkTimber);
  }

  // Two reading chairs tucked on either side of the table
  const addChair = (label, cx, cz, yaw = 0) => {
    const g = new THREE.Group();
    g.name = label;
    g.position.set(cx, 0.018, cz);
    g.rotation.y = yaw;
    const mk = (x0, x1, y0, y1, z0, z1, m) => {
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(x1 - x0, y1 - y0, z1 - z0), m);
      mesh.position.set((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2);
      mesh.castShadow = mesh.receiveShadow = true;
      g.add(mesh);
    };
    mk(-0.22, 0.22, 0.44, 0.49, -0.22, 0.22, mats.oakFurniture);
    mk(-0.22, 0.22, 0.49, 0.90, -0.22, -0.17, mats.oakFurniture);
    for (const [lx, lz] of [[-0.19, -0.19], [0.19, -0.19], [-0.19, 0.19], [0.19, 0.19]]) {
      mk(lx - 0.025, lx + 0.025, 0.0, 0.44, lz - 0.025, lz + 0.025, mats.darkTimber);
    }
    scene.add(g);
  };
  addChair('chair_north', -1.25, -0.95, 0.12);
  addChair('chair_south', -0.95, 0.58, Math.PI - 0.18);

  // Tabletop props: glazed vase (specular dielectric check) + stacked hardcover books + matte ceramic bowl
  const vase = new THREE.Mesh(new THREE.CylinderGeometry(0.085, 0.105, 0.30, 24), mats.glazedVase);
  vase.name = 'glazed_vase';
  vase.position.set(tx - 0.45, topY + 0.15, tz - 0.12);
  vase.castShadow = vase.receiveShadow = true;
  scene.add(vase);

  const ceramic = new THREE.Mesh(new THREE.CylinderGeometry(0.12, 0.08, 0.12, 24), mats.ceramic);
  ceramic.name = 'matte_bowl';
  ceramic.position.set(tx + 0.35, topY + 0.06, tz + 0.15);
  ceramic.castShadow = ceramic.receiveShadow = true;
  scene.add(ceramic);

  addBox('book_bottom', tx + 0.05, tx + 0.33, topY, topY + 0.045, tz - 0.30, tz - 0.06, mats.bookRed);
  addBox('book_top', tx + 0.08, tx + 0.30, topY + 0.045, topY + 0.082, tz - 0.27, tz - 0.09, mats.bookCream);

  // ---- Indoor metallic diagnostic props (in shade, testing blue-sky PMREM leak)
  // 1) Brushed brass floor lamp beside the divider wall corner
  const lampBase = new THREE.Mesh(new THREE.CylinderGeometry(0.20, 0.22, 0.05, 24), mats.brass);
  lampBase.name = 'brass_lamp_base';
  lampBase.position.set(0.72, 0.025, -2.05);
  lampBase.castShadow = lampBase.receiveShadow = true;
  scene.add(lampBase);
  const lampPole = new THREE.Mesh(new THREE.CylinderGeometry(0.026, 0.026, 1.55, 16), mats.brass);
  lampPole.name = 'brass_lamp_pole';
  lampPole.position.set(0.72, 0.80, -2.05);
  lampPole.castShadow = lampPole.receiveShadow = true;
  scene.add(lampPole);
  const lampTop = new THREE.Mesh(new THREE.CylinderGeometry(0.16, 0.23, 0.28, 24), mats.lampShade);
  lampTop.name = 'brass_lamp_shade';
  lampTop.position.set(0.72, 1.62, -2.05);
  lampTop.castShadow = true;
  scene.add(lampTop);

  // 2) Stepped stone plinth with a large brushed brass sphere & dark bronze frame bar (clear metalness swatch)
  addBox('plinth_stone', 0.15, 0.95, 0.04, 0.84, -3.95, -3.15, mats.limestoneDark);
  dressPlinth(addBox, 'plinth_stone', 0.15, 0.95, 0.88, -3.95, -3.15, mats.limestone, mats.bronze, 0.04, 0.04);
  const brassOrb = new THREE.Mesh(new THREE.SphereGeometry(0.24, 32, 24), mats.brass);
  brassOrb.name = 'brass_orb';
  brassOrb.position.set(0.55, 1.12, -3.55);
  brassOrb.castShadow = brassOrb.receiveShadow = true;
  scene.add(brassOrb);
  addBox('bronze_rail_bar', 1.07, 1.15, 1.10, 1.18, -3.85, -2.05, mats.bronze);

  // 3) Deep shadowed alcove pedestal & warm practical wall sconce
  addBox('alcove_console', 2.05, 3.15, 0.0, 0.78, -4.35, -3.75, mats.oakFurniture);
  const sconce = new THREE.Mesh(new THREE.BoxGeometry(0.22, 0.28, 0.14), mats.lampShade);
  sconce.name = 'alcove_sconce_shade';
  sconce.position.set(2.60, 2.20, -4.40);
  scene.add(sconce);
  addBox('alcove_sconce_bracket', 2.54, 2.66, 2.00, 2.12, -4.50, -4.36, mats.bronze);

  if (!noLamp) {
    const lampLight = new THREE.PointLight(0xffb56b, 18.0, 11.0, 2);
    lampLight.name = 'alcove_lamp';
    lampLight.position.set(2.60, 2.18, -4.05);
    lampLight.castShadow = true;
    lampLight.shadow.mapSize.set(512, 512);
    lampLight.shadow.bias = -0.002;
    scene.add(lampLight);
  }

  // Sun-bounce plinth in the edge of the colonnade sun shaft to showcase warm terracotta bounce
  addBox('sun_terracotta_plinth', -2.95, -2.30, 0.0, 0.62, -1.95, -1.30, mats.terracotta);

  function step(frame, totalFrames) {
    if (sunMove && totalFrames > 1) {
      const ramp = Math.max(1, Math.floor(totalFrames * 0.4));
      const t = Math.min(1, frame / ramp);
      _sunDir.copy(SUN_DIR).lerp(SUN_DIR_ALT, t).normalize();
      sun.position.copy(_sunDir).multiplyScalar(18);
      sun.updateMatrixWorld();
    }
  }

  return { scene, camera, step, managed: true };
}
