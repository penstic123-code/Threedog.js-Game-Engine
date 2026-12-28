// Vegetation drawing: draws what the vegetation data part placed. One InstancedMesh per species per chunk from the chunk's placement records
// (c.plants[name]: m matrices, c colors, ids, n), the species' geometry / low-poly geometry / material (wind sway, season tint, near fade
// patched in), per-plant LOD (each plant takes the mesh or its low-poly model / card by its own distance to the camera, the two traded by dither across a band:
// lodFade.tsl.js; lodDistance and lodBand are metres on the default lens, divided here by the camera's lensScale (core/assets/assetLod.js, the measure every LOD
// shares), so the shader keeps comparing plain metres and a zoomed-in camera keeps the main mesh farther out; the chunk meshes are only shown where a plant of the chunk can be at that level), ring draw distance and shadow distance, and frustum visibility
// (per mesh and per camera, by three: cullSphere). No show() hook: hiding
// a chunk's group off the main view also took its shadows out of every shadow pass (three skips invisible parents). Installed by vegetation() as its own module
// 'vegetationDraw' holding the slot 'vegetation-draw'. Its picture entries are reached through engine.vegetation: material, patches, sway(), color().
//
// Why a separate module: collision, paths, felling and instanceAt read only the data part, so a game can swap the whole plant picture
// (engine.use(myPlants, { replaces: 'vegetation-draw' })) and keep everything that plays. A replacement draw part does what this file does:
//   install(e, ctx) { ctx.track(e.vegetation.watch({ species(sp) {...}, change(c, name) {...c.plants[name]...}, ring(c, ring) {...}, show(c, v) {...}, drop(c) {...}, removed(name) {...} })); }
// This file never changes placement data; it only reads it.
import { engineOwned } from '../../core/scene/things.js';
import { drawOnly } from '../../core/scene/drawOnly.js';
import { needMaterial, warnMissing } from '../../core/base/validate.js';
import * as THREE from 'three/webgpu';
import { fromModel } from './modelGeometry.js';
import { applyEffects, windCustom } from '../../render/materials.js';
import { neutralMaterial } from '../../render/neutral.js';
import { patchMaterial, unpatchMaterial, cloneMaterial } from '../../render/patches.js';
import { EFFECTS } from '../../render/effects.js';
import { hashText } from '../../core/base/hash.js';
import { codedError } from '../../core/base/errorHints.js';
import * as impostor from '../../render/impostor.tsl.js';
import { nearFadePatch } from './nearFade.js';
import { keep, lodPatch } from '../../render/fx/lodFade.tsl.js';
import { scatterAttempts } from '../../core/stream/scatter.js';
import { lensScale, viewDistance, viewSet } from '../../core/assets/assetLod.js';

const COLOR = 'vegetationColor';   // the patch name of vegetation.setColor() on every species' material
// The wind patch in engine.gfx.vegetation.patches has one amplitude: a shared material cannot carry each species' own (those are define()'s wind option)
const SHARED_SWAY = 0.05;
// what applyEffects adds to a species' material (render/effects.js names, the near fade, vegetation.setColor()): taken off the impostor's bake copy
const FX_NAMES = ['wind', 'clouds', 'season', 'world', 'detail'];
/** A copy of a game material without the engine's effect patches (its own patches stay) @param {any} m @param {any[]} own this species' own patches */
function unpatched(m, own) {
  const c = cloneMaterial(m);
  for (const n of [...FX_NAMES, ...own.map(p => p.name)]) unpatchMaterial(c, n);
  return c;
}

/**
 * How many instances of a placement to draw at a density. A plant with a collider is placed in full at every quality, so collision and felled ids stay the same world, and low
 * quality thins only its drawing. Why a count and not a filter: ids rise in placement order, so the plants a density keeps are the front of the list, the same ones it kept when
 * it thinned placement, and the instances behind just are not drawn. A blocker that is not drawn still blocks. rule.positions are the game's own and never thin.
 * @internal
 */
export function drawnPlants(rule, r, density) {
  if (!rule?.collider || rule.positions) return r.n;
  const keep = scatterAttempts(rule, density);
  let n = r.n;
  while (n > 0 && r.ids[n - 1] >= keep) n--;
  return n;
}

/**
 * The culling sphere of one chunk's plants of one species, so three culls the mesh per camera: the main view skips the chunks it does not see, and
 * each shadow camera (every cascade) draws only the chunks inside its own box. With frustumCulled off every cascade drew every casting chunk and the
 * nearest ring drew behind the camera too: the draw count of a grassy scene, for nothing on screen. Grown by twice the largest plant: the built-in
 * sway moves a vertex by its height x amplitude x wind, within the plant's own height while amplitude x wind stays under 1; the low-poly geometry
 * counts too, as the low-poly mesh shares this sphere.
 * shortcut: a game's own sway() moving plants farther than their height could clip them at the screen edge; then grow the margin from the sway.
 */
