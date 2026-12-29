// Settings menu module: the basic cancel key (Esc / pad B) opens it in game (when the UI focus stack is empty: no window, dialogue or cutscene open; see ui/Focus.js); tabs for graphics,
// audio, keys, language, saves (export / import save files).
// Changes apply at once and autosave to the browser (localStorage), restored on the next launch.
//
//   engine.use(settings());                        // install after other modules (so it sees terrain, audio, etc.)
//   engine.ui.open('settings') / close('settings')   // the menu is the 'settings' UI part
//   engine.settings.set('shadows', false)          // change a setting in code (also saved)
//   engine.settings.get('vol.music')               // → 1 (a factor on the game's music volume)
//   engine.settings.applyPreset('low')             // graphics preset: 'auto' or a preset of the table (default low | medium | high | ultra)
//   engine.settings.set('gfx.shadows', 'medium')   // one effect's precision; the quality row then reads 'custom'
//
// Tabs: default graphics, audio, keys, language, saves. Optional built-ins, off unless asked for: 'game' (resume / load / back to title) and
// 'camera' (mouse sensitivity, invert Y, field of view): settings({ sections: ['game', 'graphics', 'audio', 'controls', 'camera'] }) or defineSection('camera').
// An entry { id: 'graphics', omit: ['renderScale', 'antialias'] } in that list leaves rows out of the graphics tab.
//
// Graphics: every precision point 'gfx.<name>' an effect defined (render/graphics.js) is a row, found by the prefix: the effect's switch (its enabled point) beside its
// level. Presets fill levels: settings({ presets: { low: { shadows: 'medium' }, handheld: { ... }, ultra: null } }) changes, adds and takes out presets of the
// default table (render/graphics.js PRESETS). The quality row is 'auto' (no level pinned: the device's preset, lowered by auto quality under load), a preset, or
// 'custom' once a level no preset gives was picked.
// The whole menu is replaceable: skip this module and build your own (register it as the Esc root with uiFocus(engine).setRoot(() => myMenu.open())).
//
// A game's own settings (each one a menu row the engine draws, in the 'options' tab unless menu names another; label is an i18n key or text, else the key):
//   engine.settings.define('subtitles', true, on => game.subtitles = on);   // custom setting: default value + apply function, autosaved
//   engine.settings.define('lensflare', true, { limits: 'post.lensflare.enabled', menu: 'graphics' });   // off holds the game's own effect off, like the shadows row
//   engine.settings.define('difficulty', 'normal', { options: ['easy', 'normal', 'hard'], label: 'my.difficulty', apply });   // number rows: { min, max, step? }
//   engine.settings.define('myGlow', 'high', { levels: ['low', 'high'], apply: l => glow.samples = l === 'low' ? 8 : 16 });   // a precision row: joins presets, auto and the menu
// The shadows row shows only while a light casts.
// A tab that draws its rows itself (menu: false on those rows, or the engine draws them a second time):
//   engine.settings.define('subtitles', true, { menu: false, apply: on => game.subtitles = on });
//   engine.settings.defineSection('gameplay', {
//     title: e => e.i18n.t('my.gameplay'),
//     render: (tools, e, s) => tools.row(tools.t('my.subtitles'), tools.toggle('subtitles', s.get('subtitles'))),
//     bind: (el, e, s) => {},                       // optional: called after every redraw, to wire events on custom controls
//     order: 50,
//   });
//
// Picture:
//   CSS classes  .threedog-win-settings .threedog-tabs .threedog-tab .threedog-set-row .threedog-set-label .threedog-set-ctl .threedog-seg .threedog-range
//           .threedog-set-val .threedog-key(.is-waiting/.is-conflict) .threedog-set-note .threedog-set-foot .is-active — override with ui.css
//   Replace it whole: ui.templates.settings({ sections, current, body, values }, { esc, t, icon }) returns HTML;
// controls just carry the attributes data-tab / data-set+data-value / data-range / data-rebind / data-reset / data-locale / data-save-export / data-save-import
// (see sections.js)
import { uiFocus } from '../../ui/UI.js';
import { createWindow, esc } from '../../ui/browserUI.js';
import { BUILTIN_SECTIONS, OPTIONAL_SECTIONS, settingsTools, definedRows, rowKindProblem } from './sections.js';
import { STRINGS } from './strings.js';
import { omittedRows, playerValues } from './stored.js';
import { presetRow, presetValues, pickedOf, matchPreset, pointsChanged } from './choice.js';
import { bindSettingsDOM, renderSettingsShell } from './view.js';
import { applySetting, allowed, checkLimits, releaseLimits, releaseRow, gfxRows, levelRows, methodRows } from './apply.js';
import { hasPreset, mergePresets } from '../../render/graphics.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError, coded } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
import { reportError } from '../../core/base/errors.js';
import { pixelSizeOn } from '../../core/scene/pixelRatio.js';
import { trackForModule } from '../../core/engine/moduleTypes.js';

// settings.define's options: a typo (lable, men) throws in dev instead of silently drawing the key as the label
const DEFINE_KEYS = keysSchema(['apply', 'limits', 'menu', 'label', 'options', 'min', 'max', 'step', 'levels', 'switch']);

