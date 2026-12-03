// engine.page: the one place that listens to the browser window and device (focus, tab visibility, mouse lock, fullscreen, WebGL context). Modules never add their own
// blur / visibilitychange / pointerlockchange / fullscreenchange / webglcontextlost listeners; they read engine.page or listen to the page:* events.
//   createEngine({ pauseOnBlur: false })     // keep playing while the window is in the background (default: gameplay waits)
//   engine.page.pauseOnBlur = false;         // same, at runtime (e.g. a settings toggle)
//   engine.events.on('page:blur', () => engine.flow?.go('paused'));   // show the pause menu as well, if the game wants one
// While the page is away (window lost focus or tab hidden) with pauseOnBlur, gameplay is frozen by owner 'page': an ordinary freeze, so everything that obeys a freeze
// (fixed steps, timers, cutscenes, engine.frozen, runState, describe) agrees with no code of its own here, and the sound waits too (Audio._hold). It is a full still ({ still: true }): limbs walking on
// the spot over a stopped world look broken. Rendering and UI go on. Coming back resumes from where it stopped, with no catch-up burst (the loop drops the time spent
// away). A halted engine (tests, the dev bridge) has no real-time loop to hold, so there is no page freeze, and step() drives a page in a background window.
// Held keys are released by Input when it hears page:blur.
// Fullscreen: engine.page.toggleFullscreen() / setFullscreen(on) / .fullscreen, the 'fullscreen' action (no default key: bindings: { fullscreen: ['KeyF'] }) and
// createEngine({ autoFullscreen: true }) (the first click or key press enters it). What goes fullscreen is the canvas's parent (the whole page when that is <body>), so the
// UI root beside the canvas goes with it. A browser only allows entering inside a click or key press, so the key and the first gesture act in the event itself, never in a
// later frame. A refusal (no user gesture, an iframe without allow="fullscreen", headless) is silent: the call resolves false and describe().page.fullscreenError says why.
// Keyboard Lock follows fullscreen on its own (core/input/inputKeyboard.js listens to fullscreenchange): nothing here locks keys.
// WebGL context lost (driver reset, GPU memory pressure): the same freeze, and the player sees a message; three.js restores the context itself and play resumes.
// WebGPU device lost: the same, except that a lost device does not come back, so the message asks for a reload.
import { coded } from '../base/errorHints.js';
import { toast } from '../../ui/UI.js';
import { warnOnce } from '../base/validate.js';
import { notePatch, patchOn } from '../scene/threePatches.js';
import { isWebGPU, setShadowUpdate } from '../../render/backend.js';
import { owns, isEditable } from '../input/inputKeyboard.js';

const STRINGS = {
  'zh-CN': { 'page.fullscreen': '全屏', 'page.autoFullscreen': '进入时全屏', 'page.gpuLost': '图形设备暂时不可用，正在恢复……如果画面一直不恢复，请刷新页面', 'page.gpuBack': '画面已恢复', 'page.gpuGone': '图形设备已丢失，请刷新页面' },
  en: { 'page.fullscreen': 'Fullscreen', 'page.autoFullscreen': 'Fullscreen on start', 'page.gpuLost': 'The graphics device was lost; trying to recover... If the picture does not come back, reload the page', 'page.gpuBack': 'Graphics restored', 'page.gpuGone': 'The graphics device was lost; please reload the page' },
};
const DEV = { lost: '[page] WebGL context lost: gameplay waits until the browser restores it (three.js rebuilds GPU resources). If it never comes back, the page must be reloaded.',
  gone: '[page] WebGPU device lost: gameplay waits. A lost device does not come back, so the page must be reloaded.' };

notePatch('device-lost-hook', "renderer.onDeviceLost of a WebGPURenderer (three's own hook, kept and called first): reports the loss through engine.page (core/engine/page.js)", () => {},
  { scope: 'engine renderer', lost: 'engines made from now on: after a device loss the picture freezes while the game keeps running, with no message' });

