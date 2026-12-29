// Browser side: the DOM half of engine.ui.
// Layer: browser side (uses the DOM).
// It holds the root element every piece of UI lives under, the default toast, windows (createWindow), screen fades and the small
// HTML helpers the default parts draw with. The engine provides only structure and behavior (windows open/close, toasts pop up); the picture is
// fully replaceable:
//   1. Colors, fonts, radii: createEngine({ ui: { theme: { bg, fg, accent... } } }), turned into CSS variables --threedog-* on engine.ui.root
//   2. Layout details: ui.css is placed after every engine and module default, so it overrides the .threedog-* classes
//   3. Whole window content: ui.templates.<window name>(data, helpers) returns HTML and replaces the default layout
// Every window and component uses classes (no inline styles), so option 2 always takes effect.
// Why a file of its own: Parts.js, Focus.js and cursor.js (the part table, open / close, the focus stack) are the core and never touch the DOM;
// a host without a page builds its UI from the same core plus its own version of what is in here.
import { uiFocus } from './Focus.js';
import { injectUICSS } from './theme.js';
import { domCursor } from './domCursor.js';
import { isModulePart } from './Parts.js';
import { uiAfter } from '../core/time/uiClock.js';
import { parseFadeScreen, createFadeController } from './fadeController.js';
/** @import { Engine } from '../types/core' */
/** @import { UIWindow, WindowOptions } from '../types/gameplay' */
/** @internal Shared by the engine's DOM parts. */
export { injectUICSS };

/**
 * What the core UIParts needs from the page: the root element and the DOM choice cursor.
 * The root sits right after the canvas and covers exactly its box (placeUI): HUD, windows and prompts line up with the canvas whether it fills
 * the window, sits in a page section, a split layout or an editor panel. dispose removes the whole root.
 * @param {Engine} engine
 * @returns {{ root: HTMLDivElement, cursor: typeof domCursor }}
 * @internal
 */
export function createBrowserUI(engine) {
  const root = document.createElement('div');
  root.className = 'threedog-root';
  const canvas = engine.renderer.domElement;
  if (canvas.parentElement) canvas.after(root); else document.body.appendChild(root);
  return { root, cursor: domCursor };
}