function cullSphere(im, k) {
  im.boundingSphere = null; im.computeBoundingSphere();   // three: each instance matrix x the geometry's sphere, over im.count
  const a = im.instanceMatrix.array;
  let s2 = 0;
  for (let o = 0; o < im.count * 16; o += 16) s2 = Math.max(s2, a[o] ** 2 + a[o + 1] ** 2 + a[o + 2] ** 2, a[o + 4] ** 2 + a[o + 5] ** 2 + a[o + 6] ** 2, a[o + 8] ** 2 + a[o + 9] ** 2 + a[o + 10] ** 2);
  const radius = g => { if (!g) return 0; if (!g.boundingSphere) g.computeBoundingSphere(); return g.boundingSphere.radius + g.boundingSphere.center.length(); };
  im.boundingSphere.radius += 2 * Math.sqrt(s2) * Math.max(radius(k.geometry), radius(k.lodGeometry));
}

const _cam = new THREE.Vector3(), _ringAt = new THREE.Vector3(), _q = [0, 0, 0];

/**
 * The box of the plants' origins in chunk space, [x0, y0, z0, x1, y1, z1] (null for none). Why origins and not the culling sphere: the level of a plant is
 * chosen by its origin's distance (lodFade.tsl.js), so the range of those distances is what says which levels a chunk needs; the sphere is grown by the plants' size
 * and sway and would show the mesh of chunks whose plants are all far already.
 */
function originBox(im) {
  const a = im.instanceMatrix.array, b = [Infinity, Infinity, Infinity, -Infinity, -Infinity, -Infinity];
  for (let o = 0; o < im.count * 16; o += 16) for (let j = 0; j < 3; j++) { const v = a[o + 12 + j]; if (v < b[j]) b[j] = v; if (v > b[j + 3]) b[j + 3] = v; }
  return im.count ? b : null;
}

export class VegetationDraw {
  /** @param {any} e @param {any} v the vegetation data part (engine.vegetation) */
  constructor(e, v) {
    this.engine = e; this.v = v;
    // what engine.gfx.vegetation.material reads until the game sets one. Each species draws its own copy (wind amplitude and fade band are per species);
    // the copies share this Color, so a write to material.color reaches them
    /** @internal */ this._base = neutralMaterial('vegetation', { vertexColors: true });
    /** @internal the game's shared material, drawn as given */ this._game = null;
    /** @internal vegetation.setSway()'s { tsl, uniforms } */ this._sway = null;
    /** @internal vegetation.setColor()'s patch */ this._color = null;
    /** @internal species name -> { geometry, lodGeometry, material, fadeUniforms, shared } */ this.kinds = new Map();
    /** @internal chunk record -> { group, ims: { name: InstancedMesh }, lows, cards, far } */ this.meshes = new Map();
    /** @internal the camera's world position the levels were last chosen by; every mesh points at it (userData.lodCamera) so the shader measures from the same point */ this._camera = new THREE.Vector3(NaN, NaN, NaN);
    /** @internal the render cameras (assetLod viewSet; split screen), the cameras array every mesh shares (userData.lodViews: the shader measures from the camera it draws for when it is one of them), and the positions last chosen by */ this._views = []; this._viewCams = []; this._seen = [];
    /** @internal the camera's lensScale the levels were last chosen by (1 on the default lens; null: orthographic) */ this._lens = 1;
    /** @internal orthographic only: the one viewDistance of every plant (set by the view box) */ this._orthoAt = 0;
    this._refreshPatches();
    this._view = v.watch(this);
  }

  /**
   * The shared default material: every species with no material or model of its own draws it, as given, on plants already planted too (no patches added, except
   * that a species with a far level (lodGeometry, impostor) adds the one lodFade dither patch to it in place: it is the one material that all those species and the
   * game's live edits of it share, so a copy would not follow the game; give it engine.gfx.vegetation.patches to keep the sway, season and color code, or use
   * define({ material }) for a species' own amplitude and near fade). null gives
   * the neutral default back. Until set, reading gives the neutral source: each species draws its own copy (kind(name).material), so only .color written here reaches them all.
   * @example engine.gfx.vegetation.material = applyEffects(new THREE.MeshLambertMaterial({ vertexColors: true }), { patches: engine.gfx.vegetation.patches });
   * @type {import('three/webgpu').Material | null}
   */
  get material() { return this._game ?? this._base; }
  set material(m) {
    if (m != null) needMaterial('vegetation-option', 'vegetation.material', m, ' (null gives the neutral default back)');
    this._game = m || null;
    const updated = new Set();
    for (const sp of this.v.list()) {
      const old = this.kinds.get(sp.name);
      if (old?.shared) { this.species(sp); updated.add(sp.name); }
    }
    for (const [c, rec] of this.meshes) for (const n in rec.ims) {
      if (updated.has(n)) continue;
      const k = this.kinds.get(n), im = rec.ims[n]; if (!k) continue;
      im.userData.base = im.material = k.material;
      this._dropLow(rec, n); this._select(c, rec, n);
    }
  }

