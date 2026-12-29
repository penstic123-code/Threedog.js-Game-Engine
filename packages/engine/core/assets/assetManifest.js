// engine.assets.manifest(pack) (helper of Assets.js): registers the named models, textures, sounds and fonts of an asset pack. `a` is the Assets instance.
import { fmt, warnOnce, BASE_URL } from '../base/validate.js';
import { codedError } from '../base/errorHints.js';
import { parseSchema, readParams, keysSchema } from '../base/params.js';
import { readNeeds } from './modelNeeds.js';

const STRINGS = {
  clash: 'assets.manifest(): "{name}" is already registered as a {was} (manifest "{list}"), and now as a {type}; one name is one asset, ' +
    'so the second would replace the first. Rename one, e.g. {name}_{type}',
  node: 'assets.manifest() models.{name}: node names one node of a file, so it needs the file as a url and a node name as a string, e.g. { url: \'/models/kit.glb\', node: \'Wall.001\' } (no build)',
  replaced: 'assets.manifest(): {type} "{name}" from manifest "{was}" is replaced by manifest "{list}" (the later one wins). If both packs mean their own asset, rename one; '
    + 'if the override is intended (a mod replacing a model), ignore this',
};
/** Keys of a manifest / asset pack: anything else is a typo (readParams throws with "did you mean") */
const MANIFEST_KEYS = ['name', 'base', 'models', 'textures', 'sounds', 'fonts'];
/** Keys of one fonts entry: the file, the CSS family it registers (default: the asset name), FontFace descriptors, and the usual asset flags */
const FONT_FACE_KEYS = ['family', 'weight', 'style', 'stretch', 'unicodeRange', 'display', 'featureSettings', 'variationSettings'];
const FONT_KEYS = ['url', ...FONT_FACE_KEYS, 'critical', 'preload'];
/** What the 'optimized' pack replaces in an entry: the file (so a generator or Texture it replaces goes too: build is checked before url). Everything else stays the game's */
const FILE_KEYS = new Set(['url', 'lods', 'node', 'build', 'texture']);
const without = (o, keys) => Object.fromEntries(Object.entries(o).filter(([k]) => !keys.has(k)));

/**
 * hot: { changed: [] } = a dev hot swap (core/assets/assetHot.js) registering the edited packs again: an entry whose build function (or Texture) and url are unchanged
 * is kept as it is (loaded value and all, so nothing reloads), a changed one is replaced and pushed to changed as { name, type, old } for the swap;
 * no "replaced" warning, since the same pack coming back is not a mod overriding it
 */
export function registerManifest(a, pack, hot = null) {
  // Validate the whole registration before retiring live assets. Ordinary overrides
  // publish in order; hot swaps compare only the final composed source.
  const batch = { latest: new Map(), ordered: hot ? null : [], lists: a._lists ?? 0 };
  collectPack(a, pack, batch);
  if (batch.lists) a._lists = batch.lists;
  for (const entry of batch.ordered ?? batch.latest.values()) applyEntry(a, entry, hot);
  return a;
}

