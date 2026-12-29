// Browser side: this file and the files marked this way are the only engine files that read document / window / navigator / location / requestAnimationFrame / localStorage.
// The browser host: everything the engine asks of the machine it runs on, in one object (engine.host; createEngine({ host })). The engine core never reaches for a
// browser global itself, so another host (a test's fake, a native window) can stand in for it by providing the same members; types/core.d.ts EngineHost lists them.
// Members the host does not have are answered with "nothing" here (null, false, a no-op), not left for each service to check.
import { WebGPURenderer } from 'three/webgpu';
import { Gi } from '../../render/gi.js';
import { SaveStore } from '../saves/SaveStore.js';
import { bindKeyboard } from '../input/inputKeyboard.js';
import { bindPointer } from '../input/inputPointer.js';
import { UIParts } from '../../ui/Parts.js';
import { createBrowserUI, fadeBrowserScreen, makeBrowserWindow } from '../../ui/browserUI.js';
import { defineCoreParts } from '../../ui/defaults.js';
import { applyUITheme } from '../../ui/theme.js';
import { notePatch, patchOn } from '../scene/threePatches.js';

notePatch('page-exit-pointer-lock', "document.exitPointerLock (one wrapper for every live engine, taken off with the last one): tells engine.page the unlock was the game's own call (core/engine/browserHost.js)", () => {},   // off: the wrapper stays (gone with the last engine) and stops telling
  { scope: 'page', lost: 'a game-requested unlock reads as the player pressing Esc (page:pointerlock byEngine stays false)' });

// document.exitPointerLock is one property for the page: one wrapper for every live engine, gone with the last. A wrapper per engine could only be taken off all at once
const lockers = new Set();

/** Browser's page: window focus, tab visibility, mouse lock, fullscreen. engine.page (core/engine/page.js) holds the rules and the state; these are only the browser's calls */
const page = {
  /** Is the tab visible @returns {boolean} */
  visible: () => document.visibilityState !== 'hidden',
  /** A window event (blur, focus, keydown, pointerdown...) @param {string} type @param {any} fn @param {any} [opts] */
  listen: (type, fn, opts) => addEventListener(type, fn, opts),
  /** A document event (visibilitychange, pointerlockchange, pointerlockerror, fullscreenchange) @param {string} type @param {any} fn @param {any} [opts] */
  listenDoc: (type, fn, opts) => document.addEventListener(type, fn, opts),
  /** The element the mouse is locked to, or null @returns {any} */
  lockElement: () => document.pointerLockElement ?? null,
  /** Let go of the mouse lock (not the player's Esc: watchExitLock tells the page) */
  exitLock: () => document.exitPointerLock?.(),
  /** Tell `page` (engine.page) when its engine's own code calls exitPointerLock, so Esc and a script's call can be told apart; undone on `signal` @param {any} p @param {AbortSignal} signal */
  watchExitLock(p, signal) {
    const exitLock = document.exitPointerLock;
    if (!exitLock) return;
    if (!lockers.size) {
      const own = Object.hasOwn(document, 'exitPointerLock');
      const wrapper = () => { if (patchOn('page-exit-pointer-lock')) for (const q of lockers) q._releasing = document.pointerLockElement === q.engine.renderer.domElement; return exitLock.call(document); };
      document.exitPointerLock = wrapper;
      /** @type {any} */ (lockers).unwrap = () => { if (document.exitPointerLock !== wrapper) return; if (own) document.exitPointerLock = exitLock; else delete document.exitPointerLock; };
    }
    lockers.add(p);
    signal.addEventListener('abort', () => { lockers.delete(p); if (!lockers.size) /** @type {any} */ (lockers).unwrap(); });
  },
  /** The fullscreen element, or null @returns {any} */
  fullscreenElement: () => document.fullscreenElement ?? null,
  /** Whether fullscreen is allowed by the host page @returns {boolean} */
  canFullscreen: () => typeof document !== 'undefined' && !!document.fullscreenEnabled,
  /** What goes fullscreen: the canvas's parent (it also holds the UI root), the whole page when that is <body> @param {any} canvas */
  fullscreenTarget(canvas) { const p = canvas.parentElement; return !p || p === document.body ? document.documentElement : p; },
  /** Enter fullscreen on `el`: resolves to null when it worked, else the reason it did not (engine.page.fullscreenError) @param {any} el @returns {Promise<string | null>} */
  async enterFullscreen(el) {
    if (!document.fullscreenEnabled || typeof el.requestFullscreen !== 'function') return 'fullscreen is not allowed here (an iframe without allow="fullscreen", or a browser without the Fullscreen API)';
    try { await el.requestFullscreen({ navigationUI: 'hide' }); return null; } catch (err) { return String(/** @type {any} */ (err)?.message ?? err); }   // silent by design: a refused fullscreen leaves the game as it was
  },
  /** @returns {Promise<void>} */
  exitFullscreen: () => document.exitFullscreen(),
};