  /**
   * Replace the sway shape of every species whose wind is a number, planted ones too; null gives the built-in sway back. A species defined with its own wind object
   * keeps that one (the narrower entry wins). tsl is the WebGPURenderer form, (ctx) => the moved object-space position. How hard and fast plants sway are the
   * signals engine.gfx.uniforms.uWindAmp and uWindFreq. A shared material of the game is the game's to re-patch
   * @example engine.gfx.vegetation.setSway({ tsl: ctx => ctx.position.add(ctx.tsl.vec3(0, 0, 0)) });
   * @param {{ tsl?: (ctx: any) => any, uniforms?: Record<string, any> } | ((ctx: any) => any) | null} spec
   * @returns {void}
   */
  setSway(spec) {
    const s = spec == null ? null : typeof spec === 'function' ? { tsl: spec } : spec;
    if (s) windCustom(s);   // a wrong sway function throws here, not later inside vegetation.define
    this._sway = s;
    this._refreshPatches();
    // a number is an amplitude for this shape; a species' own wind object is its own sway and stays (see species())
    this._eachOwn((m, sp) => { if (typeof sp.source.wind === 'number' && sp.source.wind) patchMaterial(m, [this._windPatch(sp.source.wind)], { strict: false }); });
  }

  /**
   * Code in the 'color' slot of every species' material, planted ones too: diffuseColor (vertex and instance colors, season tint applied) is yours to change. tsl is
   * (ctx) => vec4 from ctx.color. null takes it off
   * @example engine.gfx.vegetation.setColor({ tsl: c => c.color.mul(c.tsl.vec4(1.1, 0.9, 0.7, 1)) });
   * @param {{ tsl?: (ctx: any) => any, uniforms?: Record<string, any> } | ((ctx: any) => any) | null} spec
   * @returns {void}
   */
  setColor(spec) {
    const s = spec == null ? null : typeof spec === 'function' ? { tsl: spec } : spec;
    if (s) {
      if (typeof s !== 'object' || typeof s.tsl !== 'function') throw codedError('vegetation-option', 'vegetation.setColor() takes { tsl: (ctx) => vec4, uniforms? } (or (ctx) => vec4)');
    }
    this._color = s && { name: COLOR, slot: 'color', cacheKey: 'custom',
      ...(s.uniforms && { uniforms: s.uniforms }), tsl: s.tsl };
    this._refreshPatches();
    this._eachOwn(m => { if (this._color) patchMaterial(m, [this._color]); else unpatchMaterial(m, COLOR); });
  }
  /**
   * Change at runtime how far a vegetation kind casts shadows: within `ring` chunk rings of the player (0 = only the chunk you stand in, 1 = the default,
   * larger = further and dearer). Takes effect at once; the define() option shadowRing is only the starting value. An unknown name warns with the known ones
   * @example engine.gfx.vegetation.setShadowRing('tree', 0);   // graphics setting "shadows: low": trees shadow only the nearest chunk
   * @param {string} name species name given to vegetation.define
   * @param {number} ring chunk rings, 0 or more
   * @returns {void}
   */
  setShadowRing(name, ring) {
    const sp = this.v.get(name);
    if (!sp) { warnMissing('vegetation', name, this.v.list().map(x => x.name)); return; }
    sp.shadowRing = ring;
    this.v.host.refreshLevels();
  }
  _windPatch(amplitude) { return EFFECTS.wind(amplitude, this._sway ? windCustom(this._sway) : undefined); }
  /** engine.gfx.vegetation.patches: what a game's shared material needs to behave like the engine's (the near fade is per species: define({ material }) gets it) */
  _refreshPatches() { /** @internal */ this.patches = [EFFECTS.season('foliage'), this._windPatch(SHARED_SWAY), ...(this._color ? [this._color] : [])]; }
  /** Materials the engine patches: not effects: false species, not the game's shared material */
  _eachOwn(fn) {
    for (const sp of this.v.list()) {
      const k = this.kinds.get(sp.name);
      if (!k || sp.source.effects === false) continue;
      for (const m of [k.material === this._game ? [] : k.material, k.lodMaterial ?? []].flat()) fn(m, sp);   // a low-poly model's materials are the engine's even under the game's shared one
    }
  }

