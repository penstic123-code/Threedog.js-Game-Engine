// Built-in tabs of the settings menu: graphics, audio, keys, language, saves (pure HTML string builders, no DOM calls).
// Each tab is { title: engine => text, render: (tools, engine, settings) => HTML, bind?: (element, engine, settings) => void, when?: engine => show or not, order }
// Controls bind no events directly; they carry data-* attributes that view.js handles in one place (a game's whole-page template can use the same attributes):
//   data-tab="graphics"                   switch tab
//   data-set="shadows" data-value="true"  click sets the setting shadows to true (value parsed as JSON, falls back to a string)
//   data-range="vol.music"                slider <input type="range">; applies live while dragging, saves on release
//   data-rebind="interact"                click to enter the "press a key" state
//   data-reset="controls"                 restore default keys
//   data-locale="en"                      switch language

import { lensFov } from '../../core/scene/cameras.js';
import { gfxRows, methodRows } from './apply.js';
import { formatValue } from './strings.js';
import { someLight } from '../../core/base/util.js';

/** One row: text on the left, control on the right */
const row = (label, ctl, esc) => `<div class="threedog-row threedog-set-row"><span class="threedog-set-label">${esc(label)}</span><span class="threedog-set-ctl">${ctl}</span></div>`;

/** Toggle button */
const toggle = (key, on, { esc, t }) =>
  `<button type="button" class="threedog-btn threedog-set-toggle${on ? ' is-active' : ''}" aria-pressed="${!!on}" data-set="${esc(key)}" data-value="${!on}">${esc(t(on ? 'common.on' : 'common.off'))}</button>`;

/** Slider */
const range = (key, v, min, max, step, { esc }) =>
  `<input class="threedog-range" type="range" min="${min}" max="${max}" step="${step}" value="${v}" data-range="${esc(key)}" aria-label="${esc(key)}"><span class="threedog-set-val" data-val="${esc(key)}">${esc(formatValue(key, v))}</span>`;

/** A group of mutually exclusive buttons: options = [[value, text], ...]; a disabled value is display-only (e.g. "custom") */
const segmented = (key, cur, options, { esc }, disabled = [], why = {}) =>
  `<span class="threedog-seg">${options.map(([v, label]) => {
    const on = v === cur, off = disabled.includes(v), title = off && why[String(v)] ? ` title="${esc(why[String(v)])}"` : '';
    return `<button type="button" class="threedog-btn${on ? ' is-active' : ''}" aria-pressed="${on}"${off ? ` disabled${title}` : ` data-set="${esc(key)}" data-value="${esc(JSON.stringify(v))}"`}>${esc(label)}</button>`;
  }).join('')}</span>`;

/** The tools argument of a tab's render(tools, e, s): esc / t plus the control helpers, already bound (return HTML) */
export function settingsTools(engine, esc) {
  const base = { esc, t: (k, p) => engine.i18n.t(k, p) };
  return {
    ...base,
    row: (label, ctl) => row(label, ctl, esc),
    toggle: (key, on) => toggle(key, on, base),
    range: (key, v, min, max, step) => range(key, v, min, max, step, base),
    segmented: (key, cur, options, disabled = [], why = {}) => segmented(key, cur, options, base, disabled, why),
  };
}

/** A defined row's text: an i18n key when one exists, else the text itself (the audio tab names a bus the same way) */
const labelOf = (e, text) => e.i18n.has(text) ? e.i18n.t(text) : text;
/**
 * The rows settings.define() draws itself, in the tab its menu option names (default 'options'). Why the engine draws them: a row defined
 * and drawn by no tab was a setting the player could never reach, and nothing said so (e.g. a game's own quality rows). menu: false = the game draws it.
 * @param {any} tools @param {any} e @param {any} s @param {string | null} tab @returns {string}
 */
