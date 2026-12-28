// Seeded urban road network, city block, and buildable lot generator for @threedog/arch.
// Produces a 100% connected jittered arterial + local street grid, enclosed city blocks,
// and strictly inset buildable lots guaranteed never to overlap roadways or sidewalks.
import * as THREE from 'three/webgpu';
import {
  archColor,
  generatedParts,
  archSeed,
  boundInt,
  boundNum,
  createArchMaterial,
  createArchRng,
  makeBoxGeo,
  mergeAndConsumeGeometries,
} from './common.js';

/** Select evenly spaced interior grid indices for arterial roads. */
function pickArterialIndices(count, limit) {
  const chosen = new Set();
  if (count <= 0 || limit <= 1) return chosen;
  const maxLines = Math.min(count, Math.max(1, limit - 1));
  for (let i = 0; i < maxLines; i++) {
    const idx = Math.max(1, Math.min(limit - 1, Math.round(((i + 1) * limit) / (maxLines + 1))));
    chosen.add(idx);
  }
  return chosen;
}

/**
 * Subdivide an inset city block [x0, x1] x [z0, z1] into buildable rectangular lots
 * with sizes bounded toward [lotMin, lotMax], facing their nearest bordering street.
 */
function subdivideBlockLots(block, lotMin, lotMax, rng, startId) {
  const [x0, z0] = block.min;
  const [x1, z1] = block.max;
  const bw = x1 - x0;
  const bd = z1 - z0;
  const lots = [];
  let seq = startId;

  const cols = bw >= lotMin * 2 ? Math.max(1, Math.min(Math.floor(bw / lotMin), Math.ceil(bw / lotMax))) : 1;
  const rows = bd >= lotMin * 2 ? Math.max(1, Math.min(Math.floor(bd / lotMin), Math.ceil(bd / lotMax))) : 1;

  // Compute seeded partition splits along X and Z while preserving [lotMin, ...] widths.
  const splitAxis = (lo, hi, count) => {
    const pts = [lo];
    const span = hi - lo;
    const baseStep = span / count;
    for (let i = 1; i < count; i++) {
      const ideal = lo + i * baseStep;
      const slack = Math.max(0, (baseStep - lotMin) * 0.35);
      const jitter = (rng() * 2 - 1) * slack;
      const prev = pts[i - 1];
      const maxHere = hi - (count - i) * lotMin;
      pts.push(Math.max(prev + lotMin, Math.min(maxHere, ideal + jitter)));
    }
    pts.push(hi);
    return pts;
  };

  const xs = splitAxis(x0, x1, cols);
  const zs = splitAxis(z0, z1, rows);

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const lx0 = xs[c];
      const lx1 = xs[c + 1];
      const lz0 = zs[r];
      const lz1 = zs[r + 1];
      const w = lx1 - lx0;
      const d = lz1 - lz0;
      const cx = (lx0 + lx1) * 0.5;
      const cz = (lz0 + lz1) * 0.5;

      // Choose street-facing direction based on nearest outer edge of the city block.
      const dists = [
        { dir: 'nx', v: Math.abs(lx0 - x0) },
        { dir: 'px', v: Math.abs(x1 - lx1) },
        { dir: 'nz', v: Math.abs(lz0 - z0) },
        { dir: 'pz', v: Math.abs(z1 - lz1) },
      ];
      dists.sort((a, b) => a.v - b.v);

      lots.push({
        id: `lot_${seq++}`,
        blockId: block.id,
        x: cx,
        z: cz,
        width: w,
        depth: d,
        min: [lx0, lz0],
        max: [lx1, lz1],
        facing: dists[0].dir,
      });
    }
  }
  return lots;
}

/**
 * Generate a deterministic seeded urban road network, city blocks, and buildable lots.
 *
 * @param {object} [opts]
 */
