// Pure JS Delaunay triangulation (Bowyer-Watson) + Kruskal MST 3D dungeon generator for @threedog/arch.
// Produces non-overlapping rooms, 100% connected corridor graphs with optional loops,
// multi-floor stairwells, exact perimeter AABB colliders leaving doorways open, and buildMesh().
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
  makeCollider,
  stairTreads,
  treadGeometry,
  maybeBakeArchAO,
  mergeAndConsumeGeometries,
  subtractRectHole,
} from './common.js';

/** Exact 2D circumcircle test for Bowyer-Watson Delaunay triangulation. */
function inCircumcircle(p, a, b, c) {
  let ax = a.x; let az = a.z;
  let bx = b.x; let bz = b.z;
  let cx = c.x; let cz = c.z;
  const orient = (bx - ax) * (cz - az) - (bz - az) * (cx - ax);
  if (Math.abs(orient) < 1e-10) return false;
  if (orient < 0) {
    const tx = bx; const tz = bz;
    bx = cx; bz = cz;
    cx = tx; cz = tz;
  }
  const dax = ax - p.x; const daz = az - p.z;
  const dbx = bx - p.x; const dbz = bz - p.z;
  const dcx = cx - p.x; const dcz = cz - p.z;
  const det =
    (dax * dax + daz * daz) * (dbx * dcz - dcx * dbz) -
    (dbx * dbx + dbz * dbz) * (dax * dcz - dcx * daz) +
    (dcx * dcx + dcz * dcz) * (dax * dbz - dbx * daz);
  return det > 1e-9;
}

/**
 * Compute undirected Delaunay triangulation edges for a list of 2D points [{ x, z }].
 * Includes a collinear/degenerate fallback so every point is always reachable.
 */
function bowyerWatsonEdges(points) {
  const n = points.length;
  if (n <= 1) return [];
  if (n === 2) {
    return [{ a: 0, b: 1, dist: Math.hypot(points[0].x - points[1].x, points[0].z - points[1].z) }];
  }

  let minX = Infinity; let maxX = -Infinity;
  let minZ = Infinity; let maxZ = -Infinity;
  for (const p of points) {
    if (p.x < minX) minX = p.x;
    if (p.x > maxX) maxX = p.x;
    if (p.z < minZ) minZ = p.z;
    if (p.z > maxZ) maxZ = p.z;
  }
  const span = Math.max(maxX - minX, maxZ - minZ, 1) * 12;
  const mx = (minX + maxX) * 0.5;
  const mz = (minZ + maxZ) * 0.5;

  const verts = [
    ...points,
    { x: mx - 2 * span, z: mz - span },
    { x: mx, z: mz + 2 * span },
    { x: mx + 2 * span, z: mz - span },
  ];

  let triangles = [[n, n + 1, n + 2]];

  for (let pi = 0; pi < n; pi++) {
    const p = verts[pi];
    const bad = [];
    const good = [];
    for (const tri of triangles) {
      if (inCircumcircle(p, verts[tri[0]], verts[tri[1]], verts[tri[2]])) {
        bad.push(tri);
      } else {
        good.push(tri);
      }
    }

    // Boundary edges of the polygonal hole appear in exactly one bad triangle.
    const edgeCounts = new Map();
    for (const [u, v, w] of bad) {
      const pairs = [[u, v], [v, w], [w, u]];
      for (const [e0, e1] of pairs) {
        const key = e0 < e1 ? `${e0}:${e1}` : `${e1}:${e0}`;
        const prev = edgeCounts.get(key);
        if (prev) prev.count++;
        else edgeCounts.set(key, { u: e0, v: e1, count: 1 });
      }
    }

    for (const e of edgeCounts.values()) {
      if (e.count === 1) good.push([e.u, e.v, pi]);
    }
    triangles = good;
  }

  const edgeSet = new Map();
  for (const [u, v, w] of triangles) {
    if (u >= n || v >= n || w >= n) continue;
    for (const [e0, e1] of [[u, v], [v, w], [w, u]]) {
      const a = Math.min(e0, e1);
      const b = Math.max(e0, e1);
      const key = `${a}:${b}`;
      if (!edgeSet.has(key)) {
        edgeSet.set(key, {
          a,
          b,
          dist: Math.hypot(points[a].x - points[b].x, points[a].z - points[b].z),
        });
      }
    }
  }

  // Fallback for strictly collinear point sets: link sorted consecutive points.
  if (edgeSet.size < n - 1) {
    const order = points.map((p, i) => ({ i, x: p.x, z: p.z }))
      .sort((p1, p2) => (p1.x - p2.x) || (p1.z - p2.z));
    for (let k = 0; k < order.length - 1; k++) {
      const a = Math.min(order[k].i, order[k + 1].i);
      const b = Math.max(order[k].i, order[k + 1].i);
      const key = `${a}:${b}`;
      if (!edgeSet.has(key)) {
        edgeSet.set(key, {
          a,
          b,
          dist: Math.hypot(points[a].x - points[b].x, points[a].z - points[b].z),
        });
      }
    }
  }

  return Array.from(edgeSet.values()).sort((e1, e2) => (e1.dist - e2.dist) || (e1.a - e2.a) || (e1.b - e2.b));
}