export class Settings {
  constructor(engine, { action = 'cancel', storageKey, presets = {}, sections = true, freezeWorld = false } = {}, ctx) {
    const track = typeof ctx === 'function' ? ctx : ctx.track;
    /** @internal the module's scoped capability context (null only when constructed with a raw track function) */ this._ctx = typeof ctx === 'function' ? null : ctx;
    /** @internal the module's ctx.track: listeners the settings and its sections add leave with the module */ this._track = track;
    /** @internal action -> tracked settings-layer keybind handle (replaced on rebind so handles never pile up) */ this._bindings = new Map();
    this.engine = engine;
    this.action = action;
    /** @internal */ this._leftOut = omittedRows(sections);
    /** The game's preset table, fixed at install: the default one (render/graphics.js) with settings({ presets }) merged in @type {Record<string, Record<string, any>>} */
    this.presets = mergePresets(presets);
    engine.gfx.quality.rebase({ table: this.presets });   // every point's base now comes from the game's table; releaseLimits puts the default back
    /** @internal 'gfx.<name>' -> the label and apply of a level row settings.define made (the row itself is drawn for every point) */ this._levelRows = new Map();
    this.storageKey = storageKey || engine.storageKey('settings');
    this.sections = new Map();
    this.custom = new Map();         // game's custom settings: key -> { def, apply }
    /** @internal keys set before start() with no row yet: init() reports the ones no row came for */ this._early = new Set();
    /** @internal the action waiting for a key press, and its focus entry: the menu cursor rests above it, or Space and Enter would press a control instead of being bound */ this._capturing = null;
    this.current = null;             // current tab
    this.freezeWorld = freezeWorld;

    engine.i18n.set(STRINGS);
    // the default opener is the basic cancel key (the UI focus stack hands it to the menu when nothing else is open); another action is the
    // game's, declared here and bound by the game (settings({ action: 'menu' }) + engine.input.bind('menu', ['Tab']))
    if (action !== 'cancel') {
      const input = this._ctx ? this._ctx.input : engine.input;
      const h = input.define(action, { label: 'settings.action', ...(this._ctx ? {} : { owner: 'settings' }) });
      if (!this._ctx) track(h);
    }

    const stored = this._read();
    // the player's saved keys: through input.bind with layer 'settings', the one way to rebind (the settings layer of 'input.keys'). It works before the module that
    // declares an action is installed, so nothing waits for "every action registered"
    for (const [a, k] of Object.entries(stored.bindings || {})) if (Array.isArray(k)) this._bindAction(a, k);   // [] is a saved choice (no key), only a missing entry means never saved
    this._defaults = this._currentValues();    // the engine's own values before the player's saved ones: what reset() goes back to
    // Only what the player changed is stored and applied, like describe().input.rebound for keys. The rest stays with whoever owns it (the device's preset, auto quality,
    // resolution, the game), so one volume change no longer pins every graphics value for all later launches
    /** @internal key -> value; 'quality' names a chosen preset ('auto' or none: no preset), the rows after it override it */ this._changed = playerValues(stored, this._defaults, this.presets, engine.view.adaptive.base);
    /** @internal row key -> the shared points it holds off now (apply.js limitRow): what it gives back, never a fresh query */ this._held = new Map();
    this._values = { ...this._defaults, ...pickedOf(this) };
    this._values.quality = matchPreset(this);
    for (const [k, v] of Object.entries(pickedOf(this))) if (!k.startsWith('gfx.')) this._apply(k, v);
    pointsChanged(this);   // the levels (and the switches of points defined already) through the same path a point defined later takes, a stored level checked on the way
    // Tabs: true = the default set; a list picks built-in and optional tabs by name (optional ones register their own settings in setup)
    if (sections === true) for (const id of Object.keys(BUILTIN_SECTIONS)) this._builtin(id);
    else if (sections) for (const s of sections) this._builtin(s.id ?? s);
    // whatever tabs the game picked: a defined row must have a place to show (the tab hides while it has none)
    if (sections) this._builtin('options');
    if (stored.locale && engine.i18n.languages.includes(stored.locale) && stored.locale !== engine.i18n.locale) {
      const prevLocale = engine.i18n.locale;
      engine.i18n.setLocale(stored.locale);
      const appliedLocale = engine.i18n.locale;
      // Tracked before the i18n:change save listener below so reverse-order cleanup removes that listener first and never clobbers stored locale
      track({ remove: () => {
        if (engine.i18n.locale === appliedLocale && engine.i18n.languages.includes(prevLocale)) {
          engine.i18n.setLocale(prevLocale);
        }
      } });
    }

    this.win = createWindow(engine, {
      id: 'settings', title: () => engine.i18n.t('settings.title'), hintAction: action,
      data: () => this._data(),
      render: renderSettingsShell,
      onSettingsAction: msg => this._handleUIAction(msg),
    });
    // The window is the 'settings' UI part: ui.open / ui.close own the input context, focus entry and ui:open / ui:close, so the window's own toggle (its close
    // button calls it) must only route there. Guarded by isOpen: dispose closes the window after the part may be gone, and ui.close throws on an unknown name.
    this.win.toggle = on => {
      if (!on && engine.ui.isOpen('settings')) engine.ui.close('settings');
      else if (on && !engine.ui.isOpen('settings')) engine.ui.open('settings');   // session-scope: the player's settings window ends with the playthrough
    };
    if (this.win.el && typeof this.win.el.addEventListener === 'function') {
      bindSettingsDOM(this.win.el, msg => this._handleUIAction(msg));
      const baseRefresh = this.win.refresh;
      this.win.refresh = () => {
        baseRefresh();
        const sec = this.sections.get(this.current);
        if (this.win.open && sec?.bind) {
          try { sec.bind(this.win.el, this.engine, this); } catch (err) { reportError(this.engine, err, `settings tab '${this.current}' bind`, { soft: true }); }
        }
      };
    }

    track(this.win);
    // The back key (Esc) has one entry point: with an empty focus stack it opens the menu; while the menu is open the window's onCancel handles it
    this.focus = uiFocus(engine);
    track(this.focus.setRoot(() => engine.ui.open('settings')));   // unloaded, the back key must not open a window that left the page and hold the input behind it   // session-scope: same window
    // The close button, the back key and code all go through ui.close, emitting ui:open / ui:close
    const events = this._ctx ? this._ctx.events : { on: (ev, fn) => track(engine.events.on(ev, fn)) };
    events.on('ui:open', id => { if (id === 'settings') this._pause(true); });
    events.on('ui:close', id => { if (id === 'settings') this._pause(false); });
    events.on('page:fullscreen', () => { if (engine.ui.isOpen('settings')) this.win.refresh(); });   // Esc or the key left fullscreen while the menu shows its switch
    events.on('i18n:change', () => { if (this._ready) this.save(); });
    // an effect defined after the player's choice was read (a precision point, a post effect added later) gets it now, its switch too; one that left takes its row away
    track(engine.gfx.quality.watchPoints((name, came) => pointsChanged(this, name, came)));
  }

