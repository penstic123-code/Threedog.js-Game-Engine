// Pure-code deterministic procedural foliage generators: bushes, grass clumps, and flowers.
// Zero Math.random(), zero external assets, 100% WebGPURenderer (WebGPU + WebGL2) compatible.
import * as THREE from 'three/webgpu';
import {
  applyFloraAO,
  clamp,
  createRng,
  fbm3D,
  finiteOr,
  groundFloraObject,
  mergeFloraGeometries,
  normalizeSeed,
  resolveColor,
  tagFlora,
} from './common.js';

/** Build a deformed organic foliage lobe centered at (cx, cy, cz). */
function makeFoliageLobe({ cx, cy, cz, rx, ry, rz, detail, seed, variation, maxHeight }) {
  const base = new THREE.IcosahedronGeometry(1, detail);
  const geo = base.index ? base.toNonIndexed() : base;
  if (geo !== base) base.dispose();

  const pos = geo.attributes.position;
  const count = pos.count;
  const col = new Float32Array(count * 3);
  const wind = new Float32Array(count);
  const invH = maxHeight > 1e-5 ? 1 / maxHeight : 1;

  for (let i = 0; i < count; i++) {
    const nx = pos.getX(i);
    const ny = pos.getY(i);
    const nz = pos.getZ(i);
    // Displace by unit direction so shared vertices on non-indexed faces stay watertight
    const disp = 1 + fbm3D(nx * 1.9 + 3.1, ny * 1.9 - 1.7, nz * 1.9 + 0.9, seed, 3) * 0.28;
    const vx = cx + nx * rx * disp;
    const vy = cy + ny * ry * disp;
    const vz = cz + nz * rz * disp;
    pos.setXYZ(i, vx, vy, vz);

    const hNorm = clamp(vy * invH, 0, 1);
    const radial = clamp(Math.hypot(vx, vz) * invH, 0, 1);
    col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = variation;
    wind[i] = clamp(Math.pow(hNorm, 1.2) * (0.65 + 0.35 * radial), 0, 1);
  }

  pos.needsUpdate = true;
  geo.computeVertexNormals();
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('windWeight', new THREE.BufferAttribute(wind, 1));
  return geo;
}

/** Build a tapered woody stem from origin (0, 0, 0) to tip (tx, ty, tz). */
function makeBranchStem({ tx, ty, tz, baseRadius, tipRadius, variation, maxHeight }) {
  const dir = new THREE.Vector3(tx, ty, tz);
  const len = Math.max(dir.length(), 1e-4);
  const cyl = new THREE.CylinderGeometry(tipRadius, baseRadius, len, 5, 2, false);
  cyl.translate(0, len * 0.5, 0);

  const quat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.clone().normalize());
  cyl.applyQuaternion(quat);

  const geo = cyl.index ? cyl.toNonIndexed() : cyl;
  if (geo !== cyl) cyl.dispose();

  const pos = geo.attributes.position;
  const count = pos.count;
  const col = new Float32Array(count * 3);
  const wind = new Float32Array(count);
  const invH = maxHeight > 1e-5 ? 1 / maxHeight : 1;

  for (let i = 0; i < count; i++) {
    const y = pos.getY(i);
    const hNorm = clamp(y * invH, 0, 1);
    col[i * 3] = col[i * 3 + 1] = col[i * 3 + 2] = variation;
    wind[i] = clamp(Math.pow(hNorm, 1.6) * 0.35, 0, 0.35);
  }

  geo.computeVertexNormals();
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('windWeight', new THREE.BufferAttribute(wind, 1));
  return geo;
}

/**
 * Create a grounded, multi-lobe procedural bush with woody stems, vertex colors, wind weights, and optional vertex AO.
 * @param {{
 *   seed?: number,
 *   radius?: number,
 *   height?: number,
 *   clusters?: number,
 *   color?: THREE.ColorRepresentation,
 *   colorVar?: number,
 *   stemColor?: THREE.ColorRepresentation,
 *   ao?: boolean | { samples?: number, radius?: number, strength?: number, bias?: number, seed?: number },
 *   castShadow?: boolean,
 *   receiveShadow?: boolean
 * }} [opts]
 * @returns {THREE.Group}
 */
