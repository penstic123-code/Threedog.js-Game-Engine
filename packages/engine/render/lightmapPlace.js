// Where a baked mesh sits in the lightmap page pool: the one table the pieces that touch it all read (render/lightmap.js writes it; the lightmap-uv shader patch in
// render/fx/patchNodes.tsl.js and the batches in core/stream/batchGroups.js read it). No imports: it is a leaf, so the shader file and the stream code need not
// pull in the loader.
//
// A placement is ST = (s, page, ox, oy): the mesh's uv1 maps into its page as uv1 * s + (ox, oy), and `page` is the pool slot (layer of the array texture),
// or -1 while that page has not arrived, which the shader answers with the probe light (render/fx/patchNodes.tsl.js, indirect-owner).

/** Name of the per-instance attribute a batch carries (core/stream/batchGroups.js copies it like instanceColor) */
export const ST_ATTRIBUTE = 'instanceLightmapST';

/** mesh -> Float32Array(4) ST. A mesh that is not here is drawn as "page -1" @type {WeakMap<object, Float32Array>} */
const places = new WeakMap();
/** pool textures the engine hangs as material.lightMap: a material whose lightMap is one of these takes its light through ST, not through uv1 alone @type {WeakSet<object>} */
const pools = new WeakSet();
export const NOT_THERE = Object.freeze([1, -1, 0, 0]);

/** The mesh's ST (a shared "not there" value when it has none; do not write it) @param {object} mesh */
export const placeOf = mesh => places.get(mesh) ?? NOT_THERE;
/** True when the mesh has been given a placement (hangs on a pool, whatever its page says) @param {object} mesh */
export const isPlaced = mesh => places.has(mesh);
/** Give a mesh its ST; returns the stored array so a later page arrival only edits element 1 @param {object} mesh @param {number} s @param {number} ox @param {number} oy */
export function place(mesh, s, ox, oy) {
  const st = new Float32Array([s, -1, ox, oy]);
  places.set(mesh, st);
  return st;
}
/** Take a mesh out of the table @param {object} mesh */
export const unplace = mesh => places.delete(mesh);

/** Mark a texture as an engine lightmap pool @param {object} tex */
export const markPool = tex => { pools.add(tex); return tex; };
export const unmarkPool = tex => pools.delete(tex);
/** True when this lightMap texture is an engine pool @param {any} tex */
export const isPool = tex => !!tex && pools.has(tex);