  // ---------- reading and writing settings ----------
  /**
   * @internal Rows out of play now: the game's, and under pixelSize the render scale (it would change the ratio), so no preset, stored value or slider
   * reaches it while it is on, and it comes back with setPixelSize(null)
   */
  get _omit() { return pixelSizeOn(this.engine) ? new Set([...this._leftOut, 'renderScale']) : this._leftOut; }
  /** Every setting's value, read only. A level no one pinned shows the level that runs (the preset's or device's, lowered by auto quality) */
  get values() {
    const v = { ...this._values };
    for (const r of gfxRows(this.engine)) { if (r.point) v[r.key] ??= r.point.value(); if (r.switchKey) v[r.switchKey] ??= allowed(this.engine, r.switchPoint); }
    v.antialias ??= this.engine.gfx.post.antialias;
    for (const r of methodRows(this.engine)) v[r.key] ??= r.point.value();
    return v;
  }
  get(key) { return this.values[key]; }
  /** @internal Someone answers for this key: a built-in row, a defined one, a precision point or its switch, or a bus's slider @param {string} key */
  _hasRow(key) {
    const e = this.engine;
    return key in this._defaults || this._isMethod(key) || this.custom.has(key) || (key.startsWith('gfx.') && e.mod.has(key)) || gfxRows(e).some(r => r.switchKey === key)
      || (key.startsWith('vol.') && key.slice(4) in (e.audio?.levels ?? {}));
  }
  /**
   * Change a setting: applies at once and saves. Changing a graphics setting turns the preset into "custom". A key no row owns throws: storing it would read back a value nothing
   * applied. Before start() a module's row may still come, so an unknown key waits and init() reports it.
   */
  set(key, value, { save = true, apply = true } = {}) {
    if (key === 'quality') return this.applyPreset(value);
    // a level the effect never declared throws here, not in apply (where a throw is only reported)
    if (key.startsWith('gfx.') && this.engine.mod.has(key) && value != null && !this.engine.mod.get(key).levels.includes(value)) throw codedError('shared-value', `settings.set('${key}', ${JSON.stringify(value)}): '${key}' takes one of its levels ${this.engine.mod.get(key).levels.map(l => `'${l}'`).join(' | ')}`);
    if (!this._hasRow(key)) {
      if (this._ready) throw codedError('settings-row', `settings.set('${key}'): no setting has this key. Known: ${Object.keys(this._values).join(', ')}. Add the row with settings.define('${key}', ...) or the tab that has it (settings({ sections }))`);
      this._early.add(key);
    }
    this._values[key] = value; this._changed[key] = value;
    if (apply) this._apply(key, value);
    if (presetRow(key) || this._isMethod(key) || this._switchKeys().includes(key)) { this._values.quality = matchPreset(this); this._autoMode(); }
    if (save) this.save();
    this.win.refresh();
  }
  /**
   * Graphics preset: 'auto' takes every level the player pinned away (each point runs at the device's preset, and auto quality moves the effects' cheap
   * parameters under load), a preset of the table pins its levels and shares and turns auto quality off. Either way every switch and every method (antialias, render path, upscaler) go
   * back to the game's own: a preset is the whole picture, so the quality row shows its name, and any row the player moves afterwards makes it 'custom'.
   * @param {string} name 'auto' or a key of settings.presets
   */
  applyPreset(name) {
    if (name !== 'auto' && !hasPreset(this.presets, name)) throw codedError('settings-row', `settings.applyPreset(${JSON.stringify(name)}): no such preset. Known: auto, ${Object.keys(this.presets).join(', ')}`);
    const p = name === 'auto' ? {} : presetValues(this, name), def = k => this.custom.has(k) ? this.custom.get(k).def : this._defaults[k];
    // a level or share this preset does not fill goes back to its default (a level: unpinned, the device's preset runs)
    for (const k of new Set([...Object.keys(this._values), ...levelRows(this.engine).map(r => r.key), ...this._switchKeys(), 'antialias', ...methodRows(this.engine).map(r => r.key)])) {
      if (this._omit.has(k) || !(presetRow(k) || this._switchKeys().includes(k) || this._isMethod(k)) || k in p) continue;
      const d = this._switchKeys().includes(k) ? true : def(k); delete this._changed[k];   // a switch's default is allowed (one added after install has no stored default)
      if (d === undefined) delete this._values[k]; else this._values[k] = d;
      this._apply(k, d);
    }
    // the name is stored, not its numbers: the shares are worked out again on the next launch, where the device may differ
    for (const k in p) { this._values[k] = p[k]; delete this._changed[k]; this._apply(k, p[k]); }
    this._values.quality = name;
    if (!this._omit.has('quality')) this._changed.quality = name;
    this._autoMode();
    this.save(); this.win.refresh();
  }
  /** @internal a method row: the antialias method or a point that lists its choices (the render path, the upscaler); a preset leaves it to the player, who picks it @param {string} key */
  _isMethod(key) { return key === 'antialias' || methodRows(this.engine).some(r => r.key === key); }
  /** @internal the row keys of every switch now (a precision point's or a post effect's) */
  _switchKeys() { return gfxRows(this.engine).filter(r => r.switchKey).map(r => r.switchKey); }
  /**
   * @internal Auto quality runs only in the 'auto' mode: a preset or a custom pick is the player's picture, so render.adaptive is held off on the settings
   * layer (the resolution step too); 'auto' lets the game's own word on it run again.
   */
  _autoMode() {
    const p = this.engine.mod.get('render.adaptive');
    if ((this._values.quality ?? 'auto') === 'auto') p.release('settings'); else p.take({ owner: 'settings', layer: 'settings', set: false });
  }
  /**
   * A game's custom setting: default value + apply function (called at once with the saved value), or { apply, limits }. limits names the shared
   * value(s) the row restricts on the settings layer, the same way the built-in shadows row does: off holds the value off (a cutscene or the
   * scene cannot turn it back on), on allows what the scene chose; a number row from 0 to 1 is a factor on a number value.
   * A row a module defines from its install, init or a hook leaves with that module and gives its limits back; the player's choice waits for its return.
   * The menu draws the row (a switch for true/false, a slider for a number with min/max, buttons for options) in the tab menu names, default
   * 'options'; label is an i18n key or text, else the key. menu: false = a tab of the game's own draws it.
   * @param {string} key @param {any} def
   * levels (a precision row): the levels low to high, and switch: the shared point that turns the effect on and off, or null (required when this defines the point).
   * @param {((value: any, engine: any) => void) | { apply?: (value: any, engine: any) => void, limits?: string | string[], menu?: string | false, label?: string, options?: any[], min?: number, max?: number, step?: number, levels?: string[], switch?: string | null }} [apply]
   * @example engine.settings.define('lensflare', true, { limits: 'post.lensflare.enabled' });   // after engine.gfx.post.add(volFog)
   * @returns {{ name: string, remove(): void }} remove() takes the row out again (and gives its limits back)
   */
  define(key, def, apply) {
    const o = readParams(`settings.define('${key}')`, DEFINE_KEYS, typeof apply === 'function' || apply == null ? { apply } : apply);
    const name = o.levels && !key.startsWith('gfx.') ? `gfx.${key}` : key;
    if ((o.levels && this.custom.has(name)) || this._levelRows.has(name)) throw codedError('settings-row', `settings.define('${name}'): this row already exists. Remove its handle before defining it again`);
    if (o.levels) return this._defineLevel(name, def, o);
    const limits = o.limits == null ? null : [].concat(o.limits);
    if (limits) checkLimits(this, key, def, limits);
    if (o.menu !== undefined && o.menu !== false && typeof o.menu !== 'string') throw codedError('module-params', `settings.define('${key}', ..., { menu }): menu is a tab id ('options', 'graphics', your own) or false when your own tab draws the row; got ${JSON.stringify(o.menu)}`);
    // a limits number row is a factor from 0 to 1, so its slider has its ends already
    const factor = limits && typeof def === 'number';
    const row = { def, apply: o.apply, limits, label: o.label, options: o.options, min: o.min ?? (factor ? 0 : undefined), max: o.max ?? (factor ? 1 : undefined), step: o.step, menu: o.menu ?? 'options' };
    // a choice value is a string, number or boolean: a click and the saved file give back a JSON copy, and an object copy never equals the
    // option again, so its button would lose the selected state (no deep compare: a plain value is the whole rule)
    const odd = Array.isArray(o.options) ? o.options.map(x => Array.isArray(x) ? x[0] : x).find(v => !['string', 'number', 'boolean'].includes(typeof v)) : undefined;
    if (odd !== undefined) throw codedError('settings-row', `settings.define('${key}', ..., { options }): a choice value is a string, number or boolean; got ${JSON.stringify(odd) ?? typeof odd}. Name the choice ('large') and map it in apply`);
    const why = row.menu === false ? '' : rowKindProblem(row);
    if (why) { warnOnce(coded('settings-row', `settings.define('${key}', ${JSON.stringify(def)}): the menu cannot draw this row (${why}), so the player has no control for it. Or menu: false when your own tab draws it`)); row.menu = false; }
    // A game can take over a module's row. Keep the player's choice, never the old row's holds.
    if (this.custom.has(key)) {
      releaseRow(this, key);
      if (!(key in this._changed)) delete this._values[key];
    }
    this.custom.set(key, row);
    const picked = pickedOf(this);   // a preset's share of this row is only known now that the row says what it is a share of
    if (key in picked) this._values[key] = picked[key];
    else if (!(key in this._values)) this._values[key] = def;
    this._apply(key, this._values[key]);
    if (this._ready) this._values.quality = matchPreset(this);
    this.win?.refresh();   // an open menu shows the new row now (the camera tab defines its rows before the window exists)
    const remove = () => {
      if (this.custom.get(key) !== row) return;   // the name was defined again: that row is someone else's
      this.custom.delete(key);
      releaseRow(this, key);
      if (!(key in this._changed)) delete this._values[key];
      this.win?.refresh();
    };
    this._leavesWithModule(remove);
    return { name: key, remove };
  }
  /**
   * @internal settings.define(key, level, { levels }): a precision row. The value's owner is the core point 'gfx.<key>' (render/graphics.js), so an effect is
   * read the same with or without this module: one the engine or a module defined already gets only its label and apply here; otherwise this defines it,
   * and the returned remove() takes the point away again. def is the level it runs at where no preset names it.
   */
  _defineLevel(key, def, o) {
    const e = this.engine, full = key, levels = o.levels;
    for (const bad of ['limits', 'options', 'min', 'max', 'step']) if (o[bad] !== undefined) throw codedError('module-params', `settings.define('${key}', ..., { levels, ${bad} }): a precision row has levels only; its switch is the effect's own enabled point`);
    let made = null;
    if (e.mod.has(full)) {
      const p = e.mod.get(full);
      if (p.levels?.join() !== [].concat(levels).join()) throw codedError('shared-value', `settings.define('${key}', ..., { levels: ${JSON.stringify(levels)} }): '${full}' is already defined with levels ${JSON.stringify(p.levels)}. One effect, one set of levels`);
      if (def != null && def !== p.base) warnOnce(coded('settings-row', `settings.define('${key}', '${def}'): '${full}' already exists, so its default comes from where it was defined (now '${p.base}')`));
    } else {
      if (o.switch === undefined) throw codedError('module-params', `settings.define('${key}', ..., { levels, switch }): name the shared point that turns the effect on and off ({ switch: '${full.slice(4)}.enabled' }), or switch: null when it cannot be turned off`);
      made = e.mod.define(full, { levels, unnamed: def, switch: o.switch });
      e.gfx.quality.markRowMade(full);   // a post effect of this name may take this point as its own (PostFX _levelPoint)
    }
    const p = e.mod.get(full), row = { label: o.label, apply: o.apply };
    this._levelRows.set(full, row);
    let follow;
    const remove = () => {
      if (this._levelRows.get(full) !== row) return;
      this._levelRows.delete(full); follow?.remove(); made?.remove();
      this.win?.refresh();
    };
    row.remove = remove;
    try {
      if (o.apply) {
        follow = p.watch(() => o.apply(p.value(), e));
        o.apply(p.value(), e);
      }
    } catch (error) { remove(); throw error; }
    this._leavesWithModule(remove);
    return { name: full, remove };
  }
  /**
   * @internal A row or tab made while a module runs leaves with that module (trackForModule); one the game made, or an async callback, stays
   */
  _leavesWithModule(drop) { trackForModule(this.engine, { remove: drop }); }
  /**
   * Define a tab of your own, or a built-in / optional one by name: defineSection('camera')
   * @param {string} id @param {import('../../types/gameplay.js').SettingsSection} [def]
   * @returns {{ name: string, remove(): void }} remove() takes the tab out again
   */
  defineSection(id, def) {
    let section;
    if (def === undefined) { this._builtin(id); section = this.sections.get(id); }
    else {
      const { title, render, bind, when, order = 100 } = def;
      section = { title: typeof title === 'function' ? title : () => title, render, bind, when, order };
      this.sections.set(id, section);
    }
    const remove = () => { if (this.sections.get(id) === section) { this.sections.delete(id); for (const row of section.rows ?? []) row.remove(); this.win?.refresh(); } };
    this._leavesWithModule(remove);
    this.win.refresh();
    return { name: id, remove };
  }

