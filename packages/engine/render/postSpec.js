// Post effect validation, slot rules and handle lifecycle helpers (split from PostFX.js).
import { codedError } from '../core/base/errorHints.js';
import { readParams } from '../core/base/params.js';
import { warnOnce } from '../core/base/validate.js';
import { LEVELS } from './graphics.js';

export const SLOTS = ['scene', 'hdr', 'tone', 'ldr', 'final'];
// the chain's order, with the engine's own 'resolve' slot between tone and ldr (fxaa, then upscale: render/fx/upscale.tsl.js says why there). Not a slot a game
// adds to (add() checks SLOTS): its two effects are the engine's antialias and upscale stages, and the place where the render resolution ends
export const ORDER = ['scene', 'hdr', 'tone', 'resolve', 'ldr', 'final'];
// slots one effect at a time: each replaces an engine stage (the scene render, the tone-mapping output), two replacements of one stage cannot both run
export const EXCLUSIVE = { scene: 'replace the scene render', tone: 'replace the tone-mapping output' };
export const ADD_KEYS = ['name', 'slot', 'order'];
// Common semantic aliases developers/AIs reach for when adding a post effect: normalize with a one-line hint instead of failing opaquely.
const POST_KEY_ALIASES = { stage: 'slot', pass: 'slot', phase: 'slot', where: 'slot', fn: 'node', shader: 'node', apply: 'node', effect: 'node' };
/** Normalize semantic aliases on post.add() effect objects or option bags, emitting a one-line hint per alias. */
export function normalizePostKeys(obj, where, allowed) {
  if (!obj || typeof obj !== 'object') return obj;
  let out = null;
  for (const k of Object.keys(obj)) {
    const canon = POST_KEY_ALIASES[k];
    if (!canon || !allowed.includes(canon)) continue;
    if (canon in obj) continue;
    if (!out) out = { ...obj };
    out[canon] = out[k];
    delete out[k];
    warnOnce(`[threedog] ${where}: key '${k}' is an alias for '${canon}'; use '${canon}' (valid slots: ${SLOTS.join(' | ')})`, `post-alias:${k}:${canon}`);
  }
  return out ?? obj;
}
// The keys and types of an effect object the game defines ({ name, node, ... }); checked in effectOf
const EFFECT_SCHEMA = {
  name: 'string', node: 'function?', slot: 'string?', order: 'number?', params: 'object?', enabled: 'bool?', update: 'function?',
  needsBuffers: 'array|function?', backend: 'string?', levels: 'object?', facts: 'function?', about: 'object?',
};
const EFFECT_KEYS = Object.keys(EFFECT_SCHEMA);

/**
 * Both ways a param value comes in (the effect's params at add, handle.set later) go through here: NaN or Infinity in a uniform turns the whole frame
 * black or white with no word, so it is refused by name. A finite value stays the game's, negative and huge included: no clamp (a negative vignette brightens).
 * @param {string} name @param {Record<string, any> | undefined} p @param {string} where
 */
export function finiteParams(name, p, where) {
  const bad = Object.entries(p ?? {}).filter(([, v]) => typeof v === 'number' && !Number.isFinite(v));
  if (bad.length) throw codedError('post-effect', `post effect '${name}': ${where} takes finite numbers; got ${bad.map(([k, v]) => `${k}: ${v}`).join(', ')}`);
}

/**
 * Drop what an effect built: _impl is the engine's record of the nodes it built (bloom's mip targets); skipping it leaked them on every off / on.
 * @param {any} h @param {boolean} [final] true on final teardown (remove / dispose / backend swap) so effects with cross-rebuild state release it synchronously
 */
export function freeImpl(h, final = false) {
  h._impl?.dispose?.(final);
  h._impl = null;
}

/**
 * add()'s value as a post effect. Two accepted shapes: a node function (input, ctx) => node, or an effect object { name, node, ... }. A three.js
 * EffectComposer Pass (it has render()) is refused by name: WebGPURenderer does not draw it, and adding it used to look accepted.
 * @param {any} post @param {any} x @param {{ name?: string, slot?: string, order?: number }} o
 */