/** Kruskal Minimum Spanning Tree using Union-Find with guaranteed single-component bridging. */
function kruskalMst(nodeCount, sortedEdges, points) {
  const parent = new Int32Array(nodeCount);
  const rank = new Int32Array(nodeCount);
  for (let i = 0; i < nodeCount; i++) parent[i] = i;

  const find = x => {
    while (parent[x] !== x) {
      parent[x] = parent[parent[x]];
      x = parent[x];
    }
    return x;
  };

  const union = (ra, rb) => {
    if (rank[ra] < rank[rb]) parent[ra] = rb;
    else if (rank[ra] > rank[rb]) parent[rb] = ra;
    else { parent[rb] = ra; rank[ra]++; }
  };

  const mst = [];
  const extra = [];
  for (const e of sortedEdges) {
    const ra = find(e.a);
    const rb = find(e.b);
    if (ra !== rb) {
      union(ra, rb);
      mst.push(e);
    } else {
      extra.push(e);
    }
  }

  // Guarantee 100% single connected component even on collinear / narrow degenerate layouts
  // where Bowyer-Watson Delaunay triangles may leave isolated components.
  while (mst.length < nodeCount - 1 && points && points.length === nodeCount) {
    let bestA = -1;
    let bestB = -1;
    let bestDist = Infinity;
    for (let i = 0; i < nodeCount; i++) {
      const ri = find(i);
      for (let j = i + 1; j < nodeCount; j++) {
        if (find(j) === ri) continue;
        const d = Math.hypot(points[i].x - points[j].x, points[i].z - points[j].z);
        if (d < bestDist) {
          bestDist = d;
          bestA = i;
          bestB = j;
        }
      }
    }
    if (bestA < 0) break;
    union(find(bestA), find(bestB));
    mst.push({ a: bestA, b: bestB, dist: bestDist });
  }

  return { mst, extra };
}

/** Rasterize a rectangle onto an integer occupancy grid (1 = walkable floor). */
function fillGridRect(grid, gw, gh, x0, z0, x1, z1) {
  const ix0 = Math.max(1, Math.min(gw - 2, Math.floor(x0)));
  const ix1 = Math.max(1, Math.min(gw - 2, Math.ceil(x1) - 1));
  const iz0 = Math.max(1, Math.min(gh - 2, Math.floor(z0)));
  const iz1 = Math.max(1, Math.min(gh - 2, Math.ceil(z1) - 1));
  for (let z = iz0; z <= iz1; z++) {
    const row = z * gw;
    for (let x = ix0; x <= ix1; x++) grid[row + x] = 1;
  }
}

/**
 * Extract merged perimeter wall runs around walkable cells (value 1) against void cells (value 0).
 * Produces compact non-overlapping wall boxes leaving all corridor/room junctions open.
 */
