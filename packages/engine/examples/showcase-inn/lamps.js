// @ts-check
// Lamp bodies, lights and flames. The table of what each lamp is (lumens, kelvin, sources) is lamp-table.js; this file puts it in the scene:
//  - bodies the furniture does not already have (lantern frames with glass, candles on their holders, the gallery's lamp post), merged like any other shape;
//  - one real light per lamp through the engine's lightPool: intensity in scene units from `units.lm`, colour from `units.kelvin`, a seeded flicker, on at dusk;
//  - a small emissive flame per lamp (three tongues and a bed of embers for the hearth) whose brightness is its light's brightness, so flame and light never disagree.
import { THREE } from 'threedog';
import { cd } from 'threedog/units';
import { LAMPS, colorOf, intensityOf, reachOf, flickerOf } from './lamp-table.js';

/** The ember bed glows at this fraction of a flame's luminance (assumption: dull red coals, no source found) */
const EMBER_SHARE = 0.1;

/**
 * Surface area of an ellipsoid with semi-axes a, b, c (m2): Knud Thomsen's formula 4 pi ((ab)^p + (ac)^p + (bc)^p) / 3)^(1/p), p = 1.6075, relative error under 1.1%
 * (Wikipedia "Ellipsoid", "Surface area"). A flame mesh is a unit sphere scaled by its semi-axes.
 */
const ellipsoidArea = (/** @type {THREE.Vector3} */ s) => {
  const p = 1.6075, ab = (s.x * s.y) ** p, ac = (s.x * s.z) ** p, bc = (s.y * s.z) ** p;
  return 4 * Math.PI * ((ab + ac + bc) / 3) ** (1 / p);
};
/**
 * Luminance in cd/m2 of a lamp's flame meshes. A Lambertian emitter of luminance L and surface area A radiates Phi = pi L A lumens (Wikipedia "Lambertian reflectance",
 * "Luminance": M = pi L), so L = Phi / (pi A) with Phi the lamp's lumens and A the area of all its meshes, each weighted by its share of the luminance.
 * `lm(...)` and `cd(...)` (threedog/units) turn lumens and cd/m2 into the same scene units, so a flame shines with the flux its light gives.
 */
const flameLuminance = (/** @type {number} */ lumens, /** @type {{ scale: THREE.Vector3, share: number }[]} */ parts) =>
  lumens / (Math.PI * parts.reduce((a, f) => a + f.share * ellipsoidArea(f.scale), 0));

/** Bodies for the lamps whose shape the furniture does not build; the oil lamps (furniture.js) and the corridor sconce already stand */
export function buildLampBodies(/** @type {import('./build.js').Builder} */ b) {
  for (const l of LAMPS) {
    const [x, y, z] = l.at;
    if (l.kind === 'lantern') {
      // an iron cage with a glass box inside (four posts, a top and a bottom plate), hung from a chain / rod to what it hangs on
      for (const sx of [-1, 1]) for (const sz of [-1, 1]) b.box([x + sx * 0.09 - 0.008, y - 0.17, z + sz * 0.09 - 0.008], [x + sx * 0.09 + 0.008, y + 0.17, z + sz * 0.09 + 0.008], 'iron', 'lantern');
      b.box([x - 0.11, y + 0.17, z - 0.11], [x + 0.11, y + 0.2, z + 0.11], 'iron', 'lantern');
      b.box([x - 0.1, y - 0.2, z - 0.1], [x + 0.1, y - 0.17, z + 0.1], 'iron', 'lantern');
      b.box([x - 0.085, y - 0.17, z - 0.085], [x + 0.085, y + 0.17, z + 0.085], 'glass', 'lantern');
      const [axis, to] = /** @type {['x' | 'y' | 'z', number]} */ (l.hang), t = 0.006;
      if (axis === 'y') b.box([x - t, y + 0.2, z - t], [x + t, to, z + t], 'iron', 'lantern');
      else if (axis === 'x') b.box([Math.min(x, to), y + 0.2, z - t], [Math.max(x, to), y + 0.2 + 2 * t, z + t], 'iron', 'lantern');
      else b.box([x - t, y + 0.2, Math.min(z, to)], [x + t, y + 0.2 + 2 * t, Math.max(z, to)], 'iron', 'lantern');
    } else if (l.kind === 'candle') {
      const rest = /** @type {number} */ (l.rest), top = y - l.flame[1] / 2;
      b.add(new THREE.CylinderGeometry(0.03, 0.035, 0.02, 14), 'tin', 'candle', new THREE.Matrix4().makeTranslation(x, rest + 0.01, z));   // the holder
      b.add(new THREE.CylinderGeometry(0.012, 0.012, top - rest - 0.02, 10), 'linen', 'candle', new THREE.Matrix4().makeTranslation(x, (rest + 0.02 + top) / 2, z));   // the wax
    } else if (l.kind === 'sconce' && l.post) {
      // a standing iron post on the gallery deck with a cup at the top, where the lamp sits (the corridor's sconce is on its wall, furniture.js)
      b.add(new THREE.CylinderGeometry(0.015, 0.02, y - 0.1 - l.post, 8), 'iron', 'sconce', new THREE.Matrix4().makeTranslation(x, (l.post + y - 0.1) / 2, z));
      b.add(new THREE.CylinderGeometry(0.04, 0.03, 0.05, 12), 'iron', 'sconce', new THREE.Matrix4().makeTranslation(x, y - 0.1 + 0.025, z));
    }
  }
}