  /** @internal Action name waiting for a key press, or null (DebugPanel reads it so its hotkey does not fire while a key is being bound) @type {string | null} */
  get capturing() { return this._capturing?.action ?? null; }
  set capturing(action) {
    this._capturing?.hold.remove();
    this._capturing = action ? { action, hold: this.focus.push('settings-key', { cancel: () => this._cancel() }) } : null;
  }
  /** @internal The 'settings' UI part: ui.open shows it, ui.close hides it and drops a pending rebind from wherever it was closed */
  _part() {
    if (this.win._part) return this.win._part(() => { this.capturing = null; });
    return {
      show: () => { if (this.win.el && 'hidden' in this.win.el) this.win.el.hidden = false; this.win.refresh(); },
      hide: () => { this.capturing = null; if (this.win.el && 'hidden' in this.win.el) this.win.el.hidden = true; },
      el: this.win.el,
    };
  }

  /** @internal Add a built-in or optional tab by name; an optional tab registers its own settings once (setup) */
  _builtin(id) {
    if ((id === 'audio' && !this.engine.audio) || (id === 'saves' && !this.engine.saves)) return;
    const s = BUILTIN_SECTIONS[id] ?? OPTIONAL_SECTIONS[id];
    if (!s) throw codedError('settings-tab', `settings: no built-in tab '${id}'. Built-in: ${Object.keys(BUILTIN_SECTIONS).join(', ')}; optional: ${Object.keys(OPTIONAL_SECTIONS).join(', ')}. A tab of your own: engine.settings.defineSection('${id}', { title, render }).`);
    if (this.sections.has(id)) return;
    this.sections.set(id, s.setup ? { ...s, rows: s.setup(this) } : s);
  }
  _visibleSections() {
    return [...this.sections].filter(([, s]) => !s.when || s.when(this.engine)).sort((a, b) => (a[1].order ?? 100) - (b[1].order ?? 100));
  }
  _data() {
    const list = this._visibleSections();
    if (!list.some(([id]) => id === this.current)) this.current = list[0]?.[0] ?? null;
    const tools = this._tools();
    const sec = this.sections.get(this.current);
    let body = '';
    try { body = sec ? sec.render(tools, this.engine, this) : ''; } catch (err) { reportError(this.engine, err, `settings tab '${this.current}' render`, { soft: true }); }
    this._checkDefinedRows(body);
    body += definedRows(tools, this.engine, this, this.current);   // the rows define() put in this tab, drawn by the same helpers as the built-in rows
    return { sections: list.map(([id, s]) => ({ id, title: s.title(this.engine), active: id === this.current })), current: this.current, body, values: { ...this.values } };
  }
  /**
   * @internal Warn once if a defined row names a missing tab or duplicates a tab's own control
   * @param {string} body the current tab's own HTML
   */
  _checkDefinedRows(body) {
    for (const [key, r] of this.custom) {
      if (r.menu === false) continue;
      if (!this.sections.has(r.menu)) warnOnce(coded('settings-row', `settings.define('${key}', ..., { menu: '${r.menu}' }): the menu has no tab '${r.menu}', so the row shows nowhere. Tabs: ${[...this.sections.keys()].join(', ')}`));
      else if (body.includes(`data-set="${esc(key)}"`) || body.includes(`data-range="${esc(key)}"`)) warnOnce(coded('settings-row', `settings tab '${this.current}' draws '${key}' itself and the engine draws it too (in '${r.menu}'): pass settings.define('${key}', ..., { menu: false, apply })`));
    }
  }
  _tools() { return settingsTools(this.engine, esc); }
  _handleUIAction(msg) {
    if (!msg || typeof msg !== 'object') return;
    const e = this.engine;
    switch (msg.type) {
      case 'tab': this.current = msg.tab; this.capturing = null; this.win.refresh(); break;
      case 'set': this.set(msg.key, msg.value); break;
      case 'rebind': this.capturing = msg.action; this.win.refresh(); break;
      case 'resetControls': this.reset('bindings'); break;
      case 'locale': e.i18n.setLocale(msg.locale); break;
      case 'saveExport': e.saves?.exportFile(msg.slot); break;
      case 'saveImport': e.saves?.importFile().then(slot => slot && this.win.refresh()); break;
      case 'fullscreen': e.page.setFullscreen(!e.page.fullscreen); break;
      case 'game':
        e.ui.close('settings');
        if (msg.act === 'load') e.session.load(msg.slot);   // a clean playthrough from the save, not a quick load onto this one
        else if (msg.act === 'title') e.session.quit();
        break;
      case 'rangeInput':
        this._values[msg.key] = msg.value;
        if (msg.key !== 'density' && msg.key !== 'viewDistance') {
          this._preview = msg.key;
          try { this._apply(msg.key, msg.value); }
          finally { this._preview = null; }
        }
        break;
      case 'rangeChange':
        // the live 'input' above already applied this value; only the two world-rebuilding rows still wait for release
        this.set(msg.key, msg.value, { apply: msg.key === 'density' || msg.key === 'viewDistance' });
        break;
    }
  }

