import { reportError } from '../../core/base/errors.js';
import { codedError } from '../../core/base/errorHints.js';
import { chooseRatio } from '../../core/scene/pixelRatio.js';
import { PRESETS } from '../../render/graphics.js';
// Apply one setting to the engine (helper of Settings.js): the built-in keys (render scale, switches, precision levels, audio buses) and the rows of modules and of
// the game (define). `s` is the Settings instance.

/**
 * The graphics rows of the effects now, one per effect: every precision point ('gfx.<name>', render/graphics.js) and every post effect (each has a switch, so
 * each can be turned off on its own, a level or not). A row's switch is the effect's own enabled point, so it keeps its one owner and the level point holds only
 * the level: the one the point's define declared (switch: 'fog.enabled', 'shadows.lights'; null for an effect that cannot be turned off, terrain). Both: a switch
 * and a level; a post effect with no levels (lut, vignette): only the switch (key, levels and point null). The antialias
 * method's effects (fxaa, a temporal effect with about.acts 'antialias') are the antialias row's, and the engine's 'upscale' stage the upscaler row's, not rows of their own. The switch's row key is the short name.
 * @param {any} e @returns {{ name: string, key: string | null, levels: string[] | null, point: any, switchKey: string | null, switchPoint: string | null }[]}
 */
export function gfxRows(e) {
  const q = e.gfx.quality, rows = q.points().map(p => {
    const name = p.name.slice(4), sw = q.switchOf(p.name);
    return { name, key: p.name, levels: p.levels, point: p, switchKey: sw && name, switchPoint: sw };
  });
  // 'upscale' is the engine's stage, not a switch: whether it runs is the upscaler method row's ('off' or 'auto', render.upscaler)
  const aa = new Set(['fxaa', 'upscale', ...e.gfx.post.byRole('antialias').map(h => h.name)]);
  for (const h of e.gfx.post.list()) {
    if (aa.has(h.name) || rows.some(r => r.name === h.name)) continue;
    rows.push({ name: h.name, key: null, levels: null, point: null, switchKey: h.name, switchPoint: `post.${h.name}.enabled` });
  }
  return rows;
}
/**
 * The method rows: every shared point that lists its choices (render/graphics.js defineMethodPoints: the render path and the upscaler). A method is picked, never a precision, so no preset
 * fills it; the player's pick is the settings layer of the point, and the row key is the point's short name ('rayTracing', 'upscaler').
 * @param {any} e @returns {{ key: string, point: any }[]}
 */
export const methodRows = e => e.mod.list().map(n => e.mod.get(n)).filter(p => p.choices).map(point => ({ key: point.name.split('.').pop(), point }));
/** @param {any} e the precision rows only (a level point each) */
export const levelRows = e => gfxRows(e).filter(r => r.point);
// the audio sliders are rows like shadows: the player's value is a limit on the shared value, the game's own writes stay below it (a slider is a factor 0-1 on the game's volume).
const builtinLimits = e => ({ ...Object.fromEntries(gfxRows(e).filter(r => r.switchKey).map(r => [r.switchKey, [r.switchPoint]])),
  ...Object.fromEntries(Object.keys(e.audio.levels).map(b => [`vol.${b}`, [`audio.volume.${b}`]])) });

/**
 * The settings layer only restricts (core/ops/sharedPoint.js). A row's value on one shared point: true (or 1) drops the settings entry, so the scene's
 * own choice shows again; false switches it off (set false on a switch, mul 0 on a number); a number from 0 to 1 is a factor (mul) on a number.
 * Why never "force on": a cutscene or a dark cave that switched shadows off must not be switched back on by the menu; describe().shared then
 * says the settings allow it and which owner below turned it off.
 * @param {any} e @param {string} name the shared point ('shadows.enabled') @param {boolean | number} val
 */
function limit(e, name, val) {
  const allow = val === true || val === 1;
  // an effect not added yet (settings install before the game's boot code) has no point: the limit waits on one made now, and add() starts under it. Allowing has nothing to lift
  if (!e.mod.has(name) && (allow || !name.startsWith('post.'))) return;
  const p = e.mod.has(name) ? e.mod.get(name) : e.gfx.post.switchPoint(name);
  if (allow) p.release('settings');
  else p.take({ owner: 'settings', layer: 'settings', ...(p.kind === 'number' ? { mul: val === false ? 0 : val } : { set: val }) });
}
const lift = (e, n) => { if (e.mod.has(n)) e.mod.get(n).release('settings'); };
/**
 * A row's value on its points, then what it holds afterwards. A row gives back the points it holds (s._held), never a fresh query: the bloom row follows
 * effects by role, and the effects of a role change while the row is off (a legacy 'bloom' stops being one once a 'glow' declares acts: 'glow'), so a
 * query made at release time misses the point the row holds and leaves it off for good. A held point the row no longer covers is let go here.
 */
