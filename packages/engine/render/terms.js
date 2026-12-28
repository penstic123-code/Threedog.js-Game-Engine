// Built-in material terms a game can take over whole: the cloud shadow ('clouds' patch) and the season / snow-cover tint ('season' patch).
// engine.gfx.terms.overrideCloudShadow(spec | false) and engine.gfx.terms.overrideSeason(spec | false) land here. The terms sit on engine materials and on a material the game
// passed to applyEffects; the engine adds them to nothing else, because it does not change a game's material unasked.
//   spec   { tsl, uniforms?, slot? }: the game's own patch put in place of the engine's under the same name
//          (tsl: (ctx) => node, as every patch). The engine uniforms the built-in term reads stay
//          declared and bound (uWeatherCloud, uCloudShadow*, uTime / uFoliageTint, uGroundTint, uFoliageMix, uGroundMix, uGroundCover), so the game's code keeps the signals.
//          engine.gfx.terms.overrideSeason also takes kind => spec (kind 'foliage' | 'ground').
//   false  the term leaves every engine material: nothing drawn, no shader cost; the game draws its own (a patch of its own, a mesh, a pass).
//   the handle's remove() gives the engine's term back.
// Why a registry of materials and not "only new materials": the terrain and the species materials exist before game code runs, so a
// replace that skipped them would do nothing visible. Each material applyEffects gave a term is remembered (weakly) under its engine.
import { cloneMaterial, patchMaterial, unpatchMaterial, materialPatches } from './patches.js';
import { supportsDiffuseResponse } from './slots.js';
import { diffuseHooks } from './lighting.js';
import { listOf } from './materialClone.js';
import { hashText } from '../core/base/hash.js';
import { EFFECTS, CLOUD_UNIFORMS, SEASON_UNIFORMS } from './effects.js';
import { codedError } from '../core/base/errorHints.js';

// a game's own season term also gets the cover amount alone, to draw its own snow
const SEASON_U = [...SEASON_UNIFORMS, 'uGroundCover'];

/** engine -> Set of WeakRef(material); material -> { clouds: boolean, season: 'foliage' | 'ground' | null, engine: WeakRef, ref: WeakRef } */
const BY_ENGINE = new WeakMap(), REC = new WeakMap();

/**
 * Remember which built-in terms applyEffects gave a material, under its engine, so a later replace reaches it @internal render/materials.js
 * @param {any} e @param {any} m @param {{ clouds?: boolean, season?: string | null }} rec
 */
export function trackTerms(e, m, rec) {
  if (!e) return;
  const was = REC.get(m);
  // the engine weakly: a material kept after its engine is disposed must not keep the engine alive
  const previous = was?.engine.deref(), ref = was?.ref ?? new WeakRef(m);
  REC.set(m, { clouds: !!(rec.clouds || was?.clouds), season: rec.season ?? was?.season ?? null, engine: new WeakRef(e), ref });
  if (previous === e) return;
  if (previous) BY_ENGINE.get(previous)?.delete(ref);
  let s = BY_ENGINE.get(e);
  if (!s) BY_ENGINE.set(e, s = new Set());
  s.add(ref);
}

/** @internal Asset-owned materials join project lighting only, without adding clouds or season. */
export function trackModelMaterial(e, m) {
  if (!e?._terms || !m || REC.has(m) || !supportsDiffuseResponse(m)) return;
  if (e._terms.response) syncResponse(e, m);
  trackTerms(e, m, {});
}

/** copyPatches(from, to): the copy carries the terms, under the same engine @internal render/patches.js @param {any} from @param {any} to */
export function copyTerms(from, to) {
  const rec = REC.get(from), e = rec?.engine.deref();
  if (e) trackTerms(e, to, rec);
}

/**
 * Check a term spec before it is taken: why it is wrong, or null
 * @param {'cloudShadow' | 'season'} part @param {any} v
 */
