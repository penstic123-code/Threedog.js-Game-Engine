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
 * @returns {{ data: Uint8Array | null, ms?: number, error?: string }} the tile's Detour bytes and how long the cut took (build time only, no queueing); null: nothing walkable in it (open water, all cliff)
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
    if (!r.success) return { data: null, error: 'nav: terrain tile ' + msg.tx + ',' + msg.tz + ' failed: ' + r.error };   // the main thread reports it (terrainTiles.js): a failed cut is distinct from an empty tile
    if (!r.data) return { data: null, ms: performance.now() - t0 };   // measure
    try {
      return { data: r.data.toTypedArray().slice(), ms: performance.now() - t0 };   // measure
    } finally { r.data.destroy(); }
  } finally {
    cm.destroy(); va.destroy(); ta.destroy();
  }
}

// Detour borrows the buffers (flags = 0). Keep the old one until the replacement has committed:
// removeTile with DT_TILE_FREE_DATA would free it before addTile can report failure.
export class TileMesh {
  constructor(lib, params) {
    this.lib = lib;
    this.buffers = new Map();
    this.navMesh = new lib.NavMesh();
    const p = lib.NavMeshParams.create(params);
    try {
      if (!this.navMesh.initTiled(p)) throw Error('Detour initTiled failed');
    } catch (error) {
      this.navMesh.destroy();
      throw error;
    } finally { lib.Raw.destroy(p.raw); }
  }

  bytes(tx, tz) {
    return this.buffers.get(this.navMesh.getTileRefAt(tx, tz, 0))?.getHeapView().slice();
  }

  put(tx, tz, data) {
    const { navMesh, lib, buffers } = this;
    const ref = navMesh.getTileRefAt(tx, tz, 0), previous = buffers.get(ref);
    let next = null, retired = null;
    try {
      if (data) { next = new lib.UnsignedCharArray(); next.copy(data); }
      if (ref && !lib.statusSucceed(navMesh.removeTile(ref).raw.status)) throw Error('Detour removeTile failed');
      retired = previous;
      if (next) {
        let result;
        try {
          result = navMesh.addTile(next, 0, 0);
          if (!lib.statusSucceed(result.status)) throw Error(`Detour addTile failed (${result.status})`);
        } catch (error) {
          // Restore the same reference, including its salt, so existing paths remain valid.
          if (previous && !lib.statusSucceed(navMesh.addTile(previous, 0, ref).status)) throw Error('Detour tile rollback failed', { cause: error });
          retired = null;
          throw error;
        }
        buffers.set(result.tileRef, next);
        next = null;
      }
    } finally {
      if (retired) { buffers.delete(ref); retired.destroy(); }
      next?.destroy();
    }
  }

  destroy() {
    this.navMesh.destroy();
    for (const bytes of this.buffers.values()) bytes.destroy();
    this.buffers.clear();
  }
}