function limitRow(s, key, names, val) {
  const e = s.engine;
  for (const n of s._held.get(key) ?? []) if (!names.includes(n)) lift(e, n);
  for (const n of names) limit(e, n, val);
  s._held.set(key, names.filter(n => !allowed(e, n)));
}
/** @internal a row leaves: no control is left to lift its limits, so it gives back every shared value it holds @param {any} s @param {string} key */
export function releaseRow(s, key) { for (const n of s._held.get(key) ?? []) lift(s.engine, n); s._held.delete(key); }
/** @internal the module leaves: so does every row, the levels and fov it chose, and the game's preset table (the default one is back) */
export function releaseLimits(s) {
  const e = s.engine;
  for (const key of [...s._held.keys()]) releaseRow(s, key);
  for (const r of levelRows(e)) r.point.release('settings');
  e.mod.get('post.antialias').release('settings');
  for (const r of methodRows(e)) r.point.release('settings');
  e.mod.get('render.adaptive').release('settings');   // the game's own auto quality again (Settings _autoMode held it off outside 'auto')
  lift(e, 'view.fov.base'); chooseRatio(e, null);
  e.gfx.quality.rebase({ table: PRESETS });
}
/** @internal the row's value fits the points it limits: a switch row (boolean) limits switches or numbers, a number row (a factor) only numbers */
export function checkLimits(s, key, def, names) {
  const e = s.engine;
  const known = () => e.mod.list().filter(n => n.endsWith('.enabled')).join(', ');
  for (const n of names) {
    if (typeof n !== 'string' || !e.mod.has(n)) throw codedError('unknown-name', `settings.define('${key}', ${JSON.stringify(def)}, { limits }): no shared value ${JSON.stringify(n)}. Define the row after the effect exists (engine.gfx.post.add, engine.mod.define). Switches now: ${known()}; every name: engine.mod.list()`);
    const kind = e.mod.get(n).kind;
    const ok = typeof def === 'boolean' ? kind === 'number' || kind === 'value' : typeof def === 'number' && kind === 'number';
    if (!ok) throw codedError('shared-settings', `settings.define('${key}', ${JSON.stringify(def)}, { limits: '${n}' }): '${n}' holds ${kind === 'number' ? 'a number' : 'a value'}; a row limits it with ${kind === 'number' ? 'a switch (false = 0) or a factor from 0 to 1' : 'a switch: true allows what the scene chose, false turns it off'}`);
    for (const [other, c] of [...Object.entries(builtinLimits(e)).map(([k, l]) => [k, { limits: l }]), ...s.custom])
      if (other !== key && c.limits?.includes(n)) throw codedError('shared-settings', `settings.define('${key}', { limits: '${n}' }): the row '${other}' already limits it; one row per value (the player would not know which one wins)`);
  }
}
/** What the menu shows for a picture switch: the player's permission (true unless the settings layer holds it off), not what the scene did with it */
export const allowed = (e, name) => !(e.mod.has(name) && e.mod.get(name).has('settings'));

/**
 * The antialias row: a method ('off' | 'fxaa' | 'msaa' | 'taa') set on the settings layer of post.antialias, or null for the game's and device's own.
 * The temporal effects (about.acts 'antialias') are the 'taa' method: a pick of another method holds them off on the settings layer, 'taa' or null lets them be.
 * @param {any} s @param {string | null} val
 */
function antialiasRow(s, val) {
  const e = s.engine, p = e.mod.get('post.antialias');
  if (val == null) p.release('settings'); else p.take({ owner: 'settings', layer: 'settings', set: val });
  limitRow(s, 'antialias', e.gfx.post.byRole('antialias').map(h => `post.${h.name}.enabled`), val == null || val === 'taa');
}

export function applySetting(s, key, val) {
  const e = s.engine;
  try {
    // shadows, bloom, ao and a game row's { limits }: off restricts, on allows what the game chose
    const limits = builtinLimits(e)[key] ?? s.custom.get(key)?.limits;
    if (limits) limitRow(s, key, limits, typeof val === 'number' ? val : !!val);
    switch (key) {
      // a share of the ratio the engine picked for this device; the whole of it hands the ratio back to the game (chooseRatio(e, null))
      case 'renderScale': chooseRatio(e, val == null || val >= 1 ? null : +(val * e.view.adaptive.base).toFixed(2)); break;
      // the antialias method: the player's pick on the settings layer of post.antialias; a temporal effect is the 'taa' method, so another pick holds it off
      case 'antialias': antialiasRow(s, val); break;
      case 'autoFullscreen': e.page.autoFullscreen = !!val; break;   // read at the first gesture, which comes after settings installs: a stored choice is in place by then
      default: {
        // a method row (render path, upscaler): the player's pick on the settings layer of its point, none = the game's and device's own
        const m = methodRows(e).find(r => r.key === key);
        if (m) { if (val == null) m.point.release('settings'); else m.point.take({ owner: 'settings', layer: 'settings', set: val }); break; }
        // a precision level: the player's choice on the settings layer (above auto quality's effect layer, so auto never moves it); none = the preset's or device's level runs.
        // A point not there yet (its effect comes later) gets it when it is defined (Settings follows the points)
        if (key.startsWith('gfx.')) { if (e.mod.has(key)) { const p = e.mod.get(key); if (val == null) p.release('settings'); else p.take({ owner: 'settings', layer: 'settings', set: val }); } break; }
        s.custom.get(key)?.apply?.(val, e);   // a saved slider for a bus this build no longer has has no limits above: skipped, not an error
      }
    }
  } catch (err) { reportError(e, err, `settings '${key}' apply`, { soft: true }); }
}