function extractPerimeterWalls(grid, gw, gh, ox, oz, y0, wallH, wallT, floorIdx) {
  const walls = [];
  const halfT = wallT * 0.5;

  // Horizontal wall runs along Z boundaries (north and south faces of walkable cells).
  for (let z = 0; z <= gh; z++) {
    for (const side of [-1, 1]) {
      let runStart = -1;
      for (let x = 0; x <= gw; x++) {
        let needWall = false;
        if (x < gw) {
          if (side === -1) {
            needWall = z < gh && grid[z * gw + x] === 1 && (z === 0 || grid[(z - 1) * gw + x] === 0);
          } else {
            needWall = z > 0 && grid[(z - 1) * gw + x] === 1 && (z === gh || grid[z * gw + x] === 0);
          }
        }
        if (needWall && runStart < 0) runStart = x;
        if (!needWall && runStart >= 0) {
          const wx0 = ox + runStart;
          const wx1 = ox + x;
          const wz = oz + z + (side === -1 ? -halfT : halfT);
          walls.push(makeCollider(wx0, y0, wz - halfT, wx1, y0 + wallH, wz + halfT, 'wall', floorIdx));
          runStart = -1;
        }
      }
    }
  }

  // Vertical wall runs along X boundaries (west and east faces of walkable cells).
  for (let x = 0; x <= gw; x++) {
    for (const side of [-1, 1]) {
      let runStart = -1;
      for (let z = 0; z <= gh; z++) {
        let needWall = false;
        if (z < gh) {
          if (side === -1) {
            needWall = x < gw && grid[z * gw + x] === 1 && (x === 0 || grid[z * gw + (x - 1)] === 0);
          } else {
            needWall = x > 0 && grid[z * gw + (x - 1)] === 1 && (x === gw || grid[z * gw + x] === 0);
          }
        }
        if (needWall && runStart < 0) runStart = z;
        if (!needWall && runStart >= 0) {
          const wz0 = oz + runStart;
          const wz1 = oz + z;
          const wx = ox + x + (side === -1 ? -halfT : halfT);
          walls.push(makeCollider(wx - halfT, y0, wz0, wx + halfT, y0 + wallH, wz1, 'wall', floorIdx));
          runStart = -1;
        }
      }
    }
  }

  return walls;
}

/**
 * Generate a deterministic 3D multi-floor dungeon using seeded non-overlapping room placement,
 * exact Bowyer-Watson Delaunay triangulation, Kruskal MST + loop edges, orthogonal corridors,
 * inter-floor stair connectors, and merged perimeter colliders.
 *
 * @param {object} [opts]
 */