function badTerm(part, v) {
  if (v === false) return null;
  if (part === 'season' && typeof v === 'function') return null;   // kind => spec, checked when a material is built
  const shape = part === 'season' ? '{ tsl, uniforms? }, kind => { tsl }, or false' : '{ tsl, uniforms? } or false';
  if (v == null || typeof v !== 'object') return `is ${shape}; got ${v === null ? 'null' : typeof v}`;
  if (v.tsl == null) return `is ${shape}: give tsl: (ctx) => node`;
  if (typeof v.tsl !== 'function' && typeof v.tsl !== 'object') return 'tsl is (ctx) => node';
  return null;
}

const pickU = (e, keys) => Object.fromEntries(keys.map(k => [k, e.gfx.uniforms[k]]));
// A patch captures the engine's uniforms. Reuse a spec only within that engine.
function own(e, spec, kind, make) {
  const built = e._terms.built;
  let t = built.get(spec);
  if (!t) built.set(spec, t = {});
  return t[kind] ??= make();
}

/**
 * The 'clouds' patch this engine puts on a material: the built-in one, the game's (engine.gfx.terms.overrideCloudShadow(spec)), or null (false)
 * @internal render/materials.js applyEffects
 * @param {any} e
 */
export function cloudsPatch(e) {
  const r = e?._terms?.clouds;
  if (r === false) return null;
  if (!r) return EFFECTS.clouds();
  return own(e, r, 'clouds', () => ({ name: 'clouds', slot: r.slot ?? 'lighting',
    cacheKey: 'game~' + hashText(String(r.slot ?? '')),
    uniforms: { ...pickU(e, CLOUD_UNIFORMS), ...r.uniforms },
    tsl: r.tsl }));
}

const BUILTIN_CLOUDS = EFFECTS.clouds().tsl;   // tslOnce: every built-in 'clouds' patch carries this one function object
/**
 * Which cloud shadow a material draws: 'engine' (the built-in term, render/fx/cloudShadow.tsl.js), 'game' (engine.gfx.terms.overrideCloudShadow's own
 * TSL), or null (none). Read once per material per frame by the native ray path, which can run only the built-in one in its hit shading; allocates nothing.
 * @internal packages/native/src/raytracing.js
 * @param {any} m
 * @returns {'engine' | 'game' | null}
 */
export function cloudTermOf(m) {
  const list = listOf(m);
  if (list) for (const p of list) if (p.name === 'clouds') return p.tsl === BUILTIN_CLOUDS ? 'engine' : 'game';
  return null;
}

/**
 * The 'season' patch for kind ('foliage' | 'ground'): built-in, the game's (engine.gfx.terms.overrideSeason(spec)), or null (false)
 * @internal render/materials.js applyEffects
 * @param {any} e @param {string} kind
 */
export function seasonPatch(e, kind) {
  const r = e?._terms?.season;
  if (r === false) return null;
  if (!r) return EFFECTS.season(kind);
  return own(e, r, kind, () => {
    const s = typeof r === 'function' ? r(kind) : r, bad = badTerm('season', s);
    if (bad || typeof s === 'function') throw codedError('engine-terms', `engine.gfx.terms.overrideSeason(kind => spec): for '${kind}' the spec ${bad ?? 'is { tsl }'}`);
    return { name: 'season', slot: s.slot ?? 'color', cacheKey: `${kind}~game~` + hashText(String(s.slot ?? '')),
      uniforms: { ...pickU(e, SEASON_U), ...s.uniforms },
      tsl: s.tsl };
  });
}

/** @type {WeakMap<object, { source: any, hooks: any, copies: Set<any> }>} */
const SCOPED_RESPONSE = new WeakMap();

function discardResponseCopy(e, copy) {
  const rec = REC.get(copy);
  if (rec?.engine.deref() === e) {
    BY_ENGINE.get(e)?.delete(rec.ref);
    REC.delete(copy);
  }
  SCOPED_RESPONSE.delete(copy);
  copy.dispose();
}