  /** The InstancedMesh drawing one species in one chunk (null when none is drawn there) @param {any} c chunk record @param {string} name */
  mesh(c, name) { return this.meshes.get(c)?.ims[name] ?? null; }
  /** How one species is drawn: { geometry, lodGeometry, material, fadeUniforms } (null for an unknown name) @param {string} name */
  kind(name) { return this.kinds.get(name) ?? null; }

  /** @internal view hook: a species was defined (or defined again): build its geometry and patched materials. A bad option throws into define() */
  species(sp) {
    const o = sp.source, e = this.engine, label = `vegetation.define('${sp.name}')`;
    const wind = typeof o.wind === 'number' && o.wind && this._sway ? { amplitude: o.wind, ...this._sway } : o.wind;   // vegetation.setSway() is the default shape, a species' own wind object wins
    // distance fade of near-only species (nearFade.js): the band was worked out (and checked) by define(), null = hard ring edge
    const band = sp.fade, nf = band && nearFadePatch(band);
    // what is drawn past lodDistance: the impostor's cards, else the low-poly model (cards win, define() refuses both); null = one level, no dither
    const far = o.impostor ? 'cards' : o.lodGeometry ? 'mesh' : null;
    const own = [nf?.patch, this._color, far && lodPatch()].filter(Boolean);
    // the dither of the two levels is the engine's own, so it is patched in whatever the effects option says
    // effects: false leaves the game's own material untouched: the dither goes into a copy of it (ours to free); a model's materials are ours already
    const copies = [];
    const fx = m => o.effects === false ? (far ? patchMaterial(m === o.material ? (copies[0] = cloneMaterial(m)) : m, [lodPatch()]) : m) : applyEffects(m, { wind, season: 'foliage', engine: e, patches: own.length ? own : undefined });
    const mdl = o.model && fromModel(o.model, label);
    const lodMdl = o.lodGeometry?.isObject3D ? fromModel(o.lodGeometry, label + '.lodGeometry') : null;
    let lod = lodMdl ? lodMdl.geometry : o.lodGeometry || null;
    if (mdl && lod && !lod.groups.length) { lod = lod.clone(); lod.addGroup(0, Infinity, 0); }   // a material array draws nothing without groups
    const shared = !mdl && !o.material, game = shared ? this._game : null;
    // the impostor bakes the game's material as given: copy it before fx patches it in place (wind, clouds, season baked in, season then twice)
    const bakeOwn = o.impostor && !mdl && o.material ? unpatched(o.material, own) : null;
    if (far && game) patchMaterial(game, [lodPatch()], { strict: false });   // one patch serves every species: each mesh carries its own switch distance (userData.lod)
    const material = game ?? (mdl ? mdl.materials.map(fx) : fx(o.material ?? this._neutral(o)));
    // a low-poly model keeps its own parts and materials (its groups index its own list, so the part order of the two models need not match), whatever the main one is made of
    const lodMaterial = lodMdl ? lodMdl.materials.map(fx) : null;
    // what was built here and is ours to free (the game's geometry and materials stay the game's); a mesh still drawing the old ones uploads them again
    const made = [...new Set([...(lodMdl?.materials ?? []), ...(lodMaterial ?? []), ...(lod && lod !== o.lodGeometry ? [lod] : []), ...(mdl ? [mdl.geometry, ...material] : shared && !game ? [material] : copies)])];
    // fade: the game's shared material has none, but a low-poly model of the species has its own
    const old = this.kinds.get(sp.name);
    const next = { far, geometry: mdl ? mdl.geometry : o.geometry, lodGeometry: lod, lodMaterial, fadeUniforms: game && !lodMaterial ? null : nf?.uniforms ?? null, shared, material, made,
      impostor: this._impostor(sp, mdl, game, bakeOwn) };
    this.kinds.set(sp.name, next);
    if (old) {
      for (const [c, rec] of this.meshes) {
        if (rec.cards) delete rec.cards[sp.name];
        const im = rec.ims[sp.name];
        if (!im) continue;
        im.userData.base = next.material;
        im.geometry = next.geometry; im.material = next.material;
        this._dropLow(rec, sp.name); delete rec.far[sp.name];
        this._select(c, rec, sp.name);
      }
      for (const d of old.made ?? []) d.dispose();
      this._dropCards(old);
    }
  }
  /**
   * Far cards of an impostor species (render/impostor.tsl.js): what to bake from and the one card mesh for all its far chunks, built in updateCards().
   * The bake reads materials without the engine's patches, so wind, cloud shadow and season are not baked in (the card adds the season live):
   * a model's own materials (fromModel patched copies of them), an unpatched copy of a species' own material, the game's shared one as drawn
   */
  _impostor(sp, mdl, game, bakeOwn) {
    const o = sp.source;
    if (!o.impostor) return null;
    const own = [];
    o.model?.traverse?.(n => { if (n.isMesh) own.push(n.material); });   // fromModel's order: one group per mesh
    const neutral = !mdl && !o.material && !game ? this._neutral(o) : null;
    return { opts: o.impostor === true ? {} : o.impostor, src: { geometry: mdl ? mdl.geometry : o.geometry, material: mdl ? own : (bakeOwn ?? game ?? neutral), season: o.effects !== false && !game },
      bake: null, mesh: null, dirty: true, neutral, bakeOwn };
  }
  /** @internal view hook: a species was removed: free what species() built for it (the game's own geometry and shared material stay the game's) */
  removed(name) {
    const k = this.kinds.get(name); if (!k) return;
    for (const d of k.made) d.dispose();
    this._dropCards(k); this.kinds.delete(name);
  }
  /** Free a species' far cards (redefined or disposed) */
  _dropCards(k) {
    const I = k?.impostor; if (!I) return;
    if (I.mesh) { I.mesh.removeFromParent(); I.mesh.geometry.dispose(); I.mesh.material.dispose(); }
    I.bake?.dispose(); I.neutral?.dispose(); I.bakeOwn?.dispose();
  }
  /** Pre-pack one chunk's impostor card attributes so updateCards() only runs TypedArray.set block copies @internal */
  _packCards(c, rec, name, im) {
    const count = im.count, CH = this.v.host.chunkSize, ox = c.cx * CH, oz = c.cz * CH;
    const a = im.instanceMatrix.array, col = im.instanceColor?.array;
    const center = new Float32Array(count * 3), shape = new Float32Array(count * 3), tint = new Float32Array(count * 3);
    for (let i = 0; i < count; i++) {
      const o = i * 16, j = i * 3;
      // yaw-and-scale matrices (placement turns plants about Y and stretches them up): yaw from column 2, across scale from column 0, up from column 1
      center[j] = ox + a[o + 12]; center[j + 1] = a[o + 13]; center[j + 2] = oz + a[o + 14];
      shape[j] = Math.atan2(a[o + 8], a[o + 10]); shape[j + 1] = Math.hypot(a[o], a[o + 2]); shape[j + 2] = Math.hypot(a[o + 4], a[o + 5], a[o + 6]);
      if (col) { tint[j] = col[j]; tint[j + 1] = col[j + 1]; tint[j + 2] = col[j + 2]; }
      else { tint[j] = 1; tint[j + 1] = 1; tint[j + 2] = 1; }
    }
    const card = { count, center, shape, tint };
    (rec.cards ??= {})[name] = card;
    return card;
  }
  /**
   * @internal module frame hook: rebuild the far cards of each impostor species whose chunks changed since the last frame. One mesh per species for every
   * chunk with a plant past the start of the transition band (rec.far, set by _select; that is the draw saved). Copies pre-packed per-chunk card buffers with TypedArray.set and bounded upload ranges
   */
  updateCards() {
    for (const [name, k] of this.kinds) {
      const I = k.impostor, sp = this.v.get(name);
      if (!I?.dirty || !sp) continue;
      I.dirty = false;
      const far = [];
      let n = 0;
      for (const [c, rec] of this.meshes) {
        const im = rec.ims[name];
        if (im && rec.far[name] && im.count) {
          const card = rec.cards?.[name]?.count === im.count ? rec.cards[name] : this._packCards(c, rec, name, im);
          far.push(card); n += card.count;
        }
      }
      if (!n && !I.mesh) continue;
      if (!I.bake || !I.mesh || I.mesh.geometry.userData.capacity < n) {
        I.bake ??= impostor.bake(this.engine.renderer, I.src, I.opts);
        if (!I.mesh || I.mesh.geometry.userData.capacity < n) this._cardMesh(I, Math.max(64, 2 ** Math.ceil(Math.log2(n || 1))), sp);
      }
      const g = I.mesh.geometry, aC = g.attributes.aCenter, aS = g.attributes.aShape, aT = g.attributes.aTint;
      const C = aC.array, S = aS.array, T = aT.array;
      let off = 0;
      for (const card of far) {
        C.set(card.center, off); S.set(card.shape, off); T.set(card.tint, off);
        off += card.count * 3;
      }
      g.instanceCount = n;
      if (n > 0) {
        for (const at of [aC, aS, aT]) { at.clearUpdateRanges?.(); at.addUpdateRange?.(0, n * 3); at.needsUpdate = true; }
      }
      I.mesh.visible = n > 0;
    }
  }
  _cardMesh(I, capacity, sp) {
    const old = I.mesh, q = new THREE.PlaneGeometry(1, 1).translate(0, 0.5, 0), g = new THREE.InstancedBufferGeometry();
    g.index = q.index; for (const a of ['position', 'normal', 'uv']) g.setAttribute(a, q.attributes[a]);
    for (const a of ['aCenter', 'aShape', 'aTint']) g.setAttribute(a, new THREE.InstancedBufferAttribute(new Float32Array(capacity * 3), 3).setUsage(THREE.DynamicDrawUsage));
    g.userData.capacity = capacity;
    const m = new THREE.Mesh(g, old?.material ?? impostor.cardMaterial(I.src, I.bake, keep));
    // cards span every far chunk, so no per-chunk culling (two triangles a plant); no shadow (a flat card's shadow would turn with the camera)
    m.frustumCulled = false; m.castShadow = false; m.receiveShadow = sp.receiveShadow; m.matrixAutoUpdate = false;
    m.userData.budgetTag = 'vegetation';
    m.userData.lod = this._lodParams(new THREE.Vector3(), sp, 1);   // the far level of the dither (lodFade.tsl.js)
    m.userData.lodCamera = this._camera; m.userData.lodViews = this._viewCams;
    // one 1 m quad at the origin outside the shader (positionNode places every card): a scene copy (the gallery) leaves it out
    drawOnly(m);
    if (old) { old.removeFromParent(); old.geometry.dispose(); }
    this.engine.scene.add(engineOwned('vegetation', m));
    I.mesh = m;
  }
  _neutral(o) {
    const m = neutralMaterial('vegetation', { vertexColors: true, side: o.doubleSided ? THREE.DoubleSide : THREE.FrontSide });
    m.color = this._base.color;
    return m;
  }

