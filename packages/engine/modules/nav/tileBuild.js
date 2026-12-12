// One terrain navmesh tile from its input geometry: the path worker runs it (pathJob.js 'tile'), and the lane's main-thread fallback runs the same code, so threads on and off cut the same tile.
// Worker-safe: no three.js, no engine objects. Input: ground triangles of the tile plus a margin (sampled on the main thread, terrainTiles.js) and the trees and colliders
// as 8-sided prisms rasterised into the same geometry (design M2 (a): no TileCache obstacles, a cut tree rebuilds its tile).

/** Prism sides around a trunk: 8 is what M2 measured (0 trunk centres left on the mesh out of 400) */
const SIDES = 8;

/**
 * Append a vertical prism (sides only: Recast marks the cells its walls cross as not walkable, the top would be a floor) to positions / indices.
 * @param {number[]} P positions
 * @param {number[]} I indices
 */
export function prism(P, I, x, z, r, y0, y1) {
  const b = P.length / 3;
  for (let k = 0; k < SIDES; k++) { const a = k / SIDES * Math.PI * 2, px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r; P.push(px, y0, pz, px, y1, pz); }
  for (let k = 0; k < SIDES; k++) { const i = b + k * 2, j = b + ((k + 1) % SIDES) * 2; I.push(i, j, i + 1, j, j + 1, i + 1); }
}

const configs = new Map();   // cfg text -> rcConfig: built once per worker, the tile only moves bmin / bmax

/**
 * @param {any} core @recast-navigation/core (initialised)
 * @param {any} gen @recast-navigation/generators
 * @param {{ cfg: object, tx: number, tz: number, bmin: number[], bmax: number[], positions: Float32Array, indices: Uint32Array, links?: object[] }} msg
 * @returns {{ data: Uint8Array | null, ms?: number }} the tile's Detour bytes and how long the cut took (build time only, no queueing); null: nothing walkable in it (open water, all cliff)
 */
export function buildTile(core, gen, msg) {
  const t0 = performance.now(), key = JSON.stringify(msg.cfg);   // measure: the cut time the tests and inspect report, not gameplay
  let rc = configs.get(key);
  if (!rc) { rc = gen.buildTiledNavMeshRcConfig({ recastConfig: { ...gen.tiledNavMeshGeneratorConfigDefaults, ...msg.cfg }, navMeshBounds: [msg.bmin, msg.bmax] }).config; configs.set(key, rc); }
  const va = new core.VerticesArray(), ta = new core.TrianglesArray(), cm = new core.RecastChunkyTriMesh();
  try {
    va.copy(msg.positions); ta.copy(msg.indices);
    cm.init(va, ta, msg.indices.length / 3, 256);
    const r = gen.generateTileNavMeshData(va, ta, rc, cm, { x: msg.tx, y: msg.tz, bmin: msg.bmin, bmax: msg.bmax }, { buildBvTree: true, offMeshConnections: msg.links?.length ? msg.links : undefined }, false);
    if (!r.success) return { data: null, error: 'nav: terrain tile ' + msg.tx + ',' + msg.tz + ' failed: ' + r.error };   // the main thread reports it (terrainTiles.js): a tile Recast refuses is a hole, not a stopped lane
    if (!r.data) return { data: null, ms: performance.now() - t0 };   // measure
    const data = r.data.toTypedArray().slice();   // a copy out of the WASM heap: it goes back to the main thread and to the other workers
    r.data.destroy();
    return { data, ms: performance.now() - t0 };   // measure
  } finally {
    cm.destroy(); va.destroy(); ta.destroy();
  }
}

/**
 * A terrain tile into a tiled navmesh (the nav module's own and every worker mirror: one rule for both), replacing what stood there; data null only removes.
 * DT_TILE_FREE_DATA: the mesh owns the copied bytes and frees them with the tile.
 */
export function putTile(lib, navMesh, tx, tz, data) {
  const old = navMesh.getTileRefAt(tx, tz, 0);
  if (old) navMesh.removeTile(old);
  if (!data) return;
  const a = new lib.UnsignedCharArray(); a.copy(data);
  navMesh.addTile(a, 1, 0);
}
