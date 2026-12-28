// i18n. Engine and modules hardcode no UI text; they fetch it with engine.i18n.t('key', { params }).
// Modules register their default text (zh-CN, en) on install; a game may override it or add languages.
//
// createEngine({ locale: 'en', strings: { en: { 'inventory.title': 'Bag' } } })
// engine.i18n.setLocale('zh-CN')
// engine.i18n.t('inventory.got', { name: '胶卷', n: 3 })   // "获得 胶卷 ×3" // cjk-ok: illustrates the zh-CN output of setLocale
//
// {name} in a string is replaced by the param; {key:interact} becomes the currently bound key label.

/** @import { StringTables } from '../../types/core' */
import { warnMissing, warnOnce, missingText } from './validate.js';
import { coded } from './errorHints.js';

const CORE = {
  'zh-CN': {
    'common.close': '关闭', 'common.loading': '加载中', 'common.loadingAssets': '加载资源', 'common.preparing': '准备 {name}',
    'common.generating': '生成 {name}', 'common.world': '世界',
    'loading.queued': '等待 {name}', 'loading.download': '下载 {name}', 'loading.decode': '解码 {name}', 'loading.upload': '上传 {name}', 'loading.build': '生成 {name}', 'loading.failed': '加载失败：{name}', 'common.on': '开', 'common.off': '关',
    'input.moveForward': '前进', 'input.moveBack': '后退', 'input.moveLeft': '向左', 'input.moveRight': '向右',
    'input.run': '奔跑', 'input.jump': '跳跃', 'input.interact': '交互', 'input.noKey': '无按键', 'input.confirm': '确认', 'input.cancel': '返回', 'input.uiUp': '菜单上移', 'input.uiDown': '菜单下移', 'input.uiLeft': '菜单左移', 'input.uiRight': '菜单右移',
    'key.Space': '空格', 'key.Mouse0': '鼠标左键', 'key.Mouse1': '鼠标中键', 'key.Mouse2': '鼠标右键', 'key.Enter': '回车', 'ground.default': '默认',
  },
  en: {
    'common.close': 'Close', 'common.loading': 'Loading', 'common.loadingAssets': 'Loading assets', 'common.preparing': 'Preparing {name}',
    'common.generating': 'Generating {name}', 'common.world': 'world',
    'loading.queued': 'Waiting for {name}', 'loading.download': 'Downloading {name}', 'loading.decode': 'Decoding {name}', 'loading.upload': 'Uploading {name}', 'loading.build': 'Building {name}', 'loading.failed': 'Failed to load: {name}', 'common.on': 'On', 'common.off': 'Off',
    'input.moveForward': 'Forward', 'input.moveBack': 'Back', 'input.moveLeft': 'Left', 'input.moveRight': 'Right',
    'input.run': 'Run', 'input.jump': 'Jump', 'input.interact': 'Interact', 'input.noKey': 'No key', 'input.confirm': 'Confirm', 'input.cancel': 'Back', 'input.uiUp': 'Menu up', 'input.uiDown': 'Menu down', 'input.uiLeft': 'Menu left', 'input.uiRight': 'Menu right',
    'key.Space': 'Space', 'key.Mouse0': 'Left click', 'key.Mouse1': 'Middle click', 'key.Mouse2': 'Right click', 'key.Enter': 'Enter', 'ground.default': 'default',
  },
};

/**
 * Resolve a requested language to a table name: 'auto' reads the browser; then an exact table, else one of the same language ('zh', 'zh-Hans',
 * 'ZH-cn' -> 'zh-CN'; 'en-US' -> 'en'). Why: tables are keyed 'zh-CN' / 'en', and a game writing locale 'zh' got silent English fallback.
 * 'auto' with no match gives 'en'; another unmatched value passes through (a game may add that language later) and t() warns once if it has no table.
 */
function resolveLocale(l, languages, host) {
  const auto = l === 'auto', s = String(auto ? host.language() : l), low = s.toLowerCase(), base = low.split(/[-_]/)[0];
  if (languages.includes(s)) return s;
  return languages.find(x => x.toLowerCase() === low) ?? languages.find(x => x.toLowerCase().split(/[-_]/)[0] === base) ?? (auto ? 'en' : s);
}

