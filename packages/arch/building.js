// Procedural modular building generator for @threedog/arch.
// Supports rectangular ('rect') and L-shaped ('L') footprints, flat/gable/hip roofs,
// recessed windows, open passable exterior & interior doorways, guaranteed interior room
// connectivity (spanning tree + multi-floor stairwells), and exact non-overlapping AABB colliders.
import * as THREE from 'three/webgpu';
import {
  archColor,
  generatedParts,
  archSeed,
  boundInt,
  boundNum,
  createArchMaterial,
  createArchRng,
  disposeArch,
  makeBoxGeo,
  makeCollider,
  stairTreads,
  treadGeometry,
  maybeBakeArchAO,
  mergeAndConsumeGeometries,
  subtractRectHole,
} from './common.js';

const SHAPES = new Set(['rect', 'L']);
const ROOFS = new Set(['flat', 'gable', 'hip', 'none']);

/** Build a non-indexed BufferGeometry from an array of triangle vertex triples [[x,y,z], ...]. */
function buildTriGeometry(tris) {
  const pos = new Float32Array(tris.length * 9);
  const uv = new Float32Array(tris.length * 6);
  for (let i = 0; i < tris.length; i++) {
    const [a, b, c] = tris[i];
    const p = i * 9;
    pos[p] = a[0]; pos[p + 1] = a[1]; pos[p + 2] = a[2];
    pos[p + 3] = b[0]; pos[p + 4] = b[1]; pos[p + 5] = b[2];
    pos[p + 6] = c[0]; pos[p + 7] = c[1]; pos[p + 8] = c[2];
    const u = i * 6;
    uv[u] = a[0] * 0.25; uv[u + 1] = a[2] * 0.25;
    uv[u + 2] = b[0] * 0.25; uv[u + 3] = b[2] * 0.25;
    uv[u + 4] = c[0] * 0.25; uv[u + 5] = c[2] * 0.25;
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  geo.computeVertexNormals();
  return geo;
}

/** Add a quad [a, b, c, d] (CCW looking from outside) to triangle list. */
function pushQuad(tris, a, b, c, d) {
  tris.push([a, b, c], [a, c, d]);
}

/** Create a watertight gable roof shell + gable end triangles over [x0, x1] x [z0, z1]. */
function addGableRoof(roofParts, wallParts, x0, x1, z0, z1, baseY, ridgeH, axis, overhang, wallT) {
  const roofT = 0.14;
  if (axis === 'x') {
    const ox0 = x0 - overhang;
    const ox1 = x1 + overhang;
    const oz0 = z0 - overhang;
    const oz1 = z1 + overhang;
    const zMid = (z0 + z1) * 0.5;
    const halfSpan = (z1 - z0) * 0.5;
    const slope = ridgeH / Math.max(halfSpan, 0.01);
    const eaveY = baseY - overhang * slope;
    const apexY = baseY + ridgeH;

    const tris = [];
    // South slope (+Z facing)
    pushQuad(tris, [ox0, eaveY + roofT, oz1], [ox1, eaveY + roofT, oz1], [ox1, apexY + roofT, zMid], [ox0, apexY + roofT, zMid]);
    pushQuad(tris, [ox1, eaveY, oz1], [ox0, eaveY, oz1], [ox0, apexY, zMid], [ox1, apexY, zMid]);
    pushQuad(tris, [ox0, eaveY, oz1], [ox1, eaveY, oz1], [ox1, eaveY + roofT, oz1], [ox0, eaveY + roofT, oz1]);
    // North slope (-Z facing)
    pushQuad(tris, [ox1, eaveY + roofT, oz0], [ox0, eaveY + roofT, oz0], [ox0, apexY + roofT, zMid], [ox1, apexY + roofT, zMid]);
    pushQuad(tris, [ox0, eaveY, oz0], [ox1, eaveY, oz0], [ox1, apexY, zMid], [ox0, apexY, zMid]);
    pushQuad(tris, [ox1, eaveY, oz0], [ox0, eaveY, oz0], [ox0, eaveY + roofT, oz0], [ox1, eaveY + roofT, oz0]);
    // End fascia caps
    pushQuad(tris, [ox0, eaveY, oz0], [ox0, apexY, zMid], [ox0, apexY + roofT, zMid], [ox0, eaveY + roofT, oz0]);
    pushQuad(tris, [ox0, apexY, zMid], [ox0, eaveY, oz1], [ox0, eaveY + roofT, oz1], [ox0, apexY + roofT, zMid]);
    pushQuad(tris, [ox1, apexY, zMid], [ox1, eaveY, oz0], [ox1, eaveY + roofT, oz0], [ox1, apexY + roofT, zMid]);
    pushQuad(tris, [ox1, eaveY, oz1], [ox1, apexY, zMid], [ox1, apexY + roofT, zMid], [ox1, eaveY + roofT, oz1]);
    roofParts.push(buildTriGeometry(tris));

    // Gable end triangular walls at x0 and x1
    const gTris = [];
    for (const [gx, dir] of [[x0, -1], [x1, 1]]) {
      const a = gx;
      const b = gx - dir * wallT;
      if (dir < 0) {
        gTris.push([[a, baseY, z0], [a, baseY, z1], [a, apexY, zMid]]);
        gTris.push([[b, baseY, z1], [b, baseY, z0], [b, apexY, zMid]]);
      } else {
        gTris.push([[a, baseY, z1], [a, baseY, z0], [a, apexY, zMid]]);
        gTris.push([[b, baseY, z0], [b, baseY, z1], [b, apexY, zMid]]);
      }
    }
    wallParts.push(buildTriGeometry(gTris));
  } else {
    const ox0 = x0 - overhang;
    const ox1 = x1 + overhang;
    const oz0 = z0 - overhang;
    const oz1 = z1 + overhang;
    const xMid = (x0 + x1) * 0.5;
    const halfSpan = (x1 - x0) * 0.5;
    const slope = ridgeH / Math.max(halfSpan, 0.01);
    const eaveY = baseY - overhang * slope;
    const apexY = baseY + ridgeH;

    const tris = [];
    // East slope (+X facing)
    pushQuad(tris, [ox1, eaveY + roofT, oz1], [ox1, eaveY + roofT, oz0], [xMid, apexY + roofT, oz0], [xMid, apexY + roofT, oz1]);
    pushQuad(tris, [ox1, eaveY, oz0], [ox1, eaveY, oz1], [xMid, apexY, oz1], [xMid, apexY, oz0]);
    pushQuad(tris, [ox1, eaveY, oz1], [ox1, eaveY, oz0], [ox1, eaveY + roofT, oz0], [ox1, eaveY + roofT, oz1]);
    // West slope (-X facing)
    pushQuad(tris, [ox0, eaveY + roofT, oz0], [ox0, eaveY + roofT, oz1], [xMid, apexY + roofT, oz1], [xMid, apexY + roofT, oz0]);
    pushQuad(tris, [ox0, eaveY, oz1], [ox0, eaveY, oz0], [xMid, apexY, oz0], [xMid, apexY, oz1]);
    pushQuad(tris, [ox0, eaveY, oz0], [ox0, eaveY, oz1], [ox0, eaveY + roofT, oz1], [ox0, eaveY + roofT, oz0]);
    // End fascia caps
    pushQuad(tris, [ox0, eaveY, oz1], [xMid, apexY, oz1], [xMid, apexY + roofT, oz1], [ox0, eaveY + roofT, oz1]);
    pushQuad(tris, [xMid, apexY, oz1], [ox1, eaveY, oz1], [ox1, eaveY + roofT, oz1], [xMid, apexY + roofT, oz1]);
    pushQuad(tris, [xMid, apexY, oz0], [ox0, eaveY, oz0], [ox0, eaveY + roofT, oz0], [xMid, apexY + roofT, oz0]);
    pushQuad(tris, [ox1, eaveY, oz0], [xMid, apexY, oz0], [xMid, apexY + roofT, oz0], [ox1, eaveY + roofT, oz0]);
    roofParts.push(buildTriGeometry(tris));

    const gTris = [];
    for (const [gz, dir] of [[z0, -1], [z1, 1]]) {
      const a = gz;
      const b = gz - dir * wallT;
      if (dir > 0) {
        gTris.push([[x0, baseY, a], [x1, baseY, a], [xMid, apexY, a]]);
        gTris.push([[x1, baseY, b], [x0, baseY, b], [xMid, apexY, b]]);
      } else {
        gTris.push([[x1, baseY, a], [x0, baseY, a], [xMid, apexY, a]]);
        gTris.push([[x0, baseY, b], [x1, baseY, b], [xMid, apexY, b]]);
      }
    }
    wallParts.push(buildTriGeometry(gTris));
  }
}

/** Create a watertight 4-sloped hip roof geometry over [x0, x1] x [z0, z1]. */
function buildHipRoofGeo(x0, x1, z0, z1, baseY, ridgeH, overhang) {
  const ox0 = x0 - overhang;
  const ox1 = x1 + overhang;
  const oz0 = z0 - overhang;
  const oz1 = z1 + overhang;
  const spanX = ox1 - ox0;
  const spanZ = oz1 - oz0;
  const xMid = (ox0 + ox1) * 0.5;
  const zMid = (oz0 + oz1) * 0.5;
  const topY = baseY + ridgeH;

  const bl = [ox0, baseY, oz1];
  const br = [ox1, baseY, oz1];
  const tr = [ox1, baseY, oz0];
  const tl = [ox0, baseY, oz0];

  const tris = [];
  // Bottom underside cap
  pushQuad(tris, tl, tr, br, bl);

  if (spanX >= spanZ) {
    const inset = Math.min(spanZ * 0.5, spanX * 0.45);
    const rl = [ox0 + inset, topY, zMid];
    const rr = [ox1 - inset, topY, zMid];
    pushQuad(tris, bl, br, rr, rl); // South slope (+Z)
    pushQuad(tris, tr, tl, rl, rr); // North slope (-Z)
    tris.push([tl, bl, rl]); // West hip (-X)
    tris.push([br, tr, rr]); // East hip (+X)
  } else {
    const inset = Math.min(spanX * 0.5, spanZ * 0.45);
    const rf = [xMid, topY, oz1 - inset];
    const rb = [xMid, topY, oz0 + inset];
    pushQuad(tris, br, tr, rb, rf); // East slope (+X)
    pushQuad(tris, tl, bl, rf, rb); // West slope (-X)
    tris.push([bl, br, rf]); // South hip (+Z)
    tris.push([tr, tl, rb]); // North hip (-Z)
  }
  return buildTriGeometry(tris);
}

/**
 * Create a grounded procedural modular building with rectangular or L-shaped footprint,
 * optional flat/gable/hip roof, recessed windows, open doorways, connected interior rooms, and exact colliders.
 *
 * @param {object} [opts]
 */
export function createModularBuilding(opts = {}) {
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const seed = archSeed(cfg.seed, 1);
  const rng = createArchRng(seed);

  const shape = cfg.shape === undefined ? 'rect' : cfg.shape;
  if (!SHAPES.has(shape)) {
    throw new RangeError(`createModularBuilding: shape must be 'rect' or 'L' (got ${JSON.stringify(shape)})`);
  }
  const roof = cfg.roof === undefined ? 'gable' : cfg.roof;
  if (!ROOFS.has(roof)) {
    throw new RangeError(`createModularBuilding: roof must be 'flat', 'gable', 'hip', or 'none' (got ${JSON.stringify(roof)})`);
  }

  const isL = shape === 'L';
  const floors = boundInt(cfg.floors, 2, 1, 8);
  const floorHeight = boundNum(cfg.floorHeight, 3.2, 2.4, 6);
  const wallT = boundNum(cfg.wallThickness, 0.24, 0.12, 0.6);
  const partT = Math.max(0.14, wallT * 0.72);
  const interior = cfg.interior !== false;
  const doorWidth = boundNum(cfg.doorWidth, 1.2, 0.8, 2.4);
  const doorHeight = boundNum(cfg.doorHeight, Math.min(2.2, floorHeight - 0.35), 1.7, floorHeight - 0.25);
  const windowCount = boundInt(cfg.windowCount, 2, 0, 8);
  const wingWindows = windowCount && Math.max(1, Math.floor(windowCount / 2));

  const minDoorClearSpan = 1.0;
  const minSharedWallSpan = partT + minDoorClearSpan;
  const minMainFront = Math.max(2.4, doorWidth + 0.8 + wallT);
  const minWingW = Math.max(2.6, 2 * wallT + minSharedWallSpan + 0.08);
  const minWidth = isL ? Math.max(5.6, minMainFront + minWingW) : 4;
  const width = boundNum(cfg.width, 10, minWidth, 40);
  const depth = boundNum(cfg.depth, 8, 4, 40);

  const maxWingW = Math.max(minWingW, width - minMainFront);
  const wingWidth = isL ? boundNum(cfg.wingWidth, Math.min(width * 0.48, maxWingW), minWingW, maxWingW) : 0;
  const wingDepth = isL ? boundNum(cfg.wingDepth, depth * 0.5, 2.8, 24) : 0;

  const halfW = width * 0.5;
  const halfD = depth * 0.5;
  const wingX0 = halfW - wingWidth;
  const wingZ1 = halfD + wingDepth;
  const totalWallH = floors * floorHeight;

  const wallParts = [];
  const roofParts = [];
  const trimParts = [];
  const glassParts = [];
  const floorParts = [];
  const colliders = [];
  const doorways = [];
  const rooms = [];

  /** Emit a box part and optionally a matching AABB collider. */
  function emitSolid(targetParts, x0, x1, y0, y1, z0, z1, colKind, floorIdx) {
    const sx = x1 - x0;
    const sy = y1 - y0;
    const sz = z1 - z0;
    if (sx <= 1e-4 || sy <= 1e-4 || sz <= 1e-4) return;
    targetParts.push(makeBoxGeo(sx, sy, sz, (x0 + x1) * 0.5, (y0 + y1) * 0.5, (z0 + z1) * 0.5));
    if (colKind) colliders.push(makeCollider(x0, y0, z0, x1, y1, z1, colKind, floorIdx));
  }

  /** Build a solid wall segment with optional recessed windows (collider stays continuous). */
  function emitWindowedSpan(axis, fixed, thickness, u0, u1, y0, h, outwardSign, floorIdx, maxWins) {
    const spanLen = u1 - u0;
    if (spanLen <= 1e-4) return;
    const halfT = thickness * 0.5;

    // Register one clean wall AABB collider for this span.
    if (axis === 'x') {
      colliders.push(makeCollider(u0, y0, fixed - halfT, u1, y0 + h, fixed + halfT, 'wall', floorIdx));
    } else {
      colliders.push(makeCollider(fixed - halfT, y0, u0, fixed + halfT, y0 + h, u1, 'wall', floorIdx));
    }

    const canPlace = maxWins > 0 && outwardSign !== 0 && spanLen >= 1.6 && h >= 2.2;
    const count = canPlace ? Math.min(maxWins, Math.max(1, Math.floor((spanLen - 0.5) / 2.2))) : 0;
    if (count === 0) {
      if (axis === 'x') emitSolid(wallParts, u0, u1, y0, y0 + h, fixed - halfT, fixed + halfT, null);
      else emitSolid(wallParts, fixed - halfT, fixed + halfT, y0, y0 + h, u0, u1, null);
      return;
    }

    const slotW = spanLen / count;
    const winW = Math.min(1.08, slotW * 0.48);
    const winH = Math.min(1.28, h * 0.44);
    const sillY = y0 + Math.max(0.75, (h - winH) * 0.46);
    const headY = sillY + winH;

    let cursor = u0;
    for (let i = 0; i < count; i++) {
      const uc = u0 + (i + 0.5) * slotW;
      const wu0 = uc - winW * 0.5;
      const wu1 = uc + winW * 0.5;

      // Left pier, below sill, above head
      if (axis === 'x') {
        emitSolid(wallParts, cursor, wu0, y0, y0 + h, fixed - halfT, fixed + halfT, null);
        emitSolid(wallParts, wu0, wu1, y0, sillY, fixed - halfT, fixed + halfT, null);
        emitSolid(wallParts, wu0, wu1, headY, y0 + h, fixed - halfT, fixed + halfT, null);
        // Recessed glass pane + sill + trim frame + center mullion
        const glassZ = fixed - outwardSign * (halfT * 0.15);
        glassParts.push(makeBoxGeo(winW, winH, 0.03, uc, (sillY + headY) * 0.5, glassZ));
        const trimZ = fixed + outwardSign * (halfT + 0.03);
        trimParts.push(makeBoxGeo(winW + 0.18, 0.07, 0.12, uc, sillY - 0.02, trimZ));
        trimParts.push(makeBoxGeo(winW + 0.12, 0.06, 0.06, uc, headY + 0.03, fixed + outwardSign * (halfT + 0.015)));
        trimParts.push(makeBoxGeo(0.05, winH, 0.06, uc, (sillY + headY) * 0.5, fixed + outwardSign * 0.01));
      } else {
        emitSolid(wallParts, fixed - halfT, fixed + halfT, y0, y0 + h, cursor, wu0, null);
        emitSolid(wallParts, fixed - halfT, fixed + halfT, y0, sillY, wu0, wu1, null);
        emitSolid(wallParts, fixed - halfT, fixed + halfT, headY, y0 + h, wu0, wu1, null);
        const glassX = fixed - outwardSign * (halfT * 0.15);
        glassParts.push(makeBoxGeo(0.03, winH, winW, glassX, (sillY + headY) * 0.5, uc));
        const trimX = fixed + outwardSign * (halfT + 0.03);
        trimParts.push(makeBoxGeo(0.12, 0.07, winW + 0.18, trimX, sillY - 0.02, uc));
        trimParts.push(makeBoxGeo(0.06, 0.06, winW + 0.12, fixed + outwardSign * (halfT + 0.015), headY + 0.03, uc));
        trimParts.push(makeBoxGeo(0.06, winH, 0.05, fixed + outwardSign * 0.01, (sillY + headY) * 0.5, uc));
      }
      cursor = wu1;
    }
    if (axis === 'x') emitSolid(wallParts, cursor, u1, y0, y0 + h, fixed - halfT, fixed + halfT, null);
    else emitSolid(wallParts, fixed - halfT, fixed + halfT, y0, y0 + h, cursor, u1, null);
  }

  /** Build a wall segment with an open passable doorway cutout (jambs + lintel, NO collider in opening). */
  function emitWallWithDoor(axis, fixed, thickness, u0, u1, y0, h, outwardSign, floorIdx, doorCenter, dw, dh, maxWins) {
    const spanLen = u1 - u0;
    const effDw = Math.min(dw, Math.max(0.75, spanLen - 0.32));
    const margin = Math.max(0.16, Math.min(0.4, (spanLen - effDw) * 0.25));
    const uc = boundNum(doorCenter, (u0 + u1) * 0.5, u0 + effDw * 0.5 + margin, u1 - effDw * 0.5 - margin);
    const d0 = uc - effDw * 0.5;
    const d1 = uc + effDw * 0.5;
    const halfT = thickness * 0.5;

    // Left and right solid wall sections (may include windows on wide exterior spans)
    if (d0 - u0 > 0.04) {
      emitWindowedSpan(axis, fixed, thickness, u0, d0, y0, h, outwardSign, floorIdx, Math.floor(maxWins * 0.5));
    }
    if (u1 - d1 > 0.04) {
      emitWindowedSpan(axis, fixed, thickness, d1, u1, y0, h, outwardSign, floorIdx, Math.ceil(maxWins * 0.5));
    }

    // Lintel above the doorway (leaves [y0, y0 + dh] completely open!)
    const lintelY0 = y0 + dh;
    if (y0 + h - lintelY0 > 0.04) {
      if (axis === 'x') emitSolid(wallParts, d0, d1, lintelY0, y0 + h, fixed - halfT, fixed + halfT, 'wall', floorIdx);
      else emitSolid(wallParts, fixed - halfT, fixed + halfT, lintelY0, y0 + h, d0, d1, 'wall', floorIdx);
    }

    // Decorative door frame trim (non-colliding, sits flush against jambs & header)
    const frameW = 0.07;
    const frameD = thickness + 0.05;
    if (axis === 'x') {
      trimParts.push(makeBoxGeo(frameW, dh, frameD, d0 - frameW * 0.5, y0 + dh * 0.5, fixed));
      trimParts.push(makeBoxGeo(frameW, dh, frameD, d1 + frameW * 0.5, y0 + dh * 0.5, fixed));
      trimParts.push(makeBoxGeo(effDw + frameW * 2, frameW, frameD, uc, y0 + dh + frameW * 0.5, fixed));
    } else {
      trimParts.push(makeBoxGeo(frameD, dh, frameW, fixed, y0 + dh * 0.5, d0 - frameW * 0.5));
      trimParts.push(makeBoxGeo(frameD, dh, frameW, fixed, y0 + dh * 0.5, d1 + frameW * 0.5));
      trimParts.push(makeBoxGeo(frameD, frameW, effDw + frameW * 2, fixed, y0 + dh + frameW * 0.5, uc));
    }

    return {
      center: axis === 'x' ? [uc, y0, fixed] : [fixed, y0, uc],
      normal: axis === 'x' ? [0, 0, outwardSign || 1] : [outwardSign || 1, 0, 0],
      width: effDw,
      height: dh,
    };
  }

  // Plan per-floor interior room layout (deterministic across all floors).
  const splitMainX = isL
    ? wingX0
    : (interior && width - 2 * wallT >= 5.2 ? (-halfW + wallT) + (width - 2 * wallT) * (0.46 + rng() * 0.08) : null);
  const splitMainZ = (interior && depth - 2 * wallT >= 6.2)
    ? (-halfD + wallT) + (depth - 2 * wallT) * (0.48 + rng() * 0.06)
    : null;

  // Place the exterior front doorway safely centered inside the front-left room bay
  // so it never collides with an interior partition wall at splitMainX.
  const frontEndX = isL ? wingX0 : halfW;
  const doorBayLeft = -halfW + wallT;
  const doorBayRight = splitMainX !== null ? (splitMainX - wallT * 0.5) : (frontEndX - wallT);
  const exteriorDoorX = doorBayLeft + (doorBayRight - doorBayLeft) * (0.46 + rng() * 0.08);

  // Choose a stairwell rectangle inside the back-left room when interior && floors > 1.
  const maxStairX1 = (splitMainX !== null ? splitMainX : (halfW - wallT)) - wallT - 0.15;
  const maxStairZ1 = (splitMainZ !== null ? splitMainZ : (halfD - wallT)) - wallT - 0.15;
  const stairX0 = -halfW + wallT + 0.2;
  const stairZ0 = -halfD + wallT + 0.4;   // room for the default mover at the top
  const stairW = Math.max(0.85, Math.min(1.25, maxStairX1 - stairX0));
  const stairD = Math.max(1.1, Math.min(2.2, maxStairZ1 - stairZ0));
  const stairX1 = stairX0 + stairW;
  const stairZ1 = stairZ0 + stairD;

  const floorRoomsByFloor = [];
  let doorwayCounter = 0;

  for (let f = 0; f < floors; f++) {
    const y0 = f * floorHeight;

    // 1. Floor slabs (ground at y = 0..0.08, upper floors with stairwell opening when interior && floors > 1)
    if (f === 0) {
      emitSolid(floorParts, -halfW, halfW, 0, 0.08, -halfD, halfD, 'floor', 0);
      if (isL) emitSolid(floorParts, wingX0, halfW, 0, 0.08, halfD, wingZ1, 'floor', 0);
    } else {
      const slabY0 = y0 - 0.16;
      const mainSlabs = interior
        ? subtractRectHole(-halfW + wallT, halfW - wallT, -halfD + wallT, halfD - wallT, stairX0, stairX1, stairZ0, stairZ1)
        : [[-halfW + wallT, halfW - wallT, -halfD + wallT, halfD - wallT]];
      for (const [sx0, sx1, sz0, sz1] of mainSlabs) {
        emitSolid(floorParts, sx0, sx1, slabY0, y0, sz0, sz1, 'floor', f);
      }
      if (isL) {
        emitSolid(floorParts, wingX0 + wallT, halfW - wallT, slabY0, y0, halfD - wallT, wingZ1 - wallT, 'floor', f);
      }

      // Stair treads connecting floor f - 1 to floor f inside the stairwell opening
      if (interior) {
        const flight = stairTreads((stairX0 + stairX1) / 2, (f - 1) * floorHeight, stairZ1, stairW, floorHeight, -stairD, f - 1, 10, 0.45);
        colliders.push(...flight);
        for (const tread of flight) trimParts.push(treadGeometry(tread, 0.06));
      }
    }

    // 2. Exterior perimeter walls (zero overlap at corners)
    const rightEndZ = isL ? (wingZ1 - wallT) : (halfD - wallT);
    // Back wall (-Z)
    emitWindowedSpan('x', -halfD + wallT * 0.5, wallT, -halfW, halfW, y0, floorHeight, -1, f, windowCount);
    // Left wall (-X)
    emitWindowedSpan('z', -halfW + wallT * 0.5, wallT, -halfD + wallT, halfD - wallT, y0, floorHeight, -1, f, windowCount);
    // Right wall (+X)
    emitWindowedSpan('z', halfW - wallT * 0.5, wallT, -halfD + wallT, rightEndZ, y0, floorHeight, 1, f, windowCount);
    // Front-left wall (+Z): carries the main exterior doorway on ground floor
    let extDoorInfo = null;
    if (f === 0) {
      extDoorInfo = emitWallWithDoor('x', halfD - wallT * 0.5, wallT, -halfW, frontEndX, y0, floorHeight, 1, f, exteriorDoorX, doorWidth, doorHeight, windowCount);
    } else {
      emitWindowedSpan('x', halfD - wallT * 0.5, wallT, -halfW, frontEndX, y0, floorHeight, 1, f, windowCount);
    }
    if (isL) {
      // Wing front wall (+Z)
      emitWindowedSpan('x', wingZ1 - wallT * 0.5, wallT, wingX0, halfW, y0, floorHeight, 1, f, wingWindows);
      // Inner wing left wall (-X), starting at halfD - wallT to seal the inner L-corner cleanly without overlap
      emitWindowedSpan('z', wingX0 + wallT * 0.5, wallT, halfD - wallT, wingZ1 - wallT, y0, floorHeight, -1, f, wingWindows);
    }

    // Floor cornice / band trim
    if (f > 0) {
      trimParts.push(makeBoxGeo(width + 0.14, 0.12, 0.08, 0, y0, -halfD - 0.02));
      trimParts.push(makeBoxGeo(frontEndX + halfW + 0.14, 0.12, 0.08, (-halfW + frontEndX) * 0.5, y0, halfD + 0.02));
      if (isL) trimParts.push(makeBoxGeo(wingWidth + 0.14, 0.12, 0.08, (wingX0 + halfW) * 0.5, y0, wingZ1 + 0.02));
    }

    // 3. Rooms & interior partitions
    const ix0 = -halfW + wallT;
    const ix1 = halfW - wallT;
    const iz0 = -halfD + wallT;
    const iz1 = halfD - wallT;

    const fRooms = [];
    const makeRoom = (idx, rx0, rx1, rz0, rz1) => {
      const id = `f${f}_r${idx}`;
      const hasStairs = interior && floors > 1 && rx0 <= stairX0 + 0.05 && rx1 >= stairX1 - 0.05 && rz0 <= stairZ0 + 0.05 && rz1 >= stairZ1 - 0.05;
      return {
        id,
        floor: f,
        min: [rx0, y0, rz0],
        max: [rx1, y0 + floorHeight, rz1],
        center: [(rx0 + rx1) * 0.5, y0 + floorHeight * 0.5, (rz0 + rz1) * 0.5],
        size: [rx1 - rx0, floorHeight, rz1 - rz0],
        neighbors: [],
        hasExteriorDoor: false,
        hasStairs,
      };
    };

    if (!interior) {
      fRooms.push(makeRoom(0, ix0, ix1, iz0, iz1));
      if (isL) {
        const wr = makeRoom(1, wingX0 + wallT, ix1, halfD, wingZ1 - wallT);
        fRooms[0].neighbors.push(wr.id);
        wr.neighbors.push(fRooms[0].id);
        fRooms.push(wr);
      }
    } else {
      const xCuts = splitMainX !== null ? [ix0, splitMainX, ix1] : [ix0, ix1];
      const zCuts = splitMainZ !== null ? [iz0, splitMainZ, iz1] : [iz0, iz1];
      for (let xi = 0; xi < xCuts.length - 1; xi++) {
        for (let zi = 0; zi < zCuts.length - 1; zi++) {
          fRooms.push(makeRoom(fRooms.length, xCuts[xi], xCuts[xi + 1], zCuts[zi], zCuts[zi + 1]));
        }
      }
      if (isL) {
        fRooms.push(makeRoom(fRooms.length, wingX0 + wallT, ix1, halfD - wallT, wingZ1 - wallT));
      }
    }

    // Bind exterior front doorway on ground floor to its containing room.
    let entryRoomIdx = 0;
    if (f === 0 && extDoorInfo) {
      const dx = extDoorInfo.center[0];
      let bestIdx = 0;
      let bestDist = Infinity;
      for (let i = 0; i < fRooms.length; i++) {
        const r = fRooms[i];
        const insideX = dx >= r.min[0] - 0.2 && dx <= r.max[0] + 0.2;
        const touchesFront = Math.abs(r.max[2] - iz1) < 0.35;
        const d = Math.hypot(dx - r.center[0], iz1 - r.max[2]);
        if (insideX && touchesFront) {
          bestIdx = i;
          break;
        }
        if (d < bestDist) {
          bestDist = d;
          bestIdx = i;
        }
      }
      entryRoomIdx = bestIdx;
      fRooms[bestIdx].hasExteriorDoor = true;
      doorways.push({
        id: `door_${doorwayCounter++}`,
        floor: 0,
        exterior: true,
        position: extDoorInfo.center,
        normal: extDoorInfo.normal,
        width: extDoorInfo.width,
        height: extDoorInfo.height,
        rooms: [fRooms[bestIdx].id, null],
      });
    } else if (f > 0) {
      const stairIdx = fRooms.findIndex(r => r.hasStairs);
      if (stairIdx >= 0) entryRoomIdx = stairIdx;
    }

    // Discover shared interior walls between rooms on floor `f`, build spanning tree, emit partitions + doorways.
    if (interior && fRooms.length > 1) {
      const sharedWalls = [];
      const eps = 0.05;
      for (let i = 0; i < fRooms.length; i++) {
        for (let j = i + 1; j < fRooms.length; j++) {
          const a = fRooms[i];
          const b = fRooms[j];
          // Shared vertical wall (along Z, constant X)
          if (Math.abs(a.max[0] - b.min[0]) < eps || Math.abs(b.max[0] - a.min[0]) < eps) {
            const xWall = Math.abs(a.max[0] - b.min[0]) < eps ? a.max[0] : b.max[0];
            const zA = Math.max(a.min[2], b.min[2]);
            const zB = Math.min(a.max[2], b.max[2]);
            if (zB - zA >= minSharedWallSpan - 1e-6) {
              sharedWalls.push({ i, j, axis: 'z', fixed: xWall, u0: zA, u1: zB });
            }
          }
          // Shared horizontal wall (along X, constant Z)
          if (Math.abs(a.max[2] - b.min[2]) < eps || Math.abs(b.max[2] - a.min[2]) < eps) {
            const zWall = Math.abs(a.max[2] - b.min[2]) < eps ? a.max[2] : b.max[2];
            const xA = Math.max(a.min[0], b.min[0]);
            const xB = Math.min(a.max[0], b.max[0]);
            if (xB - xA >= minSharedWallSpan - 1e-6) {
              sharedWalls.push({ i, j, axis: 'x', fixed: zWall, u0: xA, u1: xB });
            }
          }
        }
      }

      // BFS spanning tree from entryRoomIdx ensures 100% room connectivity on this floor.
      const adj = Array.from({ length: fRooms.length }, () => []);
      sharedWalls.forEach((w, idx) => {
        adj[w.i].push({ to: w.j, idx });
        adj[w.j].push({ to: w.i, idx });
      });
      const visited = new Uint8Array(fRooms.length);
      const openWallIdx = new Set();
      const bfsQueue = [entryRoomIdx];
      visited[entryRoomIdx] = 1;
      let head = 0;
      while (head < bfsQueue.length) {
        const cur = bfsQueue[head++];
        const edges = adj[cur].slice().sort((e1, e2) => (e1.to - e2.to) + (rng() - 0.5) * 0.1);
        for (const e of edges) {
          if (!visited[e.to]) {
            visited[e.to] = 1;
            openWallIdx.add(e.idx);
            bfsQueue.push(e.to);
          }
        }
      }

      for (let wi = 0; wi < sharedWalls.length; wi++) {
        const sw = sharedWalls[wi];
        const hasDoor = openWallIdx.has(wi);
        const u0Trim = sw.u0 + partT * 0.5;
        const u1Trim = sw.u1 - partT * 0.5;
        if (hasDoor && u1Trim - u0Trim >= minDoorClearSpan - 1e-5) {
          const info = emitWallWithDoor(sw.axis, sw.fixed, partT, u0Trim, u1Trim, y0, floorHeight, 0, f, (u0Trim + u1Trim) * 0.5, doorWidth, doorHeight, 0);
          const rA = fRooms[sw.i];
          const rB = fRooms[sw.j];
          rA.neighbors.push(rB.id);
          rB.neighbors.push(rA.id);
          doorways.push({
            id: `door_${doorwayCounter++}`,
            floor: f,
            exterior: false,
            position: info.center,
            normal: info.normal,
            width: info.width,
            height: info.height,
            rooms: [rA.id, rB.id],
          });
        } else {
          emitWindowedSpan(sw.axis, sw.fixed, partT, u0Trim, u1Trim, y0, floorHeight, 0, f, 0);
        }
      }
    }

    // Link inter-floor stairwell rooms vertically
    if (f > 0 && interior) {
      const prevStair = floorRoomsByFloor[f - 1].find(r => r.hasStairs) ?? floorRoomsByFloor[f - 1][0];
      const curStair = fRooms.find(r => r.hasStairs) ?? fRooms[0];
      if (prevStair && curStair) {
        prevStair.neighbors.push(curStair.id);
        curStair.neighbors.push(prevStair.id);
      }
    }

    floorRoomsByFloor.push(fRooms);
    for (const r of fRooms) rooms.push(r);
  }

  // 4. Roof geometry and roof colliders
  const roofBaseY = totalWallH;
  let roofTopY = roofBaseY;
  if (roof === 'flat') {
    const parapetH = 0.55;
    roofTopY = roofBaseY + parapetH + 0.1;
    emitSolid(roofParts, -halfW, halfW, roofBaseY, roofBaseY + 0.18, -halfD, halfD, null);
    if (isL) emitSolid(roofParts, wingX0, halfW, roofBaseY, roofBaseY + 0.18, halfD, wingZ1, null);
    // Perimeter parapets
    const rightEndZ = isL ? (wingZ1 - wallT) : (halfD - wallT);
    emitSolid(wallParts, -halfW, halfW, roofBaseY, roofBaseY + parapetH, -halfD, -halfD + wallT, null);
    emitSolid(wallParts, -halfW, frontEndX, roofBaseY, roofBaseY + parapetH, halfD - wallT, halfD, null);
    emitSolid(wallParts, -halfW, -halfW + wallT, roofBaseY, roofBaseY + parapetH, -halfD + wallT, halfD - wallT, null);
    emitSolid(wallParts, halfW - wallT, halfW, roofBaseY, roofBaseY + parapetH, -halfD + wallT, rightEndZ, null);
    if (isL) {
      emitSolid(wallParts, wingX0, halfW, roofBaseY, roofBaseY + parapetH, wingZ1 - wallT, wingZ1, null);
      emitSolid(wallParts, wingX0, wingX0 + wallT, roofBaseY, roofBaseY + parapetH, halfD, wingZ1 - wallT, null);
    }
    // Coping trim
    emitSolid(trimParts, -halfW - 0.05, halfW + 0.05, roofBaseY + parapetH, roofTopY, -halfD - 0.05, -halfD + wallT + 0.05, null);
    emitSolid(trimParts, -halfW - 0.05, frontEndX + 0.05, roofBaseY + parapetH, roofTopY, halfD - wallT - 0.05, halfD + 0.05, null);
    if (isL) emitSolid(trimParts, wingX0 - 0.05, halfW + 0.05, roofBaseY + parapetH, roofTopY, wingZ1 - wallT - 0.05, wingZ1 + 0.05, null);
    colliders.push(makeCollider(-halfW, roofBaseY, -halfD, halfW, roofTopY, halfD, 'roof'));
    if (isL) colliders.push(makeCollider(wingX0, roofBaseY, halfD, halfW, roofTopY, wingZ1, 'roof'));
  } else if (roof === 'gable') {
    const overhang = 0.32;
    const ridgeH = Math.max(1.4, Math.min(4.2, Math.min(width, depth) * 0.34));
    roofTopY = roofBaseY + ridgeH + 0.16;
    const mainAxis = isL ? 'x' : (width >= depth ? 'x' : 'z');
    addGableRoof(roofParts, wallParts, -halfW, halfW, -halfD, halfD, roofBaseY, ridgeH, mainAxis, overhang, wallT);
    colliders.push(makeCollider(-halfW, roofBaseY, -halfD, halfW, roofTopY, halfD, 'roof'));
    if (isL) {
      const wingRidgeH = Math.min(ridgeH, Math.max(1.2, wingWidth * 0.38));
      addGableRoof(roofParts, wallParts, wingX0, halfW, 0, wingZ1, roofBaseY, wingRidgeH, 'z', overhang, wallT);
      colliders.push(makeCollider(wingX0, roofBaseY, halfD, halfW, roofBaseY + wingRidgeH + 0.16, wingZ1, 'roof'));
    }
  } else if (roof === 'hip') {
    const overhang = 0.34;
    const ridgeH = Math.max(1.4, Math.min(4.2, Math.min(width, depth) * 0.34));
    roofTopY = roofBaseY + ridgeH;
    roofParts.push(buildHipRoofGeo(-halfW, halfW, -halfD, halfD, roofBaseY, ridgeH, overhang));
    colliders.push(makeCollider(-halfW, roofBaseY, -halfD, halfW, roofTopY, halfD, 'roof'));
    if (isL) {
      const wingRidgeH = Math.min(ridgeH * 0.96, Math.max(1.2, wingWidth * 0.4));
      roofParts.push(buildHipRoofGeo(wingX0, halfW, 0, wingZ1, roofBaseY, wingRidgeH, overhang));
      colliders.push(makeCollider(wingX0, roofBaseY, halfD, halfW, roofBaseY + wingRidgeH, wingZ1, 'roof'));
    }
  }

  // 5. Merge by material slot, optionally bake vertex AO, and assemble THREE.Group.
  const wallGeo = mergeAndConsumeGeometries(wallParts);
  const roofGeo = mergeAndConsumeGeometries(roofParts);
  const trimGeo = mergeAndConsumeGeometries(trimParts);
  const glassGeo = mergeAndConsumeGeometries(glassParts);
  const floorGeo = mergeAndConsumeGeometries(floorParts);

  const hasAo = Boolean(cfg.ao);
  if (hasAo) {
    maybeBakeArchAO(wallGeo, cfg.ao, [roofGeo, trimGeo, floorGeo], seed);
    maybeBakeArchAO(roofGeo, cfg.ao, [wallGeo], seed + 7);
    maybeBakeArchAO(trimGeo, cfg.ao, [wallGeo], seed + 13);
  }

  const wallMat = createArchMaterial(archColor(cfg.wallColor, 0xd8cfc2), { roughness: 0.86, vertexColors: hasAo });
  const roofMat = createArchMaterial(archColor(cfg.roofColor, 0x7c3f32), { roughness: 0.78, vertexColors: hasAo });
  const trimMat = createArchMaterial(archColor(cfg.trimColor, 0x5c554d), { roughness: 0.72, vertexColors: hasAo });
  const glassMat = createArchMaterial(archColor(cfg.glassColor, 0x3a586e), { roughness: 0.16, metalness: 0.25 });
  const floorMat = createArchMaterial(archColor(cfg.floorColor, 0x928679), { roughness: 0.9 });

  const group = new THREE.Group();
  group.name = `modular-building-${shape}-${roof}`;
  group.userData.archKind = 'building';
  group.userData.archSeed = seed;

  const addMesh = (name, geo, mat) => {
    if (!geo || geo.attributes.position.count === 0) {
      geo?.dispose();
      mat.dispose();
      return;
    }
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = name;
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    group.add(mesh);
  };

  addMesh('walls', wallGeo, wallMat);
  addMesh('roof', roofGeo, roofMat);
  addMesh('trim', trimGeo, trimMat);
  addMesh('glass', glassGeo, glassMat);
  addMesh('floors', floorGeo, floorMat);

  group.updateMatrixWorld(true);
  const actualBox = new THREE.Box3().setFromObject(group);
  const bounds = {
    min: [actualBox.min.x, actualBox.min.y, actualBox.min.z],
    max: [actualBox.max.x, actualBox.max.y, actualBox.max.z],
    size: [
      actualBox.max.x - actualBox.min.x,
      actualBox.max.y - actualBox.min.y,
      actualBox.max.z - actualBox.min.z,
    ],
  };

  return {
    group: generatedParts(group, 'arch', cfg.materials),
    colliders,
    doorways,
    rooms,
    bounds,
    dispose() {
      disposeArch(group);
    },
  };
}
