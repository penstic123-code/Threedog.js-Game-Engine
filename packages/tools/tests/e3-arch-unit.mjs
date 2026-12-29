// E3 unit tests for @threedog/arch:
// - 3D WFC solver (rotation symmetry, asymmetric _f sockets, multi-word >32 state bitsets, 6-neighbor validity,
//   determinism, backtracking recovery, unsolvable contradiction handling, bounds validation, <200ms 8x4x8 budget, buildWfcScene)
// - Modular building ('rect' & 'L' shapes, 'flat'/'gable'/'hip' roofs, y=0 grounding, interior room BFS connectivity,
//   open doorway AABB clearance vs solid wall blocking, lintel blocking, determinism, AO, dispose)
// - Delaunay + MST 3D dungeon (Bowyer-Watson + Kruskal MST, 100% multi-floor BFS reachability, non-overlapping rooms, determinism, buildMesh)
// - Seeded road network & city blocks (connected graph, zero lot-road overlap, positive-area blocks/lots, determinism, buildMesh)
// - Guard checks: 0 third-party dependencies, zero threedog/core pollution, MIT license, R24/R86/no-GLSL/no-Math.random, npm pack hygiene
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import ts from 'typescript';
import * as THREE from 'three/webgpu';
import { ADDONS_REL, ENGINE, ROOT } from '../paths.mjs';
import { npm } from '../lib/proc.mjs';
import { cjkCommentLines } from '../rules/R86-english-comments.mjs';

export const name = 'e3-arch unit: @threedog/arch 3D WFC, modular buildings, Delaunay+MST dungeons, road networks, colliders, zero deps and R24/R86 hygiene';

const PACK_ENV = { ...process.env, npm_config_update_notifier: 'false', npm_config_audit: 'false', npm_config_fund: 'false' };

function throwsMatching(fn, re) {
  try {
    fn();
    return { ok: false, msg: 'did not throw' };
  } catch (err) {
    const msg = String(err?.message ?? err);
    return { ok: re.test(msg), msg };
  }
}

function collectMeshes(obj) {
  const meshes = [];
  obj.traverse(n => {
    if (n.isMesh) meshes.push(n);
  });
  return meshes;
}

function inspectObject(obj) {
  obj.updateMatrixWorld(true);
  const meshes = collectMeshes(obj);
  const box = new THREE.Box3();
  let verts = 0;
  let allFinite = true;
  let allStdMat = meshes.length > 0;

  for (const m of meshes) {
    const pos = m.geometry?.attributes?.position;
    if (!pos || pos.count === 0) {
      allFinite = false;
      continue;
    }
    verts += pos.count;
    for (let i = 0; i < pos.count; i++) {
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) allFinite = false;
    }
    const mats = Array.isArray(m.material) ? m.material : [m.material];
    for (const mat of mats) {
      if (!(mat instanceof THREE.MeshStandardMaterial)) allStdMat = false;
    }
    box.expandByObject(m);
  }
  return { meshCount: meshes.length, verts, allFinite, allStdMat, minY: box.min.y, maxY: box.max.y };
}

function sameGeometryPositions(a, b) {
  const ma = collectMeshes(a);
  const mb = collectMeshes(b);
  if (ma.length !== mb.length) return false;
  for (let i = 0; i < ma.length; i++) {
    const pa = ma[i].geometry.attributes.position;
    const pb = mb[i].geometry.attributes.position;
    if (pa.count !== pb.count) return false;
    for (let j = 0; j < pa.count; j++) {
      if (pa.getX(j) !== pb.getX(j) || pa.getY(j) !== pb.getY(j) || pa.getZ(j) !== pb.getZ(j)) return false;
    }
  }
  return true;
}

/** Exact 3D segment vs AABB intersection test (slab method). */
function segmentHitsAabb(a, b, box) {
  let tMin = 0;
  let tMax = 1;
  for (let axis = 0; axis < 3; axis++) {
    const p0 = a[axis];
    const d = b[axis] - p0;
    const lo = box.min[axis];
    const hi = box.max[axis];
    if (Math.abs(d) < 1e-9) {
      if (p0 < lo || p0 > hi) return false;
    } else {
      let t1 = (lo - p0) / d;
      let t2 = (hi - p0) / d;
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; }
      tMin = Math.max(tMin, t1);
      tMax = Math.min(tMax, t2);
      if (tMin > tMax) return false;
    }
  }
  return true;
}

/** Minimum 2D Euclidean distance from point (px, pz) to segment AB. */
function pointToSegmentDist2D(px, pz, ax, az, bx, bz) {
  const dx = bx - ax;
  const dz = bz - az;
  const lenSq = dx * dx + dz * dz;
  if (lenSq < 1e-12) return Math.hypot(px - ax, pz - az);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (pz - az) * dz) / lenSq));
  return Math.hypot(px - (ax + t * dx), pz - (az + t * dz));
}