function responseCopy(e, source, hooks, copies) {
  if (SCOPED_RESPONSE.has(source))
    throw codedError('engine-terms', 'gfx.terms.overrideDiffuseResponse: select a mesh using its original materials');
  const owner = REC.get(source)?.engine.deref();
  if (owner && owner !== e)
    throw codedError('engine-terms', 'gfx.terms.overrideDiffuseResponse: the source material belongs to a different engine');
  const copy = cloneMaterial(source);
  try {
    SCOPED_RESPONSE.set(copy, { source, hooks, copies });
    trackTerms(e, copy, {});
    syncResponse(e, copy);
    return copy;
  } catch (error) {
    discardResponseCopy(e, copy);
    throw error;
  }
}

/** @internal The same live source is used for hot reload and for removing the local response. */
export function responseSource(m) {
  return SCOPED_RESPONSE.get(m)?.source ?? m;
}

/** @internal A deleted material slot and an explicit undefined binding are distinct author edits. */
export function sameMaterialSlots(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++)
    if (a[i] !== b[i] || Object.hasOwn(a, i) !== Object.hasOwn(b, i)) return false;
  return true;
}

/** @internal Stage one replacement per distinct response copy. No live bindings change before commit. */
export function prepareResponseSwap(e, previous, candidate) {
  const { hooks, copies } = SCOPED_RESPONSE.get(previous);
  if (!supportsDiffuseResponse(candidate) || candidate.fragmentNode)
    throw codedError('engine-terms', 'The candidate cannot keep a local diffuse response. Use a lit source or remove the response before switching materials.');
  const material = responseCopy(e, candidate, hooks, copies);
  return {
    material,
    commit() { copies.delete(previous); copies.add(material); },
    dispose(committed) { discardResponseCopy(e, committed ? previous : material); },
  };
}

/**
 * One temporary material binding per mesh. The mesh, not its shared source
 * material or material array, owns the local selection.
 * @param {any} e @param {any} curve @param {{ mesh: import('three/webgpu').Mesh } | { root: import('three/webgpu').Object3D }} scope
 */
function takeMeshResponse(e, curve, scope) {
  const held = e._terms.scoped;
  const hooks = curve === false ? false : diffuseHooks(curve, 'gfx.terms.overrideDiffuseResponse');
  const copies = new Set(), bySource = new Map(), meshes = [], borrowed = new WeakMap();
  function discard() {
    let error;
    for (const copy of copies) {
      try { discardResponseCopy(e, copy); } catch (err) { error ??= err; }
    }
    copies.clear();
    if (error) throw error;
  }
  function prepare(mesh) {
    if (!mesh?.isMesh) return;
    if (held.has(mesh))
      throw codedError('engine-terms', 'gfx.terms.overrideDiffuseResponse: remove the mesh response before replacing it');
    const source = mesh.material;
    const original = Array.isArray(source) ? source : [source];
    const next = original.map(m => {
      if (!m || !supportsDiffuseResponse(m) || m.fragmentNode) return m;
      if (!bySource.has(m)) {
        const copy = responseCopy(e, m, hooks, copies);
        bySource.set(m, copy);
        copies.add(copy);
      }
      return bySource.get(m);
    });
    if (!next.some((m, i) => m !== original[i])) return;
    if (Array.isArray(source)) borrowed.set(next, source);
    meshes.push({ mesh, installed: Array.isArray(source) ? next : next[0] });
  }
  // Stage all material copies before touching the borrowed tree. One copy per shared material.
  try {
    if (scope?.root?.isObject3D && !scope.mesh) scope.root.traverse(prepare);
    else if (scope?.mesh && !scope.root) prepare(scope.mesh);
    if (!meshes.length)
      throw codedError('engine-terms', 'gfx.terms.overrideDiffuseResponse: select { mesh } or { root } with a supported lit mesh');
  } catch (err) {
    discard();
    throw err;
  }
  bySource.clear();
  const restore = m => copies.has(m) ? responseSource(m) : m;
  let active = true;
  const handle = { remove() {
    if (!active) return;
    active = false;
    for (const {mesh} of meshes) {
      held.delete(mesh);
      const current = mesh.material;
      if (Array.isArray(current) && current.some(m => copies.has(m))) {
        const original = borrowed.get(current);
        const restored = current.map(restore);
        mesh.material = original && sameMaterialSlots(restored, original) ? original : restored;
      } else if (copies.has(current)) mesh.material = restore(current);
    }
    meshes.length = 0;
    discard();
  } };
  try {
    for (const item of meshes) {
      held.set(item.mesh, handle);
      item.mesh.material = item.installed;
      item.installed = null;
    }
  } catch (error) { handle.remove(); throw error; }
  return handle;
}

