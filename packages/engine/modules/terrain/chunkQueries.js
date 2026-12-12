// Readiness and collision queries on loaded chunks (mixed into ChunkManager.prototype), read by loading and by the collision and physics
// modules through the ground API.
import { collidersNear, collidersStamp, ringsReady } from '../../core/stream/chunkStream.js';

/** The vertices collision takes: t.solid counts them (the top, and an island's sides); an island's bottom and every skirt come after */
const solidOf = t => t.pos.subarray(0, t.solid * 3);

export const chunkQueries = {
  /** @internal Whether chunks within `rings` rings (default 1) of a position are generated (for the loading screen); solid: also their collision has taken effect */
  readyAt(position, { rings = 1, solid = false } = {}) {
    // regrow: plants of a species added later still on the way
    return ringsReady(this.chunks, this.generator.CHUNK, position, rings, c => c?.state === 'ready' && !(c.regrow > 0) && (!solid || c.solid));
  },

  /** @internal Iterate collision circles near (x,z): fn(cx, cz, r, trunkHeight). Only queries loaded chunks near the player */
  forEachCollider(x, z, range, fn) { collidersNear(this.chunks, this.generator.CHUNK, x, z, range, fn, n => this.plants.get(n)?.rule.colliderHeight); },
  /** @internal List of tokens that changes when forEachCollider's answer for this circle may have (a tree placed, felled or regrown); the nav tiles compare it instead of listening */
  colliderStamp(x, z, range) { return collidersStamp(this.chunks, this.generator.CHUNK, x, z, range); },

  /** @internal Collision data of a chunk (for the physics module): terrain triangles (chunk-local coordinates) + vegetation collision circles grouped by species name ({ [name]: Float32Array of [x, z, r, ...] }), with heights { [name]: trunk height in metres }. Returns null if not generated.
   *  token tells whether the ground was regenerated, treeToken whether its tree circles changed */
  chunkCollision(cx, cz) {
    const c = this.chunks.get(cx + ',' + cz);
    // not before collision's effective tick; nor while the chunk is coarse outside physics' ring (physics reads only full chunks: ChunkManager._lodFor keeps
    // the ones within the ring and one more full, so a coarse one there is on its way to full, and the remesh hands physics a new token when it lands)
    if (!c || c.state !== 'ready' || !c.solid) return null;
    if (c.lod) { if (!this._physical(c)) return null; this._makeFull(c); }   // inside the ring and still coarse: the worker was late, make it here
    // when the token changes the physics module rebuilds this chunk's collision; edits such as felling a tree issue a new colToken
    // an island chunk (terrain({ shape })) leaves out its bottom: a body falls past the underside instead of landing on it from below
    const positions = solidOf(c.data);
    // treeToken: only the tree circles changed (density, a felled tree): physics rebuilds the trunks, not the ground triangles
    const token = c.colToken ?? c;
    // heights: how tall each species' trunk cylinder is (metres), from the species' rule (vegetation computes it at define)
    const heights = {}; for (const n in c.colliders) heights[n] = this.plants.get(n).rule.colliderHeight;
    return { token, treeToken: c.treeToken ?? token, positions, ox: cx * this.generator.CHUNK, oz: cz * this.generator.CHUNK, circles: c.colliders, heights };
  },
};
