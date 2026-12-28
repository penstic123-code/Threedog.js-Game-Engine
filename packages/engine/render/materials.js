// Shader effects on plain three.js materials (shadows, fog and tone mapping kept): wind sway, cloud shadows, season tint, ground detail texture,
// light shaping; plus the terrain's base material and vertex-colored merging. A material's picture is the game's: this file only adds effects to it.
import { localTree } from './localTree.js';
import * as THREE from 'three/webgpu';
import { surfaceNormals } from './surfaceNormals.js';
import { patchMaterial, unpatchMaterial, restorePatches, sharedPatch, patchesOf } from './patches.js';
import { supportsDiffuseResponse } from './slots.js';
import { uniformValues } from './uniformValues.js';
import { EFFECTS } from './effects.js';
import { cloudsPatch, seasonPatch, trackTerms, syncResponse, releaseResponse } from './terms.js';
import { detailPatch } from './detail.js';
import { lightingPatch } from './lighting.js';
import { neutralMaterial } from './neutral.js';
import { codedError } from '../core/base/errorHints.js';
/** @import { ColorLike, Material, BufferGeometry } from '../types/common' */

// Live engines in creation order: applyEffects called without an engine (a game's module-level code) uses the first one's assets and terms
const ENGINES = [];
/**
 * Register an engine for applyEffects without an engine option; returns a handle whose remove() unregisters it (engine.dispose)
 * @internal
 * @param {{ assets: any }} engine
 * @returns {{ remove(): void }}
 */
export function registerEngine(engine) {
  ENGINES.push(engine);
  return { remove: () => { const i = ENGINES.indexOf(engine); if (i >= 0) { ENGINES.splice(i, 1); releaseResponse(engine); } } };
}

// ---------- shader effects (named patches, see patches.js; the built-in ones are in effects.js) ----------
// Your own sway function (applyEffects(mat, { wind: { amplitude, tsl, uniforms } }), the same object on a species):
// tsl is (ctx) => the moved object-space position (a 'position' slot patch's tsl); uniforms are the ones it reads
/** @param {{ uniforms?: Record<string, any>, tsl: (ctx: any) => any }} sway */
export function windCustom({ uniforms, tsl }) {
  if (typeof tsl !== 'function') throw codedError('material-option', "wind.tsl is (ctx) => vec3 node: the moved object-space position (ctx.position, ctx.fx.wind, ctx.fx.objectOrigin())");
  return { tsl, uniforms: uniformValues('wind.uniforms', uniforms) };
}
/**
 * Add effects to any material (the engine's or your own); returns the same material. The one entry for shader effects:
 * wind (a number for built-in sway, or { amplitude, tsl, uniforms? } for a custom position function, including shadows), clouds (drifting cloud shadows, default on; how dark is
 * engine.gfx.uniforms.uCloudShadow), season ('foliage' | 'ground' seasonal tint), and patches: your own named patches (see ShaderPatch in
 * render/patches.js), detail (grain / paper / strokes / a texture over the surface, see DetailOptions in render/detail.js; a texture given by
 * asset name loads from `engine`, default the first live engine), lighting (light shaping: { wrap, shadowTint, rim }, ; see LightingOptions in render/lighting.js; materials with the same options share one program). A patch reads the world position as
 * positionWorld (a built-in TSL node), so no patch provides it.
 * Built-in effects the material cannot take (MeshBasicMaterial has no lighting chunk for clouds) are skipped with a one-time warning;
 * detail, lighting and your own patches throw when their anchor is missing. Calling again with the same effect replaces it.
 * @example
 * applyEffects(new THREE.MeshToonMaterial({ color: 0x5a8a3a }), { wind: 0.03, season: 'foliage' });
 * applyEffects(new THREE.MeshLambertMaterial({ color: 0xb0a080 }), { lighting: { wrap: 0.4, rim: { color: 0xffe0b0, strength: 0.3 } } });
 * applyEffects(mat, { clouds: false, patches: [{ name: 'snap', cacheKey: 64, slot: 'clipPosition',
 *   tsl: ({ vertex: v, tsl: T }) => T.vec4(T.floor(v.xy.div(v.w).mul(64)).div(64).mul(v.w), v.zw) }] });
 * @template {Material | THREE.Object3D} T
 * @param {T} material A material or a hierarchy. Edits each current Lambert, Phong, Standard or Physical mesh material once in place. Shared users see the edit. Empty selections throw.
 * @param {{ wind?: number | { amplitude: number, uniforms?: Record<string, any>, tsl: (ctx: any) => any }, clouds?: boolean, season?: 'foliage' | 'ground', detail?: import('./detail.js').DetailOptions, lighting?: import('./lighting.js').LightingOptions, engine?: { assets: any }, patches?: import('./patches.js').ShaderPatch[] }} [opts]
 * @returns {T}
 */