/** engine.i18n: string tables; engine.i18n.t(key, params) fetches text and replaces {name} with params */
export class I18n {
  /** @internal */
  constructor(engine, { locale = 'auto', fallback = 'en', strings = {} } = {}) {
    /** @internal */ this.engine = engine;
    /** Language used when a key is missing in the current one (default 'en') @experimental @internal */
    this.fallback = fallback;
    /** @internal the locale already checked for having a table (t() runs every frame: build the warning text at most once per locale) */ this._checked = null;
    /** @internal keys already reported missing (t() may run every frame) */ this._missing = new Set();
    /** @internal @type {StringTables} */ this.tables = {};
    this.set(CORE);
    /** @internal Game-given text wins @type {StringTables} */ this.overrides = strings;
    /** @internal */ this._locale = resolveLocale(locale, this.languages, engine.host);
  }
  /** Current language, e.g. 'zh-CN' ('zh' and 'zh-Hans' resolve to it, 'en-US' to 'en'). Read-only: setLocale changes it, and tells i18n:change @returns {string} @experimental */
  get locale() { return this._locale; }
  /**
   * Merge string tables (a later table overrides an earlier one; never overrides text the game gave)
   * @param {StringTables} tables
   * @returns {this}
   * @example engine.i18n.set({ fr: { 'shop.buy': 'Acheter {name}' }, en: { 'shop.buy': 'Buy {name}' } });
   */
  set(tables) { for (const lang in tables) this.tables[lang] = { ...this.tables[lang], ...tables[lang] }; return this; }
  /** Switch language ('auto' picks from the browser like createEngine) @param {string} l @experimental */
  setLocale(l) { this._locale = resolveLocale(l, this.languages, this.engine.host); this.engine.events.emit('i18n:change', this._locale); }
  /** All available languages @returns {string[]} @experimental @internal */
  get languages() { return [...new Set([...Object.keys(this.tables), ...Object.keys(this.overrides)])]; }
  /** Whether the key exists @param {string} key @returns {boolean} */
  has(key) { return this._raw(key) != null; }
  /** @internal */
  _raw(key) {
    // A language with no table at all shows the fallback everywhere: say so once instead of looking like a missing-translation bug per key
    const l0 = this.locale;
    if (this._checked !== l0) {
      this._checked = l0;
      if (!this.tables[l0] && !this.overrides[l0]) warnOnce(coded('unknown-name', missingText('locale', l0, this.languages)
        + `; every text falls back to '${this.fallback}'. Add it with createEngine({ strings: { '${l0}': { ... } } }) or engine.i18n.set`));
    }
    for (const l of [this.locale, this.fallback]) {
      const v = this.overrides[l]?.[key] ?? this.tables[l]?.[key];
      if (v != null) return v;
    }
    return null;
  }
  /**
   * Fetch text; params replace {name}, {key:action} shows the key label
   * @param {string} key
   * @param {Record<string, any>} [params]
   * @returns {string}
   * @example engine.i18n.t('shop.buy', { name: 'Fish' });
   */
  t(key, params = {}) {
    const raw = this._raw(key);
    if (raw == null) {
      // Looks like a key (a.b form) but has no text: probably misspelled or never registered
      if (/^[\w-]+(\.[\w-]+)+$/.test(key) && !this._missing.has(key) && this._missing.add(key)) warnMissing('text', key, Object.keys({ ...this.tables[this.fallback], ...this.overrides[this.fallback], ...this.tables[this.locale], ...this.overrides[this.locale] }));
      return key;
    }
    return String(raw).replace(/\{(\w+)(?::(\w+))?\}/g, (m, a, b) => {
      if (a === 'key' && b) return this.engine.input.label(b);
      return params[a] ?? m;
    });
  }
}

export const handRolled = [{ kind: 'language', seen: 'a language table of its own', use: 'engine.i18n: tables per language, the language setting, and text that follows a switch', quiet: /\b(engine|e|eng|ctx)\.i18n\b/, code: /\b(?:const|let|var)\s+(?:i18n|translations?|strings|locales?|languages?|lang|messages|texts?)\w*\s*=\s*\{/i, near: [{ re: /\b(?:en|zh|fr|de|es|ja|ko|ru)(?:[-_]\w+)?['"]?\s*:\s*[{'"`]/, lines: 3, on: 'raw' }] }];