  /**
   * Put one setting (or, with no key, every setting) back to its default: the value the engine or the game's define() started with, before the player's saved ones.
   * Keys stay as they are (reset('bindings') does those). Why here and not in the game: the built-in defaults (volumes, graphics) are known only to the engine,
   * and a graphics change leaves the quality on 'custom', which is no preset to go back to.
   * reset('bindings') takes every player rebinding of the keys away (the game's keys show again).
   * @param {string} [key]
   * @example engine.settings.reset('vol.music')  ·  engine.settings.reset()  ·  engine.settings.reset('bindings')
   */
  reset(key) {
    if (key === 'bindings') {
      const inp = this.engine.input;
      for (const [a, h] of [...this._bindings]) { this._bindings.delete(a); h.remove(); }
      for (const a of Object.keys(inp.rebound())) inp.bind(a, null, { layer: 'settings' });
      this.save();
      return;
    }
    // a reset takes the player's own value away: the row falls back to what the chosen preset gives it, else its default (a level: the preset's or device's).
    // 'quality' is no value of its own: resetting it, or everything, goes back to 'auto', and a reset stores no choice (a player who picks 'auto' does: applyPreset)
    if (key === undefined || key === 'quality') { this.applyPreset('auto'); if (!this._omit.has('quality')) delete this._changed.quality; this.save(); if (key === 'quality') return; }
    const def = k => this.custom.has(k) ? this.custom.get(k).def : this._defaults[k];
    const keys = key === undefined ? Object.keys(this._changed).filter(k => k !== 'quality' && !this._omit.has(k)) : [key];
    for (const k of keys) {
      if (!this._hasRow(k)) { if (key !== undefined) warnOnce(`settings.reset('${k}'): no setting with this key (known: ${Object.keys(this.values).join(', ')})`); continue; }
      delete this._changed[k];
      const v = pickedOf(this)[k] ?? def(k);
      if (v === undefined) delete this._values[k]; else this._values[k] = v;
      this._apply(k, v);   // after the stored choice is gone: a row whose apply tells "chosen" from "default" by _changed (camera.fov) reads it right
    }
    this._values.quality = matchPreset(this);
    this._autoMode();
    this.save(); this.win.refresh();
  }
  /** @internal Replace a settings-layer binding handle for one action without piling up handles */
  _bindAction(action, keys) {
    const prev = this._bindings.get(action);
    if (prev) { this._bindings.delete(action); prev.remove(); }
    if (keys == null) { this.engine.input.bind(action, null, { layer: 'settings' }); return; }
    const h = this._ctx
      ? this._ctx.input.bind(action, keys, { layer: 'settings' })
      : this._track(this.engine.input.bind(action, keys, { layer: 'settings' }));
    this._bindings.set(action, h);
  }
  /** Replace an action's first key with code (spare keys are kept) */
  _rebind(action, code) {
    const inp = this.engine.input, cur = inp.keysOf(action);
    this._bindAction(action, [code, ...cur.slice(1).filter(k => k !== code)]);
    this.save();
  }