export function applyEffects(material, { wind, clouds = true, season, detail, lighting, engine, patches } = {}) {
  const list = [], te = engine ?? ENGINES[0] ?? null;
  // cloud shadow and season tint: the engine's own term, or the one the game put in its place (engine.gfx.terms,
  // render/terms.js). The material is remembered under its engine, so a replace made later reaches it too.
  const cp = clouds && cloudsPatch(te), sp = season && seasonPatch(te, season);
  if (cp) list.push(cp);
  if (sp) list.push(sp);
  if (wind) list.push(typeof wind === 'number' ? EFFECTS.wind(wind) : EFFECTS.wind(wind.amplitude, windCustom(wind)));
  const root = /** @type {any} */ (material);
  if (!root.isObject3D) {
    edit(root);
    trackTerms(te, material, { clouds: !!clouds, season: season || null });
    return material;
  }

  // Snapshot only the selected subtree. Shared slots stay shared; no frame traversal or material copies.
  const targets = new Set();
  root.traverse(node => {
    if (!node.isMesh) return;
    for (const m of Array.isArray(node.material) ? node.material : [node.material]) {
      if (m && supportsDiffuseResponse(m)) targets.add(m);
    }
  });
  if (!targets.size) throw codedError('material-option', 'applyEffects(root): no eligible Lambert, Phong, Standard or Physical mesh materials. Pass a specific material for other effects.');
  const done = new Map();
  try {
    for (const m of targets) done.set(m, edit(m));
  } catch (err) {
    for (const [m, before] of done) restorePatches(m, before);
    throw err;
  }
  // Publish term ownership only after every slot succeeds.
  for (const m of targets) trackTerms(te, m, { clouds: !!clouds, season: season || null });
  return material;

  /** @param {Material} material */
  function edit(material) {
    const before = patchesOf(material);
    patchMaterial(material, list, { strict: false });
    // same options -> the same patch object (sharedPatch): one WebGPU program for every material that gives them. Strict, like your own patches: a
    // lighting option on a material with no lights is a mistake to name, not an effect to skip
    try {
      const asked = [...(detail ? [sharedPatch(te, 'detail', detail, () => detailPatch(detail, te, 'detail'))] : []),
        ...(lighting ? [sharedPatch(te, 'lighting', lighting, () => lightingPatch(lighting, 'applyEffects lighting'))] : []), ...(patches ?? [])];
      if (asked.length) patchMaterial(material, asked);
      syncResponse(te, material);
      if (clouds && !cp) unpatchMaterial(material, 'clouds');
      if (season && !sp) unpatchMaterial(material, 'season');
    } catch (err) {
      restorePatches(material, before);
      throw err;
    }
    return before;
  }
}

/**
 * Terrain material: base (default neutral with vertex colors) + cloud shadows + season tint + optional detail layer (detail: see DetailOptions; defaults scale 0.25,
 * strength 0.35, top-down world projection, multiply). Pass the engine so its assets load a detail texture by name. effects: false returns your base as is
 * (no engine patch at all, the vegetation.define({ effects: false }) word).
 * @param {Material | null} [base]
 * @param {{ assets: any }} [engine]
 * @param {{ effects?: boolean, detail?: import('./detail.js').DetailOptions | null }} [o]
 * @returns {Material}
 * @experimental
 */
export function terrainMaterial(base = null, engine = undefined, { effects = true, detail = null } = {}) {
  if (base && effects === false) return base;
  return applyEffects(base || neutralMaterial('terrain', { vertexColors: true }),
    { season: 'ground', engine: engine ?? ENGINES[0], ...(detail && { detail }) });
}