// A project curve is a fallback, never a second curve over a material's own lighting.
const PROJECT = Symbol('project diffuse response');
const RESPONSE = 'projectDiffuseResponse';

/** @internal Source of a material's registered diffuse response, for on-demand inspection. */
export function responseOwner(m) {
  const list = listOf(m);
  if (m.fragmentNode) return 'unsupported';
  const local = SCOPED_RESPONSE.get(m);
  if (local?.hooks) {
    const applied = list?.find(p => p[PROJECT])?.tsl?.lighting;
    return applied && Object.keys(applied).some(key => !local.hooks[key]) ? 'mixed' : 'local';
  }
  const project = list?.some(p => p[PROJECT]);
  if (list?.some(p => !p[PROJECT] && (p.tsl?.lighting?.diffuseResponse || p.tsl?.lighting?.indirectResponse || p.tsl?.lighting?.surfaceResponse)))
    return project ? 'mixed' : 'local';
  if (project) return 'project';
  return supportsDiffuseResponse(m) ? 'ordinary' : 'unsupported';
}

/** @internal Sync an enrolled material after effects, including a local override or engine transfer. */
export function syncResponse(e, m) {
  const list = listOf(m);
  const current = list?.find(p => p.name === RESPONSE);
  if (current && !current[PROJECT]) throw codedError('engine-terms', RESPONSE + ' is reserved for gfx.terms.overrideDiffuseResponse');
  if (!supportsDiffuseResponse(m) || m.fragmentNode) {
    if (current) unpatchMaterial(m, RESPONSE);
    return;
  }
  const scoped = SCOPED_RESPONSE.get(m);
  const sourceOwner = scoped && REC.get(scoped.source)?.engine.deref();
  const project = (!scoped || sourceOwner === e) ? e?._terms?.response : undefined;
  const fields = ['diffuseResponse', 'indirectResponse', 'surfaceResponse'];
  const picked = fields.map(key => {
    if (scoped?.hooks === false || list?.some(p => !p[PROJECT] && p.tsl?.lighting?.[key])) return undefined;
    return scoped?.hooks[key] ?? project?.[key];
  });
  const [direct, indirect, surface] = picked;
  if (!direct && !indirect && !surface) {
    if (current) unpatchMaterial(m, RESPONSE);
    return;
  }
  const reuse = scoped ?? project;
  const mode = fields.filter((_, i) => picked[i]).join('+');
  if (current?.tsl?.lighting.diffuseResponse === direct && current?.tsl?.lighting.indirectResponse === indirect && current?.tsl?.lighting.surfaceResponse === surface) return;
  const build = () => ({
    name: RESPONSE, [PROJECT]: reuse, tsl: { lighting: {
      ...(direct && { diffuseResponse: direct }),
      ...(indirect && { indirectResponse: indirect }),
      ...(surface && { surfaceResponse: surface }),
    } },
  });
  patchMaterial(m, [scoped ? build() : own(e, reuse, mode, build)]);
}

/**
 * A term changed: every live material that carries it gets the new one (or loses it)
 * @param {any} e @param {'clouds' | 'season' | 'response'} term
 */