  /** Key list (for the UI): [{ action, name, label, keys, conflict }] */
  _actionList() {
    const inp = this.engine.input, all = [...inp.actions];
    const groups = {};
    for (const [, v] of all) groups[v.labelKey] = (groups[v.labelKey] || 0) + 1;
    const seen = {}, owner = {};
    for (const [a] of all) for (const k of inp.keysOf(a)) (owner[k] ||= []).push(a);
    // Conflict: one key shared by several actions because the player rebound one of them (the game's own sharing, W walks and moves the cursor, is not)
    const mine = inp.rebound(), isDefault = (a, k) => !mine[a]?.includes(k);
    const conflict = k => owner[k].length > 1 && !owner[k].every(a => isDefault(a, k));
    return all.map(([action, v]) => {
      let name = this.engine.i18n.t(v.labelKey);
      if (groups[v.labelKey] > 1) name += ' ' + (seen[v.labelKey] = (seen[v.labelKey] || 0) + 1);
      const keys = inp.keysOf(action);
      return { action, name, label: inp.label(action), keys, conflict: keys.some(conflict) };
    });
  }

  // ---------- storage ----------
  _read() {
    let why = 'not an object';
    try {
      const raw = this.engine.host.storage()?.getItem(this.storageKey);
      if (raw == null) return {};
      const d = JSON.parse(raw);
      if (d && typeof d === 'object') return d;
    } catch (e) { why = e.message; }
    warnOnce(coded('save-write', `[settings] the stored settings could not be read (${why}); the defaults are used, and the next change overwrites the stored entry`));
    return {};
  }
  save() {
    const bindings = this.engine.input.rebound();   // only the player's changes; restored through input.bind (layer 'settings') on the next launch
    const data = { v: 2, values: { ...this._changed }, bindings, locale: this.engine.i18n.locale };
    let stored = true;
    try {
      const storage = this.engine.host.storage();
      if (!storage) throw Error('storage unavailable');
      storage.setItem(this.storageKey, JSON.stringify(data));
    } catch (e) { stored = false; warnOnce(coded('save-write', `[settings] could not store the settings (${e.message}); the choice is applied but will not survive a reload`)); }
    this.engine.events.emit('settings:change', this.values);   // also when the write failed: the value is applied, listeners must follow it
    return stored;
  }

