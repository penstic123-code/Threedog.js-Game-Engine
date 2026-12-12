// What a lightmap directory says about the scene, and the scene's side of it: the one place that turns lights, sky and materials into the signature strings the baker
// writes (manifest signature, per page materials) and the loader / `threedog bake lightmap --check` compare (design: soft and hard).
//   hard  the geometry or place is not the baked one (a mesh missing, changed, or moved past the tolerance): the light would sit in the wrong place, so the mesh is not mounted
//   soft  lights, sky, materials or the path tracer's version differ: the old light is still near the truth, so it is used and `stale` names what changed
// Why here and not in lightmap.js: the baker (native) and the checker need the same strings the runtime compares with, and must not pull in the loader.
import { mats } from './lit.js';
import { staticFlag } from './staticGeometry.js';
import { meshKey, sameMatrix, PT_VERSION } from './lightmapFormat.js';
import { engineUniformName } from './engineUniforms.js';

/** FNV-1a over a string, 8 hex digits */
export const fnv = (/** @type {string} */ s) => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; } return h.toString(16).padStart(8, '0'); };

/** The group a light's layer belongs to (userData.bakeGroup, else 'static') @param {any} l */
export const lightGroup = l => l.userData?.bakeGroup ?? 'static';

const bakeable = (/** @type {any} */ o) => o.isLight && !o.isAmbientLight && !o.isHemisphereLight && !o.isLightProbe && staticFlag(o) !== false;
/** The lights a bake sees: visible, not ambient / hemisphere / probe (the probes' business) and not marked userData.static = false @param {any} scene */
export function bakeLights(scene) {
  const out = [];
  scene.traverse((/** @type {any} */ o) => { if (bakeable(o) && o.visible) out.push(o); });
  return out;
}
/** The lights of a light group (every baked light but the directional ones), hidden ones included: what the runtime scales a group's layer by (strength now over the bake's,
 *  a hidden light counting 0), so it finds a lamp switched off at mount too @param {any} scene */
export function groupLights(scene) {
  const out = [];
  scene.traverse((/** @type {any} */ o) => { if (bakeable(o) && !o.isDirectionalLight) out.push(o); });
  return out;
}
const r4 = (/** @type {ArrayLike<number>} */ a) => Array.from(a, v => +v.toFixed(4));

/**
 * The lights signature of a scene: position, kind, colour, reach and group of every baked light. The baker and the check both sign through here.
 * A grouped light's strength, colour and on / off are not in it: the runtime follows them with the group's coefficient and tint on purpose (a dimmed, recoloured or
 * switched-off lamp is the map scaled, not a stale bake). So the lamps of the groups are signed hidden or not, and the directional lights (no group) as the bake sees
 * them, strength and colour included.
 * A bake with several time keys follows the sun on purpose: the sun's direction and strength then belong to the keys and the weather coefficient, not to the signature
 * (they change every frame of the day); its colour still counts. The flag comes from the manifest (keys > 1), so the bake and the check sign the same way.
 * @param {any} scene @param {boolean} [sunMoves]
 */
export function lightsSignature(scene, sunMoves = false) {
  const lights = [];
  scene.traverse((/** @type {any} */ o) => { if (bakeable(o) && (o.visible || !o.isDirectionalLight)) lights.push(o); });
  return fnv(JSON.stringify(lights.map(l => sunMoves && l.isDirectionalLight ? [lightGroup(l), l.type, l.color.getHex()]
    : [lightGroup(l), l.type, r4(l.matrixWorld.elements), l.isDirectionalLight ? l.intensity ?? 1 : null, l.isDirectionalLight ? l.color?.getHex() ?? 0xffffff : null, l.distance ?? 0, l.decay ?? 0, l.angle ?? 0, l.penumbra ?? 0])));
}

/** The static directional lights of a scene, hidden ones included (whether one shines is read when the level is): what lightLevels takes the sun from. The runtime keeps
 *  this list and refreshes it on a slow turn, so its per-frame coefficient does not walk the scene @param {any} scene */
export function sunLights(scene) {
  const out = [];
  scene.traverse((/** @type {any} */ o) => { if (o.isDirectionalLight && staticFlag(o) !== false) out.push(o); });
  return out;
}