notePatch('page-exit-pointer-lock', "document.exitPointerLock (one wrapper for every live engine, taken off with the last one): tells engine.page the unlock was the game's own call (core/engine/page.js)", () => {},   // off: the wrapper stays (gone with the last engine) and stops telling
  { scope: 'page', lost: 'a game-requested unlock reads as the player pressing Esc (page:pointerlock byEngine stays false)' });

// document.exitPointerLock is one property for the page: one wrapper for every live engine, gone with the last. A wrapper per engine could only be taken off all at once
const lockers = new Set();
/** @param {Page} page @param {AbortSignal} signal */
function watchExitLock(page, signal) {
  const exitLock = document.exitPointerLock;
  if (!exitLock) return;
  if (!lockers.size) {
    const own = Object.hasOwn(document, 'exitPointerLock');
    const wrapper = () => { if (patchOn('page-exit-pointer-lock')) for (const p of lockers) p._releasing = document.pointerLockElement === p.engine.renderer.domElement; return exitLock.call(document); };
    document.exitPointerLock = wrapper;
    lockers.unwrap = () => { if (document.exitPointerLock !== wrapper) return; if (own) document.exitPointerLock = exitLock; else delete document.exitPointerLock; };
  }
  lockers.add(page);
  signal.addEventListener('abort', () => { lockers.delete(page); if (!lockers.size) lockers.unwrap(); });
}

/** engine.page: window focus, tab visibility, mouse lock, fullscreen and WebGL context, all handled here. */
export class Page {
  /** @internal */
  constructor(engine, { pauseOnBlur = true, autoFullscreen = false } = {}) {
    /** @internal */ this.engine = engine;
    /** @internal public: pauseOnBlur */ this._pauseOnBlur = pauseOnBlur;
    /** @internal the 'page' freeze while it is up */ this._hold = null;
    /** The window has keyboard focus @type {boolean} @experimental */
    this.focused = true;   // a page that starts unfocused (opened behind devtools, driven by the dev bridge) still plays until the window is left once
    /** The tab is visible @type {boolean} */
    this.visible = document.visibilityState !== 'hidden';
    /** The mouse is locked to the canvas (first-person / shoulder cameras lock on click) @type {boolean} @experimental */
    this.pointerLocked = false;
    /** The WebGL context is lost and not yet restored, or the WebGPU device is lost @type {boolean} @experimental */
    this.contextLost = false;
    /** @internal the real-time loop drops the time accumulated so far (set when the page comes back) */ this._resync = false;
    /** @internal the lock ending next is the engine's own */ this._releasing = false;
    /** The first click or key press on this game enters fullscreen (once; leaving it stays left). createEngine({ autoFullscreen }), the settings row 'autoFullscreen' @type {boolean} */
    this.autoFullscreen = autoFullscreen;
    /** Why the last fullscreen request failed (the browser's own words), null after a success @type {string | null} */
    this.fullscreenError = null;
    /** @internal the first gesture has been spent (autoFullscreen tries once) */ this._gestured = false;
    /** @internal fullscreen as last reported, so page:fullscreen goes out only on a real change of this engine's state */ this._fs = false;
    engine.i18n.add(STRINGS);
    // the action is the engine's, its key the game's (inputDefaults.js names no key for it); optional: a game without it is not told to bind it
    engine.input.define('fullscreen', { label: 'page.fullscreen', optional: true, owner: 'page' });
    // Before the headless return: a headless or automated page has no user gesture, so a request there fails into fullscreenError instead of throwing (the safe fallback tests rely on)
    this._watchFullscreen(engine.signal);
    if (engine.headless) return;   // headless advances only through step(); there is no real-time play to hold
    const signal = engine.signal, canvas = engine.renderer.domElement;
    addEventListener('blur', () => this._set('focused', false), { signal });
    addEventListener('focus', () => this._set('focused', true), { signal });
    document.addEventListener('visibilitychange', () => this._set('visible', document.visibilityState !== 'hidden'), { signal });
    // Esc and a script's exitPointerLock() end in the same pointerlockchange, so the call is the one place to tell them apart: a game that calls it is not the player pausing
    watchExitLock(this, signal);
    document.addEventListener('pointerlockchange', () => {
      const locked = document.pointerLockElement === canvas;
      if (locked === this.pointerLocked) return;   // another engine's canvas on this page: not locking is not "the player pressed Esc"
      this.pointerLocked = locked;
      // the camera locks again on the next click (camera/common.js). byEngine: the engine let go itself; otherwise it was the player's Esc (ui/Focus.js)
      engine.events.emit('page:pointerlock', { locked: this.pointerLocked, byEngine: !this.pointerLocked && this._releasing });
      this._releasing = false;
    }, { signal });
    canvas.addEventListener('webglcontextlost', ev => {
      ev.preventDefault();   // tells the browser we want the context back
      this._lost(DEV.lost, 'page.gpuLost');
    }, { signal });
    canvas.addEventListener('webglcontextrestored', () => {
      this.contextLost = false; this._resync = true; this._sync();
      toast(engine, engine.t('page.gpuBack'));
      // a restored context has empty shadow maps, and a map kept on purpose (autoUpdate off, a budget) would stay blank until the game next asked for it
      setShadowUpdate(engine.renderer, engine.scene, { now: true });
      engine._gpu?.reset();   // its timer queries belonged to the lost context: adaptive resolution would keep reading the last time from before the loss
      engine.events.emit('page:contextrestored');
    }, { signal });
    // WebGPU fires no canvas event, three calls this hook. Its WebGL2 backend calls it too, but there the listeners above report the loss and its return
    const r = engine.renderer, threeLost = r.onDeviceLost;
    if (isWebGPU(r) && patchOn('device-lost-hook')) {
      r.onDeviceLost = info => { threeLost.call(r, info); if (!engine.disposed && info?.api !== 'WebGL') this._lost(DEV.gone, 'page.gpuGone'); };
      signal.addEventListener('abort', () => { r.onDeviceLost = threeLost; }, { once: true });
    }
  }