/** @internal */
export function esc(s) { return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
/** @internal icon markup of an item / thing definition (image when it has iconUrl, else its icon text) */
export const iconHTML = def => def?.iconUrl ? `<img src="${esc(def.iconUrl)}" alt="">` : esc(def?.icon ?? '·');

/** @internal Shared by windows and the loading screen. */
export function templateTools(engine) {
  return { esc, t: (k, p) => engine.i18n.t(k, p), icon: iconHTML };
}

/**
 * Default 'toast' UI part: show({ text, kind, ms })
 * @param {Engine} engine
 * @returns {import('../types/core').UIPart}
 * @internal
 */
export function toastPart(engine) {
  injectUICSS();
  let box = null;
  return {
    show({ text, ms = 2600 }) {
      if (!box) { box = document.createElement('div'); box.className = 'threedog-ui threedog-toasts'; engine.ui.root.appendChild(box); }
      const t = document.createElement('div'); t.className = 'threedog-toast'; t.textContent = text; box.appendChild(t);
      // the page's own time (core/time/uiClock.js): wall clock in the game, so it goes away while gameplay is paused; the stepped time on a headless
      // page. The 400 ms is the CSS fade; removal is on the same clock, so a stepped page never captures a half-faded message
      uiAfter(engine, ms, () => { t.style.opacity = '0'; });
      uiAfter(engine, ms + 400, () => t.remove());
    },
    dispose() { box?.remove(); box = null; },
  };
}

// A template engine.ui.templates[id](data, { esc, t, icon }) replaces the default content.
// Opening pushes onto the UI focus stack (uiFocus): Esc goes only to the top window / dialogue / cutscene, see Focus.js.
/**
 * Browser DOM implementation of createWindow
 * @param {Engine} engine
 * @param {WindowOptions} opts
 * @returns {UIWindow}
 * @internal
 */
export function makeBrowserWindow(engine, opts) {
  const { id, title, hintAction, render, data = () => ({}), onCancel = null, onAction = null, closable = true } = opts;
  injectUICSS();
  const w = document.createElement('div'); w.className = `threedog-ui threedog-win threedog-win-${id}`; w.hidden = true; engine.ui.root.appendChild(w);
  const tools = templateTools(engine);
  const click = typeof onAction === 'function' ? (/** @type {MouseEvent} */ ev) => {
    const b = /** @type {HTMLElement} */ (ev.target).closest?.('[data-act]');
    if (b && w.contains(b)) onAction(b.dataset.act, { ...b.dataset });
  } : null;
  if (click) w.addEventListener('click', click);
  let removed = false, closeButton = null;
  const hide = () => {
    w.hidden = true;
    ctx?.remove(); ctx = null;
    focus?.remove(); focus = null;
  };
  let focus = null, ctx = null;   // handles on the UI focus stack and the input context stack while open
  const api = {
    el: w,
    focusId: 'win-' + id,
    get open() { return !w.hidden; },
    refresh() {
      if (w.hidden || removed) return;
      const owner = ctx;
      const tpl = engine.ui.templates[id];
      const body = tpl && !isModulePart(tpl) ? tpl(data(), tools) : render(data(), tools);
      const hint = hintAction ? `<span class="threedog-win-hint">${esc(engine.input.label(hintAction))}</span>` : '';
      const html = `<div class="threedog-win-head"><span>${esc(title())}</span><span>${hint}${closable ? ` <button class="threedog-btn threedog-close" type="button">${esc(engine.i18n.t('common.close'))}</button>` : ''}</span></div>${body}`;
      if (removed || owner !== ctx) return;   // a render callback may have closed or replaced this view
      w.innerHTML = html;
      if (closable) {
        if (closeButton) closeButton.onclick = null;
        closeButton = w.querySelector('.threedog-close');
        closeButton.onclick = () => api.toggle(false);
      }
    },
    toggle(on = w.hidden) {
      if ((removed && on) || on === !w.hidden) return;
      if (on) {
        const own = engine.input.pushOwn('win-' + id);
        ctx = own; w.hidden = false;
        try {
          // Installing navigation releases pointer lock. Own the handle first so a synchronous close or error can remove it.
          focus = uiFocus(engine).push('win-' + id, { cancel: onCancel || (closable ? () => api.toggle(false) : null) });
          focus.setNav(() => w);
          if (ctx !== own) return;
          api.refresh();
        } catch (err) { if (ctx === own) hide(); throw err; }
        if (ctx !== own) return;
      } else hide();
      engine.events.emit(on ? 'ui:open' : 'ui:close', id);
    },
  };
  const subs = [engine.events.on('i18n:change', () => api.refresh()), engine.events.on('input:rebind', () => api.refresh())];
  // a window made at runtime (or by a module: ctx.track(createWindow(...))) goes away whole: closed, its listeners and its element removed
  api.remove = () => {
    if (removed) return;
    // Closing emits ui:close synchronously. A handler must not reclaim input for a detached window.
    removed = true;
    if (click) w.removeEventListener('click', click);
    if (closeButton) closeButton.onclick = null;
    api.toggle(false);
    for (const s of subs) s.remove();
    w.remove();
  };
  return api;
}

/**
 * A toggleable window
 * @param {Engine} engine
 * @param {WindowOptions} opts
 * @returns {UIWindow}
 */
export function createWindow(engine, opts) {
  const win = engine.host?.ui?.createWindow ? engine.host.ui.createWindow(engine, opts) : makeBrowserWindow(engine, opts);
  // the one door for both hosts: a window the game opens in play closes with the playthrough (its input context and focus with it); one opened in boot stays (session.js scope)
  const toggle = win.toggle;
  let scope = null;
  win.toggle = on => {
    const was = win.open;
    toggle.call(win, on);
    if (!was && win.open && !scope) { const h = { remove: () => win.toggle(false) }; if (engine._runtime.adopt(h)) scope = h; }
    else if (was && !win.open && scope) { engine._runtime.release(scope); scope = null; }
  };
  return win;
}

/**
 * Move a screen-anchored element (prompt, marker) to pixel x, y, writing the DOM only when the rounded position changed (called every frame: fewer reflows)
 * @param {HTMLElement} el
 * @param {number} x
 * @param {number} y
 * @returns {void}
 * @internal
 */
export function placeAt(el, x, y) {
  const left = Math.round(x) + 'px', top = Math.round(y) + 'px';
  if (el.style.left !== left) el.style.left = left;
  if (el.style.top !== top) el.style.top = top;
}

const fades = new WeakMap();
/**
 * Browser DOM implementation of fadeScreen.
 * @param {Engine} engine
 * @param {number} to
 * @param {{ seconds?: number, owner?: string }} [opts]
 * @returns {Promise<void>}
 * @internal
 */
export function fadeBrowserScreen(engine, to, opts) {
  const { seconds, owner } = parseFadeScreen(engine, to, opts);
  injectUICSS();
  let ctl = fades.get(engine);
  if (!ctl) {
    const el = document.createElement('div');
    el.className = 'threedog-fade';
    engine.ui.root.appendChild(el);
    ctl = createFadeController(engine, top => {
      el.style.setProperty('--threedog-fade', String(top));
      el.classList.toggle('is-on', top > 0.01);
    });
    fades.set(engine, ctl);
  }
  return ctl.run(to, seconds, owner);
}

// color --threedog-fade-bg. Follows engine frames (step() advances it too; stops while the loop is halted). Each owner has its own cover; the screen shows the darkest. A new fade by the same owner interrupts its own old one (that Promise resolves at once).
// Scene transitions use engine.flow.transition and cutscenes use the timeline's { fade: seconds, to } step; both go through here.
/**
 * Fade the whole screen to `to` (0 clear ... 1 fully covered) over `seconds` (default 0.5); the Promise resolves when the fade ends.
 * fadeScreen(engine, 1, 0.5) throws in dev: fadeScreen(engine, 1, { seconds: 0.5 })
 * @param {Engine} engine
 * @param {number} to  0 clear ... 1 fully covered
 * @param {{ seconds?: number, owner?: string }} [opts]  owner: who holds this cover (default 'game'); a transition or a cutscene does not clear a cover another owner holds
 * @returns {Promise<void>}
 */
export function fadeScreen(engine, to, opts) {
  const hostFade = engine.host?.ui?.fadeScreen;
  return hostFade && hostFade !== fadeScreen ? hostFade(engine, to, opts) : fadeBrowserScreen(engine, to, opts);
}
