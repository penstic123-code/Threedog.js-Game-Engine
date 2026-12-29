// Graphics quality: the default preset table, the device's defaults and engine.gfx.quality, the read-only view of every precision point.
//
// The settings themselves are not listed here. Each effect defines its own precision point 'gfx.<name>' when it is installed
// (engine.mod.define('gfx.<name>', { levels })), so an effect that is not there has no setting, and a game's own effect is one more point
// like the engine's. Its switch stays on the effect's enabled point (post.<name>.enabled, shadows.enabled); 'gfx.<name>' holds only the level.
// Layers on a point: base = what this device's preset gives it (here), the settings layer = the player's level or preset (modules/settings).
// Auto quality never writes a point: it moves each effect's cheap parameters through addAutoStep (below), between the table's lowest level for that
// effect and the point's level, so it never rebuilds a map, re-bakes GI or recompiles a material. A step sits in a group (post, effects, lighting, shadows: the
// order auto quality lowers them in, core/scene/adaptive.js) and runs only in the settings' 'auto' mode: a fixed preset holds auto quality off, the resolution too.
//
// A preset only fills levels: it names a level per point ('low' | 'medium' | 'high' | 'ultra') or a share (0 to 1) for the share rows
// (renderScale, viewDistance, density; assetMemory and audioVoices are read by the engine only). A point a preset does not name runs at its top level, so a game's new effect is not pressed down
// by a preset that never heard of it. Presets never pick a method (antialias, upscaler, ray tracing): those are not precisions.
import { codedError } from '../core/base/errorHints.js';
import { PRESETS } from './pictureOptions.js';
/** @internal */
export { PRESETS } from './pictureOptions.js';
import { tier as detectTier } from './backend.js';
import { rebaseRatio } from '../core/scene/pixelRatio.js';

/** Every level name, low to high: a point's levels are a subset in this order */
export const LEVELS = ['low', 'medium', 'high', 'ultra'];
/** The levels each precision point declares, low to high (the effect that owns the point defines it with these: render/shadows.js, render/gi.js); native Quality reads the same lists */
export const POINT_LEVELS = { shadows: ['low', 'medium', 'high', 'ultra'], lightShadows: ['low', 'high'], gi: ['low', 'medium', 'high'] };
/** Rows of a preset that are shares (0 to 1) of what the device and the game start with, not levels */
export const SHARE_ROWS = ['renderScale', 'viewDistance', 'density'];
/** Share rows the engine reads itself and no settings row shows: assetMemory is the share of the device's memory budget for cached models (core/assets/assetEntry.js), audioVoices the share of the voice cap (core/audio/Audio.js) */
const QUIET_SHARES = ['assetMemory', 'audioVoices'];

/** @internal A URL, saved choice or game key must name a row of this table. */
export const hasPreset = (table, name) => typeof name === 'string' && Object.hasOwn(table, name);

/** @internal The browser's explicit base, or null to follow device detection. Native resolves its own quality options before constructing the shared Engine. */
export function requestedPreset(quality) {
  const name = typeof quality === 'string' ? quality : quality?.preset;
  if (name == null || name === 'auto') return null;
  if (!hasPreset(PRESETS, name)) throw codedError('engine-misuse', `createEngine({ quality }): unknown preset '${String(name)}' (expected auto | ${Object.keys(PRESETS).join(' | ')})`, TypeError);
  return name;
}

/**
 * The render path and the upscaler as shared points, on every backend: 'render.rayTracing' (true | false) and 'render.upscaler' ('auto' | 'off' | 'dlss' | 'fsr3'). They are methods, not
 * precisions (no preset picks them), so the settings menu draws them as rows of choices and the player's pick is the settings layer of the point. Only the native renderer runs them
 * (native/src/engine.js reads the points, builds the path and upscaler they ask for and falls back along a chain when the card lacks one); here, in a browser, the render path and DLSS / FSR 3 are offered
 * as unavailable with the reason and the upscaler's 'auto' is the engine's own (edge-aware upscale of a scene drawn below the buffer, post.js `upscale` effect) and 'off' stretches the smaller buffer in the browser, so the row shows instead of the menu hiding it. `engine._backend.methods.<key>()` is the native answer (what the card can run), read when the menu draws.
 * @param {any} e
 */