export function createBush(opts = {}) {
  const safe = opts && typeof opts === 'object' ? opts : {};
  const seed = normalizeSeed(safe.seed, 1);
  const radius = Math.max(0.1, finiteOr(safe.radius, 0.85));
  const height = Math.max(0.1, finiteOr(safe.height, 0.95));
  const clusters = clamp(Math.round(finiteOr(safe.clusters, 7)), 2, 24);
  const colorVar = clamp(finiteOr(safe.colorVar, 0.14), 0, 0.6);
  const baseColor = resolveColor(safe.color, 0x4b7d36);
  const stemColor = resolveColor(safe.stemColor, 0x5c422c);
  const castShadow = safe.castShadow !== undefined ? Boolean(safe.castShadow) : true;
  const receiveShadow = safe.receiveShadow !== undefined ? Boolean(safe.receiveShadow) : true;

  const rng = createRng(seed);
  const paint = createRng(seed ^ 0x9e3779b9);
  const goldenAngle = 2.399963229728653;
  const foliageParts = [];
  const stemParts = [];

  // Central crown lobe
  foliageParts.push(makeFoliageLobe({
    cx: (rng() - 0.5) * radius * 0.12,
    cy: height * (0.58 + (rng() - 0.5) * 0.08),
    cz: (rng() - 0.5) * radius * 0.12,
    rx: radius * (0.52 + rng() * 0.12),
    ry: height * (0.44 + rng() * 0.1),
    rz: radius * (0.52 + rng() * 0.12),
    detail: 2,
    seed: seed + 17,
    variation: 1 - paint() * colorVar * 0.7,
    maxHeight: height,
  }));

  // Surrounding asymmetric foliage clusters + woody support stems
  const outerCount = clusters - 1;
  const stemCount = Math.min(outerCount, 5);
  for (let i = 0; i < outerCount; i++) {
    const a = i * goldenAngle + (rng() - 0.5) * 0.5;
    const ring = radius * (0.38 + 0.34 * ((i + 0.5) / outerCount) + (rng() - 0.5) * 0.1);
    const cx = Math.cos(a) * ring;
    const cz = Math.sin(a) * ring;
    const cy = height * (0.34 + 0.34 * rng());
    const lobeScale = 0.36 + 0.2 * rng();

    foliageParts.push(makeFoliageLobe({
      cx,
      cy,
      cz,
      rx: radius * lobeScale * (0.9 + rng() * 0.25),
      ry: height * lobeScale * (0.85 + rng() * 0.25),
      rz: radius * lobeScale * (0.9 + rng() * 0.25),
      detail: 1,
      seed: seed + (i + 2) * 131,
      variation: 1 - paint() * colorVar,
      maxHeight: height,
    }));

    if (i < stemCount) {
      stemParts.push(makeBranchStem({
        tx: cx * 0.85,
        ty: Math.max(cy * 0.85, height * 0.25),
        tz: cz * 0.85,
        baseRadius: radius * 0.065,
        tipRadius: radius * 0.025,
        variation: 1 - paint() * 0.08,
        maxHeight: height,
      }));
    }
  }

  const foliageGeo = mergeFloraGeometries(foliageParts);
  const stemGeo = mergeFloraGeometries(stemParts);

  const foliageMat = new THREE.MeshStandardMaterial({
    name: 'bush-foliage',
    color: baseColor,
    vertexColors: true,
    roughness: 0.84,
    metalness: 0.0,
  });
  const stemMat = new THREE.MeshStandardMaterial({
    name: 'bush-stems',
    color: stemColor,
    vertexColors: true,
    roughness: 0.92,
    metalness: 0.0,
  });

  const foliageMesh = new THREE.Mesh(foliageGeo, foliageMat);
  foliageMesh.name = 'foliage';
  foliageMesh.castShadow = castShadow;
  foliageMesh.receiveShadow = receiveShadow;

  const stemMesh = new THREE.Mesh(stemGeo, stemMat);
  stemMesh.name = 'stems';
  stemMesh.castShadow = castShadow;
  stemMesh.receiveShadow = receiveShadow;

  const group = new THREE.Group();
  group.name = 'bush';
  group.add(stemMesh, foliageMesh);

  groundFloraObject(group);

  if (safe.ao) {
    applyFloraAO(foliageGeo, safe.ao, [stemGeo], seed, 24);
    applyFloraAO(stemGeo, safe.ao, [foliageGeo], seed + 7, 16);
  }

  tagFlora(group, { kind: 'bush', seed, materials: safe.materials });
  return group;
}