/** Browser's drawing surface: the window, the display scale, media queries, the canvas box */
const surface = {
  /** The window's size in CSS pixels, at least 1 each @returns {{ w: number, h: number }} */
  size: () => ({ w: innerWidth || 1, h: innerHeight || 1 }),
  /** Device pixels per CSS pixel @returns {number} */
  ratio: () => devicePixelRatio || 1,
  /** Does the media query match (false where there is no such thing) @param {string} query @returns {boolean} */
  matches: query => typeof matchMedia === 'function' && matchMedia(query).matches,
  /** A live media query: { matches, onChange(fn, { once, signal }) } or null @param {string} query @returns {{ matches: boolean, onChange: (fn: () => void, opts?: { once?: boolean, signal?: AbortSignal }) => void } | null} */
  media(query) {
    if (typeof matchMedia !== 'function') return null;
    const m = matchMedia(query);
    return { get matches() { return m.matches; }, onChange: (fn, opts) => m.addEventListener('change', fn, opts) };
  },
  /** Is `el` the page's <body> @param {any} el @returns {boolean} */
  isPageBody: el => el === document.body,
  /** The CSS position of an element ('fixed' or the like) @param {any} el @returns {string} */
  position: el => getComputedStyle(el).position,
  /** The window resized @param {any} fn @param {AbortSignal} signal */
  onResize: (fn, signal) => addEventListener('resize', fn, { signal }),
  /** The canvas's own box changed: fn(entry) with the device-pixel box where the browser has it; stops on `signal` @param {any} el @param {any} fn @param {AbortSignal} signal */
  observe(el, fn, signal) {
    if (typeof ResizeObserver !== 'function') return;
    const ro = new ResizeObserver(([entry]) => fn(entry));
    try { ro.observe(el, { box: 'device-pixel-content-box' }); } catch { ro.observe(el); }   // Safari rejects the box name
    signal.addEventListener('abort', () => ro.disconnect());
  },
  /** The element at CSS viewport (x, y), or null @param {number} x @param {number} y @returns {any} */
  elementAt: (x, y) => typeof document.elementFromPoint === 'function' ? document.elementFromPoint(x, y) : null,
};

/**
 * The player-machine cache of generated outputs (core/gen/localCache.js): one Cache Storage cache per page path, files by id. quota() is navigator.storage.estimate(): Cache Storage
 * and the saves' IndexedDB share one origin quota, so the cache looks before every write. null where the browser has no Cache Storage.
 */
const cacheStore = (() => {
  let storage;
  try { storage = globalThis.caches; } catch { return null; }   // sandboxed documents can reject access to the getter
  if (!storage || !globalThis.location) return null;
  const name = 'threedog-gen:' + location.pathname, at = id => '/__threedog-gen/' + id;
  const open = () => storage.open(name);
  return {
    get: async id => { const r = await (await open()).match(at(id)); return r ? r.arrayBuffer() : null; },
    put: async (id, bytes) => { await (await open()).put(at(id), new Response(bytes)); },
    delete: async id => { await (await open()).delete(at(id)); },
    list: async () => (await (await open()).keys()).map(r => new URL(r.url).pathname.slice('/__threedog-gen/'.length)),
    quota: async () => { const e = await navigator.storage?.estimate?.(); return e?.quota ? { usage: e.usage ?? 0, quota: e.quota } : null; },
    persist: async () => (await navigator.storage?.persist?.()) ?? false,
  };
})();

