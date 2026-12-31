import { nativeDaylight } from './picturePolicy.js';
// Native EngineHost implementation: wraps Node worker_threads, fs, SDL, node-web-audio-api, FsSaveStore, and NativeUI behind 3.x EngineHost.
import { createRequire } from 'node:module';
import { Worker as NodeWorker } from 'node:worker_threads';
import { resolveObjectURL } from 'node:buffer';
import { readFile, writeFile, mkdir, unlink, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { availableParallelism, cpus, totalmem } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { NativeGpuTimer } from './gpuTimer.js';
import { FsSaveStore, gameDir, enc, HOST_FILE } from './saveStoreFs.js';
import { native } from './addon.js';
import { codedError } from '../../engine/core/base/errorHints.js';
import { createNoopGi } from '../../engine/render/noopGi.js';
import { createNativeUIHost, makeFileStorage } from './uiBridge.js';
import { decodeImage as decodePngOrSharp } from '../../tools/lib/image.mjs';

// The sound library is a native .node: when it cannot load (missing VC runtime, a quarantined file) the engine still runs, without sound, and says so once
let awa = null, awaError = null;
const loadAudio = createRequire(import.meta.url);
/** a device whose clock stood still this long while 'running' is gone (unplugged, default device changed): reopen the default one */
const STALL_MS = 1500;

const HOOKS_URL = new URL('./three-src-hooks.mjs', import.meta.url).href;
// Bootstrap web-worker globals inside Node worker_threads before loading the target module.
const WORKER_ENTRY = `
import { register, createRequire } from 'node:module';
import { parentPort, workerData } from 'node:worker_threads';
register(workerData.hooksUrl, { data: { gameRoot: workerData.gameRoot } });
globalThis.self = globalThis;
globalThis.postMessage = (m, t) => parentPort.postMessage(m, t ?? []);
const msgListeners = new Set();
const msgRemovers = new Map();
let handler = null;
const early = [];
const deliver = d => {
  const ev = { data: d };
  const listeners = [...msgListeners];
  if (typeof handler === 'function') handler(ev);
  for (const fn of listeners) if (msgListeners.has(fn)) fn(ev);
};
// Let the module finish installing its listeners before replaying startup messages.
const drainEarly = () => {
  if (early.length) queueMicrotask(() => {
    while (early.length && (typeof handler === 'function' || msgListeners.size)) deliver(early.shift());
  });
};
Object.defineProperty(globalThis, 'onmessage', {
  configurable: true,
  get() { return handler; },
  set(f) {
    handler = f;
    if (typeof f === 'function') drainEarly();
  },
});
globalThis.addEventListener = (type, fn, opts) => {
  const o = typeof opts === 'boolean' ? {} : (opts || {});
  if (type !== 'message' || typeof fn !== 'function' || o.signal?.aborted || msgRemovers.has(fn)) return;
  const remove = () => {
    msgListeners.delete(wrap);
    msgRemovers.delete(fn);
    o.signal?.removeEventListener('abort', remove);
  };
  const wrap = o.once ? ev => { remove(); fn(ev); } : ev => fn(ev);
  msgRemovers.set(fn, remove);
  msgListeners.add(wrap);
  o.signal?.addEventListener('abort', remove, { once: true });
  drainEarly();
};
globalThis.removeEventListener = (type, fn) => {
  if (type !== 'message') return;
  msgRemovers.get(fn)?.();
};
parentPort.on('message', d => (typeof handler === 'function' || msgListeners.size ? deliver(d) : early.push(d)));
// a worker made from a Blob (three's KTX2Loader builds its transcoder worker so): Node's loader cannot import blob: URLs, so the blob's text is imported as a data: URL
if (workerData.blob) {   // an emscripten wrapper in a Blob (the basis transcoder) must see a web worker, not Node (it would call require / __dirname)
  Object.defineProperty(globalThis, 'process', { value: undefined, configurable: true });
  globalThis.importScripts = () => {};
  globalThis.location = { href: 'file:///' };
}
const target = workerData.blob ? 'data:text/javascript,' + encodeURIComponent(await workerData.blob.text()) : workerData.url;
await import(target);
`;

export class WebWorkerShim {
  static isNativeShim = true;
  /** the game folder (the one holding picture/gen): a worker's hooks need it to resolve virtual:threedog-gen, its own importer is engine code */
  static gameRoot = null;
  constructor(url) {
    const href = url instanceof URL ? url.href : String(url);
    this._listeners = { message: new Set(), error: new Set(), messageerror: new Set() };
    this._removers = { message: new Map(), error: new Map(), messageerror: new Map() };
    this._w = new NodeWorker(new URL('data:text/javascript,' + encodeURIComponent(WORKER_ENTRY)), {
      workerData: { url: href, blob: href.startsWith('blob:') ? resolveObjectURL(href) : null, hooksUrl: HOOKS_URL, gameRoot: WebWorkerShim.gameRoot },
    });
    const emit = (type, ev) => {
      const set = this._listeners[type], listeners = [...set];
      this['on' + type]?.(ev);
      for (const fn of listeners) if (set.has(fn)) fn(ev);
    };
    this._ended = false;
    const fail = e => {
      if (this._ended) return;
      this._ended = true;
      emit('error', { message: e.message || String(e), error: e, preventDefault() {} });
    };
    this._w.on('message', d => emit('message', { data: d }));
    this._w.on('error', fail);
    // A worker can exit without throwing, even with code zero. Notify the
    // lane once so it can retire the slot and recover outstanding tasks.
    this._w.on('exit', code => { if (!this._ended) fail(new Error('Worker exited unexpectedly (' + code + ')')); });
    this._w.on('messageerror', () => emit('messageerror', {}));
  }
  addEventListener(type, fn, opts) {
    const set = this._listeners[type], removers = this._removers[type];
    const o = typeof opts === 'boolean' ? {} : (opts || {});
    if (!set || !removers || typeof fn !== 'function' || o.signal?.aborted || removers.has(fn)) return;
    const remove = () => {
      set.delete(wrap);
      removers.delete(fn);
      o.signal?.removeEventListener('abort', remove);
    };
    const wrap = o.once ? ev => { remove(); fn(ev); } : ev => fn(ev);
    removers.set(fn, remove);
    set.add(wrap);
    o.signal?.addEventListener('abort', remove, { once: true });
  }
  removeEventListener(type, fn) {
    this._removers[type]?.get?.(fn)?.();
  }
  postMessage(m, transfer = []) { this._w.postMessage(m, transfer); }
  terminate() {
    this._ended = true;
    for (const removers of Object.values(this._removers)) for (const remove of removers.values()) remove();
    this.onmessage = this.onerror = this.onmessageerror = null;
    return this._w.terminate();
  }
}

/** Install WebWorkerShim once on globalThis.Worker so 3.x Threads runs real worker_threads. */
export function installWorkerShim(gameRoot = null) {
  WebWorkerShim.gameRoot = gameRoot;
  if (globalThis.Worker?.isNativeShim) return;
  globalThis.Worker = WebWorkerShim;
}


function addAbortListener(map, type, fn, opts) {
  if (opts?.signal?.aborted) return;
  let set = map.get(type);
  if (!set) map.set(type, set = new Set());
  set.add(fn);
  opts?.signal?.addEventListener('abort', () => set.delete(fn), { once: true });
}

/** Build the 3.x EngineHost backed by Node and native subsystems. */
export function createNativeHost(opts) {
  installWorkerShim(opts.devRoot || process.cwd());
  const baseDir = opts.devRoot || process.cwd();
  // A game-relative URL names a file under the game directory or, as the dev server and the build serve public/ at the root, under public/: the same URL reads the
  // same file on both runtimes (a baked lightmap at public/light/main/ is light/main/ to the game)
  const gameFile = raw => {
    if (/^file:/i.test(raw)) return fileURLToPath(raw);
    if (/^[a-zA-Z]:[\\/]/.test(raw)) return raw;
    const rel = raw.startsWith('/') ? raw.slice(1) : raw, own = resolve(baseDir, rel);
    if (existsSync(own)) return own;
    const pub = resolve(baseDir, 'public', rel);
    return existsSync(pub) ? pub : own;
  };
  const storageMap = makeFileStorage(join(gameDir(opts.gameName, opts.saveDir), HOST_FILE));
  const resizeListeners = new Set();
  const winListeners = new Map();
  const docListeners = new Map();
  const lockers = new Set();
  let lockedEl = null;
  // frame clock state: callbacks waiting on a timer, and whether present() ran since the callback before this one began (see frames.request)
  let nextFrameId = 0, presented = false, presentedLast = false;
  const timers = new Map();
  let audioCtx = null;   // the context audioContext() made, for closeAudio
  let watchTimer = null;
  // node-web-audio-api (web-audio-api-rs) does not reopen a lost output device: its clock just stops, so voices never end and the music never fades.
  // The graph is kept by the spec's setSinkId, so reopening the default device is enough; when that fails too the game goes on silent and the player is told once.
  const watchDevice = (ctx, unavailable, quiet) => {
    let lastTime = ctx.currentTime, lastMove = Date.now(), gaveUp = false;
    clearInterval(watchTimer);
    watchTimer = setInterval(() => {
      const t = ctx.currentTime, now = Date.now();
      if (t !== lastTime || ctx.state !== 'running') { lastTime = t; lastMove = now; return; }
      if (gaveUp || now - lastMove < STALL_MS) return;
      lastMove = now;
      Promise.resolve().then(() => ctx.setSinkId('')).catch(() =>
        ctx.setSinkId({ type: 'none' }).then(() => { gaveUp = true; unavailable(new Error('the sound device was lost')); }, () => { gaveUp = true; }));
    }, 500);
    watchTimer.unref();
  };
  let drawn = false;   // host.render drew the screen since the last present
  let minimized = false;   // the game window is minimised: the page is hidden as a browser tab is (page.visible), and the live loop draws nothing (core loop.js)
  const emitDoc = type => {
    const set = docListeners.get(type);
    if (set) for (const fn of [...set]) fn();
  };
  const onWindowBlur = () => {
    // Release pointer lock on focus loss so engine.page.pointerLocked never stays stale true.
    if (!opts.headless && lockedEl) {
      lockedEl = null;
      native.setRelativeMouse(false);
      emitDoc('pointerlockchange');
    }
  };
  const emitWin = (type, ev = {}) => {
    if (type === 'blur') onWindowBlur();
    const set = winListeners.get(type);
    if (set) for (const fn of [...set]) fn(ev);
  };
  if (!opts.headless && opts.renderer?.domElement) {
    // Only expose requestPointerLock in windowed mode so headless reports supported: false honestly.
    opts.renderer.domElement.requestPointerLock = () => {
      if (native.setRelativeMouse(true)) {
        lockedEl = opts.renderer.domElement;
        emitDoc('pointerlockchange');
        return Promise.resolve();
      }
      return Promise.reject(new Error('SDL_SetWindowRelativeMouseMode failed'));
    };
  }
  // the page's query: --query on the command line (bin/run.mjs), plus --play / --fresh; a page may replace it (host.setParams)
  let query = new URLSearchParams(opts.search || '');
  if (opts.argv?.includes('--play') && !query.has('play')) query.set('play', '1');
  if (opts.argv?.includes('--fresh') && !query.has('fresh')) query.set('fresh', '1');
  const uiHost = createNativeUIHost({ headless: opts.headless, devRoot: opts.devRoot, getSize: opts.getSize });

  return {
    nativeFrames: !!opts.nativeFrames,
    params: () => new URLSearchParams(query),
    setParams: q => { query = new URLSearchParams(q); },
    href: () => pathToFileURL(resolve(baseDir, 'index.html')).href,
    language: () => Intl.DateTimeFormat().resolvedOptions().locale || 'en',
    cores: () => availableParallelism?.() || cpus().length || 2,
    memoryGB: () => Math.min(8, Math.max(1, Math.round(totalmem() / 2 ** 30))),   // capped at 8 like a browser's report: the budget is a share of a game's memory, not of the whole machine
    renderer: () => opts.renderer,
    createGi: engine => {
      if (opts.services?.createGi) return opts.services.createGi(engine);
      // Native default retires legacy raster brick GI; unpacked dev/tests may still opt in lazily.
      const upgrade = process.env.THREEDOG_PACKED === '1'
        ? null
        : () => loadAudio(['..', '..', 'engine', 'render', 'gi.js'].join('/')).createGi(engine);
      return createNoopGi(engine, upgrade);
    },
    // the picture's size is the upscaler's render preset (Quality), not the renderer's pixel ratio: core's adaptive controller runs here with the host's own resolution step, and the settings row is left out
    canAdaptResolution: () => false,
    resolutionStep: () => opts.resolutionStep?.() ?? null,
    // whether the host's upscaler runs now (a card with neither DLSS nor FSR 3, or the upscaler method 'off', has none): describe().render.scale.upscaled says so
    hasUpscaler: () => !!opts.hasUpscaler?.(),
    gpuTimer: r => new NativeGpuTimer(r, opts.suspend),
    // a core step that failed softly (the draw, stream.update): the one exit judges it (faults.js)
    reportSoft: (err, key) => opts.onSoftError(err, key),
    // The real clock of the engine loop (core/engine/loop.js _loop). present() blocks until the display's refresh, so a presenting loop re-arms at once
    // (setImmediate); a loop that did not present (halted, window minimised, picture not ready) sleeps instead of spinning a core.
    // A throw that escapes the engine's own tick (host.poll, a device lost in present, an engine bug) lands in opts.onFrameError (faults.js tickFailed); a tick that returns is opts.onFrameOk.
    frames: {
      request(fn) {
        const id = ++nextFrameId;
        const run = () => {
          timers.delete(id);
          presentedLast = presented; presented = false;
          try { fn(performance.now()); opts.onFrameOk(); } catch (e) { opts.onFrameError(e); }
        };
        // shortcut: idle tick of 16 ms (halted or not presenting), upgrade to the display's refresh interval when a game needs a finer wake-up while halted
        timers.set(id, presentedLast ? { kind: 'immediate', h: setImmediate(run) } : { kind: 'timeout', h: setTimeout(run, 16) });
        return id;
      },
      cancel(id) {
        const t = timers.get(id);
        if (!t) return;
        timers.delete(id);
        if (t.kind === 'immediate') clearImmediate(t.h); else clearTimeout(t.h);
      },
    },
    gpu: () => undefined,
    // nothing left to wait for after the warm-up frame: DXC and pipeline creation run inside the backend's calls (NativeBackend createProgram / createRenderPipeline), not in a GPU process after them
    gpuIdle: () => null,
    ownsToneMapping: true,
    // Daylight for managed games and explicit requests. Neither a borrowed scene nor
    // an unlit/partial profile acquires a second light rig by accident.
    // The meter belongs to the host, not to the copyable renderProfile options.
    daylight: { ...nativeDaylight(), meter: { keepBright: 0.65, maxLift: 1.5 } },
    createAssets: opts.createAssets,
    prepareSceneSwap: opts.prepareSceneSwap,
    prepareCameraSwap: opts.prepareCameraSwap,
    acceptScene: opts.acceptScene,
    acceptCamera: opts.acceptCamera,
    services: opts.services,
    shutdown: opts.onShutdown,
    // Loading WebAudio and opening the physical device are synchronous. Pay that
    // cost during startup, before SDL dispatches the first input. Audio._init
    // still owns the graph and audio:ready. Leave injected factories lazy.
    async boot(engine) {
      if (opts.headless || !opts.services?.audio || opts.audioContext) return opts.onBoot(engine);
      const start = performance.now();
      this.audioContext();
      const audioOutput = Math.round(performance.now() - start);
      const steps = await opts.onBoot(engine);
      return { ...steps, audioOutput };
    },
    prepare: opts.onPrepare,
    // events of the window: SDL events, resize, the UI bridge's own poll; once per frame cycle, also while halted (opts.poll is engine.js's)
    poll: () => opts.poll(),
    // the picture is not ready while the quality pipeline still prepares (opts.drawReady): that frame is not drawn, fixed steps go on
    drawReady: () => opts.drawReady(),
    // draws only; present() below shows it
    render(engine, dt, target) {
      opts.render(engine, dt, target);
      if (target === null) drawn = true;
    },
    // after the afterRender hooks: shows the frame render() drew (blocks for the display's vsync, which core keeps out of the CPU time). Headless: nothing to show
    present() {
      if (!drawn) return;
      drawn = false;
      if (opts.headless) return;
      opts.present();
      presented = true;
    },
    surface: {
      size: () => ({ w: opts.getSize().width || 1, h: opts.getSize().height || 1 }),
      ratio: () => 1,
      matches: () => false,
      media: () => null,
      isPageBody: () => false,
      position: () => 'static',
      onResize(fn, signal) {
        resizeListeners.add(fn);
        signal?.addEventListener('abort', () => resizeListeners.delete(fn), { once: true });
      },
      observe() {},
      elementAt: () => null,
    },
    page: {
      visible: () => !minimized,
      listen: (type, fn, o) => {
        if (o?.signal?.aborted) return;
        addAbortListener(winListeners, type, fn, o);
        if (type === 'unhandledrejection') {
          // Forward Node rejections scoped to signal so watchRejections sees them without leaking listeners across disposes.
          const onRej = reason => fn({ reason });
          process.on('unhandledRejection', onRej);
          o?.signal?.addEventListener('abort', () => process.off('unhandledRejection', onRej), { once: true });
        }
      },
      listenDoc: (type, fn, o) => addAbortListener(docListeners, type, fn, o),
      lockElement: () => (!opts.headless && native.isRelativeMouse()) ? lockedEl : (lockedEl = null),
      exitLock(byUser = false) {
        if (!opts.headless && lockedEl) {
          // Only engine-initiated releases set _releasing so Escape unlocks open the pause/settings menu.
          if (!byUser) for (const p of lockers) p._releasing = lockedEl === p.engine.renderer.domElement;
          lockedEl = null;
          native.setRelativeMouse(false);
          emitDoc('pointerlockchange');
        }
      },
      watchExitLock(p, signal) {
        lockers.add(p);
        signal?.addEventListener('abort', () => lockers.delete(p), { once: true });
      },
      canFullscreen: () => !opts.headless,
      fullscreenElement: () => (!opts.headless && native.isFullscreen()) ? opts.renderer.domElement : null,
      fullscreenTarget: c => c,
      enterFullscreen: async () => {
        if (opts.headless) return 'headless has no window';
        const ok = native.setFullscreen(true);
        if (ok) emitDoc('fullscreenchange');
        return ok ? undefined : 'SDL_SetWindowFullscreen failed';
      },
      exitFullscreen: async () => {
        if (!opts.headless && native.setFullscreen(false)) emitDoc('fullscreenchange');
      },
    },
    devices: {
      bind(inp, _canvas, signal) { opts.sdl.attach(inp, signal); inp.touch = false; },
      pads: () => opts.sdl.pads(),
    },
    // The one WebAudio of the engine (core/audio) runs on node-web-audio-api. headless: the 'none' sink (no sound card touched, nothing to fault);
    // a window: the real device, and when there is none the game runs on a 'none' sink too (time, music rules and onended still go) with one fault told.
    // shortcut: native decodes a long music track whole (a 4 min ogg: ~300 ms wall, but the library decodes off the JS thread: ~1 ms stall), and the decoded PCM stays resident (~21 MB per minute); a worker decode was measured and is worse (main thread must rebuild the AudioBuffer, 17-21 ms stall). Upgrade to a host.audioStream through node-web-audio-api's MediaElement binding when upstream issue #91 ships
    audioContext() {
      if (audioCtx && audioCtx.state !== 'closed' && !opts.audioContext) return audioCtx;
      if (!awa && !awaError && !opts.audioContext) {
        try { awa = loadAudio('node-web-audio-api'); } catch (err) { awaError = err; }
      }
      const quiet = () => awa ? new awa.AudioContext({ sinkId: { type: 'none' } }) : null;
      const unavailable = err => opts.onAudioUnavailable?.(codedError('native-audio-unavailable', `no usable sound device (${String(err?.message ?? err).split(String.fromCharCode(10))[0]})`));
      try {
        if (opts.audioContext) audioCtx = opts.audioContext();
        else if (!awa) throw awaError;
        else audioCtx = new awa.AudioContext(opts.headless ? { sinkId: { type: 'none' } } : { latencyHint: 'interactive' });
      } catch (err) {
        unavailable(err);
        try { audioCtx = quiet(); } catch { audioCtx = null; }
      }
      if (audioCtx) watchDevice(audioCtx, unavailable, quiet);
      return audioCtx;
    },
    // An open AudioContext keeps the Node process alive: engine.dispose awaits this after Audio.dispose so shutdown never finishes before audio closes (F-048).
    closeAudio() {
      clearInterval(watchTimer);
      watchTimer = null;
      const ctx = audioCtx;
      audioCtx = null;
      return ctx ? Promise.resolve().then(() => ctx.close()).catch(() => {}) : Promise.resolve();
    },
    saveStore: () => new FsSaveStore(opts.gameName, { dir: opts.saveDir, ...opts.storeOpts }),   // HOST_FILE beside the saves is never a slot (slotStem)
    storage: () => storageMap,
    // generated outputs cached on this machine (core/gen/localCache.js): plain files beside the saves; a file is not a shared browser quota, so quota() is null and only the cache's byte cap applies
    cacheStore: (() => {
      const dir = join(gameDir(opts.gameName, opts.saveDir), 'gen-cache');
      return {
        async get(id) { try { const b = await readFile(join(dir, enc(id))); return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength); } catch { return null; } },
        async put(id, bytes) { await mkdir(dir, { recursive: true }); await writeFile(join(dir, enc(id)), new Uint8Array(bytes)); },
        async delete(id) { await unlink(join(dir, enc(id))).catch(() => {}); },
        async list() { try { return (await readdir(dir)).map(decodeURIComponent); } catch { return []; } },
        quota: async () => null,
        persist: async () => true,
      };
    })(),
    download() {},
    pickFile: async () => null,
    fonts: {
      make: async family => ({ family, release() {} }),
      add(face) { face.release ??= () => {}; },
    },
    expose(engine) { if (!globalThis.engine) globalThis.engine = engine; },
    _unexpose(engine) { if (globalThis.engine === engine) delete globalThis.engine; },
    async fetch(url, init) {
      const raw = url instanceof URL ? url.href : String(url);
      if (/^(https?|data|blob):/i.test(raw)) return globalThis.fetch(url, init);
      const signal = init?.signal ?? undefined;
      signal?.throwIfAborted();
      const filePath = gameFile(raw);
      try {
        const bytes = await readFile(filePath, { signal });
        signal?.throwIfAborted();
        return new Response(bytes, { status: 200 });
      } catch (err) {
        signal?.throwIfAborted();
        if (err?.code === 'ENOENT') return new Response(null, { status: 404 });
        throw err;
      }
    },
    /** Whether a game file is there, by the URL fetch reads it with (the browser has no such call: its build decides, see EngineHost.hasFile) */
    hasFile: url => existsSync(gameFile(String(url))),
    async decodeImage(bytes) {
      const { width, height, data } = await decodePngOrSharp(bytes);
      return { samples: data, data, width, height };
    },
    ui: uiHost,
    _emitResize() { for (const fn of resizeListeners) fn(); },
    /** The game window was minimised (true) or shown again (false): engine.page reads it as the tab being hidden or shown (engine.js poll) */
    _setMinimized(m) {
      if (m === minimized) return;
      minimized = m;
      emitDoc('visibilitychange');
    },
    _emitWin: emitWin,
    _onWindowBlur: onWindowBlur,
  };
}