/**
 * Merge static triangles into one vertex-colored geometry. Tuples default to expanded flat faces:
 * [geometry] keeps linear RGB(A) or white, [geometry, tint] replaces it with an opaque tint.
 * An Object3D defaults to indexed, smooth output in root-local space. Includes hidden meshes.
 * Only diffuse material color times enabled vertex RGB(A) is baked. Groups are collapsed.
 * Keep separate shading, maps, alpha and animation on their original meshes. For compatible parts
 * with one material each, mergeGeometries(geometries, true) and a material array retain one group per part.
 * Set diffuseOnly:true to deliberately extract only diffuse vertex colors from complex materials.
 * indexed preserves shared vertices without welding. flat requires expanded triangles.
 * windWeight survives (absent parts stay fixed). UVs survive if present on all parts. For mixed UVs pass uv:false to discard (implicit for legacy tuples).
 * paint receives reusable output-space vectors, linear color, source mesh (undefined for tuples)
 * and output vertex index within the part. Mutate color or return a tint. Alpha is preserved.
 * @example
 * const tree = mergeColored([[trunk, 0x7a5536], [crown, 0x4c8a3b]], { flat: false });
 * const prop = mergeColored(group, { paint(p, n, c) { c.multiplyScalar(0.8 + 0.2 * n.y); } });
 * @param {[BufferGeometry, ColorLike?][] | THREE.Object3D} parts
 * @param {{ flat?: boolean, indexed?: boolean, uv?: boolean, diffuseOnly?: boolean, paint?: (position: THREE.Vector3, normal: THREE.Vector3, color: THREE.Color, mesh: THREE.Mesh | undefined, index: number) => ColorLike | void }} [opts]
 * @returns {BufferGeometry}
 */