  /** This game is fullscreen now (its root, or something holding its canvas, is the page's fullscreen element) @type {boolean} */
  get fullscreen() {
    const f = typeof document !== 'undefined' ? document.fullscreenElement : null;
    return !!f && (f === this._fsTarget() || f.contains(this.engine.renderer.domElement));
  }

  /**
   * Enter (true) or leave (false) fullscreen. Entering must run inside a click or key press (the browser's rule): a settings button, your own button's handler.
   * Resolves true when the page is as asked; false when the browser refused, with the reason in engine.page.fullscreenError (and describe().page). Never throws.
   * @param {boolean} [on] default true
   * @returns {Promise<boolean>}
   * @example button.onclick = () => engine.page.setFullscreen(true);
   */
  async setFullscreen(on = true) {
    if (!!on === this.fullscreen) return true;
    try {
      if (on) {
        const el = this._fsTarget();
        if (!document.fullscreenEnabled || typeof el.requestFullscreen !== 'function') { this.fullscreenError = 'fullscreen is not allowed here (an iframe without allow="fullscreen", or a browser without the Fullscreen API)'; return false; }
        await el.requestFullscreen({ navigationUI: 'hide' });
      } else await document.exitFullscreen();
      this.fullscreenError = null;
      return true;
    } catch (err) { this.fullscreenError = String(/** @type {any} */ (err)?.message ?? err); return false; }   // silent by design: a refused fullscreen leaves the game as it was, describe says why
  }

  /**
   * Switch fullscreen: what the 'fullscreen' action does. Same rules and result as setFullscreen.
   * @returns {Promise<boolean>}
   * @example engine.input.bind('fullscreen', ['KeyF']);   // or call engine.page.toggleFullscreen() from a click handler
   */
  toggleFullscreen() { return this.setFullscreen(!this.fullscreen); }

  /** @internal what goes fullscreen: the canvas's parent, which also holds the UI root (placed right after the canvas); the whole page when that parent is <body> */
  _fsTarget() {
    const p = this.engine.renderer.domElement.parentElement;
    return !p || p === document.body ? document.documentElement : p;
  }

