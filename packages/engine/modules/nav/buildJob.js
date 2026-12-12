// One level navmesh cut (Recast tile cache) from ground triangles: the nav module's own cut and the build worker (buildWorker.js) run this same code, so a mesh cut in a
// worker and one cut on the main thread are the same bytes. Worker-safe: no three.js, no engine objects.

/**
 * The mesh process Detour runs for every tile it builds, with the links that start in that tile: Detour keeps a connection only in its start's tile, and the wrapper's
 * copy of the list is never freed (nothing runs after this callback), so passing only those keeps that to a few bytes per link instead of the whole list for every tile.
 * @param {any} lib @recast-navigation/core (initialised)
 * @param {() => { from: { x: number, z: number }, to: object, radius: number, oneWay?: boolean }[]} links read at every tile, so a mesh whose links were moved onto their ground rebuilds its tiles with them
 */
export function linkMeshProcess(lib, links) {
  return new lib.TileCacheMeshProcess((params, areas, flags) => {
    for (let i = 0; i < params.polyCount(); i++) { areas.set(i, 0); flags.set(i, 1); }
    const raw = params.raw, inside = (v, a) => v >= raw.get_bmin(a) && v < raw.get_bmax(a), mine = [];
    links().forEach((l, i) => { if (inside(l.from.x, 0) && inside(l.from.z, 2)) mine.push({ startPosition: l.from, endPosition: l.to, radius: l.radius, bidirectional: !l.oneWay, userId: i }); });
    params.setOffMeshConnections(mine);
  });
}

/**
 * Cut a tile-cache mesh. With links it runs the mesh process, the given one (the nav module's, which reads the mesh's links as they are now) or one over job.links made here.
 * @param {any} lib
 * @param {any} gen @recast-navigation/generators
 * @param {{ positions: Float32Array, indices: Uint32Array, cfg: object, links: object[] }} job cfg: the generateTileCache options without the mesh process
 * @param {any} [given] the mesh process to use
 * @returns {{ success: boolean, error?: string, tileCache?: any, navMesh?: any, process?: any }}
 */
export function cutTileCache(lib, gen, job, given) {
  const process = job.links.length ? given ?? linkMeshProcess(lib, () => job.links) : undefined;
  const r = gen.generateTileCache(job.positions, job.indices, { ...job.cfg, tileCacheMeshProcess: process });
  return r.success ? { success: true, tileCache: r.tileCache, navMesh: r.navMesh, process } : { success: false, error: r.error };
}

/**
 * Lane handler of the build worker: { type: 'cut', positions, indices, cfg, links } -> { data } (the mesh with its tile cache as bytes, lib.importTileCache takes them back) or { error }.
 * @param {() => Promise<any> | any} load gives Recast core: the worker passes its static import (a worker bundle cannot split chunks); the main-thread fallback hands over the module nav loaded
 * @param {() => Promise<any> | any} loadGen gives the generators
 */
export function buildHandler(load, loadGen) {
  let lib = null, gen = null;
  return async msg => {
    if (!lib) { const m = await load(); await m.init(); lib = m; gen = await loadGen(); }
    const r = cutTileCache(lib, gen, msg);
    if (!r.success) return { error: r.error };
    try { return { data: lib.exportTileCache(r.navMesh, r.tileCache) }; }
    finally { r.tileCache.destroy(); r.navMesh.destroy(); r.process?.destroy?.(); }
  };
}