/**
 * Create a grounded single-draw-call grass clump with tapered curved blades, vertex color gradient, and wind weights.
 * @param {{
 *   seed?: number,
 *   blades?: number,
 *   width?: number,
 *   height?: number,
 *   bend?: number,
 *   spread?: number,
 *   baseColor?: THREE.ColorRepresentation,
 *   tipColor?: THREE.ColorRepresentation,
 *   ao?: boolean | { samples?: number, radius?: number, strength?: number, bias?: number, seed?: number },
 *   castShadow?: boolean,
 *   receiveShadow?: boolean
 * }} [opts]
 * @returns {THREE.Mesh}
 */
export function createGrassClump(opts = {}) {
  const safe = opts && typeof opts === 'object' ? opts : {};
  const seed = normalizeSeed(safe.seed, 1);
  const blades = clamp(Math.round(finiteOr(safe.blades, 18)), 3, 256);
  const width = Math.max(0.005, finiteOr(safe.width, 0.06));
  const height = Math.max(0.05, finiteOr(safe.height, 0.55));
  const bend = clamp(finiteOr(safe.bend, 0.32), 0, 1.5);
  const spread = Math.max(0.02, finiteOr(safe.spread, Math.max(width * 3.5, height * 0.38)));
  const baseColor = resolveColor(safe.baseColor, 0x2d5a20);
  // A gradient is an authored palette. Otherwise the material owns the hue.
  const gradient = safe.tipColor !== undefined;
  const cBase = gradient ? baseColor : new THREE.Color().setScalar(0.7);
  const cTip = gradient ? resolveColor(safe.tipColor, 0x7cb342) : new THREE.Color(0xffffff);
  const castShadow = safe.castShadow !== undefined ? Boolean(safe.castShadow) : false;
  const receiveShadow = safe.receiveShadow !== undefined ? Boolean(safe.receiveShadow) : true;

  const rng = createRng(seed);
  const segs = 4;
  // Each blade has (segs - 1) quads (2 tris each) + 1 tip tri = (2 * segs - 1) triangles
  const trisPerBlade = 2 * segs - 1;
  const vertsPerBlade = trisPerBlade * 3;
  const totalVerts = blades * vertsPerBlade;

  const pos = new Float32Array(totalVerts * 3);
  const uv = new Float32Array(totalVerts * 2);
  const col = new Float32Array(totalVerts * 3);
  const wind = new Float32Array(totalVerts);

  let writeIdx = 0;
  const pushVert = (vx, vy, vz, u, v, r, g, b, w) => {
    const i3 = writeIdx * 3;
    const i2 = writeIdx * 2;
    pos[i3] = vx;
    pos[i3 + 1] = vy;
    pos[i3 + 2] = vz;
    uv[i2] = u;
    uv[i2 + 1] = v;
    col[i3] = r;
    col[i3 + 1] = g;
    col[i3 + 2] = b;
    wind[writeIdx] = w;
    writeIdx++;
  };

  for (let b = 0; b < blades; b++) {
    const angle = (b / blades) * Math.PI * 2 + (rng() - 0.5) * 0.7;
    const rad = Math.sqrt(rng()) * spread;
    const ox = Math.cos(angle) * rad;
    const oz = Math.sin(angle) * rad;

    const yaw = angle + (rng() - 0.5) * 1.1;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);

    const bh = height * (0.68 + rng() * 0.52);
    const bw = width * (0.78 + rng() * 0.44);
    const bladeBend = bend * bh * (0.55 + rng() * 0.85);
    const lean = (0.08 + rng() * 0.16) * bh;

    const ringL = [];
    const ringR = [];
    for (let s = 0; s <= segs; s++) {
      const t = s / segs;
      const halfW = bw * 0.5 * (1 - t);
      const forward = lean * t + bladeBend * t * t;
      const y = Math.max(0, bh * t - bladeBend * 0.28 * t * t);
      const wWeight = clamp(Math.pow(t, 1.5), 0, 1);

      const cr = cBase.r + (cTip.r - cBase.r) * t;
      const cg = cBase.g + (cTip.g - cBase.g) * t;
      const cb = cBase.b + (cTip.b - cBase.b) * t;

      // Blade local right = (-sinY, 0, cosY), forward = (cosY, 0, sinY)
      const cx = ox + cosY * forward;
      const cz = oz + sinY * forward;
      ringL.push([cx - sinY * halfW, y, cz + cosY * halfW, 0, t, cr, cg, cb, wWeight]);
      ringR.push([cx + sinY * halfW, y, cz - cosY * halfW, 1, t, cr, cg, cb, wWeight]);
    }

    for (let s = 0; s < segs - 1; s++) {
      const a = ringL[s];
      const d = ringR[s];
      const e = ringL[s + 1];
      const f = ringR[s + 1];
      pushVert(...a);
      pushVert(...d);
      pushVert(...e);
      pushVert(...d);
      pushVert(...f);
      pushVert(...e);
    }
    // Pointed blade tip triangle
    const tip = ringL[segs];
    tip[3] = 0.5;
    pushVert(...ringL[segs - 1]);
    pushVert(...ringR[segs - 1]);
    pushVert(...tip);
  }

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
  geo.setAttribute('windWeight', new THREE.BufferAttribute(wind, 1));
  geo.computeVertexNormals();

  const mat = new THREE.MeshStandardMaterial({
    name: 'grass-clump',
    color: gradient ? 0xffffff : baseColor,
    vertexColors: true,
    side: THREE.DoubleSide,
    roughness: 0.78,
    metalness: 0.0,
  });

  const mesh = new THREE.Mesh(geo, mat);
  mesh.name = 'grass';
  mesh.castShadow = castShadow;
  mesh.receiveShadow = receiveShadow;

  groundFloraObject(mesh);

  if (safe.ao) {
    applyFloraAO(geo, safe.ao, [], seed, 16);
  }

  tagFlora(mesh, { kind: 'grass', seed, materials: safe.materials });
  return mesh;
}