function verifyWfcAdjacency(tileset, res) {
  const opp = [1, 0, 3, 2, 5, 4];
  const dx = [1, -1, 0, 0, 0, 0];
  const dy = [0, 0, 1, -1, 0, 0];
  const dz = [0, 0, 0, 0, 1, -1];
  const strideY = res.nx * res.nz;
  let checkedPairs = 0;
  let violations = 0;

  for (let y = 0; y < res.ny; y++) {
    for (let z = 0; z < res.nz; z++) {
      for (let x = 0; x < res.nx; x++) {
        const sIdx = res.cells[y * strideY + z * res.nx + x];
        if (sIdx < 0 || sIdx >= res.states.length) return { checkedPairs, violations: violations + 1 };
        const st = res.states[sIdx];
        for (let d = 0; d < 6; d++) {
          const nx = x + dx[d];
          const ny = y + dy[d];
          const nz = z + dz[d];
          if (nx < 0 || nx >= res.nx || ny < 0 || ny >= res.ny || nz < 0 || nz >= res.nz) continue;
          const nIdx = res.cells[ny * strideY + nz * res.nx + nx];
          const nb = res.states[nIdx];
          checkedPairs++;
          if (!tileset.socketsMatch(st.sockets[d], nb.sockets[opp[d]], d)) violations++;
        }
      }
    }
  }
  return { checkedPairs, violations };
}