/**
 * The two light levels the sun and sky layers are scaled by (design 2.2, weather): sun = the strongest visible static directional light's intensity (the light the bake traced; with
 * the sky installed it is the sky's sun, clouds and all), sky = the 'skyIrradiance' measure (luminance of the sky's irradiance, registered by the sky module) or null without one.
 * The baker writes the same two numbers into each key row, so the runtime coefficient is a plain ratio. Read through the measure, so render/ names no module (as render/daylight.js)
 * @param {any} e the engine @param {any[]} [suns] the static directional lights (sunLights; walked from the scene when not given) @returns {{ sun: number, sky: number | null }}
 */
export function lightLevels(e, suns = sunLights(e.scene)) {
  let sun = 0;
  for (const o of suns) if (o.visible && o.parent) sun = Math.max(sun, o.intensity);   // a kept list may hold a light taken out since
  const sky = e.audio?.measures.get('skyIrradiance')?.(e);
  return { sun, sky: typeof sky === 'number' ? sky : null };
}

/** Up to this many entries of a data texture's array are hashed (evenly spaced): enough to tell another image from this one, bounded for a 4K map */
const DATA_SAMPLES = 4096;
/** source -> { version, hash } of the sampled data: a DataTexture is hashed once per change of its contents */
const dataHashes = new WeakMap();
const num = (/** @type {any} */ v) => typeof v === 'number' ? +v.toFixed(4) : typeof v === 'boolean' ? v : v?.toArray ? r4(v.toArray()) : null;

/**
 * Which image a texture shows, the same on every host and every run (so a bake on native and a check in the browser agree): its name, the URL it was loaded from
 * (texture.userData.url, which engine.assets sets), its size, and for a texture made from an array in code (DataTexture) a hash of sampled entries.
 * Not the uuid: three makes a new one at every load, so every textured material would read as changed. Shortcut: an image that has no URL and is not a DataTexture
 * (a glTF's embedded image, a canvas) is told apart by name and size only; repainted at the same size under the same name it is not seen.
 * @param {any} t a texture or null
 */
export function textureSignature(t) {
  if (!t) return null;
  let data = null;
  if (t.isDataTexture && ArrayBuffer.isView(t.image?.data)) {
    const src = t.source, a = /** @type {any} */ (t.image.data), was = dataHashes.get(src);
    if (was?.version === src.version) data = was.hash;
    else {
      const n = Math.min(a.length, DATA_SAMPLES), step = a.length / n, parts = [a.length];
      for (let i = 0; i < n; i++) parts.push(a[Math.floor(i * step)]);
      data = fnv(parts.join(','));
      dataHashes.set(src, { version: src.version, hash: data });
    }
  }
  return [t.name || 'map', t.userData?.url ?? null, t.image?.width ?? 0, t.image?.height ?? 0, data];
}

/**
 * A TSL node graph (scene.backgroundNode: a physical sky and the like) as what it computes: every node's kind and value type, the constants, the textures, and the uniforms
 * the game sets. Left out on purpose: the engine's own uniforms (engine.gfx.uniforms: the clock, the sun direction, the weather, whose changes over the day are the time keys'
 * and the weather coefficient's) and uniforms that read a value back every frame (onRenderUpdate / onFrameUpdate: they follow something live, so signing them would read
 * every frame as a change). A uniform the game writes (turbidity.value = 4) is in.
 * @param {any} root
 */
function nodeSignature(root) {
  const seen = new Set(), rows = [], stack = [root];
  while (stack.length) {
    const n = stack.pop();
    if (!n?.isNode || seen.has(n)) continue;
    seen.add(n);
    const row = [n.type, n.nodeType ?? null];
    if (n.isConstNode) row.push(num(n.value));
    else if (n.isTextureNode) row.push(textureSignature(n.value));
    else if (n.isUniformNode && !engineUniformName(n) && n.updateType === 'none') row.push(num(n.value));
    rows.push(row);
    for (const c of n.getChildren()) stack.push(c);
  }
  return fnv(JSON.stringify(rows));
}