  // ---------- applying ----------
  _currentValues() {
    const e = this.engine;
    // switches are permissions (true while the settings layer holds nothing); renderScale is a share of the device's ratio. Levels and the antialias method have no
    // default here: unpinned, a point runs at its base and the method is the game's and device's (values reads what runs)
    const v = { renderScale: 1, autoFullscreen: !!e.page.autoFullscreen };
    for (const r of gfxRows(e)) if (r.switchKey) v[r.switchKey] = allowed(e, r.switchPoint);
    for (const bus of Object.keys(e.audio?.levels ?? {})) v['vol.' + bus] = 1;   // one slider per bus, the game's own too: a factor on the volume the game set, 1 = untouched
    return v;
  }
  _apply(key, val) { applySetting(this, key, val); }

  // ---------- module hooks ----------
  init() {
    // At start() every module is installed, and the modules before this one have offered their rows (the view distance and density rows are the ground's)
    this._ready = true;
    const picked = pickedOf(this), e = this.engine;
    for (const k of this._early) if (!this._hasRow(k)) warnOnce(coded('settings-row', `settings.set('${k}') before start: no row came for this key, so nothing applied it`));
    // renderScale is a share of the device's ratio, which start() may have learned only now (the WebGPU route): applied again from it
    if ('renderScale' in picked) this._apply('renderScale', picked.renderScale);
    this._values.quality = matchPreset(this);
    this._autoMode();
  }
  frame() {
    const inp = this.engine.input;
    if (this.capturing) {
      if (this._capturing.hold.fresh) return;                  // the confirm press that opened it is not the new key
      const code = [...inp.justPressed][0];
      // The back key is routed to _cancel by the UI focus stack (cancels rebinding); nothing to do here
      if (code && !inp.keysOf('cancel').includes(code)) { const a = this.capturing; this.capturing = null; this._rebind(a, code); }
      return;
    }
    // When the menu key and the back key are the same (default Esc) the UI focus stack handles it all; with another key: close if open, open when the focus
    // stack is empty
    if (!inp.pressedRaw(this.action) || inp.pressedRaw('cancel')) return;
    if (this.engine.ui.isOpen('settings')) { if (this.focus.top === 'ui-settings') this.engine.ui.close('settings'); }
    else if (this.focus.top === null) this.engine.ui.open('settings');   // session-scope: same window
  }
  /** Back key: cancel rebinding if one is in progress, otherwise close the menu */
  _cancel() {
    if (this.capturing) { this.capturing = null; this.win.refresh(); return; }
    this.engine.ui.close('settings');
  }
  /**
   * freezeWorld: gameplay pauses while the menu is open. Pausing has one entry point: with flow installed it switches to flow's 'paused' state (back to the
   * previous state on close),
   * without flow it calls engine.time.freeze('settings') directly (rendering continues)
   */
  _pause(on) {
    if (!this.freezeWorld) return;
    const e = this.engine, f = e.flow;
    if (!f) { if (on) this._frozen ??= e.time.freeze('settings'); else { this._frozen?.remove(); this._frozen = null; } return; }
    if (on) { if (e.ui.isOpen('title')) return; this._flowBefore = f.state; f.go('paused'); }
    else { if (f.state === 'paused' && this._flowBefore) f.go(this._flowBefore); this._flowBefore = null; }
  }

}


