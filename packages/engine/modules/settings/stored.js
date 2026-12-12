// What the settings module reads from outside its own state: the graphics rows a game left out (sections), and a stored settings file (older builds' keys read once and dropped).
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';

// Graphics rows a game may leave out besides any 'gfx.<name>' level and its switch
const GRAPHICS_ROWS = ['quality', 'fullscreen', 'autoFullscreen', 'renderScale', 'viewDistance', 'density', 'shadows', 'lightShadows', 'antialias', 'rayTracing', 'upscaler'];
/**
 * The graphics rows a game left out: the { id: 'graphics', omit } entry of sections. An omitted row is the game's value: no control, and no preset or stored value moves it.
 * @param {any} sections @returns {Set<string>}
 */
export function omittedRows(sections) {
  const entry = Array.isArray(sections) ? sections.find(s => s && typeof s === 'object') : null;
  if (!entry) return new Set();
  readParams('settings sections', keysSchema(['id', 'omit']), entry);
  const bad = (entry.omit ?? []).filter(k => !GRAPHICS_ROWS.includes(k) && !k.startsWith('gfx.'));
  if (entry.id !== 'graphics' || bad.length) throw codedError('settings-tab', `settings({ sections }): an entry with omit is { id: 'graphics', omit: [...] } with rows from ${GRAPHICS_ROWS.join(', ')} or a level 'gfx.<name>'; got ${JSON.stringify(entry)}`);
  return new Set(entry.omit);
}

/**
 * What a stored file says the player changed. A version 1 file held every value, so there only a value that differs from today's default can be
 * the player's, and 'quality' was a label worked out from the rest. Keys of an older build are read once and dropped here, with a warning: 'tier'
 * and 'adaptive' are gone (auto quality is the quality row's 'auto'), 'sharpen' and the 'upscale' switch are gone (the upscaler method row took their place: a stored upscale off becomes upscaler 'off'), 'pixelRatio' (a ratio) becomes 'renderScale' (its share of the device's ratio),
 * and a preset name the table no longer has falls back to 'auto'. Reading a stored file, not an API kept for old code.
 * @param {any} stored @param {Record<string, any>} defaults @param {Record<string, any>} presets @param {number} ratio the device's ratio
 * @returns {Record<string, any>}
 */
export function playerValues(stored, defaults, presets, ratio) {
  const v = stored.values || {};
  const out = stored.v >= 2 ? { ...v } : Object.fromEntries(Object.entries(v).filter(([k, val]) => k !== 'quality' && val !== defaults[k]));
  const dropped = ['tier', 'adaptive', 'sharpen'].filter(k => k in out);
  for (const k of dropped) delete out[k];
  if ('pixelRatio' in out) { const r = out.pixelRatio; delete out.pixelRatio; if (Number.isFinite(r) && ratio > 0 && r < ratio) out.renderScale = Math.max(0.5, +(r / ratio).toFixed(2)); dropped.push('pixelRatio -> renderScale'); }
  // the 'upscale' switch row is the upscaler method now: a stored off becomes the method 'off', on is the default and is dropped
  if ('upscale' in out) { if (out.upscale === false) out.upscaler = 'off'; delete out.upscale; dropped.push('upscale -> upscaler'); }
  if (out.quality != null && out.quality !== 'auto' && !(out.quality in presets)) { dropped.push(`quality '${out.quality}' (no such preset now: auto)`); delete out.quality; }
  if (dropped.length) warnOnce(coded('settings-row', `[settings] the stored settings are from an older build: ${dropped.join(', ')} read once and dropped; the next change stores the current keys`), 'settings-old-keys');
  return out;
}
