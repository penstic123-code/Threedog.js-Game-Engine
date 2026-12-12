// Live dev helpers (dev server only): the asset hot swap and the gallery page.
import { join } from 'node:path';
import { norm as normCase } from '../project.mjs';

const GALLERY_BOOT = 'virtual:threedog/gallery-boot';

/** @returns {import('vite').Plugin} */
export default function threedogLive() {
  let root = process.cwd();
  return {
    name: 'threedog-live',
    apply: 'serve',
    enforce: 'pre',
    configResolved(c) { root = c.root; },
    // Asset hot swap: the game's assets.js (its asset packs, <root>/assets.js) accepts its own updates. Saving an art module it imports (art/tree.js)
    // re-runs that module and assets.js only (Vite's HMR chain), so only those generators are new functions; engine.dev.reloadAssets(new packs)
    // rebuilds them and swaps every live copy in place (core/assets/assetHot.js). Why this file: it is the one place a game registers its models, so
    // no game code has to opt in. A file the game's main.js also imports directly has another chain to the root: Vite reloads the page then.
    transform(code, id) {
      if (normCase(id.split('?')[0].replaceAll('\\', '/')) !== normCase(join(root, 'assets.js').replaceAll('\\', '/'))) return null;
      return code + `
if (import.meta.hot) import.meta.hot.accept(m => {
  const e = globalThis.engine;
  if (!m || !e?.dev?.reloadAssets) return import.meta.hot.invalidate('assets.js changed and no engine is on window.engine: reloading the page');
  e.dev.reloadAssets(m.default).catch(err => { console.error('[threedog] asset hot swap failed', err); import.meta.hot.invalidate('asset hot swap failed: reloading the page'); });
});`;
    },
    // Asset gallery (dev): ?gallery=1 opens @threedog/tools/gallery over the running game (every registered model on a turntable under three
    // neutral light setups); `threedog gallery --shots` uses the same page headless. Injected here so a game needs no code for it.
    // (a virtual module, not inline code: an injected inline script is not run through import resolution, so its bare import would not resolve)
    transformIndexHtml() {
      return [{ tag: 'script', attrs: { type: 'module', src: '/@id/' + GALLERY_BOOT }, injectTo: 'body' }];
    },
    resolveId(id) { return id === GALLERY_BOOT ? '\0' + GALLERY_BOOT : null; },
    load(id) {
      if (id === '\0' + GALLERY_BOOT) return `if (/[?&]gallery\\b/.test(location.search)) import('@threedog/tools/gallery').then(m => m.openWhenReady());`;
      return null;
    },
  };
}
