// The player's graphics choice, resolved: what a preset gives on this device, what the player picked on top of it, whether the rows still match a preset
// ('auto' | a preset name | 'custom'), and what a precision point defined later receives. Pure functions of the Settings instance `s` (Settings.js owns the state).
import { warnOnce } from '../../core/base/validate.js';
import { coded } from '../../core/base/errorHints.js';
import { levelIn, LEVELS, SHARE_ROWS } from '../../render/graphics.js';
import { levelRows, gfxRows, allowed } from './apply.js';

// The shadows row is the player's master switch (off = no shadow at all, the sun's too); no preset turns a switch off, because a roofed room lit through
// its roof is a wrong picture, not a cheaper one. Presets only fill levels and shares (render/graphics.js), so every preset draws the same picture.
// How each share row lands on its whole: renderScale stays a share (apply.js multiplies it by the device's ratio), the ground's rows multiply the game's value
const SHARES = { renderScale: (n) => +n.toFixed(2), viewDistance: (n, whole) => Math.max(1, Math.round(n * whole)), density: (n, whole) => +(n * whole).toFixed(2) };

/** A row a preset fills: a level or a share row @param {string} key */
export function presetRow(key) { return key.startsWith('gfx.') || SHARE_ROWS.includes(key); }
/**
 * A preset's values in this game on this device: a level for every precision point now (the preset's, else the point's default), each share
 * made a value. A share of a row nobody offered is left out. Nothing for 'auto' or no preset @param {string} [name]
 */
export function presetValues(s, name) {
  const preset = s.presets[name], out = {};
  if (!preset) return out;
  for (const r of levelRows(s.engine)) if (!s._omit.has(r.key)) out[r.key] = levelIn(preset, r.name, r.levels, s.engine.gfx.quality.unnamedOf(r.key));
  for (const k of SHARE_ROWS) {
    if (s._omit.has(k) || preset[k] == null) continue;
    const whole = k === 'renderScale' ? 1 : s.custom.get(k)?.def;
    if (whole != null) out[k] = SHARES[k](preset[k], whole);
  }
  return out;
}
/** What the player chose: the preset, then the rows moved after it */
export function pickedOf(s) {
  const { quality, ...rows } = s._changed;
  for (const k of s._omit) delete rows[k];
  return { ...presetValues(s, quality), ...rows };
}
/**
 * The quality row: 'auto' while nothing graphic is pinned and no preset chosen, the preset whose every level and share matches what was asked for, else
 * 'custom'. A switch the player turned off or a method (antialias, render path, upscaler) the player picked is a change too (a preset turns every switch back on and leaves the
 * method to the game), so either makes it 'custom'. The chosen preset is tried first: two presets that fill the same values keep the one the player picked.
 * Reads what was asked (_values), not what runs: auto quality is not the player picking 'custom'
 */
export function matchPreset(s) {
  const sw = s._switchKeys(), pinned = Object.keys(s._changed).filter(k => presetRow(k) || (sw.includes(k) && s._changed[k] === false) || (s._isMethod(k) && s._changed[k] != null));   // a switch back on is the game's own again
  const chosen = s._changed.quality ?? 'auto';
  if (chosen === 'auto' && !pinned.length) return 'auto';
  if (sw.some(k => s._changed[k] === false) || Object.keys(s._changed).some(k => s._isMethod(k) && s._changed[k] != null)) return 'custom';
  const v = s._values, names = Object.keys(s.presets);
  for (const name of [...names.filter(n => n === chosen), ...names.filter(n => n !== chosen)]) if (Object.entries(presetValues(s, name)).every(([k, val]) => v[k] === val)) return name;
  return 'custom';
}
/**
 * @internal one effect came or went (a precision point, a post effect): what the player chose reaches a new one (its level and its switch), one that left
 * needs nothing applied; the menu redraws. Only that effect's row: every other row already holds what the player chose. @param {string} name @param {boolean} came
 */
export function pointsChanged(s, name, came) {
  const picked = pickedOf(s);
  // no name: the install call, every effect defined before settings (the engine's own ao, shadows ...) gets the stored choice now; followPoints only tells of later ones
  for (const r of name === undefined ? gfxRows(s.engine) : came ? gfxRows(s.engine).filter(r => r.name === name) : []) {
    // a switch that comes after install (a post effect, GI, the probes) needs its default too: reset() puts a row back to it, and none would read as 'off'
    if (r.switchKey && !(r.switchKey in s._defaults)) s._defaults[r.switchKey] = s._values[r.switchKey] = allowed(s.engine, r.switchPoint);
    if (r.point && r.key in picked) { const fit = fitLevel(s, r, picked[r.key]); s._values[r.key] = fit; s._apply(r.key, fit); }
    if (r.switchKey && r.switchKey in picked) { s._values[r.switchKey] = picked[r.switchKey]; s._apply(r.switchKey, picked[r.switchKey]); }
  }
  if (came && 'antialias' in picked) s._apply('antialias', picked.antialias);   // a temporal effect added later is held off by a non-'taa' pick too
  if (s._ready) { s._values.quality = matchPreset(s); s._autoMode(); }
  s.win?.refresh();
}
/**
 * @internal A stored level the effect does not declare (a build with fewer or other levels) lands on its nearest level, said once; a name that is no level
 * at all drops to the point's own level. @param {{ key: string, name: string, levels: string[] }} r @param {any} v @returns {string | undefined}
 */
function fitLevel(s, r, v) {
  if (r.levels.includes(v)) return v;
  const fit = LEVELS.includes(v) ? levelIn({ [r.name]: v }, r.name, r.levels) : undefined;
  warnOnce(coded('settings-row', `[settings] '${r.key}' has no level ${JSON.stringify(v)} (levels ${r.levels.join(' | ')}); ${fit ? `the nearest, '${fit}', is used` : 'the effect\'s own level runs'}`), `settings-level-${r.key}`);
  if (fit) s._changed[r.key] = fit; else delete s._changed[r.key];
  return fit;
}