export function defineMethodPoints(e) {
  const NATIVE_ONLY = 'needs the 3dog.native renderer; the browser runs its own path';
  const offer = (key, plain, others) => () => e._backend?.methods?.[key]?.() ?? [...plain.map(value => ({ value })), ...others.map(value => ({ value, why: NATIVE_ONLY }))];
  e.mod.define('render.rayTracing', { kind: 'value', base: false, save: false, settingsSet: true, choices: offer('rayTracing', [false], [true]) });
  e.mod.define('render.upscaler', { kind: 'value', base: 'auto', save: false, settingsSet: true, choices: offer('upscaler', ['auto', 'off'], ['dlss', 'fsr3']) });
}

/**
 * The preset a page asks for (?threedog-preset=<name>), or null. It sets the device's preset (the base the player's settings sit above, never saved):
 * tool pages name it because the headless browser reports a software or integrated GPU, so detection would shoot every page at 'low'; a live page names
 * it to run a preset its device would not pick.
 * @param {any} host @returns {string | null}
 */
export function forcedPreset(host) {
  const p = typeof host === 'string' ? new URLSearchParams(host) : host.params();
  const name = p.get('threedog-preset');
  return hasPreset(PRESETS, name) ? name : null;
}

/**
 * This device's defaults, worked out from what the browser can tell before the GPU is known: a hint, never a cap (the player picks any preset). A native host sets the preset again once its card is
 * known, by video memory (native/src/quality.js devicePreset); the antialias default is this one's.
 * A weak device (phone, integrated or software GPU) starts on 'low' with FXAA, a strong one on 'high' with MSAA (MSAA is chosen when the
 * renderer is made, and multiplies every target of the chain, which a weak device feels most). The page's ?threedog-preset (forcedPreset) names the preset instead.
 * @param {any} r the renderer @param {any} host
 * @returns {{ preset: string, antialias: 'fxaa' | 'msaa' }} antialias: the method post.antialias starts on (its base; PostFX owns it)
 */
export function deviceDefaults(r, host) {
  const weak = detectTier(r, host) === 'low';
  return { preset: forcedPreset(host) ?? (weak ? 'low' : 'high'), antialias: weak ? 'fxaa' : 'msaa' };
}

/**
 * The level a preset gives a point: the named one, the point's top level when the preset does not name it, and a named level the point
 * lacks lands on its nearest level (a preset written for 'medium' on a point with only low / high takes 'low').
 * unnamed: the level a game's settings.define gave for a preset that does not name its point (default the top level).
 * @param {Record<string, any> | undefined} preset @param {string} name the point's short name ('shadows') @param {string[]} levels @param {string} [unnamed]
 */
export function levelIn(preset, name, levels, unnamed) {
  const want = preset && Object.hasOwn(preset, name) ? preset[name] : undefined;
  if (want == null) return unnamed ?? levels[levels.length - 1];
  if (levels.includes(want)) return want;
  const at = LEVELS.indexOf(want);
  if (at < 0) throw codedError('settings-row', `graphics preset: '${name}: ${JSON.stringify(want)}' is no level; a level is ${LEVELS.join(' | ')}`);
  return levels.reduce((best, l) => Math.abs(LEVELS.indexOf(l) - at) < Math.abs(LEVELS.indexOf(best) - at) ? l : best);
}

/**
 * The game's preset table: the default one with settings({ presets }) merged in, row by row. A preset given as null is taken out, a new
 * name is added, and a share row outside 0 to 1 throws (a game's old fixed number, a ratio of 2 or 5 chunks, would otherwise multiply the
 * device's or the game's own value). Key order is the menu's order.
 * @param {Record<string, Record<string, any> | null>} changes @param {Record<string, Record<string, any>>} [base] @returns {Record<string, Record<string, any>>}
 */
export function mergePresets(changes, base = PRESETS) {
  const out = new Map(Object.entries(base).map(([k, p]) => [k, { ...p }]));
  for (const [name, p] of Object.entries(changes ?? {})) {
    if (p === null) { out.delete(name); continue; }
    if (!p || typeof p !== 'object') throw codedError('module-params', `settings({ presets: { ${name}: ${JSON.stringify(p)} } }): a preset is { <point>: level, ... } or null to take it out`);
    for (const [row, v] of Object.entries(p)) {
      if ([...SHARE_ROWS, ...QUIET_SHARES].includes(row) ? !(typeof v === 'number' && v > 0 && v <= 1) : !LEVELS.includes(v))
        throw codedError('module-params', `settings({ presets: { ${name}: { ${row}: ${JSON.stringify(v)} } } }): ${[...SHARE_ROWS, ...QUIET_SHARES].includes(row) ? `${row} is a share above 0 and up to 1 of what the device and the game start with` : `a preset names a level (${LEVELS.join(' | ')}) per point, or a share for ${[...SHARE_ROWS, ...QUIET_SHARES].join(' / ')}`}`);
    }
    out.set(name, { ...out.get(name), ...p });
  }
  if (!out.size) throw codedError('module-params', 'settings({ presets }): every preset was taken out; keep at least one');
  return Object.fromEntries(out);
}