export async function run({ check }) {
  const archDir = join(ROOT, 'packages', 'arch');
  const rootPkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const archPkg = JSON.parse(readFileSync(join(archDir, 'package.json'), 'utf8'));

  check('packages/arch is registered in root workspaces and ADDONS_REL',
    rootPkg.workspaces.includes('packages/arch') && ADDONS_REL.includes('packages/arch'),
    JSON.stringify({ workspaces: rootPkg.workspaces, ADDONS_REL }));

  // 1. All 6 entry points import cleanly in headless Node and match root barrel
  const [rootMod, wfcMod, bldMod, dngMod, roadMod, layoutMod] = await Promise.all([
    import('@threedog/arch'),
    import('@threedog/arch/wfc'),
    import('@threedog/arch/building'),
    import('@threedog/arch/dungeon'),
    import('@threedog/arch/roads'),
    import('@threedog/arch/layout'),
  ]);

  const missingExports = [
    ...['createWfcTileset', 'solveWfc3D', 'buildWfcScene'].filter(k => typeof wfcMod[k] !== 'function' || rootMod[k] !== wfcMod[k]),
    ...['createModularBuilding'].filter(k => typeof bldMod[k] !== 'function' || rootMod[k] !== bldMod[k]),
    ...['generateDungeon'].filter(k => typeof dngMod[k] !== 'function' || rootMod[k] !== dngMod[k]),
    ...['generateRoadNetwork'].filter(k => typeof roadMod[k] !== 'function' || rootMod[k] !== roadMod[k]),
    ...(typeof layoutMod.inspectLayout === 'function' && rootMod.inspectLayout === layoutMod.inspectLayout ? [] : ['inspectLayout']),
    ...(typeof rootMod.disposeArch === 'function' ? [] : ['disposeArch']),
  ];
  check('@threedog/arch root and all 5 subpath entry points export exact matching bindings',
    missingExports.length === 0,
    JSON.stringify({ missingExports }));

  // TypeScript .d.ts syntax validation on all 6 declaration files
  const dtsFiles = ['index.d.ts', 'wfc.d.ts', 'building.d.ts', 'dungeon.d.ts', 'roads.d.ts', 'layout.d.ts'].map(f => join(archDir, f));
  const dtsProg = ts.createProgram(dtsFiles, {
    noEmit: true,
    skipLibCheck: true,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    module: ts.ModuleKind.ESNext,
    target: ts.ScriptTarget.ES2022,
    types: [],
  });
  const dtsErrs = dtsFiles.flatMap(f => {
    const sf = dtsProg.getSourceFile(f);
    return sf ? dtsProg.getSyntacticDiagnostics(sf).map(d => `${f}: ${ts.flattenDiagnosticMessageText(d.messageText, ' ')}`) : [`missing ${f}`];
  });
  check('all 6 @threedog/arch .d.ts files parse with zero syntax errors',
    dtsErrs.length === 0,
    dtsErrs.join(' | '));

  const { createWfcTileset, solveWfc3D, buildWfcScene, createModularBuilding, generateDungeon, generateRoadNetwork, disposeArch } = rootMod;

  // 2. WFC 3D: rotation symmetry, asymmetric _f sockets, multi-word bitsets (>32 states), determinism, 6-neighbor validity, <200ms budget
  const tileset = createWfcTileset([
    { id: 'air', weight: 2, sockets: ['air', 'air', 'air', 'air', 'air', 'air'] },
    { id: 'block', weight: 1.5, sockets: ['wall', 'wall', 'roof', 'floor', 'wall', 'wall'] },
    { id: 'facade', weight: 2, sockets: ['air', 'wall', 'roof', 'floor', 'edge_f', 'edge'] },
    { id: 'corner', weight: 1.5, sockets: ['air', 'edge', 'roof', 'floor', 'air', 'edge_f'] },
    { id: 'cap', weight: 1.5, sockets: ['air', 'air', 'air', 'roof', 'air', 'air'] },
    { id: 'base', weight: 1.5, sockets: ['air', 'air', 'floor', 'ground', 'air', 'air'] },
    { id: 'pillar', weight: 1, sockets: ['air', 'air', 'air', 'ground', 'air', 'air'] },
  ]);

  const airVariants = tileset.states.filter(s => s.id === 'air').length;
  const facadeVariants = tileset.states.filter(s => s.id === 'facade').length;
  const cornerVariants = tileset.states.filter(s => s.id === 'corner').length;
  check('createWfcTileset expands Y-rotations, deduplicates symmetric variants, and handles asymmetric _f sockets',
    airVariants === 1
    && facadeVariants === 4
    && cornerVariants === 4
    && tileset.socketsMatch('edge', 'edge_f', 0)
    && tileset.socketsMatch('edge_f', 'edge', 0)
    && !tileset.socketsMatch('edge', 'edge', 0)
    && !tileset.socketsMatch('edge_f', 'edge_f', 0),
    JSON.stringify({ stateCount: tileset.stateCount, airVariants, facadeVariants, cornerVariants }));

  // Multi-word bitset test (> 32 expanded states, e.g. 41 states => words === 2) + weighted selection across word 1+
  const bigDefs = [{ id: 'empty', weight: 2, sockets: ['o', 'o', 'o', 'o', 'o', 'o'] }];
  for (let i = 0; i < 10; i++) {
    bigDefs.push({ id: `asym_${i}`, weight: 1, sockets: ['o', `c${i}`, 'o', 'o', 'o', 'o'] });
    bigDefs.push({ id: `mate_${i}`, weight: 1, sockets: [`c${i}`, 'o', 'o', 'o', 'o', 'o'] });
  }
  const bigTs = createWfcTileset(bigDefs);
  const bigRes = solveWfc3D(bigTs, { nx: 5, ny: 2, nz: 5, seed: 7 });
  const bigAdj = verifyWfcAdjacency(bigTs, bigRes);

  // P1-1 regression: 44-state tileset with tiny weight on word 0 (0..31) and high weight on word 1 (32..43)
  const mwDefs = [];
  for (let i = 0; i < 44; i++) {
    mwDefs.push({ id: `s_${i}`, rotations: 'none', weight: i < 32 ? 0.001 : 1000, sockets: ['a', 'a', 'a', 'a', 'a', 'a'] });
  }
  const mwTs = createWfcTileset(mwDefs);
  const mwRes = solveWfc3D(mwTs, { nx: 4, ny: 2, nz: 4, seed: 13 });
  let countWord1 = 0;
  for (let i = 0; i < mwRes.cells.length; i++) if (mwRes.cells[i] >= 32) countWord1++;

  // Boundary 64-state test verifying highest bit (state 63) is selected cleanly
  const defs64 = [];
  for (let i = 0; i < 64; i++) {
    defs64.push({ id: `t_${i}`, rotations: 'none', weight: i === 63 ? 1000 : 0.001, sockets: ['a', 'a', 'a', 'a', 'a', 'a'] });
  }
  const ts64 = createWfcTileset(defs64);
  const res64 = solveWfc3D(ts64, { nx: 3, ny: 2, nz: 3, seed: 19 });
  let countBit63 = 0;
  for (let i = 0; i < res64.cells.length; i++) if (res64.cells[i] === 63) countBit63++;

  check('WFC multi-word Uint32Array bitsets (>32 states) solve cleanly, select word 1+ states by weight, and have 0 adjacency violations',
    bigTs.stateCount > 32 && bigTs.words >= 2 && bigRes.ok && bigAdj.violations === 0
    && mwRes.ok && countWord1 >= 30
    && res64.ok && countBit63 >= 16,
    JSON.stringify({ stateCount: bigTs.stateCount, words: bigTs.words, bigAdj, countWord1, countBit63 }));

  // 8x4x8 determinism, 6-neighbor validity, and <200ms performance budget
  const t0 = performance.now();
  const wfcA = solveWfc3D(tileset, { nx: 8, ny: 4, nz: 8, seed: 1234, boundary: { py: 'air' } });
  const elapsedMs = performance.now() - t0;
  const wfcB = solveWfc3D(tileset, { nx: 8, ny: 4, nz: 8, seed: 1234, boundary: { py: 'air' } });
  const wfcDiff = solveWfc3D(tileset, { nx: 8, ny: 4, nz: 8, seed: 5678, boundary: { py: 'air' } });
  const adjA = verifyWfcAdjacency(tileset, wfcA);
  const sameAB = wfcA.cells.length === wfcB.cells.length && wfcA.cells.every((v, i) => v === wfcB.cells[i]);
  const diffAC = wfcA.cells.some((v, i) => v !== wfcDiff.cells[i]);

  check('solveWfc3D 8x4x8 is deterministic, satisfies 100% of 6-neighbor constraints, and finishes < 200ms',
    wfcA.ok && wfcB.ok && wfcDiff.ok
    && adjA.checkedPairs > 1000 && adjA.violations === 0
    && sameAB && diffAC
    && elapsedMs < 200,
    JSON.stringify({ ok: wfcA.ok, elapsedMs: +elapsedMs.toFixed(2), adjA, sameAB, diffAC, backtracks: wfcA.backtracks }));

  // Backtracking recovery test: 2x1x2 AC-3-consistent parity trap where greedy weight-1000 choice hits a
  // contradiction at the opposite corner, forcing genuine snapshot backtracking (backtracks >= 1) with maxRetries: 0.
  const btTs = createWfcTileset([
    { id: 'u_bad', rotations: 'none', weight: 1000, sockets: ['p0', 'ext', 'v', 'v', 'q0', 'ext'] },
    { id: 'u_bad2', rotations: 'none', weight: 100, sockets: ['p1', 'ext', 'v', 'v', 'q1', 'ext'] },
    { id: 'u_good', rotations: 'none', weight: 1, sockets: ['p0', 'ext', 'v', 'v', 'q1', 'ext'] },
    { id: 'r0', rotations: 'none', weight: 1, sockets: ['ext', 'p0', 'v', 'v', 'z0', 'ext'] },
    { id: 'r1', rotations: 'none', weight: 1, sockets: ['ext', 'p1', 'v', 'v', 'z1', 'ext'] },
    { id: 'd0', rotations: 'none', weight: 1, sockets: ['x0', 'ext', 'v', 'v', 'ext', 'q0'] },
    { id: 'd1', rotations: 'none', weight: 1, sockets: ['x1', 'ext', 'v', 'v', 'ext', 'q1'] },
    { id: 'c_01', rotations: 'none', weight: 1, sockets: ['ext', 'x0', 'v', 'v', 'ext', 'z1'] },
    { id: 'c_10', rotations: 'none', weight: 1, sockets: ['ext', 'x1', 'v', 'v', 'ext', 'z0'] },
  ]);
  const btRes = solveWfc3D(btTs, {
    nx: 2, ny: 1, nz: 2, seed: 5, maxBacktracks: 32, maxRetries: 0,
    boundary: { nx: 'ext', px: 'ext', nz: 'ext', pz: 'ext' },
  });
  const btAdj = verifyWfcAdjacency(btTs, btRes);

  // Unsolvable contradiction & invalid/oversized bounds validation
  const impossibleTs = createWfcTileset([
    { id: 'lone', rotations: 'none', sockets: ['only_a', 'only_b', 'v', 'v', 's', 's'] },
  ]);
  const impossibleRes = solveWfc3D(impossibleTs, { nx: 2, ny: 1, nz: 1, seed: 1, maxBacktracks: 8, maxRetries: 1 });

  check('solveWfc3D recovers via backtracking, returns { ok: false } on unsolvable contradiction, and rejects invalid/oversized grids & NaN/float pins',
    btRes.ok && btRes.backtracks >= 1 && btAdj.violations === 0
    && impossibleRes.ok === false && impossibleRes.reason === 'contradiction'
    && throwsMatching(() => solveWfc3D(tileset, { nx: 0, ny: 2, nz: 2 }), /positive integer/i).ok
    && throwsMatching(() => solveWfc3D(tileset, { nx: Number.NaN, ny: 2, nz: 2 }), /positive integer/i).ok
    && throwsMatching(() => solveWfc3D(tileset, { nx: 64, ny: 64, nz: 64 }), /exceeds safety limit/i).ok
    && throwsMatching(() => solveWfc3D(tileset, { nx: 3, ny: 2, nz: 3, pin: [{ x: Number.NaN, y: 0, z: 0, id: 'air' }] }), /in-bounds integers/i).ok
    && throwsMatching(() => solveWfc3D(tileset, { nx: 3, ny: 2, nz: 3, pin: [{ x: 0.5, y: 0, z: 0, id: 'air' }] }), /in-bounds integers/i).ok,
    JSON.stringify({ btOk: btRes.ok, backtracks: btRes.backtracks, btAdj, impossibleRes: { ok: impossibleRes.ok, reason: impossibleRes.reason } }));

  // buildWfcScene grounding & disposal
  const wfcGroup = buildWfcScene(wfcA, state => {
    if (state.id === 'air') return null;
    return new THREE.Mesh(
      new THREE.BoxGeometry(0.92, 0.92, 0.92),
      new THREE.MeshStandardMaterial({ color: 0xb8a898 }),
    );
  }, { cellSize: 1.5, center: true });
  const wfcInspect = inspectObject(wfcGroup);
  check('buildWfcScene instantiates grounded WFC THREE.Group with valid meshes and MeshStandardMaterial',
    wfcGroup.isGroup && wfcGroup.userData.archKind === 'wfc'
    && wfcInspect.meshCount > 0 && wfcInspect.allFinite && wfcInspect.allStdMat
    && Math.abs(wfcInspect.minY) < 1e-4,
    JSON.stringify(wfcInspect));
  disposeArch(wfcGroup);

  // 3. Modular Building: rect & L shapes, flat/gable/hip roofs, interior BFS connectivity, doorway AABB clearance
  const configs = [
    { shape: 'rect', roof: 'flat', floors: 1, interior: true, seed: 10 },
    { shape: 'rect', roof: 'gable', floors: 2, interior: true, seed: 20 },
    { shape: 'rect', roof: 'hip', floors: 2, interior: true, seed: 30 },
    { shape: 'L', roof: 'flat', floors: 2, interior: true, seed: 40 },
    { shape: 'L', roof: 'gable', floors: 2, interior: true, seed: 50 },
    { shape: 'L', roof: 'hip', floors: 2, interior: true, seed: 60, ao: { samples: 6, strength: 0.6 } },
    // P1-3 regression: narrow L-wing + thick wall must still guarantee 100% interior BFS connectivity
    { shape: 'L', roof: 'gable', wingWidth: 2.6, wallThickness: 0.6, floors: 2, interior: true, seed: 7 },
  ];

  let allBuildingChecksOk = true;
  const bldReport = [];
  for (const c of configs) {
    const b = createModularBuilding(c);
    const info = inspectObject(b.group);
    const wallCols = b.colliders.filter(col => col.kind === 'wall');

    // BFS room connectivity starting from the room with the exterior doorway
    const entryRoom = b.rooms.find(r => r.hasExteriorDoor);
    const byId = new Map(b.rooms.map(r => [r.id, r]));
    const visited = new Set();
    if (entryRoom) {
      const q = [entryRoom.id];
      visited.add(entryRoom.id);
      for (let h = 0; h < q.length; h++) {
        const cur = byId.get(q[h]);
        for (const nb of cur.neighbors) {
          if (!visited.has(nb)) { visited.add(nb); q.push(nb); }
        }
      }
    }
    const allRoomsConnected = Boolean(entryRoom) && visited.size === b.rooms.length;

    // Verify EVERY doorway is genuinely OPEN (segment through doorway center at waist height hits 0 wall colliders)
    // AND lintel above doorway is SOLID (segment above doorHeight hits wall collider)
    let doorwaysOpen = b.doorways.length > 0;
    let lintelsBlocked = true;
    for (const d of b.doorways) {
      const [px, py, pz] = d.position;
      const [nx, , nz] = d.normal;
      const pA = [px - nx * 0.65, py + 1.0, pz - nz * 0.65];
      const pB = [px + nx * 0.65, py + 1.0, pz + nz * 0.65];
      if (wallCols.some(col => segmentHitsAabb(pA, pB, col))) doorwaysOpen = false;

      const lA = [px - nx * 0.65, py + d.height + 0.25, pz - nz * 0.65];
      const lB = [px + nx * 0.65, py + d.height + 0.25, pz + nz * 0.65];
      if (!wallCols.some(col => segmentHitsAabb(lA, lB, col))) lintelsBlocked = false;
    }

    // Verify solid back wall (-Z face) blocks a ray passing through its center
    const backZ = b.bounds.min[2];
    const solidWallBlocked = wallCols.some(col => segmentHitsAabb([0, 1.0, backZ - 0.6], [0, 1.0, backZ + 0.9], col));

    // P2-1 check: returned bounds match actual Box3 of group meshes (including roof overhangs)
    const meshBox = new THREE.Box3().setFromObject(b.group);
    const boundsAccurate =
      Math.abs(b.bounds.min[0] - meshBox.min.x) < 1e-4
      && Math.abs(b.bounds.min[1] - meshBox.min.y) < 1e-4
      && Math.abs(b.bounds.min[2] - meshBox.min.z) < 1e-4
      && Math.abs(b.bounds.max[0] - meshBox.max.x) < 1e-4
      && Math.abs(b.bounds.max[1] - meshBox.max.y) < 1e-4
      && Math.abs(b.bounds.max[2] - meshBox.max.z) < 1e-4;

    const ok = info.allFinite && info.allStdMat && info.verts > 100
      && Math.abs(info.minY) < 1e-4
      && allRoomsConnected && doorwaysOpen && lintelsBlocked && solidWallBlocked && boundsAccurate;
    if (!ok) allBuildingChecksOk = false;
    bldReport.push({ shape: c.shape, roof: c.roof, rooms: b.rooms.length, doorways: b.doorways.length, ok, allRoomsConnected, doorwaysOpen, lintelsBlocked, solidWallBlocked, boundsAccurate, minY: info.minY });
    b.dispose();
    b.dispose(); // idempotent
  }

  // Determinism & invalid option checks for createModularBuilding
  const bDet1 = createModularBuilding({ shape: 'L', roof: 'hip', floors: 2, seed: 777 });
  const bDet2 = createModularBuilding({ shape: 'L', roof: 'hip', floors: 2, seed: 777 });
  const bDetDiff = createModularBuilding({ shape: 'L', roof: 'hip', floors: 2, seed: 888 });
  function continuousFlight(boxes, top) {
    const steps = boxes.filter(b => b.kind === 'floor' && b.floor === 0 && b.max[1] > 0.15).sort((a, b) => a.max[1] - b.max[1]);
    return steps.length > 1 && top - steps.at(-1).max[1] <= 0.45 && steps.every((b, i) => {
      const prev = steps[i - 1];
      return b.max[1] - (prev?.max[1] ?? 0) <= 0.45 && (!prev || (b.min[2] <= prev.max[2] && b.max[2] >= prev.min[2]));
    });
  }
  check('building treads leave no gaps between walkable surfaces', continuousFlight(bDet1.colliders, 3.2));
  const bDetSame = sameGeometryPositions(bDet1.group, bDet2.group);
  const bDetDistinct = !sameGeometryPositions(bDet1.group, bDetDiff.group);
  bDet1.dispose(); bDet2.dispose(); bDetDiff.dispose();

  check('createModularBuilding passes all rect/L x flat/gable/hip configs with y=0 grounding, 100% interior BFS connectivity, open doorways, solid walls, and determinism',
    allBuildingChecksOk && bDetSame && bDetDistinct
    && throwsMatching(() => createModularBuilding({ shape: 'hex' }), /shape must be/i).ok
    && throwsMatching(() => createModularBuilding({ roof: 'dome' }), /roof must be/i).ok,
    JSON.stringify({ bDetSame, bDetDistinct, bldReport }));

  // 4. Delaunay + MST 3D Dungeon: multi-floor reachability, non-overlapping rooms, determinism, buildMesh
  const d1 = generateDungeon({ seed: 42, width: 64, depth: 64, floors: 2, roomCount: 10, loopChance: 0.2 });
  const d2 = generateDungeon({ seed: 42, width: 64, depth: 64, floors: 2, roomCount: 10, loopChance: 0.2 });
  const dDiff = generateDungeon({ seed: 99, width: 64, depth: 64, floors: 2, roomCount: 10, loopChance: 0.2 });

  // Non-overlapping rooms check per floor
  let roomOverlap = false;
  for (let i = 0; i < d1.rooms.length; i++) {
    for (let j = i + 1; j < d1.rooms.length; j++) {
      const a = d1.rooms[i];
      const b = d1.rooms[j];
      if (a.floor !== b.floor) continue;
      if (a.min[0] < b.max[0] && a.max[0] > b.min[0] && a.min[2] < b.max[2] && a.max[2] > b.min[2]) {
        roomOverlap = true;
      }
    }
  }

  // 100% BFS reachability from spawn room to goal room and every room across all floors
  const dById = new Map(d1.rooms.map(r => [r.id, r]));
  const findRoomContaining = pt => d1.rooms.find(r =>
    pt[0] >= r.min[0] - 0.1 && pt[0] <= r.max[0] + 0.1
    && pt[2] >= r.min[2] - 0.1 && pt[2] <= r.max[2] + 0.1
    && pt[1] >= r.min[1] - 0.1 && pt[1] <= r.max[1] + 0.1,
  );
  const spawnRoom = findRoomContaining(d1.spawn);
  const goalRoom = findRoomContaining(d1.goal);
  const dVisited = new Set();
  if (spawnRoom) {
    const q = [spawnRoom.id];
    dVisited.add(spawnRoom.id);
    for (let h = 0; h < q.length; h++) {
      for (const nb of dById.get(q[h]).neighbors) {
        if (!dVisited.has(nb)) { dVisited.add(nb); q.push(nb); }
      }
    }
  }

  const dMesh = d1.buildMesh();
  const dMeshInfo = inspectObject(dMesh);
  const dungeonDeterministic = JSON.stringify(d1.rooms) === JSON.stringify(d2.rooms)
    && JSON.stringify(d1.spawn) === JSON.stringify(d2.spawn)
    && JSON.stringify(d1.goal) === JSON.stringify(d2.goal);
  const dungeonDistinct = JSON.stringify(d1.rooms) !== JSON.stringify(dDiff.rooms);
  disposeArch(dMesh);
  disposeArch(dMesh);

  // P2-3 check: upper floor slab colliders leave an open stairwell shaft above every inter-floor stair
  check('dungeon treads reach the upper landing without gaps', continuousFlight(d1.colliders, 4.14));
  const upperFloorCols = d1.colliders.filter(c => c.kind === 'floor' && c.floor > 0);
  const stairShaftsClear = d1.stairs.every(st => {
    const [sx, sy, sz] = st.position;
    const topY = st.topPosition[1];
    return !upperFloorCols.some(col => segmentHitsAabb([sx, sy + 0.25, sz], [sx, topY + 0.8, sz], col));
  });

  // P1-2 regression: narrow / collinear room layouts must still form 100% single connected component
  const narrowSeeds = [2, 3, 5, 8];
  const narrowResults = narrowSeeds.map(s => {
    const nd = generateDungeon({ seed: s, width: 140, depth: 20, minRoomSize: 15, maxRoomSize: 15, roomCount: 6, floors: 1 });
    const nMap = new Map(nd.rooms.map(r => [r.id, r]));
    const vis = new Set([nd.rooms[0].id]);
    const q = [nd.rooms[0].id];
    for (let h = 0; h < q.length; h++) {
      for (const nb of nMap.get(q[h]).neighbors) {
        if (!vis.has(nb)) { vis.add(nb); q.push(nb); }
      }
    }
    return { seed: s, rooms: nd.rooms.length, mst: nd.mstEdges.length, visited: vis.size, ok: vis.size === nd.rooms.length && nd.mstEdges.length === nd.rooms.length - 1 };
  });
  const allNarrowConnected = narrowResults.every(r => r.ok);

  check('generateDungeon produces non-overlapping multi-floor rooms, exact MST + 100% BFS reachability (including collinear/narrow layouts), open stair shafts, deterministic layout, and grounded buildMesh()',
    !roomOverlap
    && d1.rooms.length >= 4
    && d1.stairs.length === 1
    && d1.mstEdges.length === d1.rooms.length - 1
    && Boolean(spawnRoom) && Boolean(goalRoom) && dVisited.has(goalRoom.id)
    && dVisited.size === d1.rooms.length
    && stairShaftsClear
    && allNarrowConnected
    && dungeonDeterministic && dungeonDistinct
    && dMeshInfo.allFinite && dMeshInfo.allStdMat && dMeshInfo.verts > 200 && Math.abs(dMeshInfo.minY) < 1e-4,
    JSON.stringify({ rooms: d1.rooms.length, visited: dVisited.size, mst: d1.mstEdges.length, stairs: d1.stairs.length, stairShaftsClear, narrowResults, roomOverlap, dMeshInfo }));

  // 5. Seeded Road Network & City Blocks: connected graph, zero lot-road overlap, positive-area blocks/lots, determinism, buildMesh
  const r1 = generateRoadNetwork({ seed: 17, width: 120, depth: 120, blockSize: 24, jitter: 0.18, arterialCount: 2, roadWidth: 6, sidewalkWidth: 1.5 });
  const r2 = generateRoadNetwork({ seed: 17, width: 120, depth: 120, blockSize: 24, jitter: 0.18, arterialCount: 2, roadWidth: 6, sidewalkWidth: 1.5 });
  const rDiff = generateRoadNetwork({ seed: 83, width: 120, depth: 120, blockSize: 24, jitter: 0.18, arterialCount: 2, roadWidth: 6, sidewalkWidth: 1.5 });

  // Road graph 100% connectivity
  const roadAdj = new Map(r1.nodes.map(n => [n.id, []]));
  for (const e of r1.edges) {
    roadAdj.get(e.from).push(e.to);
    roadAdj.get(e.to).push(e.from);
  }
  const rVis = new Set([r1.nodes[0].id]);
  const rQueue = [r1.nodes[0].id];
  for (let h = 0; h < rQueue.length; h++) {
    for (const nb of roadAdj.get(rQueue[h])) {
      if (!rVis.has(nb)) { rVis.add(nb); rQueue.push(nb); }
    }
  }

  // Strict zero lot-road overlap check across ALL lots and ALL road segments
  let lotRoadOverlaps = 0;
  for (const lot of r1.lots) {
    const [x0, z0] = lot.min;
    const [x1, z1] = lot.max;
    const samplePts = [
      [x0, z0], [x1, z0], [x1, z1], [x0, z1],
      [(x0 + x1) * 0.5, z0], [(x0 + x1) * 0.5, z1],
      [x0, (z0 + z1) * 0.5], [x1, (z0 + z1) * 0.5],
      [lot.x, lot.z],
    ];
    for (const edge of r1.edges) {
      const halfClear = edge.width * 0.5;
      for (const [px, pz] of samplePts) {
        if (pointToSegmentDist2D(px, pz, edge.a[0], edge.a[1], edge.b[0], edge.b[1]) < halfClear - 1e-4) {
          lotRoadOverlaps++;
        }
      }
    }
  }

  const rMesh = r1.buildMesh();
  const rMeshInfo = inspectObject(rMesh);
  const roadsDeterministic = JSON.stringify(r1.nodes) === JSON.stringify(r2.nodes) && JSON.stringify(r1.lots) === JSON.stringify(r2.lots);
  const roadsDistinct = JSON.stringify(r1.nodes) !== JSON.stringify(rDiff.nodes);
  disposeArch(rMesh);
  disposeArch(rMesh);

  check('generateRoadNetwork builds a 100% connected road graph, positive-area blocks/lots with ZERO lot-road overlap, deterministic layout, and grounded buildMesh()',
    rVis.size === r1.nodes.length
    && r1.blocks.length > 0 && r1.blocks.every(b => b.area > 0)
    && r1.lots.length > 0 && r1.lots.every(l => l.width > 0 && l.depth > 0 && ['px', 'nx', 'pz', 'nz'].includes(l.facing))
    && lotRoadOverlaps === 0
    && roadsDeterministic && roadsDistinct
    && rMeshInfo.allFinite && rMeshInfo.allStdMat && rMeshInfo.verts > 200 && Math.abs(rMeshInfo.minY) < 1e-4,
    JSON.stringify({ nodes: r1.nodes.length, visited: rVis.size, blocks: r1.blocks.length, lots: r1.lots.length, lotRoadOverlaps, rMeshInfo }));

  // 6. disposeArch idempotency, array materials, and archShared texture protection
  const sharedTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  sharedTex.userData.archShared = true;
  let sharedCalls = 0;
  sharedTex.dispose = () => { sharedCalls++; };

  const ownedTex = new THREE.DataTexture(new Uint8Array(16), 2, 2);
  let ownedCalls = 0;
  ownedTex.dispose = () => { ownedCalls++; };

  const dummyMesh = new THREE.Mesh(
    new THREE.BoxGeometry(1, 1, 1),
    [
      new THREE.MeshStandardMaterial({ map: sharedTex }),
      new THREE.MeshStandardMaterial({ map: ownedTex }),
    ],
  );
  disposeArch(null);
  disposeArch(undefined);
  disposeArch(dummyMesh);
  disposeArch(dummyMesh);
  check('disposeArch handles null, array materials, repeated calls idempotently, disposes owned textures once, and preserves archShared textures',
    sharedCalls === 0 && ownedCalls === 1,
    JSON.stringify({ sharedCalls, ownedCalls }));

  // 7. Zero third-party dependencies (NO three-wfc!), zero threedog/core pollution
  const engineIndexSrc = readFileSync(join(ENGINE, 'index.js'), 'utf8');
  const coreEntrySrc = readFileSync(join(ENGINE, 'core-entry.js'), 'utf8');
  const enginePkg = JSON.parse(readFileSync(join(ENGINE, 'package.json'), 'utf8'));
  const engineDeps = { ...enginePkg.dependencies, ...enginePkg.peerDependencies, ...enginePkg.optionalDependencies };
  const hasThreeWfcDir = existsSync(join(ROOT, 'node_modules', 'three-wfc'));

  check('@threedog/arch has ZERO third-party dependencies (no three-wfc), MIT license, and zero pollution of threedog/core',
    archPkg.license === 'MIT'
    && Object.keys(archPkg.dependencies ?? {}).length === 0
    && !hasThreeWfcDir
    && !/@threedog\/arch|three-wfc/.test(engineIndexSrc)
    && !/@threedog\/arch|three-wfc/.test(coreEntrySrc)
    && !('@threedog/arch' in engineDeps),
    JSON.stringify({ archLic: archPkg.license, archDeps: archPkg.dependencies, hasThreeWfcDir }));

  // 8. R24 package boundary, R86 pure English comments, zero GLSL, zero Math.random()
  const archFiles = readdirSync(archDir, { withFileTypes: true })
    .filter(e => e.isFile() && /\.(js|mjs|d\.ts)$/.test(e.name))
    .map(e => e.name);
  const badRelative = [];
  const badCjk = [];
  const forbiddenGlsl = [];
  const forbiddenMathRandom = [];
  for (const f of archFiles) {
    const src = readFileSync(join(archDir, f), 'utf8');
    if (/(?:from|import\()\s*['"]\.\.\//.test(src)) badRelative.push(f);
    const cjk = cjkCommentLines(src.split('\n'));
    if (cjk.length) badCjk.push(`${f}:${cjk.join(',')}`);
    const codeOnly = src.replace(/\/\/.*$/gm, '');
    if (/\b(?:ShaderMaterial|RawShaderMaterial|onBeforeCompile)\b/.test(codeOnly)) forbiddenGlsl.push(f);
    if (/\bMath\.random\s*\(/.test(codeOnly)) forbiddenMathRandom.push(f);
  }
  check('R24/R86/WebGPU/determinism: packages/arch/ has zero cross-package relative imports, zero CJK comments, zero GLSL hooks, and zero Math.random()',
    archFiles.length >= 10 && badRelative.length === 0 && badCjk.length === 0 && forbiddenGlsl.length === 0 && forbiddenMathRandom.length === 0,
    JSON.stringify({ count: archFiles.length, badRelative, badCjk, forbiddenGlsl, forbiddenMathRandom }));

  // 9. npm pack --dry-run hygiene
  const packRes = npm(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: archDir, env: PACK_ENV, stdio: ['ignore', 'pipe', 'pipe'] });
  let packFiles = [];
  if (packRes.status === 0) {
    packFiles = JSON.parse(packRes.stdout)[0].files.map(f => f.path.replace(/\\/g, '/'));
  }
  const mustShip = ['package.json', 'common.js', 'index.js', 'index.d.ts', 'wfc.js', 'wfc.d.ts', 'building.js', 'building.d.ts', 'dungeon.js', 'dungeon.d.ts', 'roads.js', 'roads.d.ts'];
  const missingShip = mustShip.filter(f => !packFiles.includes(f));
  check('packages/arch npm pack --dry-run ships all JS and .d.ts entry files cleanly',
    packRes.status === 0 && missingShip.length === 0,
    JSON.stringify({ status: packRes.status, missingShip, err: (packRes.stderr || '').slice(0, 200) }));
}