export function generateRoadNetwork(opts = {}) {
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const seed = archSeed(cfg.seed, 1);
  const rng = createArchRng(seed);

  const width = boundNum(cfg.width, 120, 32, 600);
  const depth = boundNum(cfg.depth, 120, 32, 600);
  const blockSize = boundNum(cfg.blockSize, 24, 12, 80);
  const roadWidth = boundNum(cfg.roadWidth, 6, 2.5, 16);
  const sidewalkWidth = boundNum(cfg.sidewalkWidth, 1.5, 0.4, 5);
  const arterialCount = boundInt(cfg.arterialCount, 2, 0, 8);
  const lotMinSize = boundNum(cfg.lotMinSize, 6, 3, 24);
  const lotMaxSize = boundNum(cfg.lotMaxSize, Math.max(lotMinSize + 4, 14), lotMinSize, 48);

  const cols = boundInt(Math.round(width / blockSize), 4, 2, 20);
  const rows = boundInt(Math.round(depth / blockSize), 4, 2, 20);
  const cellW = width / cols;
  const cellD = depth / rows;

  const arterialWidth = roadWidth * 1.4;
  const halfXMax = arterialWidth * 0.5 + sidewalkWidth;
  // Cap jitter so every block stays strictly convex with positive inset buildable area.
  const maxSafeJitterX = Math.max(0, (cellW - 2 * halfXMax - lotMinSize - 0.6) * 0.45);
  const maxSafeJitterZ = Math.max(0, (cellD - 2 * halfXMax - lotMinSize - 0.6) * 0.45);
  const rawJitter = boundNum(cfg.jitter, 0.18, 0, 0.35);
  const jx = Math.min(rawJitter * cellW, maxSafeJitterX);
  const jz = Math.min(rawJitter * cellD, maxSafeJitterZ);

  const artCols = pickArterialIndices(Math.ceil(arterialCount * 0.5), cols);
  const artRows = pickArterialIndices(Math.floor(arterialCount * 0.5), rows);
  if (arterialCount >= 1 && artCols.size === 0) artCols.add(Math.floor(cols * 0.5));

  const ox = -width * 0.5;
  const oz = -depth * 0.5;

  // 1. Create intersection nodes
  const nodes = [];
  const nodeAt = (c, r) => nodes[r * (cols + 1) + c];
  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const borderX = c === 0 || c === cols;
      const borderZ = r === 0 || r === rows;
      const isArterial = artCols.has(c) || artRows.has(r);
      const x = ox + c * cellW + (borderX ? 0 : (rng() * 2 - 1) * jx);
      const z = oz + r * cellD + (borderZ ? 0 : (rng() * 2 - 1) * jz);
      nodes.push({
        id: `n_${c}_${r}`,
        gx: c,
        gz: r,
        x,
        z,
        isArterial,
        degree: 0,
      });
    }
  }

  // 2. Create road edges (horizontal and vertical grid links)
  const edges = [];
  const hEdgeAt = new Map();
  const vEdgeAt = new Map();
  let edgeSeq = 0;

  for (let r = 0; r <= rows; r++) {
    for (let c = 0; c < cols; c++) {
      const a = nodeAt(c, r);
      const b = nodeAt(c + 1, r);
      const isArt = artRows.has(r);
      const w = isArt ? arterialWidth : roadWidth;
      const edge = {
        id: `road_${edgeSeq++}`,
        from: a.id,
        to: b.id,
        a: [a.x, a.z],
        b: [b.x, b.z],
        length: Math.hypot(b.x - a.x, b.z - a.z),
        width: w,
        sidewalkWidth,
        kind: isArt ? 'arterial' : 'local',
      };
      a.degree++;
      b.degree++;
      edges.push(edge);
      hEdgeAt.set(`${c}:${r}`, edge);
    }
  }

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c <= cols; c++) {
      const a = nodeAt(c, r);
      const b = nodeAt(c, r + 1);
      const isArt = artCols.has(c);
      const w = isArt ? arterialWidth : roadWidth;
      const edge = {
        id: `road_${edgeSeq++}`,
        from: a.id,
        to: b.id,
        a: [a.x, a.z],
        b: [b.x, b.z],
        length: Math.hypot(b.x - a.x, b.z - a.z),
        width: w,
        sidewalkWidth,
        kind: isArt ? 'arterial' : 'local',
      };
      a.degree++;
      b.degree++;
      edges.push(edge);
      vEdgeAt.set(`${c}:${r}`, edge);
    }
  }

  // 3. Extract enclosed city blocks & strictly inset buildable lots (guaranteed zero road overlap)
  const blocks = [];
  const lots = [];
  const safetyPad = 0.15;

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const p00 = nodeAt(c, r);
      const p10 = nodeAt(c + 1, r);
      const p11 = nodeAt(c + 1, r + 1);
      const p01 = nodeAt(c, r + 1);

      const topEdge = hEdgeAt.get(`${c}:${r}`);
      const botEdge = hEdgeAt.get(`${c}:${r + 1}`);
      const leftEdge = vEdgeAt.get(`${c}:${r}`);
      const rightEdge = vEdgeAt.get(`${c + 1}:${r}`);

      const minX = Math.max(p00.x, p01.x) + leftEdge.width * 0.5 + sidewalkWidth + safetyPad;
      const maxX = Math.min(p10.x, p11.x) - rightEdge.width * 0.5 - sidewalkWidth - safetyPad;
      const minZ = Math.max(p00.z, p10.z) + topEdge.width * 0.5 + sidewalkWidth + safetyPad;
      const maxZ = Math.min(p01.z, p11.z) - botEdge.width * 0.5 - sidewalkWidth - safetyPad;

      const bw = maxX - minX;
      const bd = maxZ - minZ;
      if (bw < 1.5 || bd < 1.5) continue;

      const block = {
        id: `block_${c}_${r}`,
        col: c,
        row: r,
        corners: [[p00.x, p00.z], [p10.x, p10.z], [p11.x, p11.z], [p01.x, p01.z]],
        min: [minX, minZ],
        max: [maxX, maxZ],
        width: bw,
        depth: bd,
        area: bw * bd,
      };
      blocks.push(block);

      const blockLots = subdivideBlockLots(block, Math.min(lotMinSize, bw, bd), lotMaxSize, rng, lots.length);
      for (const lot of blockLots) lots.push(lot);
    }
  }

  const maxHalfRoad = arterialWidth * 0.5 + sidewalkWidth;
  const bounds = {
    min: [ox - maxHalfRoad, 0, oz - maxHalfRoad],
    max: [ox + width + maxHalfRoad, 0.3, oz + depth + maxHalfRoad],
    size: [width + maxHalfRoad * 2, 0.3, depth + maxHalfRoad * 2],
  };

  function buildMesh(meshOpts = {}) {
    const mc = meshOpts && typeof meshOpts === 'object' ? meshOpts : {};
    const roadH = boundNum(mc.roadThickness, 0.08, 0.02, 0.5);
    const swH = boundNum(mc.sidewalkHeight, 0.18, roadH + 0.02, 0.8);

    const roadParts = [];
    const markingParts = [];
    const sidewalkParts = [];
    const lotParts = [];

    // Road segments + dashed centerline markings
    for (const e of edges) {
      const dx = e.b[0] - e.a[0];
      const dz = e.b[1] - e.a[1];
      const len = Math.hypot(dx, dz);
      if (len < 1e-4) continue;
      const ang = -Math.atan2(dz, dx);
      const mx = (e.a[0] + e.b[0]) * 0.5;
      const mz = (e.a[1] + e.b[1]) * 0.5;

      const segGeo = new THREE.BoxGeometry(len, roadH, e.width);
      segGeo.rotateY(ang);
      segGeo.translate(mx, roadH * 0.5, mz);
      roadParts.push(segGeo);

      const dashStep = 4.2;
      const dashLen = 1.8;
      const count = Math.max(1, Math.floor((len - 2) / dashStep));
      const ux = dx / len;
      const uz = dz / len;
      for (let i = 0; i < count; i++) {
        const dist = (i + 0.5) * (len / count);
        const px = e.a[0] + ux * dist;
        const pz = e.a[1] + uz * dist;
        const mGeo = new THREE.BoxGeometry(Math.min(dashLen, len * 0.4), 0.02, e.kind === 'arterial' ? 0.22 : 0.14);
        mGeo.rotateY(ang);
        mGeo.translate(px, roadH + 0.01, pz);
        markingParts.push(mGeo);
      }
    }

    // Intersection asphalt pads sealing rotated road joins cleanly
    for (const n of nodes) {
      const padR = (n.isArterial ? arterialWidth : roadWidth) * 0.56;
      const cyl = new THREE.CylinderGeometry(padR, padR, roadH, 12);
      cyl.translate(n.x, roadH * 0.5, n.z);
      roadParts.push(cyl);
    }

    // City block sidewalk plinths and buildable lot pads
    for (const b of blocks) {
      const swMinX = b.min[0] - sidewalkWidth * 0.75;
      const swMaxX = b.max[0] + sidewalkWidth * 0.75;
      const swMinZ = b.min[1] - sidewalkWidth * 0.75;
      const swMaxZ = b.max[1] + sidewalkWidth * 0.75;
      sidewalkParts.push(makeBoxGeo(swMaxX - swMinX, swH, swMaxZ - swMinZ, (swMinX + swMaxX) * 0.5, swH * 0.5, (swMinZ + swMaxZ) * 0.5));
    }

    for (const lot of lots) {
      const inset = 0.22;
      const w = Math.max(0.5, lot.width - inset * 2);
      const d = Math.max(0.5, lot.depth - inset * 2);
      lotParts.push(makeBoxGeo(w, 0.06, d, lot.x, swH + 0.03, lot.z));
    }

    const group = new THREE.Group();
    group.name = 'procedural-road-network';
    group.userData.archKind = 'roads';
    group.userData.archSeed = seed;

    const addLayer = (name, parts, color, fallback, roughness = 0.88) => {
      const geo = mergeAndConsumeGeometries(parts);
      if (geo.attributes.position.count === 0) {
        geo.dispose();
        return;
      }
      const mat = createArchMaterial(archColor(color, fallback), { roughness });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = name;
      mesh.receiveShadow = true;
      group.add(mesh);
    };

    addLayer('road-asphalt', roadParts, mc.asphaltColor, 0x3b3f46, 0.9);
    addLayer('road-markings', markingParts, mc.markingColor, 0xe8d58a, 0.65);
    addLayer('road-sidewalks', sidewalkParts, mc.sidewalkColor, 0xb8b2a6, 0.86);
    addLayer('road-lots', lotParts, mc.lotColor, 0x7d9664, 0.92);

    return generatedParts(group, 'arch', mc.materials);
  }

  return {
    nodes,
    edges,
    blocks,
    lots,
    bounds,
    buildMesh,
  };
}
