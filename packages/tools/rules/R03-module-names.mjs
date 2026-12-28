// R3 every engine module has a display name in both languages (error): the loading screen names the module that is loading with
// module.<name>, once in zh-CN and once in en. The module registers it with its own text (engine.i18n.set in install, or its STRINGS table), so
// the key is looked for in the module's folder; the few names core/base/I18n.js still holds for other passes count too (R25 allows none). The label is a fallback.
import { moduleFolders, localeKeys, P } from './_lib.mjs';

export default {
  id: 'R3', title: 'Every module has a display name module.<name> in both languages',
  run() {
    const out = [], core = localeKeys([P.I18N_CORE_REL]);
    for (const { files, defs } of moduleFolders().values()) {
      const own = localeKeys(files);
      for (const { name, file, line } of defs) {
        const key = 'module.' + name;
        if ((own.zh.has(key) || core.zh.has(key)) && (own.en.has(key) || core.en.has(key))) continue;
        out.push({ level: 'error', file, line, msg: `module "${name}" has no display name ${key} in both languages`,
          fix: `register it with the module's text in install: e.i18n.set({ 'zh-CN': { '${key}': '…' }, en: { '${key}': '…' } })` });
      }
    }
    return out;
  },
};