export function definedRows(tools, e, s, tab) {
  let h = '';
  for (const [key, r] of s.custom) {
    if (r.menu !== tab) continue;
    const v = s.values[key], label = labelOf(e, r.label ?? key);
    const ctl = r.options ? segmented(key, v, r.options.map(o => Array.isArray(o) ? [o[0], labelOf(e, String(o[1]))] : [o, labelOf(e, String(o))]), tools)
      : typeof r.def === 'boolean' ? toggle(key, v, tools)
      : range(key, v, r.min, r.max, r.step ?? (r.max - r.min) / 20, tools);
    h += row(label, ctl, tools.esc);
  }
  return h;
}
/** Why the menu cannot draw a defined row ('' = it can). A number row needs its ends: a guessed range would cut off the game's own value */
export function rowKindProblem(r) {
  if (r.options) return Array.isArray(r.options) && r.options.length ? '' : 'options is a non-empty list of values or [value, label] pairs';
  if (typeof r.def === 'boolean') return '';
  if (typeof r.def === 'number') return Number.isFinite(r.min) && Number.isFinite(r.max) && r.max > r.min ? '' : 'a number row needs { min, max } (a limits row from 0 to 1 has them already)';
  return `a ${typeof r.def} default is drawn as a choice: pass options: [...]`;
}

