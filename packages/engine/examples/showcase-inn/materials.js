// @ts-check
// Surfaces. Textured ones (textures.json, CC0 scans, CREDITS.md): a KTX2 albedo, OpenGL normal and roughness map per set, loaded by the engine's asset loader;
// until a set arrives the material shows its stand-in: the set's own mean linear albedo and mean roughness (textures.json `mean`, measured on the shipped files), so the scene is never
// untextured-white and the swap to the scan does not jump in brightness.
// Parametric ones (metals, glass, water, leaf, hill, rock, ember): no scan, the numbers are the values below.
// Dielectrics: albedo = diffuse reflectance. Metals: albedo = the specular colour F0 (metalness 1). Nothing here is tuned against a picture.
// Sources: physicallybased.info (brass, copper, iron, glass; `api.physicallybased.info/materials`, read 2026-12-09) and Naty Hoffman's "Physics and Math of Shading" (tin, not in
// physicallybased.info).
import { THREE } from 'threedog';
import textureSets from './textures.json' with { type: 'json' };

const lin = (/** @type {number} */ r, /** @type {number} */ g, /** @type {number} */ b) => new THREE.Color().setRGB(r, g, b, THREE.LinearSRGBColorSpace);

/** name -> { set } (a textured surface: scan and stand-in come from that texture set of textures.json) or { albedo [r, g, b] (linear), roughness, metal? } (parametric) */
export const SURFACES = {
  stone: { set: 'stone' },   // rubble stone
  plaster: { set: 'plaster' },   // lime wash on plaster
  timber: { set: 'timber' },   // dark framing oak
  beam: { set: 'timber' },   // exposed ceiling beams
  slate: { set: 'slate' },   // roof slate
  oak: { set: 'oak' },   // floor and furniture, dry oak
  door: { set: 'timber' },
  flag: { set: 'flag' },   // flagstone floor of the hall
  cobble: { set: 'cobble' },
  earth: { set: 'earth' },   // grass and soil outside
  wool: { set: 'wool' },   // red wool rug
  linen: { set: 'linen' },   // bed linen, washing
  cloth: { set: 'cloth' },   // green upholstery
  brass: { albedo: [0.91, 0.778, 0.423], roughness: 0.3, metal: 1 },   // F0 from physicallybased.info; roughness 0.3 is a worn rail (the table says 0, a mirror)
  tin: { albedo: [0.91, 0.92, 0.92], roughness: 0.35, metal: 1 },
  copper: { albedo: [0.932, 0.623, 0.522], roughness: 0.35, metal: 1 },
  iron: { albedo: [0.53, 0.513, 0.494], roughness: 0.6, metal: 1 },
  bottle: { albedo: [0.03, 0.08, 0.04], roughness: 0.1 },      // dark green glass
  bark: { set: 'bark' },
  leaf: { albedo: [0.06, 0.10, 0.03], roughness: 0.8 },
  hill: { albedo: [0.06, 0.085, 0.04], roughness: 0.95 },
  rock: { albedo: [0.28, 0.27, 0.26], roughness: 0.9 },
  varnished: { set: 'oak' },   // the bar counter: the oak stand-in under a varnish coat (clearcoat below)
  ember: { albedo: [0.02, 0.02, 0.02], roughness: 0.9 },       // the firebox floor (flames and light: lamps.js)
};

/** Woven cloth: a fibre sheen lobe (three's sheen, Charlie distribution). 0.5 / 0.5 white is an artistic choice, there is no measured value for it in physicallybased.info */
const CLOTH = new Set(['wool', 'linen', 'cloth']);

const texUrl = (/** @type {string} */ set, /** @type {string} */ slot) => new URL(`./textures/${set}_${slot}.ktx2`, import.meta.url).href;

/**
 * Every surface as a material by name. Textured surfaces start as their parametric stand-in and switch to the scan when its three KTX2 maps have arrived
 * (`assets.useTexture` keeps the stand-in and warns once if a file is missing).
 * Map units: the builder writes world-metre UVs (build.js), so `repeat = 1 / tile` makes one texture repeat cover the scan's real size.
 * @param {{ assets: { useTexture: (url: string, use: (t: THREE.Texture) => void, o?: any) => Promise<boolean> } }} engine
 */
export function createMaterials(engine) {
  /** @type {Record<string, THREE.Material>} */ const mats = {};
  for (const [name, s] of Object.entries(SURFACES)) {
    const set = /** @type {any} */ (s).set, tex = set && textureSets.sets[set];
    const [r, g, b] = tex ? tex.mean.albedo : /** @type {any} */ (s).albedo;
    const params = { name, color: lin(r, g, b), roughness: tex ? tex.mean.roughness : /** @type {any} */ (s).roughness, metalness: /** @type {any} */ (s).metal ?? 0 };
    if (!set) { mats[name] = new THREE.MeshStandardMaterial(params); continue; }
    // MeshPhysical only where it adds a lobe (cloth sheen, the varnished bar's clearcoat): the plain standard material stays the cheaper one for walls and floors
    const m = CLOTH.has(name) ? new THREE.MeshPhysicalMaterial({ ...params, sheen: 0.5, sheenRoughness: 0.5, sheenColor: new THREE.Color(1, 1, 1) })
      : name === 'varnished' ? new THREE.MeshPhysicalMaterial({ ...params, clearcoat: 1, clearcoatRoughness: 0.1 })   // varnish: a clear 4% (IOR 1.5) layer over the wood, which three's clearcoat is
      : new THREE.MeshStandardMaterial(params);
    m.userData.worldUV = true;
    mats[name] = m;
    const { tile } = tex;
    const slots = /** @type {const} */ ([['diff', 'map', true], ['nor', 'normalMap', false], ['rough', 'roughnessMap', false]]);
    Promise.all(slots.map(([slot, , color]) => new Promise(resolve => {
      engine.assets.useTexture(texUrl(set, slot), t => { t.wrapS = t.wrapT = THREE.RepeatWrapping; t.repeat.set(1 / tile, 1 / tile); resolve(t); },
        { where: `showcase-inn material ${name}`, instead: 'the parametric stand-in stays', opts: color ? undefined : { color: false } }).then(ok => { if (!ok) resolve(null); });
    }))).then(ts => {
      if (ts.some(t => !t)) return;   // a missing file: keep the stand-in whole rather than half a set
      const mm = /** @type {any} */ (m);
      slots.forEach(([, key], i) => { mm[key] = ts[i]; });
      m.color.set(0xffffff); m.roughness = 1;   // the scan carries albedo and roughness: the scalars must not scale them
      m.needsUpdate = true;
    });
  }
  // glass: thin clear panes (soda-lime glass, ior 1.52 from physicallybased.info); the lobby sashes stand open, so the sun reaches the floor through the openings and not through these
  mats.glass = new THREE.MeshPhysicalMaterial({ name: 'glass', color: 0xffffff, roughness: 0.05, metalness: 0, transmission: 1, ior: 1.52, thickness: 0.006 });
  // still water in the trough: dark, smooth; the sky it reflects is the engine's
  mats.water = new THREE.MeshStandardMaterial({ name: 'water', color: lin(0.02, 0.03, 0.03), roughness: 0.03, metalness: 0 });
  return mats;
}