  /**
   * @internal The fullscreen key and the first gesture, handled inside the event (a frame later is no longer the player's gesture in every browser).
   * The key acts only where the action is readable (no menu or dialogue context, no gate), never in a text field, and only for the engine that owns the keyboard.
   * The first gesture: a key press (not Esc, which browsers never count), a mouse press, or a touch / pen lift (where a touch counts as a gesture) on this game.
   */
  _watchFullscreen(signal) {
    const engine = this.engine, input = engine.input, mine = t => t === engine.renderer.domElement || engine.uiRoot.contains(t);
    const first = () => { if (this._gestured) return; this._gestured = true; if (this.autoFullscreen && !this.fullscreen) this.setFullscreen(true); };
    addEventListener('keydown', e => {
      if (!owns(input) || isEditable(e.target) || e.code === 'Escape') return;
      if (!e.repeat && input.keysOf('fullscreen').includes(e.code) && input._readableNow('fullscreen')) { this._gestured = true; this.toggleFullscreen(); return; }
      first();
    }, { signal });
    for (const type of ['pointerdown', 'pointerup']) addEventListener(type, e => {
      if ((type === 'pointerdown') === (e.pointerType === 'mouse') && mine(e.target)) first();
    }, { signal, capture: true });   // capturing: a game's stopPropagation must not hide the gesture
    document.addEventListener('fullscreenchange', () => {
      const on = this.fullscreen;
      if (on === this._fs) return;
      this._fs = on;
      engine.events.emit('page:fullscreen', { on });
    }, { signal });
  }

  /** Freeze gameplay while the page is away; default true. Settable at runtime @type {boolean} */
  get pauseOnBlur() { return this._pauseOnBlur; }
  set pauseOnBlur(v) { this._pauseOnBlur = v; this._sync(); }

  /** @internal take or drop the 'page' freeze to match the page. Called on every change it depends on, so nothing asks each frame */
  _sync() {
    const want = !this.engine.halted && ((this._pauseOnBlur && this.away) || this.contextLost);
    if (want === !!this._hold) return;
    if (want) this._hold = this.engine.freeze('page', { still: true });
    else { this._hold.remove(); this._hold = null; }
    this.engine.audio?._hold(want);   // a frozen game keeps no loop sounding on its own in a background tab
  }

  /** @internal the graphics went away: gameplay freezes, the developer and the player are told, page:contextlost goes out. Once per loss */
  _lost(dev, message) {
    if (this.contextLost) return;
    this.contextLost = true; this._sync();
    warnOnce(coded('webgl-lost', dev));
    toast(this.engine, this.engine.t(message), { kind: 'error', ms: 8000 });
    this.engine.events.emit('page:contextlost');
  }

  /** The page is away: the window lost focus or the tab is hidden @type {boolean} @experimental */
  get away() { return !this.focused || !this.visible; }

  /** @internal For the real-time loop: true once after the page came back (drop the time accumulated while away), then false @returns {boolean} */
  consumeResync() { const r = this._resync; this._resync = false; return r; }

  /** @internal one focus / visibility change: emit page:blur / page:focus only when "away" actually flips */
  _set(key, v) {
    const was = this.away;
    this[key] = v;
    if (was === this.away) return;
    if (!this.away) this._resync = true;   // a hidden tab gets no frames, so its time arrives as one long dt: that must not become a burst of fixed steps
    this._sync();
    this.engine.events.emit(this.away ? 'page:blur' : 'page:focus', { focused: this.focused, visible: this.visible });
  }

  /**
   * Let go of the mouse (a game's own screen, a click-driven moment). Not read as the player's Esc, so the pause menu stays shut. Does nothing without a lock; the next
   * click on the view locks again.
   * @returns {void}
   * @example engine.page.releaseLock(); showMyMap();
   */
  releaseLock() { document.exitPointerLock?.(); }

  /** @internal for describe */
  describe() {
    return { away: this.away, pointerLocked: this.pointerLocked, contextLost: this.contextLost, fullscreen: this.fullscreen, autoFullscreen: this.autoFullscreen,
      ...(this.fullscreenError ? { fullscreenError: this.fullscreenError } : {}) };
  }
}