export const BUILTIN_SECTIONS = {
  graphics: {
    order: 10, title: e => e.i18n.t('settings.graphics'),
    render(tools, e, s) {
      const { esc, t } = tools, v = s.values;
      const opts = ['auto', ...Object.keys(s.presets), 'custom'].map(k => [k, labelOf(e, e.i18n.has('settings.quality.' + k) ? 'settings.quality.' + k : k)]);
      let h = '';
      const add = (key, label, ctl) => { if (!s._omit.has(key)) h += row(label, ctl, esc); };   // a row the game left out: settings({ sections: [{ id: 'graphics', omit }] })
      add('quality', t('settings.quality'), segmented('quality', v.quality, opts, tools, ['custom']));   // custom is what the rows say, not a choice
      add('renderScale', t('settings.renderScale'), range('renderScale', v.renderScale, 0.5, 1, 0.05, tools));
      // one row per effect: its switch (the effect's enabled point) beside its level when it has a precision point, the switch alone when not (lut, vignette).
      // Shadows only while a light casts: no row for an effect nothing uses
      for (const r of gfxRows(e)) {
        if (r.name === 'shadows' && !someLight(e.scene, l => l.castShadow)) continue;
        const own = r.key && s._levelRows.get(r.key), label = labelOf(e, own?.label ?? (e.i18n.has('settings.' + r.name) ? 'settings.' + r.name : r.name));
        const sw = r.switchKey && !s._omit.has(r.switchKey) ? toggle(r.switchKey, v[r.switchKey], tools) + ' ' : '';
        const lv = !r.point || s._omit.has(r.key) ? '' : segmented(r.key, v[r.key], r.levels.map(l => [l, t('settings.level.' + l)]), tools);
        if (sw || lv) h += row(label, sw + lv, esc);
      }
      // the antialias method, not a level: 'taa' while a temporal effect is added (it is that method's effect)
      // a host that sizes its own picture (native) antialiases through its upscaler only: 'taa' and 'off', no fxaa / msaa to offer
      const methods = !e.host.canAdaptResolution() ? ['off', 'taa'] : ['off', 'fxaa', 'msaa', ...(e.gfx.post.byRole('antialias').length ? ['taa'] : [])];
      add('antialias', t('settings.antialias'), segmented('antialias', v.antialias, methods.map(m => [m, t('settings.aa.' + m)]), tools));
      // the render path and the upscaler: methods the native renderer runs. Every value the backend cannot run is shown disabled with its reason (the hover text), a browser's all of them but the plain one
      for (const m of methodRows(e)) {
        const choices = m.point.choices(), off = choices.filter(c => c.why).map(c => c.value), why = Object.fromEntries(choices.filter(c => c.why).map(c => [String(c.value), c.why]));
        const text = c => typeof c.value === 'boolean' ? t(c.value ? 'common.on' : 'common.off') : labelOf(e, e.i18n.has(`settings.${m.key}.${c.value}`) ? `settings.${m.key}.${c.value}` : String(c.value));
        add(m.key, labelOf(e, e.i18n.has('settings.' + m.key) ? 'settings.' + m.key : m.key), segmented(m.key, v[m.key], choices.map(c => [c.value, text(c)]), tools, off, why));
      }
      // the ground's own rows: the slider reaches at least as far as the game's value and the share Low gave it
      const view = s.custom.get('viewDistance');
      if (view) add('viewDistance', t('settings.viewDistance'), range('viewDistance', v.viewDistance, Math.min(view.def / 2, v.viewDistance), Math.max(view.def * 2, v.viewDistance), 10, tools));
      if (s.custom.has('density')) add('density', t('settings.density'), range('density', v.density, 0.25, 1.5, 0.25, tools));
      // fullscreen: a live switch, not a stored value (the host decides, and Esc leaves it); the preference beside it is stored
      if (e.host.page.canFullscreen?.()) {
        add('fullscreen', t('page.fullscreen'), `<button type="button" class="threedog-btn threedog-set-toggle${e.page.fullscreen ? ' is-active' : ''}" aria-pressed="${e.page.fullscreen}" data-fullscreen>${esc(t(e.page.fullscreen ? 'common.on' : 'common.off'))}</button>`);
        add('autoFullscreen', t('page.autoFullscreen'), toggle('autoFullscreen', v.autoFullscreen, tools));
      }
      return h;
    },
  },
  audio: {
    order: 20, title: e => e.i18n.t('settings.audio'),
    render(tools, e, s) {
      const { esc, t } = tools;
      // every bus of engine.audio (master first); a game's own bus is labeled by its key settings.vol.<bus>, else by its name
      return Object.keys(e.audio.levels).map(b => row(e.i18n.has('settings.vol.' + b) ? t('settings.vol.' + b) : b,
        range('vol.' + b, s.values['vol.' + b] ?? 1, 0, 1, 0.05, tools), esc)).join('');
    },
  },
  controls: {
    order: 30, title: e => e.i18n.t('settings.controls'),
    // the settings-layer entry of the shared value pad.deadzone (inputPad.js); a value the player chose holds, reset() hands it back
    setup(s) {
      const e = s.engine, z0 = e.mod.get('pad.deadzone').value();
      s.define('pad.deadzone', z0, { menu: false, apply: v => { if ('pad.deadzone' in s._changed) e.mod('pad.deadzone', { owner: 'settings', layer: 'settings', set: v }); else e.mod.get('pad.deadzone').release('settings'); } });
    },
    render(tools, e, s) {
      const { esc, t } = tools;
      const rows = s._actionList().map(a => {
        const waiting = s.capturing === a.action;
        const keys = waiting ? t('settings.pressKey') : (a.label || t('settings.unbound'));
        return `<div class="threedog-row threedog-set-row threedog-set-bind"><span class="threedog-set-label">${esc(a.name)}</span>`
          + `<span class="threedog-set-ctl"><button type="button" class="threedog-btn threedog-key${waiting ? ' is-waiting' : ''}${a.conflict ? ' is-conflict' : ''}" data-rebind="${esc(a.action)}">${esc(keys)}</button></span></div>`;
      }).join('');
      return `<div class="threedog-list">${rows}</div><p class="threedog-set-note">${esc(t('settings.rebindHint'))}</p>`
        + row(t('settings.padDeadzone'), range('pad.deadzone', s.values['pad.deadzone'], 0, 0.5, 0.01, tools), esc)
        + `<div class="threedog-set-foot"><button type="button" class="threedog-btn" data-reset="controls">${esc(t('settings.resetKeys'))}</button></div>`;
    },
  },
  language: {
    order: 40, title: e => e.i18n.t('settings.language'), when: e => e.i18n.languages.length > 1,
    render(tools, e) {
      const { esc, t } = tools, cur = e.i18n.locale;
      const btns = e.i18n.languages.map(l => {
        const name = e.i18n.has('settings.langName.' + l) ? t('settings.langName.' + l) : l;
        return `<button type="button" class="threedog-btn${l === cur ? ' is-active' : ''}" aria-pressed="${l === cur}" data-locale="${esc(l)}">${esc(name)}</button>`;
      }).join('');
      return row(t('settings.language'), `<span class="threedog-seg">${btns}</span>`, esc);
    },
  },
  // Save backup: an "Export" per save slot (downloads .json, attachments included) and an "Import" at the bottom (pick a file to restore). A safety net for when mobile browsers clear site data
  saves: {
    order: 50, title: e => e.i18n.t('settings.saves'),
    render(tools, e) {
      const { esc, t } = tools, list = e.saves.list();
      const rows = list.map(s => row(`${s.slot}  ${new Date(s.savedAt).toLocaleString()}`,
        `<button type="button" class="threedog-btn" data-save-export="${esc(s.slot)}">${esc(t('settings.exportSave'))}</button>`, esc)).join('')
        || `<p class="threedog-set-note">${esc(t('settings.noSaves'))}</p>`;
      return `${rows}<p class="threedog-set-note">${esc(t('settings.saveHint'))}</p>`
        + `<div class="threedog-set-foot"><button type="button" class="threedog-btn" data-save-import>${esc(t('settings.importSave'))}</button></div>`;
    },
  },
};