export function mergeColored(parts, opts = {}) {
  const fail = why => { throw codedError('material-option', 'mergeColored: ' + why, TypeError); };
  const tree = !Array.isArray(parts), { indexed = tree && !opts.flat, flat = !indexed && !tree, paint, uv, diffuseOnly = false } = opts;
  if (typeof indexed !== 'boolean' || typeof flat !== 'boolean' || typeof diffuseOnly !== 'boolean' || (uv !== undefined && typeof uv !== 'boolean') ||
      (paint !== undefined && typeof paint !== 'function')) fail('use boolean indexed, flat, uv and diffuseOnly options and a paint function');
  if (flat && indexed) fail('flat normals need separate corners. Set indexed:false or use flatShading on the material');
  const list = [];
  if (tree) {
    if (!parts?.isObject3D) fail('pass an Object3D or an array of [geometry, tint] tuples');
    // Compose local matrices downwards. No inverse of the root, no scene reparenting or world cache writes.
    localTree(parts, (o, matrix) => {
      if (o.isLine || o.isPoints || o.isSprite || o.isLOD || o.isSkinnedMesh || o.isInstancedMesh || o.isBatchedMesh)
        fail('pass static triangle meshes only. Extract instances or a single LOD first');
      if (o.isMesh) {
        const m = o.material;
        if (Array.isArray(m)) fail('keep material groups as meshes or split the groups before extracting vertex colors');
        if (!m?.isMaterial) fail('every mesh needs a material');
        if (!diffuseOnly && (!m.color?.isColor || m.transparent || m.opacity !== 1 || m.alphaTest || m.transmission ||
            m.isShaderMaterial || m.isNodeMaterial || m.emissive?.getHex() || Object.values(m).some(x => x?.isTexture)))
          fail('cannot preserve a texture, alpha, emission or shader in vertex colors. Keep this mesh, or use mergeGeometries(parts, true) with one material per part. Set diffuseOnly:true to discard these features intentionally');
        const det = matrix.determinant();
        if (!Number.isFinite(det) || !det) fail('use finite, non-singular transforms');
        list.push([o.geometry, undefined, o, matrix, det < 0]);
      }
    });
    if (!list.length) fail('the root must contain a Mesh');
  } else {
    for (const part of parts) {
      if (!Array.isArray(part) || part.length > 2) fail('use [geometry, tint] tuples');
      list.push([part[0], part[1]]);
    }
  }
  const strict = tree || indexed || !!paint;
  let vertices = 0, corners = 0, mapped = 0, alpha = false, wind = false;
  for (const [g, tint, mesh] of list) {
    const a = g?.attributes, size = a?.position?.count, count = g?.index?.count ?? size;
    if (!g?.isBufferGeometry || a.position?.itemSize !== 3 || count % 3) fail('provide complete position triangles');
    if (g.drawRange.start || g.drawRange.count < count) fail('extract the drawn triangles first');
    if (Object.keys(g.morphAttributes).length) fail('keep morph targets on the original mesh or bake a static pose first');
    if (strict) {
      const extra = Object.keys(a).filter(k => !['position', 'normal', 'uv', 'color', 'windWeight'].includes(k));
      if (extra.length) fail('extract position, normal, uv, color and windWeight only. Unsupported: ' + extra.join(', '));
    }
    if (a.windWeight) {
      if (a.windWeight.count !== size || a.windWeight.itemSize !== 1) fail('provide one windWeight per position');
      wind = true;
    }
    if (a.color && tint === undefined && (a.color.count !== size || ![3, 4].includes(a.color.itemSize))) fail('expected RGB or RGBA for each position');
    if (!flat && a.normal && (a.normal.count !== size || a.normal.itemSize !== 3)) fail('provide one normal per position');
    if (uv !== false && a.uv && (a.uv.count !== size || a.uv.itemSize !== 2)) fail('provide one UV per position');
    if (a.uv) mapped++;
    if (tint === undefined && (!mesh || mesh.material.vertexColors) && a.color?.itemSize === 4) alpha = true;
    vertices += indexed ? size : count;
    corners += count;
  }
  if (mapped !== list.length && (uv === true || (strict && mapped && uv !== false))) fail('provide UVs on every part or set uv:false');
  const out = new THREE.BufferGeometry();
  function attribute(name, width) {
    const attr = new THREE.BufferAttribute(new Float32Array(vertices * width), width);
    out.setAttribute(name, attr);
    return attr;
  }
  const positions = attribute('position', 3), normals = attribute('normal', 3), colors = attribute('color', alpha ? 4 : 3);
  const weights = wind && attribute('windWeight', 1);
  const uvs = uv !== false && mapped === list.length && attribute('uv', 2);
  const indices = indexed && (vertices >= 65536 ? new Uint32Array(corners) : new Uint16Array(corners));
  const p = new THREE.Vector3(), n = new THREE.Vector3(), c = new THREE.Color(), flip = [0, 1, -1];
  let offset = 0, cursor = 0;
  for (const [g, tint, mesh, matrix, mirror] of list) {
    const { position, windWeight, uv: tex } = g.attributes, normal = !flat && surfaceNormals(g);
    const color = !mesh || mesh.material.vertexColors ? g.attributes.color : undefined;
    const transform = matrix && new THREE.Matrix3().getNormalMatrix(matrix);
    const base = new THREE.Color(tint ?? mesh?.material?.color);
    const count = g.index?.count ?? position.count;
    function source(j) {
      const k = mirror ? j + flip[j % 3] : j;
      const i = g.index ? g.index.getX(k) : k;
      if (!Number.isInteger(i) || i < 0 || i >= position.count) fail('triangle index outside position array');
      return i;
    }
    if (indexed) for (let j = 0; j < count; j++) indices[cursor++] = offset + source(j);
    const end = offset + (indexed ? position.count : count);
    for (let v = offset; v < end; v++) {
      const i = indexed ? v - offset : source(v - offset);
      p.fromBufferAttribute(position, i);
      if (matrix) p.applyMatrix4(matrix);
      positions.setXYZ(v, p.x, p.y, p.z);
      if (normal) {
        n.fromBufferAttribute(normal, i);
        if (transform) n.applyNormalMatrix(transform);
        normals.setXYZ(v, n.x, n.y, n.z);
      }
      if (weights && windWeight) weights.setX(v, windWeight.getX(i));
      if (uvs) uvs.setXY(v, tex.getX(i), tex.getY(i));
      if (color && tint === undefined) c.fromBufferAttribute(color, i).multiply(base);
      else c.copy(base);
      colors.setXYZ(v, c.r, c.g, c.b);
      if (alpha) colors.setW(v, tint === undefined && color?.itemSize === 4 ? color.getW(i) : 1);
    }
    offset = end;
  }
  if (indices) out.setIndex(new THREE.BufferAttribute(indices, 1));
  if (flat) out.computeVertexNormals();
  if (paint) {
    let v = 0;
    for (const [g, , mesh] of list) {
      const count = indexed ? g.attributes.position.count : g.index?.count ?? g.attributes.position.count;
      for (let i = 0; i < count; i++, v++) {
        const tint = paint(p.fromBufferAttribute(positions, v), n.fromBufferAttribute(normals, v), c.fromBufferAttribute(colors, v), mesh, i);
        if (tint !== undefined) c.set(tint);
        colors.setXYZ(v, c.r, c.g, c.b);
      }
    }
  }
  out.computeBoundingSphere();
  return out;
}