function collectPack(a, pack, batch) {
  // a list of packs (a game's assets.js exports one, so `npm run check` reads the same objects): each registered in order, later names win
  if (Array.isArray(pack)) { for (const p of pack) collectPack(a, p, batch); return a; }
  readParams('assets.manifest()', keysSchema(MANIFEST_KEYS), pack);
  const { models = {}, textures = {}, sounds = {}, fonts = {}, base = null } = pack, list = pack.name ?? 'manifest#' + ++batch.lists;
  const at = base == null ? null : new URL(String(base).replace(/\/?$/, '/'), a.engine.host.href());
  // '/models/x.glb' means the game's public/ folder, which a build with --base /my-game/ serves under that path (recipes/31-deploy.md): vite
  // rewrites bundled URLs only, never these strings, so a game deployed under a sub-path asked the site root for every asset
  const resolve = u => typeof u !== 'string' || /^[a-z][a-z\d+.-]*:/i.test(u) || u.startsWith('//') ? u
    : u.startsWith('/') ? BASE_URL + u.slice(1) : at ? new URL(u, at).href : u;
  const add = (type, map) => {
    for (const [name, v] of Object.entries(map)) {
      const o0 = typeof v === 'string' ? { url: v } : typeof v === 'function' ? { build: v } : v?.isTexture && type === 'texture' ? { texture: v } : v;
      if (type === 'font') readParams(`assets.manifest() fonts.${name}`, keysSchema(FONT_KEYS), o0);
      if (type === 'model' && o0.node != null && (typeof o0.url !== 'string' || typeof o0.node !== 'string' || o0.build)) throw codedError('asset-misuse', fmt(STRINGS.node, { name }));
      if (type === 'model' && o0.needs != null) readNeeds(`models.${name}`, o0.needs);   // a typo'd key or a non-list fails here, naming the entry
      const old = batch.latest.get(name) ?? a.entries.get(name);
      if (old?.named && !old.builtIn && old.type !== type) throw codedError('asset-name-clash', fmt(STRINGS.clash, { name, was: old.type, list: old.manifest, type }));
      // the 'optimized' pack (`threedog assets optimize`) swaps the file only: url, lods and a part's node. The game's other options (needs,
      // prepare, params, ...) stay, since that pack is written as JSON and cannot carry them
      const o1 = list === 'optimized' && old?.named && old.type === type ? { ...without(old.opts, FILE_KEYS), ...o0 } : o0;
      const o = o1.url ? { ...o1, url: resolve(o1.url), ...(o1.lods && { lods: o1.lods.map(resolve) }) } : { ...o1 };
      // a model's params is a schema (core/base/params.js format, parsed here so a bad spec fails at registration, naming the field)
      const schema = type === 'model' && o.params ? parseSchema(`assets.manifest() models.${name}.params`, o.params) : null;
      const fresh = { type, name, url: o.url ?? name, opts: o, schema, promise: null, named: true, manifest: list };
      batch.latest.set(name, fresh);
      batch.ordered?.push(fresh);
    }
  };
  add('model', models); add('texture', textures); add('sound', sounds); add('font', fonts);
}

export function textureEntry(a, nameOrUrl, opts) {
  const base = a._resolve(nameOrUrl, 'texture');
  if (base.opts.build || base.opts.texture) return base;   // made in code: one texture as made, no per-option variants
  const diff = Object.keys(opts).filter(k => k !== 'url' && JSON.stringify(opts[k]) !== JSON.stringify(base.opts[k]));
  if (!diff.length) return base;
  const overrides = Object.fromEntries(diff.sort().map(k => [k, opts[k]]));
  const key = nameOrUrl + '#' + JSON.stringify(overrides);
  let v = a.entries.get(key);
  if (!v) a.entries.set(key, v = { overrides, type: 'texture', url: base.url, opts: { ...base.opts, ...overrides }, promise: null, variantOf: nameOrUrl, named: base.named, manifest: base.manifest });   // named: it falls back like its base
  return v;
}

function sameSource(old, next) {
  const x = old.opts, y = next.opts;
  // Failure policy determines the published value too: a borrowed load,
  // a placeholder or a rejection can all come from the very same URL.
  if (x.fallback !== y.fallback || !!x.critical !== !!y.critical) return false;
  if (old.url !== next.url || x.build !== y.build || x.texture !== y.texture || x.node !== y.node || (x.cache === false) !== (y.cache === false)) return false;
  if (next.type === 'texture' && ((x.color === false) !== (y.color === false) || !!x.pixelated !== !!y.pixelated || JSON.stringify(x.repeat) !== JSON.stringify(y.repeat))) return false;
  if (next.type === 'font' && FONT_FACE_KEYS.some(k => x[k] !== y[k])) return false;
  return JSON.stringify(x.params ?? null) === JSON.stringify(y.params ?? null);
}

// The final owner stays live when an intermediate fallback is replaced.
// Republish only the readers whose successful resolution used that hop.
function invalidateBorrowers(a, old, hot) {
  for (const [key, entry] of a.entries) {
    for (let hop = entry.via; hop; hop = hop.next) {
      if (hop.entry !== old) continue;
      hot?.changed.push({ name: entry.variantOf ?? entry.name, key, type: entry.type, old: { ...entry } });
      a._retire(entry);
      entry.opts = { ...entry.opts };   // supersede publications using the previous route
      break;
    }
  }
}