  /** @internal view hook: c.plants[name] was placed, replaced, thinned or dropped, or which of its instances are felled changed */
  change(c, name) {
    const r = c.plants?.[name], rec = this.meshes.get(c), old = rec?.ims[name];
    const I = this.kinds.get(name)?.impostor;
    if (I) I.dirty = true;   // placed, felled or gone: the far cards copy it next frame
    if (!r) { if (old) { this._dropLow(rec, name); rec.group.remove(old); old.dispose(); delete rec.ims[name]; } if (rec) { delete rec.cards[name]; delete rec.far[name]; } return; }
    const k = this.kinds.get(name), sp = this.v.get(name);
    if (!k || !sp) return;
    const t0 = performance.now();   // measure: the 'build' stage of engine.dev.budget.cost (mesh, matrices, culling sphere)
    let im = old, R = rec;
    if (!old || old.userData.plants !== r || old.userData.base !== k.material) {   // new placement (or species defined again): a new mesh
      im = new THREE.InstancedMesh(k.geometry, k.material, r.n);
      im.instanceColor = new THREE.InstancedBufferAttribute(r.c, 3);
      im.matrixAutoUpdate = false;   // frustum culled by three against every camera: cullSphere() below
      im.receiveShadow = sp.receiveShadow;
      if (!sp.castShadow) drawOnly(im);   // non-shadow grass/flower scatter defaults out of DXR BLAS/TLAS automatically
      im.userData.plants = r; im.userData.species = name; im.userData.cx = c.cx; im.userData.cz = c.cz;  im.userData.base = k.material; im.userData.budgetTag = 'vegetation'; im.userData.lodCamera = this._camera; im.userData.lodViews = this._viewCams;   // cx, cz: plantOf reads them
      R = rec ?? this._chunk(c);
      if (old) { this._dropLow(R, name); R.group.remove(old); old.dispose(); }
      R.group.add(im); im.updateMatrixWorld(true);
      R.ims[name] = im;
    }
    // felled instances draw at zero scale where they stood (count unchanged, so the other instances keep their slots). Translation and w = 1 stay:
    // an all-zero matrix made three's bounding sphere NaN, and every ray and frustum test then missed the whole chunk
    const a = im.instanceMatrix.array, hid = c.hidden?.[name];
    a.set(r.m);
    if (hid) for (const i of hid) if (i < r.n) a.fill(0, i * 16, i * 16 + 12);
    im.instanceMatrix.needsUpdate = true;
    im.count = drawnPlants(sp.rule, r, this.v.host.density);
    if (I && R) this._packCards(c, R, name, im);
    cullSphere(im, k);
    im.userData.box = originBox(im);
    this.engine.dev?.budget.cost.end('build', t0);
    this._select(c, R, name);
  }