/**
 * The preset of the table nearest to name: name itself when the table has it, else the table's preset nearest in LEVELS order (a table without
 * 'high' runs the device's 'high' at 'medium' or 'ultra', whichever is nearer, the lower on a tie), else the table's first.
 * @param {Record<string, any>} table @param {string} name @returns {string}
 */
function nearestPreset(table, name) {
  if (hasPreset(table, name)) return name;
  const at = LEVELS.indexOf(name), named = LEVELS.filter(k => hasPreset(table, k));
  if (at < 0 || !named.length) return Object.keys(table)[0];
  return named.reduce((best, k) => Math.abs(LEVELS.indexOf(k) - at) < Math.abs(LEVELS.indexOf(best) - at) ? k : best);
}

/**
 * engine.gfx.quality: what every precision point is at now, read only. The values are on the points ('gfx.<name>'); this view lists them
 * and holds the preset table the bases come from, so it is not a second owner.
 */
export class GfxQuality {
  /** @param {any} engine @param {{ preset: string }} device */
  constructor(engine, device) {
    this._e = engine;
    /** @internal the table the bases come from: the default one until settings({ presets }) hands the game's merged table in @type {Record<string, Record<string, any>>} */ this._table = PRESETS;
    /** The preset this device itself calls for (render/graphics.js deviceDefaults), whatever the table holds @type {string} */ this.devicePreset = device.preset;
    /** The preset the bases run at now: devicePreset, or the table's nearest one when the game's table has no preset of that name @type {string} */ this.preset = nearestPreset(PRESETS, device.preset);
    /** @internal 'gfx.<name>' -> the level a game's settings.define gave it where a preset does not name it */ this._unnamed = new Map();
    /** @internal 'gfx.<name>' -> the shared point of its on / off, or null for an effect that cannot be turned off (declared at define: switch) */ this._switches = new Map();
    /** @internal the 'gfx.' points a game's settings.define made (a post effect of that name may follow one; any other point of its name is another effect's) */ this._rowMade = new Set();
    /** @internal 'gfx.<name>' -> its auto step (addAutoStep) @type {Map<string, { level(): string | null }>} */ this._auto = new Map();
    /** @internal 'gfx.<name>' -> who follows the level an effect runs at (watchRunning) */ this._run = new Map();
    /** @internal who follows points coming and going (the settings menu draws a row per point) */ this._followers = new Set();
  }
  /**
   * Call fn whenever a precision point is defined or removed (an effect installed or unloaded): whoever lists points (the settings menu) follows
   * them here instead of polling. fn gets the effect's short name ('fog', a post effect's 'bloom') and whether it came (true) or went (false), so a follower
   * touches that one row only. @param {(name: string, came: boolean) => void} fn @returns {{ remove(): void }}
   */
  watchPoints(fn) { this._followers.add(fn); return { remove: () => { this._followers.delete(fn); } }; }
  /**
   * @internal a precision point defined or removed (engine.mod.define, its handle's remove()), or a post effect added or removed (its switch row)
   * @param {string} name 'gfx.<name>' or a post effect's name @param {boolean} came
   */
  _changedPoints(name, came) {
    if (!came && name.startsWith('gfx.')) { this._unnamed.delete(name); this._switches.delete(name); this._rowMade.delete(name); }
    const short = name.startsWith('gfx.') ? name.slice(4) : name;
    for (const fn of [...this._followers]) fn(short, came);
  }
  /**
   * @internal engine.mod.define for a 'gfx.' name: the fixed options of a precision point, and its base from the preset the bases run at.
   * switch is required and explicit: the shared point that turns the effect on and off ('fog.enabled'), or null when it cannot be turned off
   * (terrain's colour map). Why not found by name: a switch guessed from the name misses a renamed or shared one, and the row then has no switch.
   * @param {string} name @param {any} o @returns {any}
   */
  pointOptions(name, o) {
    const levels = o.levels, short = name.slice(4);
    if (!Array.isArray(levels) || !levels.length || levels.some(l => !LEVELS.includes(l)) || levels.some((l, i) => i && LEVELS.indexOf(l) <= LEVELS.indexOf(levels[i - 1])))
      throw codedError('shared-value', `engine.mod.define('${name}', { levels }): a gfx point names its levels low to high from ${LEVELS.join(' | ')}, e.g. { levels: ['low', 'high'], switch: '${short}.enabled' }; got ${JSON.stringify(levels)}`);
    if (o.unnamed != null && !levels.includes(o.unnamed)) throw codedError('shared-value', `settings.define('${short}', ${JSON.stringify(o.unnamed)}, { levels }): the default level is one of ${JSON.stringify(levels)}`);
    const bad = Object.keys(o).filter(k => !['levels', 'onChange', 'manual', 'unnamed', 'switch'].includes(k));
    if (bad.length) throw codedError('shared-value', `engine.mod.define('${name}', { ${bad.join(', ')} }): a gfx point takes levels and switch, optionally onChange; its kind, base and saving are fixed (render/graphics.js). Auto quality moves an effect's cheap parameters through engine.gfx.quality.addAutoStep, never the point`);
    if (!(o.switch === null || typeof o.switch === 'string')) throw codedError('shared-value', `engine.mod.define('${name}', { switch }): switch names the shared point that turns the effect on and off ('${short}.enabled'), or null when it cannot be turned off; got ${JSON.stringify(o.switch)}`);
    const { unnamed, switch: sw, ...rest } = o;   // unnamed: settings.define's default level, kept here because rebase needs it again
    if (unnamed != null) this._unnamed.set(name, unnamed); else this._unnamed.delete(name);
    this._switches.set(name, sw);
    return { ...rest, kind: 'value', save: false, settingsSet: true, base: levelIn(this._table[this.preset], short, levels, unnamed) };
  }
  /** @internal settings.define made this point for its row: a post effect of the name may follow it (PostFX _levelPoint) @param {string} full 'gfx.<name>' */
  markRowMade(full) { this._rowMade.add(full); }
  /** The precision points now, in definition order (each a shared point with its levels) @returns {any[]} */
  points() { const m = this._e.mod; return m.list().filter(n => n.startsWith('gfx.')).map(n => m.get(n)); }
  /**
   * The shared point of a precision point's on / off as its define declared it, or null (an effect that cannot be turned off, or its switch not defined yet).
   * The settings menu draws it beside the level; an auto step skips an effect that is off. @param {string} full 'gfx.<name>' @returns {string | null}
   */
  switchOf(full) { const sw = this._switches.get(full); return sw && this._e.mod.has(sw) ? sw : null; }
  /** The level a game's settings.define gave a point for a preset that does not name it, or undefined @param {string} full 'gfx.<name>' */
  unnamedOf(full) { return this._unnamed.get(full); }
  /** The level a point runs at now, or null when no effect defined it @param {string} name 'shadows' or 'gfx.shadows' */
  get(name) {
    const full = name.startsWith('gfx.') ? name : `gfx.${name}`;
    return this._e.mod.has(full) ? this._e.mod.get(full).value() : null;
  }
  /** The short names of every precision point now ('shadows', 'ao', a game's 'myGlow') @returns {string[]} */
  list() { return this.points().map(p => p.name.slice(4)); }
  /** The share the running preset gives a share row ('renderScale'), 1 when it names none @param {string} row */
  shareOf(row) { return this._table[this.preset]?.[row] ?? 1; }
  /** The preset table the bases and the menu use (the game's merged one once settings is installed) @returns {Record<string, Record<string, any>>} */
  presets() { return this._table; }
  /**
   * { <name>: { level, levels, base, by } } for every point: by = who decides it now ('device' | 'settings')
   * @returns {Record<string, { level: string, levels: string[], base: string, by: string }>}
   */
  describe() {
    return Object.fromEntries(this.points().map(p => [p.name.slice(4), { level: p.value(), levels: [...p.levels], base: p.base, by: p.top()?.layer ?? 'device' }]));
  }
  /**
   * The level an effect's cheap parameters run at now: its auto step's (addAutoStep, never above the point's), else the point's own. What rebuilds (a grid,
   * a map count) reads the point; what is cheap to change (a redraw interval, a bake budget) reads this. @param {string} full 'gfx.<name>' @returns {string | null}
   */
  running(full) { return this._auto.get(full)?.level() ?? this.get(full); }
  /**
   * Call fn when running(full) may have changed: the point moved (player, preset, device) or its auto step took a notch. A reader of running() follows here.
   * @param {string} full 'gfx.<name>' @param {() => void} fn @returns {{ remove(): void }}
   */
  watchRunning(full, fn) {
    const set = this._run.get(full) ?? new Set(); this._run.set(full, set); set.add(fn);
    const pt = this._e.mod.has(full) ? this._e.mod.get(full).watch(fn) : null;
    return { remove: () => { set.delete(fn); pt?.remove(); } };
  }
  /**
   * The lowest level the preset table gives a point: auto quality never goes under it (a table whose 'low' still names shadows 'medium' keeps auto at
   * 'medium' too). @param {any} p the point @returns {number} its index in p.levels
   */
  floorOf(p) {
    const short = p.name.slice(4);
    return Math.min(...Object.values(this._table).map(t => p.levels.indexOf(levelIn(t, short, p.levels, this._unnamed.get(p.name)))));
  }
  /**
   * An auto step for one effect: the effect's cheap parameters (a redraw interval, a bake budget, a draw count) follow level(), which auto quality
   * presses down from the point's level (the device's preset in the 'auto' mode, the only one auto runs in) to the lowest level the preset table gives
   * it, never under. The point itself never moves: what rebuilds or recompiles (a map size, a grid) stays at the player's or preset's level, so a step
   * costs nothing to take back. The effect switched off is no step (nothing to gain). apply runs on every change of level(); remove() takes the step off
   * the ladder and gives the level back.
   * Followers of watchRunning(full) hear every notch, after apply.
   * @param {string} full 'gfx.<name>' @param {{ name: string, at: string, apply?: (level: string) => void, can?: () => boolean }} o name: the step's '<module>.<name>';
   * at: its group (core/scene/adaptive.js); can: false while the effect cannot take a lower level cheaply now (a post effect whose param is no live uniform)
   * @returns {{ level(): string, remove(): void }}
   */
  addAutoStep(full, { name, at, apply, can }) {
    const e = this._e, ran = () => { apply?.(level()); for (const fn of [...(this._run.get(full) ?? [])]) fn(); };
    let down = 0, removed = false;
    const level = () => {
      if (!e.mod.has(full)) return null;
      const p = e.mod.get(full), cur = p.levels.indexOf(p.value());
      return p.levels[Math.max(Math.min(cur, this.floorOf(p)), cur - down)];
    };
    const on = () => { const sw = this.switchOf(full); return !sw || !!e.mod.get(sw).value(); };
    const reg = e.view.adaptive.register({ name,
      down: () => {
        if (!e.mod.has(full) || !on() || (can && !can())) return false;
        const p = e.mod.get(full), cur = p.levels.indexOf(p.value());
        if (cur - down - 1 < this.floorOf(p)) return false;
        down++; ran(); return true;
      },
      up: () => { if (down <= 0) return; down--; if (!removed) ran(); },
    }, { at });
    const h = { level, remove: () => {
      if (removed) return;
      const restore = down > 0;
      removed = true;
      reg.remove();
      down = 0;
      if (this._auto.get(full) === h) this._auto.delete(full);
      if (restore && e.mod.has(full)) ran();
    } };
    this._auto.set(full, h);
    return h;
  }
  /**
   * @internal the device's preset or the table changed (start() learns the GPU name; settings hands in the game's table, and the default one back when it
   * leaves): every point's base follows. The device's own preset is kept apart from the one that runs, so a table without it runs the nearest preset and a
   * table that has it again (settings unloaded) runs the device's own once more.
   * @param {{ table?: Record<string, any>, preset?: string }} o
   */
  rebase({ table = this._table, preset = this.devicePreset } = {}) {
    this._table = table; this.devicePreset = preset;
    this.preset = nearestPreset(table, preset);
    for (const p of this.points()) p.setBase(levelIn(table[this.preset], p.name.slice(4), p.levels, this._unnamed.get(p.name)));
    if (this._e.mod.has('render.pixelRatio')) rebaseRatio(this._e);   // the resolution is the preset's share too
  }
  /** @internal Compatibility for projects using the original JS names. */
  followPoints(fn) { return this.watchPoints(fn); }
  /** @internal Compatibility for projects using the original JS names. */
  autoStep(full, options) { return this.addAutoStep(full, options); }
}