function applyEntry(a, fresh, hot) {
  const { name, type, manifest: list, opts, schema, url } = fresh, old = a.entries.get(name);
  // A game texture can enter a generated model before the texture itself is requested.
  if (opts.texture?.isTexture) (a._gameTextures ||= new WeakSet()).add(opts.texture);
  if (hot && old?.named && old.type === type && sameSource(old, fresh)) {
    // Selection and residency affect future requests, not the decoded value.
    // Keep the options identity used by an in-flight publication. Entries
    // own their options even when the caller supplied a frozen descriptor.
    if (type === 'model') {
      old.opts.lods = opts.lods;
      old.opts.animation = opts.animation;
    }
    if (type === 'sound') old.opts.bus = opts.bus;
    if (old.opts.preload !== opts.preload) {
      old.opts.preload = opts.preload;
      if (type === 'texture') for (const v of a.entries.values()) {
        if (v.variantOf === name && !Object.hasOwn(v.overrides, 'preload')) v.opts.preload = opts.preload;
      }
    }
    return;
  }
  if (old?.opts.fallback) invalidateBorrowers(a, old, hot);
  // Only a real replacement invalidates the candidate. Unchanged packs
  // must leave pending parameter edits and their readers alone.
  if (old?.tuning) {
    const { stop } = old.tuning;
    delete old.tuning;
    stop.abort();
  }
  if (old && type === 'texture') {
    for (const [key, v] of a.entries) if (v.variantOf === name) {
      const was = { ...v };
      a._retire(v);
      Object.assign(v, { url, opts: { ...opts, ...v.overrides } });
      hot?.changed.push({ name, key, type, old: was });
    }
  }
  if (hot && old?.named && old.type === type) {
    const was = { ...old };
    a._retire(old);
    Object.assign(old, { url, opts, schema });
    if (old.tuned) old.tuned = Object.fromEntries(Object.entries(old.tuned).filter(([key]) => Object.hasOwn(opts.params ?? {}, key)));
    hot.changed.push({ name, type, old: was });
    return;
  }
  // same type from another manifest: allowed (a mod overriding a model) but never silent, the two packs may just share a name by accident
  // the pack named 'optimized' (written by `threedog assets optimize`) exists to replace the originals, so that override is no accident
  if (old?.named && !old.builtIn && old.manifest !== list && list !== 'optimized') warnOnce(fmt(STRINGS.replaced, { type, name, was: old.manifest, list }));
  if (!old) { a.entries.set(name, fresh); return; }
  // the same object, rewritten: code awaiting the old registration lands on the new one, and copies already out still count here
  a._retire(old);
  for (const k of Object.keys(old)) if (k !== 'users') delete old[k];
  Object.assign(old, fresh);
}

/**
 * @internal Engine modules' own synths (footstep, shutter, the ambience loops) as sound assets, the same kind a game registers with
 * assets.manifest({ sounds: { name: fn } }), but marked built in: silent until the game's audio.sounds names them. A name the game already
 * registered is kept (the game's sound wins), and a game manifest registering the name later replaces it without the "replaced" warning.
 * bus: the default bus when neither the call nor the rule gives one (ambience: 'ambience').
 */
export function builtInSounds(a, sounds, { bus } = {}) {
  const added = [];
  for (const [name, build] of Object.entries(sounds)) {
    if (a.entries.get(name)?.named) continue;
    const entry = { type: 'sound', name, url: name, opts: { build, ...(bus && { bus }) }, promise: null, named: true, manifest: 'built-in', builtIn: true };
    a.entries.set(name, entry);
    added.push([name, entry]);
  }
  return {
    remove() {
      for (const [name, entry] of added) {
        if (a.entries.get(name) === entry && entry.builtIn) {
          a._retire?.(entry);
          a.entries.delete(name);
        }
      }
      added.length = 0;
    },
  };
}

/**
 * The argument a generator with a params schema is called with: defaults < values tuned in the dev panel (entry.tuned) < the call's own object
 * (content model: ['tree', { height: 3 }]). Checked like module options (typo and wrong type throw). A generator without a schema gets the
 * call's arguments as written. @internal
 */
export function paramValues(entry, given) {
  if (!entry?.schema) return given;
  return readParams(`model '${entry.name}' params`, entry.opts.params, { ...entry.tuned, ...(given ?? {}) });
}