const SETTINGS_PARAMS = keysSchema(['action', 'storageKey', 'presets', 'sections', 'freezeWorld']);

/**
 * Settings menu module. Installs engine.settings. Install it after the other modules.
 * @param opts action the action that opens the menu (default the basic 'cancel'; another one the game binds); storageKey storage key; presets override graphics presets;
 * sections which tabs: true (default) graphics, audio, controls, language, saves; a list picks by name, including the optional 'game' (resume, load, back to
 * title) and 'camera' (sensitivity, invert Y, field of view); false for none; an entry { id: 'graphics', omit: [...] } leaves rows out of that tab;
 * freezeWorld pause gameplay while the menu is open (with flow it switches to flow's 'paused', otherwise engine.time.freeze; rendering continues), default false
 */
export function settings(opts = {}) {
  readParams('settings', SETTINGS_PARAMS, opts);
  let s = null;
  return {
    name: 'settings', skipKind: 'none', type: 'ui', params: SETTINGS_PARAMS, options: opts, label: 'Settings', optional: ['flow'], stage: 'effects',
    install(e, ctx) {
      s = new Settings(e, opts, ctx);
      ctx.ui.addTitleItem('settings', { label: x => x.i18n.t('title.settings'), run: e => e.ui.open('settings') });   // the title screen's Settings button   // session-scope: same window
      ctx.ui.define('settings', () => s._part(), { modal: { cancel: () => s._cancel() } });
      return s;
    },
    init() { s.init(); },
    frame() { s.frame(); },
    // the tracked ui:close listener went first, so what an open menu holds is given back here
    dispose() { s.capturing = null; s._pause(false); for (const row of s._levelRows.values()) row.remove(); releaseLimits(s); },
    // the values the player chose (quality preset, volumes, ...) explain a picture or a sound level; open / tab / capturing say the menu holds the input
    describe() { return { open: s.engine.ui.isOpen('settings'), tab: s.current, capturing: s.capturing, values: { ...s.values } }; },
  };
}

export const handRolled = [
  // a quality table of its own: a declared object with level keys (low / high ...) near its start; quiet once the file reads engine.settings or engine.gfx.quality
  { kind: 'quality', docRef: 'recipes/11-ui.md §6', seen: 'a table of quality levels of its own', use: "settings({ presets: { low: { ... } } }) and engine.settings.applyPreset(name): remembered, shown in the menu, joined by your rows (engine.settings.define); an effect of your own reads its level from engine.settings.define(name, level, { levels })", quiet: /\bsettings\(|\bengine\.(?:settings|gfx\.quality)\b/, code: /\b(?:const|let|var)\s+\w*(?:quality|QUALITY|Quality|graphics|GRAPHICS|Graphics|tiers?|TIERS?|Tiers?)\w*\s*=\s*\{/, near: [{ re: /['"]?\b(?:low|medium|med|high|ultra)['"]?\s*:\s*\{/i, lines: 4, on: 'raw' }] },
  { kind: 'pause', docRef: 'recipes/05-flow.md §1', seen: 'a pause or Esc handler of its own', use: 'settings({ freezeWorld: true }): Esc stops every system and opens the menu; engine.time.freeze(why) for a pause with no menu', quiet: /\bsettings\(|\bengine\.(time\.freeze|flow|settings)\b|\buiFocus\(/, code: /\b(?:let|var)\s+(?:is|game)?paused\s*=/i, orRaw: /(?:\.key|\.code)\s*===?\s*['"]Escape['"]/, tags: false },
  { kind: 'settings', docRef: 'recipes/11-ui.md §6', seen: 'a settings menu of its own', use: 'engine.settings (settings()): volume, keys, quality and language in one menu that remembers itself; engine.settings.define adds your own', quiet: /\bsettings\(|\bengine\.settings\b/, code: /\b(createElement|innerHTML|className|classList|getElementById|querySelector|\.id)\b/, raw: /(?:createElement|innerHTML|className|classList|getElementById|querySelector|\.id\b)[^,;{}]*(?:settings|options-?(?:menu|panel|screen)|pause-?menu)|(?:settings|options|pause)-?(?:menu|panel|screen)[^,;{}]*(?:createElement|innerHTML|className|classList|getElementById|querySelector|\.id\b)/i },
];