/** Build a curved tapered flower stem + two leaves + radial blossom petals + center disc. */
function buildSingleFlowerParts({ ox, oz, height, petals, petalColor, centerColor, stemColor, rng }) {
  const parts = [];
  const leanAngle = rng() * Math.PI * 2;
  const leanDist = height * (0.06 + rng() * 0.14);
  const topX = ox + Math.cos(leanAngle) * leanDist;
  const topZ = oz + Math.sin(leanAngle) * leanDist;
  const topY = height;

  // 1. Gently arched 4-segment stem
  const stemSegs = 4;
  const stemR0 = Math.max(0.008, height * 0.028);
  const stemR1 = Math.max(0.005, height * 0.018);
  const stemPts = [];
  for (let i = 0; i <= stemSegs; i++) {
    const t = i / stemSegs;
    const arch = t * t;
    stemPts.push(new THREE.Vector3(
      ox + (topX - ox) * arch,
      height * t,
      oz + (topZ - oz) * arch,
    ));
  }
  const stemSides = 5;
  for (let s = 0; s < stemSegs; s++) {
    const p0 = stemPts[s];
    const p1 = stemPts[s + 1];
    const t0 = s / stemSegs;
    const t1 = (s + 1) / stemSegs;
    const r0 = stemR0 + (stemR1 - stemR0) * t0;
    const r1 = stemR0 + (stemR1 - stemR0) * t1;
    const segLen = Math.max(p0.distanceTo(p1), 1e-4);
    const cyl = new THREE.CylinderGeometry(r1, r0, segLen, stemSides, 1, false);
    cyl.translate(0, segLen * 0.5, 0);
    const dir = p1.clone().sub(p0).normalize();
    cyl.applyQuaternion(new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir));
    cyl.translate(p0.x, p0.y, p0.z);
    const g = cyl.index ? cyl.toNonIndexed() : cyl;
    if (g !== cyl) cyl.dispose();
    const n = g.attributes.position.count;
    const col = new Float32Array(n * 3);
    const wind = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const hNorm = clamp(g.attributes.position.getY(i) / Math.max(height, 1e-4), 0, 1);
      const shade = 0.72 + 0.3 * hNorm;
      col[i * 3] = clamp(stemColor.r * shade, 0, 1);
      col[i * 3 + 1] = clamp(stemColor.g * shade, 0, 1);
      col[i * 3 + 2] = clamp(stemColor.b * shade, 0, 1);
      wind[i] = clamp(Math.pow(hNorm, 1.5), 0, 1);
    }
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setAttribute('windWeight', new THREE.BufferAttribute(wind, 1));
    parts.push(g);
  }

  // 2. Two curved stem leaves
  const leafLen = height * 0.28;
  const leafW = leafLen * 0.36;
  for (let li = 0; li < 2; li++) {
    const attach = stemPts[1 + li];
    const yaw = leanAngle + (li === 0 ? 1.1 : -1.9) + (rng() - 0.5) * 0.4;
    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const lColor = stemColor;

    // 4-vertex diamond leaf (2 triangles)
    const basePt = [attach.x, attach.y, attach.z];
    const midX = attach.x + cosY * leafLen * 0.55;
    const midY = attach.y + leafLen * 0.24;
    const midZ = attach.z + sinY * leafLen * 0.55;
    const leftPt = [midX - sinY * leafW, midY, midZ + cosY * leafW];
    const rightPt = [midX + sinY * leafW, midY, midZ - cosY * leafW];
    const tipPt = [attach.x + cosY * leafLen, attach.y + leafLen * 0.12, attach.z + sinY * leafLen];

    const lPos = new Float32Array([
      ...basePt, ...leftPt, ...rightPt,
      ...leftPt, ...tipPt, ...rightPt,
    ]);
    const lUv = new Float32Array([0.5, 0, 0, 0.5, 1, 0.5, 0, 0.5, 0.5, 1, 1, 0.5]);
    const lCol = new Float32Array(6 * 3);
    const lWind = new Float32Array(6);
    const wBase = clamp(Math.pow(attach.y / Math.max(height, 1e-4), 1.4), 0, 1);
    for (let i = 0; i < 6; i++) {
      const tipBoost = i === 4 ? 1.12 : i === 0 ? 0.8 : 0.96;
      lCol[i * 3] = clamp(lColor.r * tipBoost, 0, 1);
      lCol[i * 3 + 1] = clamp(lColor.g * tipBoost, 0, 1);
      lCol[i * 3 + 2] = clamp(lColor.b * tipBoost, 0, 1);
      lWind[i] = clamp(wBase + (i === 4 ? 0.2 : i === 0 ? 0 : 0.1), 0, 1);
    }
    const lg = new THREE.BufferGeometry();
    lg.setAttribute('position', new THREE.BufferAttribute(lPos, 3));
    lg.setAttribute('uv', new THREE.BufferAttribute(lUv, 2));
    lg.setAttribute('color', new THREE.BufferAttribute(lCol, 3));
    lg.setAttribute('windWeight', new THREE.BufferAttribute(lWind, 1));
    lg.computeVertexNormals();
    parts.push(lg);
  }

  // Blossom orientation aligned with stem tip tangent
  const tipTangent = stemPts[stemSegs].clone().sub(stemPts[stemSegs - 1]).normalize();
  const headQuat = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), tipTangent);
  const headCenter = new THREE.Vector3(topX, topY, topZ);

  // 3. Center disc
  const discR = height * 0.095;
  const disc = new THREE.SphereGeometry(discR, 8, 5);
  disc.scale(1, 0.45, 1);
  disc.applyQuaternion(headQuat);
  disc.translate(headCenter.x, headCenter.y, headCenter.z);
  const discGeo = disc.index ? disc.toNonIndexed() : disc;
  if (discGeo !== disc) disc.dispose();
  const dn = discGeo.attributes.position.count;
  const dCol = new Float32Array(dn * 3);
  const dWind = new Float32Array(dn);
  for (let i = 0; i < dn; i++) {
    const shade = 0.88 + 0.18 * clamp((discGeo.attributes.position.getY(i) - topY) / Math.max(discR, 1e-4), -0.5, 1);
    dCol[i * 3] = clamp(centerColor.r * shade, 0, 1);
    dCol[i * 3 + 1] = clamp(centerColor.g * shade, 0, 1);
    dCol[i * 3 + 2] = clamp(centerColor.b * shade, 0, 1);
    dWind[i] = 0.92;
  }
  discGeo.setAttribute('color', new THREE.BufferAttribute(dCol, 3));
  discGeo.setAttribute('windWeight', new THREE.BufferAttribute(dWind, 1));
  parts.push(discGeo);

  // 4. Radial cupped petals
  const petalLen = height * 0.24;
  const petalW = Math.min(petalLen * 0.56, (Math.PI * discR * 2.1) / Math.max(petals, 3));
  const petalBasePhase = rng() * Math.PI * 2;
  for (let p = 0; p < petals; p++) {
    const a = petalBasePhase + (p / petals) * Math.PI * 2;
    const pColor = petalColor;
    const localVerts = [
      new THREE.Vector3(discR * 0.6, 0, 0),
      new THREE.Vector3(discR * 0.6 + petalLen * 0.52, petalLen * 0.16, -petalW * 0.52),
      new THREE.Vector3(discR * 0.6 + petalLen * 0.52, petalLen * 0.16, petalW * 0.52),
      new THREE.Vector3(discR * 0.6 + petalLen, petalLen * 0.08, 0),
    ];
    const yawQ = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), a);
    const worldPts = localVerts.map(v => v.applyQuaternion(yawQ).applyQuaternion(headQuat).add(headCenter));

    const pPos = new Float32Array([
      worldPts[0].x, worldPts[0].y, worldPts[0].z,
      worldPts[1].x, worldPts[1].y, worldPts[1].z,
      worldPts[2].x, worldPts[2].y, worldPts[2].z,
      worldPts[1].x, worldPts[1].y, worldPts[1].z,
      worldPts[3].x, worldPts[3].y, worldPts[3].z,
      worldPts[2].x, worldPts[2].y, worldPts[2].z,
    ]);
    const pUv = new Float32Array([0.5, 0, 0, 0.55, 1, 0.55, 0, 0.55, 0.5, 1, 1, 0.55]);
    const pCol = new Float32Array(6 * 3);
    const pWind = new Float32Array(6);
    const shadeMap = [0.82, 0.98, 0.98, 0.98, 1.12, 0.98];
    const windMap = [0.92, 0.97, 0.97, 0.97, 1.0, 0.97];
    for (let i = 0; i < 6; i++) {
      const k = shadeMap[i];
      pCol[i * 3] = clamp(pColor.r * k, 0, 1);
      pCol[i * 3 + 1] = clamp(pColor.g * k, 0, 1);
      pCol[i * 3 + 2] = clamp(pColor.b * k, 0, 1);
      pWind[i] = windMap[i];
    }
    const pg = new THREE.BufferGeometry();
    pg.setAttribute('position', new THREE.BufferAttribute(pPos, 3));
    pg.setAttribute('uv', new THREE.BufferAttribute(pUv, 2));
    pg.setAttribute('color', new THREE.BufferAttribute(pCol, 3));
    pg.setAttribute('windWeight', new THREE.BufferAttribute(pWind, 1));
    pg.computeVertexNormals();
    parts.push(pg);
  }

  return parts;
}

