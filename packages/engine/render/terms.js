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
import { patchMaterial, unpatchMaterial, materialPatches } from './patches.js';
import { listOf } from './materialClone.js';
import { hashText } from '../core/base/hash.js';
import { EFFECTS, CLOUD_UNIFORMS, SEASON_UNIFORMS } from './effects.js';
import { codedError } from '../core/base/errorHints.js';

// a game's own season term also gets the cover amount alone, to draw its own snow
const SEASON_U = [...SEASON_UNIFORMS, 'uGroundCover'];

/** engine -> Set of WeakRef(material); material -> { clouds: boolean, season: 'foliage' | 'ground' | null, engine: WeakRef } */
const BY_ENGINE = new WeakMap(), REC = new WeakMap();

/**
 * Remember which built-in terms applyEffects gave a material, under its engine, so a later replace reaches it @internal render/materials.js
 * @param {any} e @param {any} m @param {{ clouds?: boolean, season?: string | null }} rec
 */
export function trackTerms(e, m, rec) {
  if (!e) return;
  const was = REC.get(m);
  // the engine weakly: a material kept after its engine is disposed must not keep the engine alive
  REC.set(m, { clouds: !!(rec.clouds || was?.clouds), season: rec.season ?? was?.season ?? null, engine: new WeakRef(e) });
  if (was) return;
  let s = BY_ENGINE.get(e);
  if (!s) BY_ENGINE.set(e, s = new Set());
  s.add(new WeakRef(m));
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
const BUILT = new WeakMap();   // spec -> { [kind]: patch }: one patch object per spec, so materials share their program
function own(spec, kind, make) {
  let t = BUILT.get(spec);
  if (!t) BUILT.set(spec, t = {});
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
  return own(r, 'clouds', () => ({ name: 'clouds', slot: r.slot ?? 'lighting',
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
  return own(r, kind, () => {
    const s = typeof r === 'function' ? r(kind) : r, bad = badTerm('season', s);
    if (bad || typeof s === 'function') throw codedError('engine-terms', `engine.gfx.terms.overrideSeason(kind => spec): for '${kind}' the spec ${bad ?? 'is { tsl }'}`);
    return { name: 'season', slot: s.slot ?? 'color', cacheKey: `${kind}~game~` + hashText(String(s.slot ?? '')),
      uniforms: { ...pickU(e, SEASON_U), ...s.uniforms },
      tsl: s.tsl };
  });
}

/**
 * A term changed: every live material that carries it gets the new one (or loses it)
 * @param {any} e @param {'clouds' | 'season'} term
 */
function retakeTerms(e, term) {
  const s = BY_ENGINE.get(e);
  if (!s) return;
  for (const ref of s) {
    const m = ref.deref(), rec = m && REC.get(m);
    if (!m) { s.delete(ref); continue; }
    if (term === 'clouds' ? !rec.clouds : !rec.season) continue;
    const p = term === 'clouds' ? cloudsPatch(e) : seasonPatch(e, rec.season);
    if (!p) { if (materialPatches(m).includes(term)) unpatchMaterial(m, term); continue; }
    patchMaterial(m, [p], { strict: false });
  }
}

/**
 * Put a term in place, on every material that carries it now and later: returns the handle whose remove() gives the engine's back
 * @param {any} e @param {'cloudShadow' | 'season'} part @param {'clouds' | 'season'} term @param {any} spec
 */
function take(e, part, term, spec) {
  const bad = badTerm(part, spec);
  if (bad) throw codedError('engine-terms', `engine.gfx.terms.${part}(spec): spec ${bad}`);
  const held = e._terms, mine = { spec };
  held[term] = spec; held.who[term] = mine;
  retakeTerms(e, term);
  return { remove() { if (held.who[term] !== mine) return; delete held[term]; delete held.who[term]; retakeTerms(e, term); } };
}

/** engine.gfx.terms @param {any} e */
export function defineTerms(e) {
  /** @internal the game's terms now, by patch name; who = the handle that holds each */
  e._terms = { who: {} };
  e.gfx.terms = {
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