/** What a ray that leaves the scene sees: the background (a colour, a map by its image, or a TSL node by what it computes), its strength, the environment strength and the
 *  hemisphere lights that stand in for a sky @param {any} scene */
export function skySignature(scene) {
  const hemis = [];
  scene.traverse((/** @type {any} */ o) => { if (o.isHemisphereLight && o.visible) hemis.push([o.color.getHex(), o.groundColor.getHex(), o.intensity]); });
  const bg = scene.backgroundNode ? nodeSignature(scene.backgroundNode) : scene.background?.isColor ? scene.background.getHex() : scene.background ? textureSignature(scene.background) : null;
  return fnv(JSON.stringify([bg, scene.backgroundIntensity ?? 1, scene.environment ? textureSignature(scene.environment) : null, scene.environmentIntensity ?? 1, hemis]));
}

/** Albedo, glow, roughness, metalness and colour map (by its image, textureSignature) of every material of a mesh @param {any} mesh */
const materialRow = mesh => mats(mesh).map((/** @type {any} */ m) => [m.color?.getHex(), m.emissive?.getHex(), m.emissiveIntensity, m.roughness, m.metalness, textureSignature(m.map)]);

/**
 * The materials signature of every page: its own meshes and those of the blocks around it (light bounces in from the next block over). A mesh of the manifest the scene
 * does not hold counts as missing, so a signature taken without it differs.
 * @param {{ pages: { chunk: number[] }[], meshes: { key: string, page: number }[] }} manifest @param {Map<string, any>} byKey
 * @returns {string[]}
 */
export function materialsByPage(manifest, byKey) {
  const rows = manifest.meshes.map(m => ({ key: m.key, chunk: manifest.pages[m.page].chunk, row: byKey.has(m.key) ? materialRow(byKey.get(m.key)) : 'missing' })).sort((a, b) => a.key < b.key ? -1 : 1);
  return manifest.pages.map(p => fnv(JSON.stringify(rows.filter(r => Math.abs(r.chunk[0] - p.chunk[0]) <= 1 && Math.abs(r.chunk[1] - p.chunk[1]) <= 1).map(r => [r.key, r.row]))));
}

/** key -> mesh for every mesh a bake could have named (plain meshes: instanced and skinned ones are never baked) @param {any} scene */
export function sceneMeshes(scene) {
  /** @type {Map<string, any>} */ const byKey = new Map();
  scene.traverse((/** @type {any} */ x) => { if (x.isMesh && !x.isInstancedMesh && !x.isSkinnedMesh && x.geometry?.attributes?.position) byKey.set(meshKey(x, scene), x); });
  return byKey;
}

/** What differs softly between a manifest and the scene: 'pt code', 'lights', 'sky', 'materials (page <file>)'. Empty when the light still describes the scene @param {any} manifest @param {any} scene @param {Map<string, any>} byKey */
export function staleReasons(manifest, scene, byKey) {
  scene.updateMatrixWorld(true);   // the lights' positions are part of the signature: a scene that has not drawn yet still has identity matrices
  const out = [], g = manifest.signature;
  if (manifest.pt !== PT_VERSION) out.push('pt code');
  if (lightsSignature(scene, manifest.keys.length > 1) !== g.lights) out.push('lights');
  if (skySignature(scene) !== g.sky) out.push('sky');
  const now = materialsByPage(manifest, byKey);
  manifest.pages.forEach((/** @type {any} */ p, /** @type {number} */ i) => { if (now[i] !== p.materials) out.push(`materials (page ${p.file})`); });
  return out;
}

/** The whole comparison, for `bake lightmap --check`: missing and moved meshes (hard) plus staleReasons (soft) @param {any} manifest @param {any} scene */
export function checkScene(manifest, scene) {
  scene.updateMatrixWorld(true);   // the meshes' matrices too (staleReasons updates them again: a no-op)
  const byKey = sceneMeshes(scene), missing = [], moved = [];
  for (const m of manifest.meshes) {
    const o = byKey.get(m.key);
    if (!o) missing.push(m.key); else if (!sameMatrix(o.matrixWorld.elements, m.matrix)) moved.push(m.key);
  }
  return { missing, moved, stale: staleReasons(manifest, scene, byKey) };
}
