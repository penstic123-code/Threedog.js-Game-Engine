// Pure-code deterministic procedural rock generator with faceted/organic 3D displacement,
// upward-facing moss tinting, vertex color mineral variation, and optional bakeVertexAO.
import * as THREE from 'three/webgpu';
import {
  applyFloraAO,
  clamp,
  createRng,
  fbm3D,
  finiteOr,
  groundFloraObject,
  normalizeSeed,
  resolveColor,
  tagFlora,
} from './common.js';

/**
 * Create a grounded procedural rock mesh with deterministic 3D displacement, mineral/moss vertex coloring,
 * proper normals, and optional vertex ambient occlusion.
 * @param {{
 *   seed?: number,
 *   radius?: number,
 *   detail?: number,
 *   flatness?: number,
 *   angularity?: number,
 *   color?: THREE.ColorRepresentation,
 *   mossColor?: THREE.ColorRepresentation,
 *   mossAmount?: number,
 *   ao?: boolean | { samples?: number, radius?: number, strength?: number, bias?: number, seed?: number },
 *   castShadow?: boolean,
 *   receiveShadow?: boolean
 * }} [opts]
 * @returns {THREE.Mesh}
 */
export function createRock(opts = {}) {
  const safe = opts && typeof opts === 'object' ? opts : {};
  const seed = normalizeSeed(safe.seed, 1);
  const radius = Math.max(0.05, finiteOr(safe.radius, 1.0));
  const detail = clamp(Math.round(finiteOr(safe.detail, 2)), 0, 4);
  const flatness = clamp(finiteOr(safe.flatness, 0.35), 0, 0.85);
  const angularity = clamp(finiteOr(safe.angularity, 0.5), 0, 1);
  const rockColor = resolveColor(safe.color, 0x7b7a76);
  const mossColor = resolveColor(safe.mossColor, 0x4c6e37);
  const mossAmount = clamp(finiteOr(safe.mossAmount, 0), 0, 1);
  const castShadow = safe.castShadow !== undefined ? Boolean(safe.castShadow) : true;
  const receiveShadow = safe.receiveShadow !== undefined ? Boolean(safe.receiveShadow) : true;

  const rng = createRng(seed);

  // Subtle seeded axis asymmetry so rocks have distinct silhouettes
  const sx = 0.85 + rng() * 0.38;
  const sy = Math.max(0.22, 1.0 - flatness * 0.68) * (0.9 + rng() * 0.2);
  const sz = 0.85 + rng() * 0.38;

  // Random cutting planes for angular faceted cliff/boulder silhouettes
  const planeCount = 4 + Math.round(angularity * 4);
  const planes = [];
  for (let i = 0; i < planeCount; i++) {
    const theta = rng() * Math.PI * 2;
    const phi = Math.acos(2 * rng() - 1);
    const nx = Math.sin(phi) * Math.cos(theta);
    const ny = Math.cos(phi);
    const nz = Math.sin(phi) * Math.sin(theta);
    const dist = 0.64 + rng() * 0.34;
    planes.push({ nx, ny, nz, dist });
  }

  const base = new THREE.IcosahedronGeometry(radius, detail);
  // Keep non-indexed for crisp faceted normals while displacing strictly by unit direction (watertight)
  const geo = base.index ? base.toNonIndexed() : base;
  if (geo !== base) base.dispose();

  const pos = geo.attributes.position;
  const count = pos.count;
  const uv = new Float32Array(count * 2);
  const wind = new Float32Array(count); // 0 everywhere (rocks do not sway)

  const ox = rng() * 40 - 20;
  const oy = rng() * 40 - 20;
  const oz = rng() * 40 - 20;
  const freq = 1.45 + angularity * 1.1;

  for (let i = 0; i < count; i++) {
    const px = pos.getX(i);
    const py = pos.getY(i);
    const pz = pos.getZ(i);
    const invLen = 1 / Math.max(Math.hypot(px, py, pz), 1e-6);
    const dx = px * invLen;
    const dy = py * invLen;
    const dz = pz * invLen;

    // Multi-octave organic noise + ridged crevasse detail
    const nBase = fbm3D(dx * freq + ox, dy * freq + oy, dz * freq + oz, seed, 4);
    const nRidge = 1 - Math.abs(fbm3D(dx * freq * 1.9 - oz, dy * freq * 1.9 + ox, dz * freq * 1.9 - oy, seed + 503, 3));
    let rFactor = 1.0 + nBase * (0.24 + angularity * 0.16) + (nRidge - 0.5) * angularity * 0.22;

    // Soft planar chiseling controlled by angularity
    if (angularity > 0.05) {
      for (let p = 0; p < planes.length; p++) {
        const pl = planes[p];
        const proj = dx * pl.nx + dy * pl.ny + dz * pl.nz;
        if (proj > pl.dist) {
          const excess = proj - pl.dist;
          rFactor -= excess * angularity * 0.62;
        }
      }
    }

    rFactor = clamp(rFactor, 0.35, 1.55);

    let vx = dx * radius * rFactor * sx;
    let vy = dy * radius * rFactor * sy;
    let vz = dz * radius * rFactor * sz;

    // Subtle underside flattening so the rock rests naturally on ground
    if (vy < -radius * sy * 0.42) {
      vy = -radius * sy * 0.42 + (vy + radius * sy * 0.42) * 0.3;
    }

    pos.setXYZ(i, vx, vy, vz);

    // Spherical UVs
    uv[i * 2] = 0.5 + Math.atan2(dz, dx) / (Math.PI * 2);
    uv[i * 2 + 1] = 0.5 - Math.asin(clamp(dy, -1, 1)) / Math.PI;
    wind[i] = 0;
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();

  const nor = geo.attributes.normal;
  const col = new Float32Array(count * 3);
  const mossThreshold = 1.0 - mossAmount * 0.85;
  const invR = 1 / Math.max(radius, 1e-4);

  for (let i = 0; i < count; i++) {
    const vx = pos.getX(i);
    const vy = pos.getY(i);
    const vz = pos.getZ(i);
    const ny = nor.getY(i);

    const mineral = fbm3D(vx * invR * 2.6 + 5.1, vy * invR * 2.6 - 2.3, vz * invR * 2.6 + 1.4, seed + 911, 3);
    const heightShade = clamp(0.8 + 0.24 * (vy * invR / Math.max(sy, 0.2) * 0.5 + 0.5) + mineral * 0.16, 0.55, 1.18);

    // A painted two-tone surface needs RGB. Plain stone is recolorable at draw time.
    if (!mossAmount) {
      col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = Math.min(1, heightShade);
      continue;
    }
    let r = clamp(rockColor.r * heightShade, 0, 1);
    let g = clamp(rockColor.g * heightShade, 0, 1);
    let b = clamp(rockColor.b * heightShade, 0, 1);

    if (mossAmount > 0 && ny > mossThreshold - 0.15) {
      const patch = fbm3D(vx * invR * 3.4 - 1.2, vy * invR * 3.4 + 4.7, vz * invR * 3.4 - 3.3, seed + 1777, 3) * 0.5 + 0.5;
      const slopeMask = clamp((ny - mossThreshold + 0.15) / 0.35, 0, 1);
      const mossMix = clamp(slopeMask * (0.45 + 0.75 * patch) * mossAmount, 0, 1);
      const mossShade = 0.86 + 0.24 * patch;
      r = r + (clamp(mossColor.r * mossShade, 0, 1) - r) * mossMix;
      g = g + (clamp(mossColor.g * mossShade, 0, 1) - g) * mossMix;
      b = b + (clamp(mossColor.b * mossShade, 0, 1) - b) * mossMix;
    }

    col[i * 3] = r;
    col[i * 3 + 1] = g;
    col[i * 3 + 2] = b;
  }

  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('windWeight', new THREE.BufferAttribute(wind, 1));

  const mat = new THREE.MeshStandardMaterial({
    name: 'rock',
    color: mossAmount ? 0xffffff : rockColor,
    vertexColors: true,
    roughness: 0.9,
    metalness: 0.04,
    flatShading: angularity >= 0.45,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'rock';
  mesh.castShadow = castShadow;
  mesh.receiveShadow = receiveShadow;

  groundFloraObject(mesh);

  if (safe.ao) {
    // Include a temporary ground plane at y = 0 so rocks get realistic base contact darkening
    const groundOccluder = new THREE.PlaneGeometry(radius * 8, radius * 8);
    groundOccluder.rotateX(-Math.PI / 2);
    try {
      applyFloraAO(geo, safe.ao, [groundOccluder], seed, 24);
    } finally {
      groundOccluder.dispose();
    }
  }

  tagFlora(mesh, { kind: 'rock', seed, materials: safe.materials });
  return mesh;
}