export function generateDungeon(opts = {}) {
  const cfg = opts && typeof opts === 'object' ? opts : {};
  const seed = archSeed(cfg.seed, 1);
  const rng = createArchRng(seed);

  const width = boundInt(cfg.width, 64, 20, 160);
  const depth = boundInt(cfg.depth, 64, 20, 160);
  const floors = boundInt(cfg.floors, 1, 1, 6);
  const targetRooms = boundInt(cfg.roomCount, 12, 2, 48);
  const minRoomSize = boundInt(cfg.minRoomSize, 6, 4, 20);
  const maxRoomSize = boundInt(cfg.maxRoomSize, Math.max(minRoomSize + 4, 14), minRoomSize, 28);
  const corridorWidth = boundInt(cfg.corridorWidth, 3, 2, 6);
  const floorHeight = boundNum(cfg.floorHeight, 4, 2.6, 8);
  const loopChance = boundNum(cfg.loopChance, 0.15, 0, 1);

  const ox = -Math.floor(width * 0.5);
  const oz = -Math.floor(depth * 0.5);
  const pad = 2;

  const rooms = [];
  const corridors = [];
  const stairs = [];
  const edges = [];
  const mstEdges = [];
  const colliders = [];
  const floorRooms = [];
  const floorGrids = [];

  let roomSeq = 0;
  let corridorSeq = 0;
  let stairSeq = 0;

  for (let f = 0; f < floors; f++) {
    const y0 = f * floorHeight;
    const placed = [];
    const attempts = targetRooms * 28;

    for (let a = 0; a < attempts && placed.length < targetRooms; a++) {
      const rw = minRoomSize + Math.floor(rng() * (maxRoomSize - minRoomSize + 1));
      const rd = minRoomSize + Math.floor(rng() * (maxRoomSize - minRoomSize + 1));
      const maxX = width - pad - rw;
      const maxZ = depth - pad - rd;
      if (maxX <= pad || maxZ <= pad) continue;
      const gx = pad + Math.floor(rng() * (maxX - pad + 1));
      const gz = pad + Math.floor(rng() * (maxZ - pad + 1));

      let overlaps = false;
      for (const other of placed) {
        if (gx < other.gx1 + 2 && gx + rw + 2 > other.gx0 && gz < other.gz1 + 2 && gz + rd + 2 > other.gz0) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) continue;
      placed.push({ gx0: gx, gz0: gz, gx1: gx + rw, gz1: gz + rd, rw, rd });
    }

    // Deterministic grid fallback ensures at least 2 non-overlapping rooms even in tight bounds.
    if (placed.length < 2) {
      placed.length = 0;
      const rw = Math.min(minRoomSize, Math.max(4, Math.floor((width - 6) * 0.4)));
      const rd = Math.min(minRoomSize, Math.max(4, Math.floor((depth - 6) * 0.4)));
      placed.push(
        { gx0: 2, gz0: 2, gx1: 2 + rw, gz1: 2 + rd, rw, rd },
        { gx0: width - 2 - rw, gz0: depth - 2 - rd, gx1: width - 2, gz1: depth - 2, rw, rd },
      );
    }

    const fList = placed.map(p => {
      const id = `d_f${f}_r${roomSeq++}`;
      const x0 = ox + p.gx0;
      const z0 = oz + p.gz0;
      const x1 = ox + p.gx1;
      const z1 = oz + p.gz1;
      return {
        id,
        floor: f,
        min: [x0, y0, z0],
        max: [x1, y0 + floorHeight, z1],
        center: [(x0 + x1) * 0.5, y0, (z0 + z1) * 0.5],
        size: [p.rw, floorHeight, p.rd],
        neighbors: [],
        _grid: p,
      };
    });

    // Delaunay triangulation + Kruskal MST (with cross-component connectivity bridge) + loop edges
    const pts = fList.map(r => ({ x: r.center[0], z: r.center[2] }));
    const delEdges = bowyerWatsonEdges(pts);
    const { mst, extra } = kruskalMst(fList.length, delEdges, pts);

    const activeEdges = [...mst];
    for (const e of extra) {
      if (rng() < loopChance) activeEdges.push(e);
    }

    const grid = new Uint8Array(width * depth);
    for (const r of fList) {
      fillGridRect(grid, width, depth, r._grid.gx0, r._grid.gz0, r._grid.gx1, r._grid.gz1);
    }

    for (const e of mst) {
      mstEdges.push({ from: fList[e.a].id, to: fList[e.b].id, floor: f, length: e.dist });
    }

    const halfCW = corridorWidth * 0.5;
    for (const e of activeEdges) {
      const rA = fList[e.a];
      const rB = fList[e.b];
      if (!rA.neighbors.includes(rB.id)) rA.neighbors.push(rB.id);
      if (!rB.neighbors.includes(rA.id)) rB.neighbors.push(rA.id);
      edges.push({ from: rA.id, to: rB.id, floor: f, length: e.dist });

      const ax = rA.center[0] - ox;
      const az = rA.center[2] - oz;
      const bx = rB.center[0] - ox;
      const bz = rB.center[2] - oz;
      const horizFirst = rng() < 0.5;
      const segs = [];

      const pushSeg = (sx0, sz0, sx1, sz1) => {
        const x0 = Math.min(sx0, sx1);
        const x1 = Math.max(sx0, sx1);
        const z0 = Math.min(sz0, sz1);
        const z1 = Math.max(sz0, sz1);
        fillGridRect(grid, width, depth, x0, z0, x1, z1);
        const wx0 = ox + Math.floor(x0);
        const wx1 = ox + Math.ceil(x1);
        const wz0 = oz + Math.floor(z0);
        const wz1 = oz + Math.ceil(z1);
        segs.push({
          min: [wx0, y0, wz0],
          max: [wx1, y0 + floorHeight, wz1],
          center: [(wx0 + wx1) * 0.5, y0, (wz0 + wz1) * 0.5],
          size: [wx1 - wx0, floorHeight, wz1 - wz0],
        });
      };

      if (horizFirst) {
        pushSeg(Math.min(ax, bx) - halfCW, az - halfCW, Math.max(ax, bx) + halfCW, az + halfCW);
        pushSeg(bx - halfCW, Math.min(az, bz) - halfCW, bx + halfCW, Math.max(az, bz) + halfCW);
      } else {
        pushSeg(ax - halfCW, Math.min(az, bz) - halfCW, ax + halfCW, Math.max(az, bz) + halfCW);
        pushSeg(Math.min(ax, bx) - halfCW, bz - halfCW, Math.max(ax, bx) + halfCW, bz + halfCW);
      }

      corridors.push({
        id: `cor_${corridorSeq++}`,
        floor: f,
        fromRoom: rA.id,
        toRoom: rB.id,
        segments: segs,
      });
    }

    floorRooms.push(fList);
    floorGrids.push(grid);
    for (const r of fList) rooms.push(r);
  }

  // Inter-floor stair connectors
  for (let f = 0; f < floors - 1; f++) {
    const lowerList = floorRooms[f];
    const upperList = floorRooms[f + 1];
    let bestA = lowerList[0];
    let bestB = upperList[0];
    let bestD = Infinity;
    for (const a of lowerList) {
      for (const b of upperList) {
        const d = Math.hypot(a.center[0] - b.center[0], a.center[2] - b.center[2]);
        if (d < bestD) {
          bestD = d;
          bestA = a;
          bestB = b;
        }
      }
    }

    const sx = Math.round((bestA.center[0] + bestB.center[0]) * 0.5);
    const sz = Math.round((bestA.center[2] + bestB.center[2]) * 0.5);
    const stairW = 2.4;
    const stairD = 3.2;

    // Connect both rooms to the stair landing on their respective grids
    const halfCW = corridorWidth * 0.5;
    for (const [fIdx, r] of [[f, bestA], [f + 1, bestB]]) {
      const gx = sx - ox;
      const gz = sz - oz;
      const rx = r.center[0] - ox;
      const rz = r.center[2] - oz;
      fillGridRect(floorGrids[fIdx], width, depth, gx - 2, gz - 2, gx + 2, gz + 2);
      fillGridRect(floorGrids[fIdx], width, depth, Math.min(rx, gx) - halfCW, rz - halfCW, Math.max(rx, gx) + halfCW, rz + halfCW);
      fillGridRect(floorGrids[fIdx], width, depth, gx - halfCW, Math.min(rz, gz) - halfCW, gx + halfCW, Math.max(rz, gz) + halfCW);
    }

    bestA.neighbors.push(bestB.id);
    bestB.neighbors.push(bestA.id);
    const stairObj = {
      id: `stair_${stairSeq++}`,
      fromFloor: f,
      toFloor: f + 1,
      fromRoom: bestA.id,
      toRoom: bestB.id,
      position: [sx, f * floorHeight, sz],
      topPosition: [sx, (f + 1) * floorHeight, sz],
      width: stairW,
      depth: stairD,
      height: floorHeight,
    };
    stairs.push(stairObj);
    edges.push({ from: bestA.id, to: bestB.id, floor: f, length: floorHeight, isStair: true });
    mstEdges.push({ from: bestA.id, to: bestB.id, floor: f, length: floorHeight, isStair: true });
  }

  // Extract merged floor and wall colliders per floor from the final occupancy grids.
  const wallT = 0.36;
  const floorRectsPerFloor = [];
  for (let f = 0; f < floors; f++) {
    const y0 = f * floorHeight;
    const grid = floorGrids[f];
    const walls = extractPerimeterWalls(grid, width, depth, ox, oz, y0, floorHeight, wallT, f);
    for (const w of walls) colliders.push(w);

    // Greedy horizontal strips for floor slabs, carving openings above incoming stairwells
    let rects = [];
    for (let z = 0; z < depth; z++) {
      let start = -1;
      for (let x = 0; x <= width; x++) {
        const on = x < width && grid[z * width + x] === 1;
        if (on && start < 0) start = x;
        if (!on && start >= 0) {
          rects.push([ox + start, ox + x, oz + z, oz + z + 1]);
          start = -1;
        }
      }
    }
    for (const st of stairs) {
      if (st.toFloor !== f) continue;
      const hx0 = st.topPosition[0] - st.width * 0.5;
      const hx1 = st.topPosition[0] + st.width * 0.5;
      const hz0 = st.topPosition[2] - st.depth * 0.5;
      const hz1 = st.topPosition[2] + st.depth * 0.5;
      const carved = [];
      for (const r of rects) {
        for (const sub of subtractRectHole(r[0], r[1], r[2], r[3], hx0, hx1, hz0, hz1)) carved.push(sub);
      }
      rects = carved;
    }
    floorRectsPerFloor.push(rects);
    for (const [rx0, rx1, rz0, rz1] of rects) {
      colliders.push(makeCollider(rx0, y0, rz0, rx1, y0 + 0.14, rz1, 'floor', f));
    }
  }

  const treads = stairs.flatMap(st => stairTreads(st.position[0], st.position[1], st.position[2] - st.depth / 2,
    st.width, st.height, st.depth, st.fromFloor, 12, 0.55));
  colliders.push(...treads);

  // BFS graph diameter to choose well-separated spawn (floor 0) and goal (top floor).
  const byId = new Map(rooms.map(r => [r.id, r]));
  const bfsFarthest = (startId, targetFloor) => {
    const dist = new Map([[startId, 0]]);
    const q = [startId];
    let head = 0;
    let best = byId.get(startId);
    let bestDist = -1;
    while (head < q.length) {
      const id = q[head++];
      const d = dist.get(id);
      const node = byId.get(id);
      if (node.floor === targetFloor && d > bestDist) {
        bestDist = d;
        best = node;
      }
      for (const nb of node.neighbors) {
        if (!dist.has(nb)) {
          dist.set(nb, d + 1);
          q.push(nb);
        }
      }
    }
    return best;
  };

  const spawnRoom = bfsFarthest(floorRooms[0][0].id, 0);
  const goalRoom = bfsFarthest(spawnRoom.id, floors - 1);
  const spawn = [spawnRoom.center[0], spawnRoom.center[1] + 0.14, spawnRoom.center[2]];
  const goal = [goalRoom.center[0], goalRoom.center[1] + 0.14, goalRoom.center[2]];

  // Strip internal _grid metadata from exported room descriptors.
  for (const r of rooms) delete r._grid;

  const totalH = floors * floorHeight;
  const bounds = {
    min: [ox, 0, oz],
    max: [ox + width, totalH, oz + depth],
    size: [width, totalH, depth],
  };

  function buildMesh(meshOpts = {}) {
    const mc = meshOpts && typeof meshOpts === 'object' ? meshOpts : {};
    const floorParts = [];
    const wallParts = [];
    const stairParts = [];
    const markerParts = [];

    for (let f = 0; f < floors; f++) {
      const y0 = f * floorHeight;
      for (const [rx0, rx1, rz0, rz1] of floorRectsPerFloor[f]) {
        floorParts.push(makeBoxGeo(rx1 - rx0, 0.14, rz1 - rz0, (rx0 + rx1) * 0.5, y0 + 0.07, (rz0 + rz1) * 0.5));
      }
    }
    for (const c of colliders) {
      if (c.kind !== 'wall') continue;
      wallParts.push(makeBoxGeo(c.size[0], c.size[1], c.size[2], c.center[0], c.center[1], c.center[2]));
    }
    for (const tread of treads) stairParts.push(treadGeometry(tread));
    // Subtle spawn and goal plinth markers
    markerParts.push(makeBoxGeo(1.1, 0.22, 1.1, spawn[0], spawn[1] + 0.11, spawn[2]));
    markerParts.push(makeBoxGeo(1.1, 0.34, 1.1, goal[0], goal[1] + 0.17, goal[2]));

    const floorGeo = mergeAndConsumeGeometries(floorParts);
    const wallGeo = mergeAndConsumeGeometries(wallParts);
    const stairGeo = mergeAndConsumeGeometries(stairParts);
    const markerGeo = mergeAndConsumeGeometries(markerParts);

    const hasAo = Boolean(mc.ao);
    if (hasAo) {
      maybeBakeArchAO(wallGeo, mc.ao, [floorGeo], seed);
      maybeBakeArchAO(floorGeo, mc.ao, [wallGeo], seed + 5);
    }

    const group = new THREE.Group();
    group.name = 'procedural-dungeon';
    group.userData.archKind = 'dungeon';
    group.userData.archSeed = seed;

    const addPart = (name, geo, color, fallback, roughness = 0.85, vc = false) => {
      if (!geo || geo.attributes.position.count === 0) {
        geo?.dispose();
        return;
      }
      const mat = createArchMaterial(archColor(color, fallback), { roughness, vertexColors: vc });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = name;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      group.add(mesh);
    };

    addPart('dungeon-floors', floorGeo, mc.floorColor, 0x6b6761, 0.9, hasAo);
    addPart('dungeon-walls', wallGeo, mc.wallColor, 0x8e867a, 0.84, hasAo);
    addPart('dungeon-stairs', stairGeo, mc.stairColor, 0xa89270, 0.8, false);
    addPart('dungeon-markers', markerGeo, mc.accentColor, 0x4ca69e, 0.5, false);

    return generatedParts(group, 'arch', mc.materials);
  }

  return {
    rooms,
    corridors,
    stairs,
    edges,
    mstEdges,
    bounds,
    spawn,
    goal,
    colliders,
    buildMesh,
  };
}