  /** @internal view hook: the chunk's ring changed (or shadows were switched): draw distance, levels and shadows of every species there */
  ring(c) {
    const rec = this.meshes.get(c); if (!rec) return;
    for (const n in rec.ims) this._select(c, rec, n);
  }
  /** @internal view hook: the chunk was released */
  drop(c) {
    const rec = this.meshes.get(c); if (!rec) return;
    this.meshes.delete(c); this._cardsDirty(rec);
    for (const n in rec.lows) this._releaseLow(rec.lows[n]);
    for (const n in rec.ims) rec.ims[n].dispose();   // the low-poly meshes shared these buffers
    this.engine.scene.remove(rec.group);
  }

  /** @internal module frame hook: the fade band is centred on the view focus (the player in a follow camera) */
  updateFade() {
    const f = this.engine.view.focus;
    for (const k of this.kinds.values()) k.fadeUniforms?.uNearFadeCenter.value.copy(f);
  }

  _cardsDirty(rec) { for (const n in rec.ims) { const I = this.kinds.get(n)?.impostor; if (I) I.dirty = true; } }

  /**
   * Take the main camera's world position and lens (what every plant's level is chosen by, here and in the shader) and the positions of every render camera
   * (split screen: a chunk shows the levels any view needs); whether any of them changed since the last time
   */
  _syncCamera() {
    const cam = this.engine.camera, p = cam.getWorldPosition(_cam), lens = lensScale(cam), orthoAt = lens === null ? viewDistance(cam, p, lens) : 0;
    const views = viewSet(this.engine.cameras?.renderCameras() ?? [this.engine.camera], this._views), seen = this._seen;
    let changed = !(p.equals(this._camera) && lens === this._lens && orthoAt === this._orthoAt);
    this._camera.copy(p); this._lens = lens; this._orthoAt = orthoAt;
    this._viewCams.length = seen.length = views.length;
    for (let i = 0; i < views.length; i++) {
      this._viewCams[i] = views[i].cam;
      const q = seen[i] ??= new THREE.Vector3(NaN, NaN, NaN);
      if (!q.equals(views[i].at)) { q.copy(views[i].at); changed = true; }
    }
    return changed;
  }
  /**
   * A level's dither parameters (lodFade.tsl.js): the species' switch and band in metres seen from this camera (lodDistance is on the default lens).
   * Orthographic: every plant is drawn at the size the view box gives, near or far, so all take one level: the main mesh while the box looks nearer than
   * lodDistance (the switch pushed out of reach, 1e9 m: a finite number for the uniform), else the far level (switch at 0); no band, nothing to trade across
   */
  _lodParams(v, sp, level) {
    if (this._lens === null) return v.set(this._orthoAt < sp.lodDistance ? 1e9 : 0, 0, level);
    return v.set(sp.lodDistance / this._lens, sp.lodBand / this._lens, level);
  }

