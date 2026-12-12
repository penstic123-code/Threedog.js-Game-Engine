// World's ray provider: what a player can hit does not depend on what is loaded. A record whose kind gives present.shape and that has no model built now is
// tested against its model's shape (the prototype's geometry at the record's placement, the same matrix the built copy gets), so engine.rays.cast hits a far
// house at the very point it would hit the built one. Registered with static: true, so the default 'static' cast asks it (core/scene/Rays.js); a built model
// answers through engine.rays.addStatic instead, which is why built records are skipped here (one hit, not two).
//   present.shape = { at: rec => { object, matrix } | null, reach: rec => number | null }
//     at:    the shape: object's root stands at matrix (its own matrix replaced), children keep their local matrices; null = nothing to hit
//     reach: how far that shape reaches from the record's position, in meters (an upper bound); null = not known yet (asked again next cast)
// Cost: records are found by walking world's xz cells along the ray, padded by the largest reach of any shape kind; a record whose xz distance to the ray is
// more than its kind's largest reach is skipped before shape is asked. An endless ray walks every cell, still asking shape only for records beside the ray.
// The prototype must be built for a record to be hit: content's shape reads it without waiting and starts building it (namedModel.js protoNow), so a cast
// right after a load can miss once; far records do not wait for a cast near them, because content preloads the prototype of every model its props use (content/models.js preloadShapes).
import * as THREE from 'three/webgpu';
import { acceleratedRaycast } from 'three-mesh-bvh';

const MAX_DEPTH = 16;   // nesting of a model's parts the walk keeps matrices for without allocating; deeper parts allocate

/**
 * Register world's ray provider. Returns the rays handle ({ remove() }); ctx.track it
 * @param {any} e @param {import('./World.js').World} W @internal
 */
export function addRecordRays(e, W) {
  const V = W._v, watch = W.trackDirty();
  const maxOf = new WeakMap();   // presenter -> largest reach of its records (only grows: a smaller one would need every record asked again)
  const unknown = new Set();     // records whose reach was not known yet (prototype still building): asked again on the next cast
  const rc = new THREE.Raycaster(), hits = [], mats = Array.from({ length: MAX_DEPTH }, () => new THREE.Matrix4()), keep = new THREE.Matrix4(), nm = new THREE.Matrix3();
  rc.firstHitOnly = true;

  const measure = (rec, p) => {
    const r = p.shape.reach(rec);
    if (r == null) { unknown.add(rec); return; }
    unknown.delete(rec);
    if (r > (maxOf.get(p) ?? 0)) maxOf.set(p, r);
  };
  // Bring the largest reaches up to date: every record when watching just started, a load replaced the world or a new shape kind came; else only the records
  // that changed since the last cast, and those still waiting for their prototype
  const refresh = () => {
    let all = watch.all;
    for (const p of V.presenters.values()) if (p.shape && !maxOf.has(p)) { maxOf.set(p, 0); all = true; }
    if (all) { unknown.clear(); for (const rec of W.records.values()) { const p = V.presenters.get(rec.kind); if (p?.shape) measure(rec, p); } }
    else {
      for (const id of watch.dirty) { const rec = W.records.get(id), p = rec && V.presenters.get(rec.kind); if (p?.shape) measure(rec, p); }
      for (const rec of unknown) { const p = W.records.get(rec.id) === rec && V.presenters.get(rec.kind); if (p?.shape) measure(rec, p); else unknown.delete(rec); }
    }
    watch.all = false; watch.dirty.clear();
  };

  /** Test one shape: the parts under object, the root at matrix; the nearest hit within rc.far goes into best (returns the new best) */
  const test = (shape, rec, best) => {
    const walk = (o, m, depth) => {
      if (!o.visible || o.userData.lodLevel) return;   // as Rays: hidden parts are not hit, and a LOD's low levels only stand in on screen
      if (o.isMesh && o.geometry?.attributes.position) {
        keep.copy(o.matrixWorld); o.matrixWorld.copy(m);   // the prototype is never drawn: its matrixWorld is borrowed for this one test
        hits.length = 0;
        try {
          // the bounds tree Rays built for a placed copy is on the shared geometry: use it when there is one (acceleratedRaycast falls back to three's otherwise)
          if (!o.isInstancedMesh && !o.isBatchedMesh && !o.isSkinnedMesh) acceleratedRaycast.call(o, rc, hits); else o.raycast(rc, hits);
        } finally { o.matrixWorld.copy(keep); }
        for (const h of hits) if (h.distance <= rc.far && (!best || h.distance < best.distance)) {
          const normal = h.face ? h.face.normal.clone().applyNormalMatrix(nm.getNormalMatrix(m)) : null;
          best = { point: h.point, distance: h.distance, normal, object: null, face: h.face ?? null, kind: 'record', record: rec.id };
          rc.far = h.distance;
        }
      }
      for (const c of o.children) {
        if (c.matrixAutoUpdate) c.updateMatrix();
        walk(c, (depth + 1 < MAX_DEPTH ? mats[depth + 1] : new THREE.Matrix4()).multiplyMatrices(m, c.matrix), depth + 1);
      }
    };
    walk(shape.object, mats[0].copy(shape.matrix), 0);
    return best;
  };

  const provider = (o, d, far) => {
    refresh();
    let pad = 0, any = false;
    for (const p of V.presenters.values()) if (p.shape) { any = true; pad = Math.max(pad, maxOf.get(p) ?? 0); }
    if (!any) return null;
    rc.set(o, d); rc.near = 0; rc.far = far;
    const h2 = d.x * d.x + d.z * d.z, s = W._cells.size;
    // the segment's far end in xz: an endless ray has none (along then walks every cell); a vertical one stays in its column
    const bx = h2 && Number.isFinite(far) ? o.x + d.x * far : h2 ? Infinity : o.x, bz = h2 && Number.isFinite(far) ? o.z + d.z * far : h2 ? Infinity : o.z;
    let best = null;
    W._cells.along(o.x, o.z, bx, bz, set => {
      for (const rec of set) {
        const p = V.presenters.get(rec.kind);
        if (!p?.shape) continue;
        const r = maxOf.get(p) ?? 0, dx = rec.position.x - o.x, dz = rec.position.z - o.z;
        // xz distance from the record to the ray (the part ahead of the origin, up to far)
        const t = h2 ? Math.min(Math.max((dx * d.x + dz * d.z) / h2, 0), far) : 0, ex = dx - d.x * t, ez = dz - d.z * t;
        if (ex * ex + ez * ez > r * r) continue;
        if (V.map.get(rec.id)?.obj || !W.inZone(rec) || (p.show && !p.show(rec))) continue;   // built: Rays hits its model; out of zone or refused by show: not there
        const shape = p.shape.at(rec);
        if (shape) best = test(shape, rec, best);
      }
    }, Math.ceil(pad / s));
    return best;
  };
  const h = e.rays.addProvider(provider, { static: true });   // released: the handle below, which world's install ctx.tracks (index.js)
  return { remove() { h.remove(); watch.remove(); } };
}