export function effectOf(post, x, { name, slot, order }) {
  const pick = d => ({ ...d, ...(name != null ? { name } : {}), ...(slot != null ? { slot } : {}), ...(order != null ? { order } : {}) });
  // game node functions go after the other effects in their slot, in add order; the same counter numbers their names
  if (typeof x === 'function') { const n = ++post._autoN; return pick({ name: `nodePass#${n}`, node: x, order: 1000 + n }); }
  if (x && typeof x === 'object' && typeof x.render === 'function') {
    throw codedError('post-effect', 'engine.gfx.post.add(x): a three.js EffectComposer Pass is not drawn on WebGPURenderer; write it as a node: (input, ctx) => node, ' +
      'or use the matching node from three/addons/tsl/display (bloom, ao, fxaa, ...) or @threedog/post-effects (recipe 24)');
  }
  if (x && typeof x === 'object') {
    const norm = normalizePostKeys(x, 'engine.gfx.post.add(effect)', EFFECT_KEYS);
    if (typeof norm.node === 'function') {
      const withName = typeof norm.name === 'string' && norm.name.trim()
        ? norm
        : { ...norm, name: name != null ? name : `custom#${++post._autoN}` };
      try { readParams('engine.gfx.post.add(effect)', EFFECT_SCHEMA, withName); } catch (e) { throw codedError('post-effect', e.message); }   // same code as every other wrong effect shape
      return name != null || slot != null || order != null ? pick(withName) : withName;
    }
  }
  throw codedError('post-effect', 'engine.gfx.post.add(x): x is a node function (input, ctx) => vec4, ' +
    "or an effect { name: 'myEffect', slot: 'hdr' | 'ldr' | 'final', node: (input, ctx) => vec4 } (see PostEffect)");
}

/**
 * The levels of an effect's precision point, low to high, from its levels table, or null when it declares none. The table names levels from
 * low | medium | high | ultra; each holds lower values of the effect's own params, or null for the params as the game wrote them. 'high' is always a level:
 * not named, it is the game's params, so { low: { quality: 0.25 } } gives the point low / high.
 * @param {any} effect @returns {string[] | null}
 */
export function levelsOf(effect) {
  const t = effect.levels;
  if (t == null) return null;
  const where = `post effect '${effect.name}': levels`, own = Object.keys(effect.params ?? {});
  // no 'ultra': the top level of a post effect is the game's own params ('high'); a level above them would raise what the game wrote
  if ('ultra' in t) throw codedError('post-effect', `${where} names ultra; a post effect's top level is 'high', the params as the game wrote them, and a level only lowers them. Put the values you meant for ultra in the effect's params, and the lower ones in low / medium`);
  const bad = Object.keys(t).filter(k => !LEVELS.includes(k));
  if (bad.length) throw codedError('post-effect', `${where} names ${bad.join(', ')}; a level is ${LEVELS.join(' | ')}, e.g. levels: { low: { quality: 0.25 } }`);
  for (const [l, p] of Object.entries(t)) {
    if (p === null) continue;
    if (typeof p !== 'object') throw codedError('post-effect', `${where}.${l} is an object of lower param values or null (the params as written); got ${JSON.stringify(p)}`);
    const odd = Object.keys(p).filter(k => !own.includes(k));
    if (odd.length) throw codedError('post-effect', `${where}.${l} names ${odd.join(', ')}, not in its params (${own.join(', ') || 'none'}); a level holds lower values of its own params`);
    finiteParams(effect.name, p, `levels.${l}`);
  }
  return LEVELS.filter(l => l in t || l === 'high');
}

/**
 * The params an effect runs at a level: the game's own values with the level's lower ones over them. Only downward: a number the game set lower than the
 * level's stays the game's (other kinds are taken as the level writes them). No level, or a level with null, runs the game's values.
 * @param {any} effect @param {Record<string, any>} own the game's values @param {string | undefined} level @returns {Record<string, any>}
 */
export function paramsAt(effect, own, level) {
  const lower = (level && effect.levels?.[level]) || {};
  return { ...own, ...Object.fromEntries(Object.entries(lower).filter(([k, v]) => k in own && (typeof v === 'number' ? v < own[k] : true))) };
}