/**
 * Create a grounded procedural flower (or small flower cluster when count > 1) with stem, leaves,
 * radial petals, center disc, vertex colors, wind weights, and optional vertex AO.
 * @param {{
 *   seed?: number,
 *   height?: number,
 *   petals?: number,
 *   petalColor?: THREE.ColorRepresentation,
 *   centerColor?: THREE.ColorRepresentation,
 *   stemColor?: THREE.ColorRepresentation,
 *   count?: number,
 *   ao?: boolean | { samples?: number, radius?: number, strength?: number, bias?: number, seed?: number },
 *   castShadow?: boolean,
 *   receiveShadow?: boolean
 * }} [opts]
 * @returns {THREE.Group}
 */
export function createFlower(opts = {}) {
  const safe = opts && typeof opts === 'object' ? opts : {};
  const seed = normalizeSeed(safe.seed, 1);
  const height = Math.max(0.08, finiteOr(safe.height, 0.45));
  const petals = clamp(Math.round(finiteOr(safe.petals, 6)), 3, 16);
  const count = clamp(Math.round(finiteOr(safe.count, 1)), 1, 16);
  const petalColor = resolveColor(safe.petalColor, 0xe85d75);
  const centerColor = resolveColor(safe.centerColor, 0xf4c430);
  const stemColor = resolveColor(safe.stemColor, 0x3b7a2a);
  const castShadow = safe.castShadow !== undefined ? Boolean(safe.castShadow) : false;
  const receiveShadow = safe.receiveShadow !== undefined ? Boolean(safe.receiveShadow) : true;

  const rng = createRng(seed);
  const allParts = [];
  const goldenAngle = 2.399963229728653;

  for (let i = 0; i < count; i++) {
    const rad = count === 1 ? 0 : height * (0.14 + 0.24 * Math.sqrt((i + 0.5) / count));
    const ang = i * goldenAngle + (rng() - 0.5) * 0.5;
    const ox = Math.cos(ang) * rad;
    const oz = Math.sin(ang) * rad;
    const fh = height * (count === 1 ? 1 : 0.78 + rng() * 0.36);
    allParts.push(...buildSingleFlowerParts({
      ox,
      oz,
      height: fh,
      petals,
      petalColor,
      centerColor,
      stemColor,
      rng,
    }));
  }

  const mergedGeo = mergeFloraGeometries(allParts);

  const mat = new THREE.MeshStandardMaterial({
    name: 'flower',
    color: 0xffffff,
    vertexColors: true,
    side: THREE.DoubleSide,
    roughness: 0.65,
    metalness: 0.0,
  });

  const mesh = new THREE.Mesh(mergedGeo, mat);
  mesh.name = 'flower-mesh';
  mesh.castShadow = castShadow;
  mesh.receiveShadow = receiveShadow;

  const group = new THREE.Group();
  group.name = 'flower';
  group.add(mesh);

  groundFloraObject(group);

  if (safe.ao) {
    applyFloraAO(mergedGeo, safe.ao, [], seed, 16);
  }

  tagFlora(group, { kind: 'flower', seed, materials: safe.materials });
  return group;
}