  /**
   * @internal module frame hook: the levels follow the camera. A plant's level is a function of its distance from the camera only (no timer), so the
   * walk over the chunks is skipped while the camera stands still, and the picture does not depend on the frame rate
   */
  updateLod() {
    if (!this._syncCamera()) return;
    for (const [c, rec] of this.meshes) for (const n in rec.ims) this._select(c, rec, n);
    // the cards span every chunk, so their switch is rescaled here rather than per chunk in _select
    for (const [name, k] of this.kinds) { const m = k.impostor?.mesh, sp = this.v.get(name); if (m && sp) this._lodParams(m.userData.lod, sp, 1); }
  }

  /**
   * Which levels of one species in one chunk are drawn, and which casts shadows. The pixel-exact choice per plant is the shader's (lodFade.tsl.js); this
   * only shows a level where some plant of the chunk can be at it: the box of the chunk's plant origins against the transition band [lodDistance - band / 2,
   * lodDistance + band / 2] around the camera. A chunk wholly inside shows the mesh alone, wholly outside the far level alone, one across the band both, and
   * the plants of each take their own. The far level is the low-poly mesh (a second InstancedMesh on the same instance buffers) or the species' cards.
   * Shadows: the mesh casts while it is shown, the low-poly mesh only where the mesh is not (never both, the same plant twice); cards cast none.
   */
  _select(c, rec, name) {
    const sp = this.v.get(name), k = this.kinds.get(name), im = rec.ims[name];
    if (!sp || !k || !im || c.ring == null) return;
    if (Number.isNaN(this._camera.x)) this._syncCamera();   // a chunk built before the first frame hook
    const ring = this._ringOf(c, rec), inRing = ring <= sp.maxRing;
    const shadow = !!this.engine.renderer?.shadowMap?.enabled && sp.castShadow && ring <= sp.shadowRing;
    const box = im.userData.box;
    if (!k.far || !box) { delete im.userData.lod; im.visible = inRing; im.castShadow = shadow; return; }   // no far level (any more): no dither either
    // nearest distance to the box of the plants' origins from any render camera, and the farthest from any (a chunk shows a level when some view needs it)
    const L = this._lodParams(im.userData.lod ??= new THREE.Vector3(), sp, 0);
    const g = rec.group.position, at = L.x, half = L.y / 2;
    let n2 = Infinity, f2 = 0;
    for (const p of this._eyes()) {
      _q[0] = p.x - g.x; _q[1] = p.y; _q[2] = p.z - g.z;
      const q = _q;
      let n = 0, f = 0;
      for (let j = 0; j < 3; j++) { const a = box[j] - q[j], b = q[j] - box[j + 3]; n += Math.max(a, b, 0) ** 2; f += Math.max(-a, -b) ** 2; }
      n2 = Math.min(n2, n); f2 = Math.max(f2, f);
    }
    const hi = inRing && Math.sqrt(n2) < at + half, lo = inRing && Math.sqrt(f2) > at - half;
    im.visible = hi; im.castShadow = shadow;
    if (k.far === 'mesh') {
      const low = lo ? this._low(rec, name, im, k, sp) : rec.lows[name];
      if (low) { low.visible = lo; low.castShadow = shadow && !hi; this._lodParams(low.userData.lod, sp, 1); }
    } else if (!!rec.far[name] !== lo) { rec.far[name] = lo; k.impostor.dirty = true; }
  }
  /** The positions plants are judged from: every perspective render camera, else the main camera (orthographic has no distance: its level is set by _lodParams) */
  _eyes() {
    const out = this._eyeAt ??= [];
    out.length = 0;
    for (const v of this._views) if (v.s !== null) out.push(v.at);
    if (!out.length) out.push(this._camera);
    return out;
  }
  /**
   * The ring a chunk counts as, for maxRing and shadowRing: how many chunk sizes the nearest perspective render camera sees it away (horizontally, in
   * viewDistance metres), so the edge of the grass and of its shadow follows what the camera shows, not where the player stands (a far RTS camera,
   * the second player of a split screen). With no perspective camera the stream's ring (c.ring, around the stream sources) stands
   */
  _ringOf(c, rec) {
    const CH = this.v.host.chunkSize, g = rec.group.position;
    let d = Infinity;
    for (const v of this._views) if (v.s !== null) d = Math.min(d, viewDistance(v.cam, _ringAt.set(g.x + CH / 2, v.at.y, g.z + CH / 2), v.s));
    return d === Infinity ? c.ring : Math.round(d / CH);
  }
  /** The low-poly mesh of a chunk's plants of a species: shares the mesh's instance matrices, colors, count and culling sphere (made when first wanted) */
  _low(rec, name, im, k, sp) {
    let low = rec.lows[name];
    if (!low) {
      low = new THREE.InstancedMesh(k.lodGeometry, k.lodMaterial ?? k.material, 1);
      low.instanceMatrix = im.instanceMatrix; low.instanceColor = im.instanceColor;   // one buffer, so felling and placement reach both
      low.matrixAutoUpdate = false; low.receiveShadow = im.receiveShadow;
      Object.assign(low.userData, im.userData, { lod: this._lodParams(new THREE.Vector3(), sp, 1) });
      low.userData.base = low.material;   // not the mesh's material: what the low-poly mesh draws
      rec.group.add(low); low.updateMatrixWorld(true);
      rec.lows[name] = low;
    }
    low.count = im.count; low.boundingSphere = im.boundingSphere;
    return low;
  }
  /**
   * Free what three keeps for a low-poly mesh (a render object per pass, linked to its geometry and material, which outlive the chunk). The buffers are the
   * mesh's: InstancedMesh.dispose() would free them under it, so only the dispose event goes out, which is what the render objects listen to
   */
  _releaseLow(low) { low.dispatchEvent({ type: 'dispose' }); }
  /** Take the low-poly mesh off */
  _dropLow(rec, name) {
    const low = rec.lows[name]; if (!low) return;
    rec.group.remove(low); delete rec.lows[name]; this._releaseLow(low);
  }
  _chunk(c) {
    const CH = this.v.host.chunkSize, g = new THREE.Group();
    g.userData.budgetTag = 'vegetation';
    g.position.set(c.cx * CH, 0, c.cz * CH); g.matrixAutoUpdate = false; g.updateMatrix();
    this.engine.scene.add(engineOwned('vegetation', g)); g.updateMatrixWorld(true);
    // ims: the mesh per species; lows: the low-poly mesh; cards: packed card buffers; far: whether the species' far cards include this chunk
    const rec = { group: g, ims: {}, lows: {}, cards: {}, far: {} };
    this.meshes.set(c, rec);
    return rec;
  }

  dispose() {
    this._view.remove();
    for (const k of this.kinds.values()) { for (const d of k.made) d.dispose(); this._dropCards(k); }
    this.kinds.clear(); this._base.dispose();
  }
}