/**
 * Light the lamps: a lightPool source and flame meshes for each entry of the table. The pool (installed in main.js) holds one real light per lamp, so none is
 * ever chosen away. Lamps come on as the daylight drops (`dusk`); the hearth burns all day.
 * @param {any} engine @param {THREE.Object3D} root
 */
export function lightLamps(engine, root) {
  const pool = engine.gfx.lightPool, flameGeo = new THREE.SphereGeometry(1, 10, 8);   // a unit sphere, scaled per flame
  /** @type {{ lamp: import('./lamp-table.js').Lamp, handle: any, flames: { mesh: THREE.Mesh, base: THREE.Color, share: number }[], k: number }[]} */
  const lit = [];
  LAMPS.forEach((l, i) => {
    const [r, g, bl] = colorOf(l), flick = flickerOf(l, i * 7 + 1);
    const handle = pool.add(new THREE.Vector3(...l.at), { name: l.name, color: new THREE.Color().setRGB(r, g, bl, THREE.LinearSRGBColorSpace), intensity: intensityOf(l), distance: reachOf(l),
      decay: 2, castShadow: l.shadow, dusk: l.kind !== 'fire', flicker: (/** @type {number} */ t) => flick(t) });
    /** @type {{ mesh: THREE.Mesh, base: THREE.Color, share: number }[]} */ const flames = [];
    const [w, h] = l.flame, scale = w / 0.5;
    const add = (/** @type {number} */ dx, /** @type {number} */ dy, /** @type {number} */ dz, /** @type {number} */ s, /** @type {number} */ share) => {
      const base = new THREE.Color();   // set below, once all meshes of the lamp are placed and their area is known
      const mesh = new THREE.Mesh(flameGeo, new THREE.MeshBasicMaterial({ color: base.clone(), fog: false }));
      mesh.name = `flame.${l.name}`; mesh.userData.region = 'flame'; mesh.position.set(l.at[0] + dx, l.at[1] + dy, l.at[2] + dz); mesh.scale.set(w / 2 * s, h / 2 * s, w / 2 * s);
      mesh.castShadow = false; mesh.receiveShadow = false; root.add(mesh); flames.push({ mesh, base, share });
      return mesh;
    };
    if (l.kind === 'fire') {
      // three tongues, the middle one tallest; the light sits at the middle of the group
      for (const [dx, dy, dz, s] of [[0, 0, 0, 1], [-0.28 * scale, -0.1, 0.06, 0.7], [0.25 * scale, -0.12, -0.05, 0.75]]) add(dx, dy, dz, s, 1);
      if (l.name === 'hearth_fire_a') {
        // the bed of embers under both groups: a thin slab on the firebox floor (floor top 0.19)
        const bed = add(0, 0, 0, 1, EMBER_SHARE);
        bed.scale.set(0.65, 0.012, 0.3); bed.position.set(6.2, 0.205, -6.95);
      }
    } else add(0, 0, 0, 1, 1);
    const lum = flameLuminance(l.lm, flames.map(f => ({ scale: f.mesh.scale, share: f.share })));
    for (const f of flames) {   // cd() divides by 1000: cd/m2 -> scene luminance, same unit as cd
      f.base.setRGB(r * cd(lum * f.share), g * cd(lum * f.share), bl * cd(lum * f.share), THREE.LinearSRGBColorSpace);
      /** @type {THREE.MeshBasicMaterial} */ (f.mesh.material).color.copy(f.base);
    }
    lit.push({ lamp: l, handle, flames, k: 0 });
  });

  // a flame is as bright as its light is now: the source's intensity (dusk, flicker) over the full value, so a lamp that is off shows no flame; the handle's own reading,
  // because on the native ReSTIR tier no real light holds the source
  const hook = engine.onRender(() => {
    for (const s of lit) {
      s.k = (s.handle.intensity) / intensityOf(s.lamp);
      for (const f of s.flames) { /** @type {THREE.MeshBasicMaterial} */ (f.mesh.material).color.copy(f.base).multiplyScalar(s.k); f.mesh.visible = s.k > 0.001; }
    }
  });
  return {
    /** What `describe().showcaseInn.lamps` shows: each lamp's declared lumens and kelvin, its colour, the light's range, and how bright it is now against its full value */
    describe: () => lit.map(s => ({ name: s.lamp.name, kind: s.lamp.kind, lm: s.lamp.lm, kelvin: s.lamp.K, rgb: colorOf(s.lamp).map(v => +v.toFixed(3)), intensityCd: +(intensityOf(s.lamp) * 1000).toFixed(3),
      range: +reachOf(s.lamp).toFixed(1), castShadow: s.lamp.shadow, now: +s.k.toFixed(3) })),
    remove() { hook.remove(); for (const s of lit) { s.handle.remove(); for (const f of s.flames) { f.mesh.removeFromParent(); /** @type {THREE.Material} */ (f.mesh.material).dispose(); } } flameGeo.dispose(); },
  };
}