export const browserHost = {
  /** Legacy raster brick GI volume manager for the browser host @param {any} engine */
  createGi: engine => new Gi(engine),
  /** The page's URL query (?threedog-headless, ?threedog-preset, the state keys) @returns {URLSearchParams} */
  params: () => new URLSearchParams(location.search),
  /** Replaces the page's query (a page that turns the words of its address into the forms the engine's URL state reads) @param {URLSearchParams} q */
  setParams: q => { const u = new URL(location.href); u.search = q.toString(); history.replaceState(null, '', u); },
  /** The page's address, what relative asset URLs resolve against @returns {string} */
  href: () => location.href,
  /** The player's language tag @returns {string} */
  language: () => globalThis.navigator?.language ?? 'en',
  /** Logical cores @returns {number} */
  cores: () => globalThis.navigator?.hardwareConcurrency || 2,
  /** The device's memory in GB (the browser reports at most 8 and none at all in some; 4 then) @returns {number} */
  memoryGB: () => Math.min(8, globalThis.navigator?.deviceMemory || 4),
  /**
   * The renderer the engine owns. No powerPreference on Windows: Chrome ignores it there and warns on every page load (crbug.com/369219127).
   * alpha left out keeps three's WebGPU default (a see-through canvas); false configures the canvas 'opaque' (the WebGL backends: start() in startup.js).
   * antialias stays off: MSAA belongs to the post chain's targets (render/PostFX.js), the canvas itself draws no samples.
   * reversedDepthBuffer: depth runs 1 at near to 0 at far in a float buffer, so precision stays relative to distance: two faces 1 m apart at 10 km still sort,
   * where the 0-1 fixed-point depth of a 20 km camera.far fights there. three does the rest (projection, depth compare, clear value, polygonOffset sign, shadow
   * bias sign, the depth -> view z helpers); a WebGL2 device without EXT_clip_control falls back to the plain buffer with three's own warning
   * forceWebGL: three's WebGL2 backend whatever the browser offers (tests that must not depend on the GPU)
   * @param {any} canvas @param {{ alpha?: boolean, forceWebGL?: boolean }} o
   */
  renderer(canvas, { alpha, forceWebGL } = {}) {
    const power = navigator.userAgent.includes('Windows') ? {} : { powerPreference: 'high-performance' };
    return new WebGPURenderer({ canvas, antialias: false, reversedDepthBuffer: true, ...power, ...(alpha != null && { alpha }), ...(forceWebGL && { forceWebGL }) });
  },
  /** The frame clock: request(fn) calls fn(now ms) once at the next frame and returns an id for cancel */
  frames: { request: fn => requestAnimationFrame(fn), cancel: id => cancelAnimationFrame(id) },
  /** Deliver the host's events, once per frame at its start: the page's events arrive by themselves, so nothing to do */
  poll: () => {},
  /** Show the frame just drawn, after the afterRender hooks: the compositor does it by itself when the task ends */
  present: () => {},
  /** A core step (render, stream, a cleanup) threw and the engine carries on: the host may tell the player or stop. The browser has nothing to add: the console line is the report @param {any} err @param {string} key */
  reportSoft: () => {},
  /** Whether the engine may change the render scale by frame cost (core/scene/adaptive.js). The browser can: the canvas resolution is the engine's @returns {boolean} */
  canAdaptResolution: () => true,
  /** A Promise while the host cannot draw yet (a render pipeline still being prepared): that frame is not drawn. The browser always can @returns {Promise<void> | null} */
  drawReady: () => null,
  /** Resolves once the GPU has run everything submitted so far (start() waits after the hidden warm-up frame): WebGPU's queue; the WebGL2 backend has no device to wait for
   *  @param {any} engine @returns {Promise<void> | null} */
  gpuIdle: engine => engine.renderer.backend.device?.queue.onSubmittedWorkDone() ?? null,
  /** The WebGPU entry point (navigator.gpu), or undefined @returns {any} */
  gpu: () => globalThis.navigator?.gpu,
  /** Initialize the renderer, detect the device's preset, and load { module } UI parts during start() @param {any} engine @returns {Promise<void>} */
  async boot(engine) {
    await engine._startRenderer();
    if (engine.ui?._loadModules) {
      await engine.ui._loadModules((mod, exp = 'default') => import(/* @vite-ignore */ new URL(mod, engine.host.href()).href).then(m => m[exp]));
    }
  },
  /** Optional async pipeline preparation after world build and before shader compile @param {any} _engine @returns {Promise<void>} */
  prepare: async _engine => {},
  /** Render one main-camera frame (target null = screen, else RenderTarget) @param {any} engine @param {number} dt @param {any} [target] */
  render: (engine, dt, target = null) => engine.gfx.post.render(dt, target),
  surface,
  page,
  /** The input devices: keyboard and mouse / touch listeners (the input's device layer, core/input/Input.js), and the gamepads, polled each frame */
  devices: {
    bind(input, canvas, signal) {
      input.touch = surface.matches('(pointer: coarse)');
      bindKeyboard(input, canvas, signal);
      bindPointer(input, canvas, signal);
    },
    /** @returns {any} the connected gamepads, or undefined where there are none */
    pads: () => navigator.getGamepads?.(),
  },
  /** A new AudioContext, or null where the browser has none @returns {any} */
  audioContext() { const AC = window.AudioContext || window.webkitAudioContext; return AC ? new AC() : null; },
  /** The save storage backend (IndexedDB per game, localStorage when that is refused; shared by the game's tabs) @param {string} name @param {string} prefix */
  saveStore: (name, prefix) => new SaveStore(name, prefix),
  /** Cross-tab save-slot change notifications, or null where BroadcastChannel is unavailable @param {string} name */
  broadcastChannel: name => (typeof BroadcastChannel === 'function' ? new BroadcastChannel(name) : null),
  /** Small settings storage (localStorage) or null where it is blocked; getItem / setItem / removeItem may still throw @returns {Storage | null} */
  storage() { try { return localStorage; } catch { return null; } },
  /** Download a file the player asked to export: the browser's save dialog @param {Blob} blob @param {string} name */
  download(blob, name) {
    const a = document.createElement('a'), url = URL.createObjectURL(blob);
    a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);   // presentation: release only after the browser has started the download
  },
  /** Open a file picker for a save file; resolves null when cancelled @returns {Promise<File | null>} */
  pickFile() {
    return new Promise(res => {
      const input = document.createElement('input');
      input.type = 'file'; input.accept = '.json,application/json';
      input.onchange = () => res(input.files?.[0] ?? null);
      input.oncancel = () => res(null);
      input.click();
    });
  },
  /** Fonts: make(family, data, descriptors) loads a face; add(face) puts it in the page's font set (the face's `release()` takes it out again) @type {{ make(family: string, data: ArrayBuffer, desc: any): Promise<any>, add(face: any): void }} */
  fonts: {
    async make(family, data, desc) { const face = new FontFace(family, data, { display: 'swap', ...desc }); await face.load(); return face; },
    add(face) { document.fonts.add(face); face.release = () => document.fonts.delete(face); },
  },
  /** Dev server only: make the engine findable from the console and the dev bridge when main.js forgot to @param {any} engine */
  expose(engine) { if (typeof window !== 'undefined' && !window.engine) window.engine = engine; },
  /** The player-machine cache for generated outputs: get / put / delete files by id, quota() as { usage, quota } (null: no shared quota), persist(); null where there is no such storage */
  cacheStore,
  /** Read something by URL (assets, grids, the baked index) @param {any} url @param {any} [init] */
  fetch: (url, init) => fetch(url, init),
  /** Decode image bytes (PNG/JPEG/WebP) to RGBA8 pixels @param {Uint8Array} bytes @returns {Promise<{ samples: Uint8ClampedArray | Uint8Array, width: number, height: number }>} */
  async decodeImage(bytes) {
    const bmp = await createImageBitmap(new Blob([bytes]));
    try {
      const c = new OffscreenCanvas(bmp.width, bmp.height), g = c.getContext('2d');
      g.drawImage(bmp, 0, 0);
      return { samples: g.getImageData(0, 0, bmp.width, bmp.height).data, width: bmp.width, height: bmp.height };
    } finally { bmp.close(); }
  },
  /** The screen UI's root: one DOM element beside the canvas. create() makes engine.ui; dress() runs once the picture and services exist (theme, core parts, loading screen) */
  ui: {
    /** @param {any} engine @param {any} opts */
    create: (engine, opts) => new UIParts(engine, opts, createBrowserUI(engine)),
    /** Fade the screen to `to` (0 clear .. 1 covered); resolves when done @type {typeof fadeBrowserScreen} */
    fadeScreen: fadeBrowserScreen,
    createWindow: makeBrowserWindow,
    /** @param {any} engine @param {any} opts @returns {any} the theme's style handle (removed on dispose) */
    dress(engine, opts) { const style = applyUITheme(engine, opts); defineCoreParts(engine); engine.ui.get('loading')?.show({}); return style; },
  },
};