function retakeTerms(e, term) {
  const s = BY_ENGINE.get(e);
  if (!s) return;
  for (const ref of s) {
    const m = ref.deref(), rec = m && REC.get(m);
    if (!m) { s.delete(ref); continue; }
    if (term === 'response') { syncResponse(e, m); continue; }
    if (term === 'clouds' ? !rec.clouds : !rec.season) continue;
    const p = term === 'clouds' ? cloudsPatch(e) : seasonPatch(e, rec.season);
    if (!p) { if (materialPatches(m).includes(term)) unpatchMaterial(m, term); continue; }
    patchMaterial(m, [p], { strict: false });
  }
}

/** @internal Release project shading on surviving game materials when the engine unregisters. */
export function releaseResponse(e) {
  for (const handle of e._terms?.scoped?.values() ?? []) handle.remove();
  if (!e._terms?.response) return;
  delete e._terms.response;
  delete e._terms.who.response;
  retakeTerms(e, 'response');
}

/**
 * Put a term in place, on every material that carries it now and later: returns the handle whose remove() gives the engine's back
 * @param {any} e @param {'cloudShadow' | 'season' | 'response'} part @param {'clouds' | 'season' | 'response'} term @param {any} spec
 */
function take(e, part, term, spec) {
  if (part === 'response') {
    spec = diffuseHooks(spec, 'gfx.terms.overrideDiffuseResponse');
  } else {
    const bad = badTerm(part, spec);
    if (bad) throw codedError('engine-terms', `engine.gfx.terms.${part}(spec): spec ${bad}`);
  }
  const held = e._terms, mine = { spec };
  function replace(next) {
    const before = held[term];
    held[term] = next;
    try { retakeTerms(e, term); }
    catch (err) { held[term] = before; retakeTerms(e, term); throw err; }
  }
  replace(spec);
  held.who[term] = mine;
  return { remove() {
    if (held.who[term] !== mine) return;
    replace(undefined);
    delete held.who[term];
  } };
}

/** engine.gfx.terms @param {any} e */
export function defineTerms(e) {
  /** @internal the game's terms now, by patch name; who = the handle that holds each */
  e._terms = { scoped: new Map(), who: {}, built: new WeakMap() };
  e.gfx.terms = {
    /** Default for eligible applyEffects materials, including terrain. A local diffuseResponse wins. */
    overrideDiffuseResponse: (curve, scope) => scope === undefined ? take(e, 'response', 'response', curve) : takeMeshResponse(e, curve, scope),
    /**
     * Put your own cloud shadow in place of the engine's on engine materials and on every material you passed to applyEffects, built before the call too; false
     * takes it off them all. uWeatherCloud, uCloudShadow*, uTime stay readable, and ctx.fx.cloudShadow(worldPos) is the engine's own shadow. remove() gives the engine's back.
     * @example
     * const mine = engine.gfx.terms.overrideCloudShadow({ tsl: c => ({ directDiffuse: c.directDiffuse.mul(0.5) }) });
     * mine.remove();
     * @param {{ tsl?: any, uniforms?: Record<string, any>, slot?: string } | false} spec a patch, slot 'lighting' unless you name one
     * @returns {{ remove(): void }}
     */
    overrideCloudShadow: spec => take(e, 'cloudShadow', 'clouds', spec),
    /**
     * Put your own season and snow tint in place of the engine's on engine materials and on every material you passed to applyEffects with a season, built before the
     * call too; false takes it off them all. uFoliageTint, uGroundTint, uFoliageMix, uGroundMix, uGroundCover (the cover amount alone: x foliage, y ground) stay readable,
     * and ctx.fx.season(color, kind) is the engine's own tint. remove() gives the engine's back.
     * @example
     * const mine = engine.gfx.terms.overrideSeason(kind => ({ tsl: c => c.color }));
     * mine.remove();
     * @param {{ tsl?: any, uniforms?: Record<string, any>, slot?: string } | ((kind: 'foliage' | 'ground') => any) | false} spec slot 'color' unless you name one
     * @returns {{ remove(): void }}
     */
    overrideSeason: spec => take(e, 'season', 'season', spec),
  };
}