// Optional tabs: not in the default menu (a game with no use for them should not show them). Turn on with
// settings({ sections: ['graphics', 'audio', 'controls', 'game', 'camera'] }) or engine.settings.defineSection('camera').
// setup(s) runs once when the tab is added and registers the tab's own settings (saved like any other).
export const OPTIONAL_SECTIONS = {
  // The tab defined rows land in unless they name another. Settings adds it whatever list the game picked and it shows only while a row is in it;
  // it sits in this one lookup so naming it (sections: ['options'], defineSection('options')) works like any other tab name
  options: { order: 60, title: e => e.i18n.t('settings.options'), when: e => [...(e.settings?.custom.values() ?? [])].some(r => r.menu === 'options'), render: () => '' },
  // Resume / load a slot / back to title (only when the game turned the title part on)
  game: {
    order: 5, title: e => e.i18n.t('settings.game'),
    render(tools, e) {
      const { esc, t } = tools;
      const btn = (act, label, extra = '') => `<button type="button" class="threedog-btn" data-game="${act}"${extra}>${esc(label)}</button>`;
      let h = row(t('settings.resume'), btn('resume', t('settings.resume')), esc);
      for (const s of e.saves.list()) {
        h += row(`${s.slot}  ${new Date(s.savedAt).toLocaleString()}`, btn('load', t('settings.load'), ` data-slot="${esc(s.slot)}"`), esc);
      }
      if (e.ui.describe().title !== 'off') h += row(t('settings.toTitle'), btn('title', t('settings.toTitle')), esc);
      return h;
    },
  },
  // Mouse sensitivity, invert Y, field of view: the player's entries on the shared values look.sensitivity, look.invertY and view.fov.base, which every camera reads
  camera: {
    order: 25, title: e => e.i18n.t('settings.camera'), when: e => e.cameras.list().length > 0,
    setup(s) {
      const e = s.engine;
      // each is the settings-layer entry of its shared value, above the camera's and the game's whatever order they wrote in. A value the player chose holds even when it equals the
      // slider's start; only reset() (no stored choice left, see Settings.reset) hands the value back. menu: false: this tab draws the rows itself, with their own ranges
      const mine = (key, name, set) => s.define(key, ...set, { menu: false, apply: v => { if (key in s._changed) e.mod(name, { owner: 'settings', layer: 'settings', set: v }); else e.mod.get(name).release('settings'); } });
      // the slider is a multiple of the sensitivity the game starts with (1 = as it is)
      const look0 = e.mod.get('look.sensitivity').value();
      s.define('camera.sensitivity', 1, { menu: false, apply: v => { if ('camera.sensitivity' in s._changed) e.mod('look.sensitivity', { owner: 'settings', layer: 'settings', set: look0 * v }); else e.mod.get('look.sensitivity').release('settings'); } });
      mine('camera.invertY', 'look.invertY', [false]);
      mine('camera.fov', 'view.fov.base', [lensFov(e) ?? 50]);
    },
    render(tools, e, s) {
      const { esc, t } = tools, v = s.values;
      return row(t('settings.sensitivity'), range('camera.sensitivity', v['camera.sensitivity'], 0.2, 3, 0.05, tools), esc)
        + row(t('settings.invertY'), toggle('camera.invertY', v['camera.invertY'], tools), esc)
        + row(t('settings.fov'), range('camera.fov', v['camera.fov'], 40, 100, 1, tools), esc);
    },
  },
};
