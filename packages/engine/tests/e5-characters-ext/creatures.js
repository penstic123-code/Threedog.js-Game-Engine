// Stylized procedural humanoid and quadruped character builders compatible with proceduralRig.js and tintParts().
import * as THREE from 'three/webgpu';
import { bakeVertexAO } from 'threedog';
/**
 * Deterministic Mulberry32 PRNG returning values in [0, 1).
 * @param {number} [seed=1]
 * @returns {() => number}
 */
function createRng(seed = 1) {
  let a = (Number.isFinite(seed) ? Math.floor(seed) : 1) >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Sample a deterministic float in [min, max).
 * @param {() => number} rng
 * @param {number} min
 * @param {number} max
 * @returns {number}
 */
function randRange(rng, min, max) {
  return min + rng() * (max - min);
}

// Test-owned shapes. No project assets, shared materials or textures.
const normalizeOpts = o => o && typeof o === 'object' ? o : {};
const clampFinite = (n, min, max, fallback) => THREE.MathUtils.clamp(Number.isFinite(n) ? n : fallback, min, max);
function groundObjectAtZero(root, body) {
  body.position.y -= new THREE.Box3().setFromObject(root).min.y;
  root.updateMatrixWorld(true);
}
const retired = new WeakSet();

const HUMANOID_PRESETS = Object.freeze({
  heroic: {
    defaultHeight: 1.8,
    headScale: 1.0,
    torsoW: 0.44,
    torsoH: 0.56,
    torsoD: 0.25,
    legLen: 0.78,
    armLen: 0.62,
    shoulderSpan: 0.30,
    hipSpan: 0.13,
    limbRadius: 0.085,
  },
  chibi: {
    defaultHeight: 1.2,
    headScale: 1.42,
    torsoW: 0.36,
    torsoH: 0.34,
    torsoD: 0.24,
    legLen: 0.36,
    armLen: 0.34,
    shoulderSpan: 0.24,
    hipSpan: 0.11,
    limbRadius: 0.075,
  },
  tall: {
    defaultHeight: 2.15,
    headScale: 0.92,
    torsoW: 0.40,
    torsoH: 0.68,
    torsoD: 0.23,
    legLen: 1.02,
    armLen: 0.78,
    shoulderSpan: 0.28,
    hipSpan: 0.12,
    limbRadius: 0.078,
  },
});

const QUADRUPED_PRESETS = Object.freeze({
  wolf: {
    defaultLength: 1.25,
    defaultHeight: 0.88,
    bodyRadius: 0.21,
    legRadius: 0.055,
    legLen: 0.48,
    neckLen: 0.22,
    headSize: [0.22, 0.20, 0.30],
    snoutLen: 0.16,
    earH: 0.14,
    tailLen: 0.48,
    tailPitch: -0.45,
    colors: { body: 0x6f7782, limbs: 0x525862, head: 0x7a828d, accent: 0xd9dde2, tail: 0x4c525c, skin: 0x2a2d33 },
  },
  deer: {
    defaultLength: 1.38,
    defaultHeight: 1.28,
    bodyRadius: 0.22,
    legRadius: 0.044,
    legLen: 0.72,
    neckLen: 0.38,
    headSize: [0.18, 0.18, 0.28],
    snoutLen: 0.15,
    earH: 0.15,
    tailLen: 0.18,
    tailPitch: 0.45,
    colors: { body: 0x9b6b43, limbs: 0x744b2b, head: 0xa6764d, accent: 0xdfd3be, tail: 0xf0ebe1, skin: 0x3b2a1e },
  },
  boar: {
    defaultLength: 1.15,
    defaultHeight: 0.72,
    bodyRadius: 0.28,
    legRadius: 0.068,
    legLen: 0.32,
    neckLen: 0.10,
    headSize: [0.26, 0.24, 0.28],
    snoutLen: 0.14,
    earH: 0.10,
    tailLen: 0.18,
    tailPitch: -0.65,
    colors: { body: 0x5a4336, limbs: 0x3f2e24, head: 0x61483a, accent: 0xeadfc8, tail: 0x3f2e24, skin: 0x8b6258 },
  },
  cat: {
    defaultLength: 0.78,
    defaultHeight: 0.46,
    bodyRadius: 0.12,
    legRadius: 0.032,
    legLen: 0.25,
    neckLen: 0.11,
    headSize: [0.16, 0.14, 0.16],
    snoutLen: 0.06,
    earH: 0.09,
    tailLen: 0.44,
    tailPitch: 0.65,
    colors: { body: 0xd48b47, limbs: 0xc27735, head: 0xdc9550, accent: 0xf7efe4, tail: 0xb86c2b, skin: 0x2c221d },
  },
});

function jitterHexColor(baseColor, rng, amount = 0.04) {
  const c = new THREE.Color(baseColor);
  const hsl = { h: 0, s: 0, l: 0 };
  c.getHSL(hsl);
  c.setHSL(
    (hsl.h + randRange(rng, -amount * 0.5, amount * 0.5) + 1) % 1,
    clampFinite(hsl.s + randRange(rng, -amount, amount), 0, 1, hsl.s),
    clampFinite(hsl.l + randRange(rng, -amount * 0.6, amount * 0.6), 0.05, 0.95, hsl.l),
  );
  return c;
}

function buildPartMesh(geometry, color, part, { aoOpts, seed, roughness = 0.72, metalness = 0.05 }) {
  let useVertexColors = false;
  if (aoOpts) {
    bakeVertexAO(geometry, {
      samples: aoOpts.samples ?? 16,
      strength: aoOpts.strength ?? 0.45,
      ...(aoOpts.radius !== undefined ? { radius: aoOpts.radius } : {}),
      seed,
    });
    useVertexColors = true;
  }
  const material = new THREE.MeshStandardMaterial({
    color,
    roughness,
    metalness,
    vertexColors: useVertexColors,
  });
  const mesh = new THREE.Mesh(geometry, material);
  mesh.userData.part = part;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function resolveAoOpts(ao) {
  if (!ao) return null;
  if (ao === true) return { samples: 16, strength: 0.45 };
  if (typeof ao === 'object') {
    return {
      samples: clampFinite(ao.samples, 4, 64, 16),
      strength: clampFinite(ao.strength, 0, 1, 0.45),
      ...(Number.isFinite(ao.radius) ? { radius: ao.radius } : {}),
    };
  }
  return null;
}

/**
 * Create a stylized procedural humanoid character grounded at y = 0 with a proceduralRig.js-compatible
 * userData.rig descriptor and userData.part tags for tintParts().
 * @param {object} [opts]
 * @returns {THREE.Group}
 */
export function createStylizedHumanoid(opts = {}) {
  const o = normalizeOpts(opts);
  const proportions = o.proportions ?? 'heroic';
  const preset = HUMANOID_PRESETS[proportions];
  if (!preset) {
    throw new RangeError(`createStylizedHumanoid: unsupported proportions "${proportions}" (expected "heroic", "chibi", or "tall")`);
  }

  const seed = Number.isFinite(o.seed) ? Math.floor(o.seed) : 1;
  const rng = createRng(seed);
  const aoOpts = resolveAoOpts(o.ao);
  const targetHeight = clampFinite(o.height, 0.4, 10, preset.defaultHeight);
  const colorsIn = normalizeOpts(o.colors);

  const palette = {
    skin: colorsIn.skin != null ? new THREE.Color(colorsIn.skin) : jitterHexColor(0xf2c6a0, rng, 0.03),
    body: colorsIn.body != null ? new THREE.Color(colorsIn.body) : jitterHexColor(0x3f6fa8, rng, 0.05),
    limbs: colorsIn.limbs != null ? new THREE.Color(colorsIn.limbs) : jitterHexColor(0x334155, rng, 0.04),
    accent: colorsIn.accent != null ? new THREE.Color(colorsIn.accent) : jitterHexColor(0xeab308, rng, 0.04),
    hair: colorsIn.hair != null ? new THREE.Color(colorsIn.hair) : jitterHexColor(0x3b2a22, rng, 0.05),
    head: colorsIn.head != null ? new THREE.Color(colorsIn.head) : null,
  };
  const faceColor = palette.head ?? palette.skin;

  const root = new THREE.Group();
  root.name = `StylizedHumanoid_${proportions}`;

  const body = new THREE.Group();
  body.name = 'body';
  body.position.y = preset.legLen + preset.torsoH * 0.38;
  root.add(body);

  // Stylized tapered torso + belt accent
  const torsoGeo = new THREE.CapsuleGeometry(preset.torsoW * 0.48, Math.max(0.08, preset.torsoH - preset.torsoW * 0.55), 6, 12);
  torsoGeo.scale(1.0, 1.0, preset.torsoD / Math.max(0.05, preset.torsoW * 0.96));
  const torsoMesh = buildPartMesh(torsoGeo, palette.body, 'body', { aoOpts, seed: seed + 1 });
  torsoMesh.position.y = preset.torsoH * 0.14;
  body.add(torsoMesh);

  const beltGeo = new THREE.CylinderGeometry(preset.torsoW * 0.46, preset.torsoW * 0.48, preset.torsoH * 0.14, 12);
  beltGeo.scale(1.0, 1.0, preset.torsoD / Math.max(0.05, preset.torsoW * 0.92));
  const beltMesh = buildPartMesh(beltGeo, palette.accent, 'accent', { aoOpts, seed: seed + 2, roughness: 0.45, metalness: 0.25 });
  beltMesh.position.y = -preset.torsoH * 0.16;
  body.add(beltMesh);

  // Head pivot with stylized head, hair cap/tuft, and eyes
  const head = new THREE.Group();
  head.name = 'head';
  head.position.set(0, preset.torsoH * 0.56, 0);
  body.add(head);

  const headR = 0.175 * preset.headScale;
  const neckMesh = buildPartMesh(new THREE.CylinderGeometry(headR * 0.34, headR * 0.40, headR * 0.45, 8), palette.skin, 'skin', { aoOpts, seed: seed + 3 });
  neckMesh.position.y = headR * 0.18;
  head.add(neckMesh);

  const skullGeo = new THREE.SphereGeometry(headR, 14, 12);
  skullGeo.scale(0.95, 1.04, 0.96);
  const skullMesh = buildPartMesh(skullGeo, faceColor, 'head', { aoOpts, seed: seed + 4 });
  skullMesh.position.y = headR * 1.15;
  head.add(skullMesh);

  const hairGeo = new THREE.SphereGeometry(headR * 1.06, 12, 10, 0, Math.PI * 2, 0, Math.PI * 0.62);
  const hairMesh = buildPartMesh(hairGeo, palette.hair, 'hair', { aoOpts, seed: seed + 5, roughness: 0.8 });
  hairMesh.position.set(0, headR * 1.21, -headR * 0.06);
  hairMesh.rotation.x = -0.18;
  head.add(hairMesh);

  const tuftTilt = randRange(rng, -0.22, 0.22);
  const tuftMesh = buildPartMesh(new THREE.ConeGeometry(headR * 0.26, headR * 0.58, 7), palette.hair, 'hair', { aoOpts, seed: seed + 6, roughness: 0.8 });
  tuftMesh.position.set(tuftTilt * headR * 0.5, headR * 2.24, headR * 0.08);
  tuftMesh.rotation.set(0.28, 0, tuftTilt);
  head.add(tuftMesh);

  const eyeColor = new THREE.Color(colorsIn.eyes ?? 0x1e293b);
  for (const side of [-1, 1]) {
    const eyeMesh = buildPartMesh(new THREE.SphereGeometry(headR * 0.13, 8, 6), eyeColor, 'accent', { aoOpts: null, seed, roughness: 0.25 });
    eyeMesh.position.set(side * headR * 0.34, headR * 1.18, headR * 0.84);
    head.add(eyeMesh);
  }

  // Arms (pivoted at shoulders so joint.rotation.x swings forward/back cleanly)
  const makeArm = (name, side) => {
    const joint = new THREE.Group();
    joint.name = name;
    joint.position.set(side * preset.shoulderSpan, preset.torsoH * 0.44, 0);
    body.add(joint);

    const shoulderPad = buildPartMesh(new THREE.SphereGeometry(preset.limbRadius * 1.28, 10, 8), palette.accent, 'accent', { aoOpts, seed: seed + (side < 0 ? 10 : 11), roughness: 0.5 });
    joint.add(shoulderPad);

    const upperLen = Math.max(0.08, preset.armLen - preset.limbRadius * 2.0);
    const armGeo = new THREE.CapsuleGeometry(preset.limbRadius * 0.86, upperLen, 5, 10);
    const armMesh = buildPartMesh(armGeo, palette.body, 'body', { aoOpts, seed: seed + (side < 0 ? 12 : 13) });
    armMesh.position.y = -preset.armLen * 0.46;
    joint.add(armMesh);

    const handMesh = buildPartMesh(new THREE.SphereGeometry(preset.limbRadius * 0.82, 8, 8), palette.skin, 'skin', { aoOpts, seed: seed + (side < 0 ? 14 : 15) });
    handMesh.position.y = -preset.armLen * 0.94;
    joint.add(handMesh);
    return joint;
  };

  makeArm('armL', -1);
  makeArm('armR', 1);

  // Legs (pivoted at hips so joint.rotation.x swings naturally)
  const makeLeg = (name, side) => {
    const joint = new THREE.Group();
    joint.name = name;
    joint.position.set(side * preset.hipSpan, -preset.torsoH * 0.24, 0);
    body.add(joint);

    const shaftLen = Math.max(0.08, preset.legLen - preset.limbRadius * 2.4);
    const legGeo = new THREE.CapsuleGeometry(preset.limbRadius * 0.96, shaftLen, 5, 10);
    const legMesh = buildPartMesh(legGeo, palette.limbs, 'limbs', { aoOpts, seed: seed + (side < 0 ? 20 : 21) });
    legMesh.position.y = -preset.legLen * 0.46;
    joint.add(legMesh);

    const bootGeo = new THREE.BoxGeometry(preset.limbRadius * 1.9, preset.limbRadius * 1.35, preset.limbRadius * 2.7);
    const bootMesh = buildPartMesh(bootGeo, palette.accent, 'accent', { aoOpts, seed: seed + (side < 0 ? 22 : 23), roughness: 0.6 });
    bootMesh.position.set(0, -preset.legLen + preset.limbRadius * 0.65, preset.limbRadius * 0.35);
    joint.add(bootMesh);
    return joint;
  };

  makeLeg('legL', -1);
  makeLeg('legR', 1);

  // Normalize exact height via body scale (leaving root transform at identity) and ground feet at y = 0.
  root.updateMatrixWorld(true);
  const rawBox = new THREE.Box3().setFromObject(root);
  const rawHeight = rawBox.max.y - rawBox.min.y;
  if (rawHeight > 1e-4) {
    const scaleFactor = targetHeight / rawHeight;
    body.scale.setScalar(scaleFactor);
  }
  groundObjectAtZero(root, body);

  root.userData.rig = {
    body: 'body',
    head: 'head',
    joints: ['armL', 'armR', 'legL', 'legR'],
    limbs: [
      { joint: 'armL', offset: Math.PI, amp: 0.68, kind: 'arm', side: -1 },
      { joint: 'armR', offset: 0, amp: 0.68, kind: 'arm', side: 1 },
      { joint: 'legL', offset: 0, amp: 0.72, kind: 'leg', side: -1 },
      { joint: 'legR', offset: Math.PI, amp: 0.72, kind: 'leg', side: 1 },
    ],
  };

  return root;
}

/**
 * Create a stylized procedural quadruped creature grounded at y = 0 with diagonal trot gait
 * userData.rig metadata and userData.part tags for tintParts().
 * @param {object} [opts]
 * @returns {THREE.Group}
 */
export function createStylizedQuadruped(opts = {}) {
  const o = normalizeOpts(opts);
  const style = o.style ?? 'wolf';
  const preset = QUADRUPED_PRESETS[style];
  if (!preset) {
    throw new RangeError(`createStylizedQuadruped: unsupported style "${style}" (expected "wolf", "deer", "boar", or "cat")`);
  }

  const seed = Number.isFinite(o.seed) ? Math.floor(o.seed) : 1;
  const rng = createRng(seed);
  const aoOpts = resolveAoOpts(o.ao);
  const targetLength = clampFinite(o.length, 0.25, 10, preset.defaultLength);
  const targetHeight = clampFinite(o.height, 0.2, 10, preset.defaultHeight);
  const colorsIn = normalizeOpts(o.colors);

  const palette = {
    body: colorsIn.body != null ? new THREE.Color(colorsIn.body) : jitterHexColor(preset.colors.body, rng, 0.04),
    limbs: colorsIn.limbs != null ? new THREE.Color(colorsIn.limbs) : jitterHexColor(preset.colors.limbs, rng, 0.04),
    head: colorsIn.head != null ? new THREE.Color(colorsIn.head) : jitterHexColor(preset.colors.head, rng, 0.04),
    accent: colorsIn.accent != null ? new THREE.Color(colorsIn.accent) : jitterHexColor(preset.colors.accent, rng, 0.03),
    tail: colorsIn.tail != null ? new THREE.Color(colorsIn.tail) : jitterHexColor(preset.colors.tail, rng, 0.04),
    skin: colorsIn.skin != null ? new THREE.Color(colorsIn.skin) : jitterHexColor(preset.colors.skin, rng, 0.02),
  };

  const root = new THREE.Group();
  root.name = `StylizedQuadruped_${style}`;

  const body = new THREE.Group();
  body.name = 'body';
  body.position.y = preset.legLen + preset.bodyRadius * 0.65;
  root.add(body);

  const torsoSpan = Math.max(0.18, preset.defaultLength * 0.52);
  const torsoGeo = new THREE.CapsuleGeometry(preset.bodyRadius, torsoSpan, 6, 12);
  torsoGeo.rotateX(Math.PI * 0.5);
  const torsoMesh = buildPartMesh(torsoGeo, palette.body, 'body', { aoOpts, seed: seed + 1 });
  body.add(torsoMesh);

  // Belly / chest accent ruff
  const chestGeo = new THREE.SphereGeometry(preset.bodyRadius * 0.82, 10, 8);
  const chestMesh = buildPartMesh(chestGeo, palette.accent, 'accent', { aoOpts, seed: seed + 2 });
  chestMesh.position.set(0, -preset.bodyRadius * 0.24, torsoSpan * 0.36);
  body.add(chestMesh);

  // Head pivot at front-top of torso (+Z is forward)
  const head = new THREE.Group();
  head.name = 'head';
  head.position.set(0, preset.bodyRadius * 0.45, torsoSpan * 0.55 + preset.bodyRadius * 0.45);
  body.add(head);

  const neckGeo = new THREE.CylinderGeometry(preset.bodyRadius * 0.44, preset.bodyRadius * 0.62, preset.neckLen, 8);
  const neckMesh = buildPartMesh(neckGeo, palette.body, 'body', { aoOpts, seed: seed + 3 });
  neckMesh.position.set(0, preset.neckLen * 0.42, preset.neckLen * 0.14);
  neckMesh.rotation.x = 0.32;
  head.add(neckMesh);

  const [hw, hh, hd] = preset.headSize;
  const craniumGeo = new THREE.BoxGeometry(hw, hh, hd);
  const craniumMesh = buildPartMesh(craniumGeo, palette.head, 'head', { aoOpts, seed: seed + 4 });
  craniumMesh.position.set(0, preset.neckLen * 0.85, preset.neckLen * 0.32 + hd * 0.25);
  head.add(craniumMesh);

  const snoutGeo = new THREE.BoxGeometry(hw * 0.64, hh * 0.56, preset.snoutLen);
  const snoutMesh = buildPartMesh(snoutGeo, palette.accent, 'accent', { aoOpts, seed: seed + 5 });
  snoutMesh.position.set(0, preset.neckLen * 0.80 - hh * 0.1, preset.neckLen * 0.32 + hd * 0.68 + preset.snoutLen * 0.3);
  head.add(snoutMesh);

  const noseMesh = buildPartMesh(new THREE.SphereGeometry(hw * 0.18, 8, 6), palette.skin, 'skin', { aoOpts: null, seed, roughness: 0.3 });
  noseMesh.position.set(0, preset.neckLen * 0.80 - hh * 0.05, preset.neckLen * 0.32 + hd * 0.68 + preset.snoutLen * 0.82);
  head.add(noseMesh);

  const earSpread = randRange(rng, 0.14, 0.24);
  for (const side of [-1, 1]) {
    const earMesh = buildPartMesh(new THREE.ConeGeometry(hw * 0.24, preset.earH, 5), palette.head, 'head', { aoOpts, seed: seed + (side < 0 ? 6 : 7) });
    earMesh.position.set(side * hw * 0.34, preset.neckLen * 0.85 + hh * 0.5 + preset.earH * 0.38, preset.neckLen * 0.32 + hd * 0.1);
    earMesh.rotation.z = -side * earSpread;
    head.add(earMesh);

    const eyeMesh = buildPartMesh(new THREE.SphereGeometry(hw * 0.11, 7, 6), palette.skin, 'skin', { aoOpts: null, seed, roughness: 0.2 });
    eyeMesh.position.set(side * hw * 0.42, preset.neckLen * 0.85 + hh * 0.12, preset.neckLen * 0.32 + hd * 0.52);
    head.add(eyeMesh);
  }

  // Style-specific silhouette accents: antlers for deer, tusks for boar, bristled ridge for boar
  if (style === 'deer') {
    for (const side of [-1, 1]) {
      const mainBeam = buildPartMesh(new THREE.CylinderGeometry(0.012, 0.02, 0.32, 6), palette.accent, 'accent', { aoOpts, seed: seed + 30 });
      mainBeam.position.set(side * hw * 0.42, preset.neckLen * 0.85 + hh * 0.65 + 0.12, preset.neckLen * 0.32 + hd * 0.08);
      mainBeam.rotation.set(-0.25, 0, -side * 0.42);
      head.add(mainBeam);

      const tine = buildPartMesh(new THREE.CylinderGeometry(0.009, 0.014, 0.16, 5), palette.accent, 'accent', { aoOpts, seed: seed + 31 });
      tine.position.set(side * hw * 0.68, preset.neckLen * 0.85 + hh * 0.65 + 0.20, preset.neckLen * 0.32 + hd * 0.18);
      tine.rotation.set(0.35, 0, -side * 0.2);
      head.add(tine);
    }
  } else if (style === 'boar') {
    for (const side of [-1, 1]) {
      const tusk = buildPartMesh(new THREE.ConeGeometry(0.022, 0.12, 6), palette.accent, 'accent', { aoOpts, seed: seed + 32 });
      tusk.position.set(side * hw * 0.34, preset.neckLen * 0.78 - hh * 0.12, preset.neckLen * 0.32 + hd * 0.68 + preset.snoutLen * 0.65);
      tusk.rotation.set(0.45, 0, -side * 0.5);
      head.add(tusk);
    }
  }

  // Tail pivot at rear of torso (-Z)
  const tail = new THREE.Group();
  tail.name = 'tail';
  tail.position.set(0, preset.bodyRadius * 0.25, -(torsoSpan * 0.52 + preset.bodyRadius * 0.45));
  body.add(tail);

  const tailGeo = new THREE.CapsuleGeometry(preset.legRadius * 0.78, Math.max(0.06, preset.tailLen - preset.legRadius * 1.4), 5, 8);
  const tailMesh = buildPartMesh(tailGeo, palette.tail, 'tail', { aoOpts, seed: seed + 8 });
  tailMesh.rotation.x = Math.PI * 0.5 - preset.tailPitch;
  tailMesh.position.set(0, Math.sin(preset.tailPitch) * preset.tailLen * 0.42, -Math.cos(preset.tailPitch) * preset.tailLen * 0.42);
  tail.add(tailMesh);

  // 4 articulated legs with diagonal trot phase offsets (FL+BR = 0, FR+BL = PI)
  const legSpecs = [
    { name: 'legFL', x: -preset.bodyRadius * 0.66, z: torsoSpan * 0.44, side: -1, offset: 0 },
    { name: 'legFR', x: preset.bodyRadius * 0.66, z: torsoSpan * 0.44, side: 1, offset: Math.PI },
    { name: 'legBL', x: -preset.bodyRadius * 0.66, z: -torsoSpan * 0.44, side: -1, offset: Math.PI },
    { name: 'legBR', x: preset.bodyRadius * 0.66, z: -torsoSpan * 0.44, side: 1, offset: 0 },
  ];

  for (let i = 0; i < legSpecs.length; i++) {
    const spec = legSpecs[i];
    const joint = new THREE.Group();
    joint.name = spec.name;
    joint.position.set(spec.x, -preset.bodyRadius * 0.35, spec.z);
    body.add(joint);

    const legGeo = new THREE.CapsuleGeometry(preset.legRadius, Math.max(0.06, preset.legLen - preset.legRadius * 2), 5, 8);
    const legMesh = buildPartMesh(legGeo, palette.limbs, 'limbs', { aoOpts, seed: seed + 40 + i });
    legMesh.position.y = -preset.legLen * 0.5;
    joint.add(legMesh);

    const pawMesh = buildPartMesh(new THREE.BoxGeometry(preset.legRadius * 1.9, preset.legRadius * 1.1, preset.legRadius * 2.4), palette.skin, 'skin', { aoOpts, seed: seed + 50 + i });
    pawMesh.position.set(0, -preset.legLen + preset.legRadius * 0.5, preset.legRadius * 0.25);
    joint.add(pawMesh);
  }

  // Scale body to target height/length while preserving identity root transform, then ground feet at y = 0.
  root.updateMatrixWorld(true);
  const rawBox = new THREE.Box3().setFromObject(root);
  const rawH = rawBox.max.y - rawBox.min.y;
  const rawL = rawBox.max.z - rawBox.min.z;
  const sy = rawH > 1e-4 ? targetHeight / rawH : 1;
  const sz = rawL > 1e-4 ? targetLength / rawL : sy;
  const sx = (sy + sz) * 0.5;
  body.scale.set(sx, sy, sz);
  groundObjectAtZero(root, body);

  root.userData.rig = {
    body: 'body',
    head: 'head',
    joints: ['legFL', 'legFR', 'legBL', 'legBR', 'tail'],
    limbs: legSpecs.map(s => ({
      joint: s.name,
      offset: s.offset,
      amp: 0.55,
      kind: 'leg',
      side: s.side,
    })),
  };

  return root;
}

/**
 * Idempotently detach and dispose geometries, materials, of a fixture.
 * @param {any} obj
 */
export function disposeCharacterAsset(obj) {
  if (!obj || retired.has(obj)) return;
  retired.add(obj);
  obj.removeFromParent();
  obj.traverse(o => { if (o.isMesh) { o.geometry.dispose(); o.material.dispose(); } });
}
