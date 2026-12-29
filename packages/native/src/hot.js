// Hot reload coordinator: system module swap preserving data world columns,
// isolated data layout changes through the same state replacement turn as saves,
// transactional TSL shader/material swap (compile-scope offscreen verification, exact slot recheck, reverse rollback),
// generator kinds (picture/gen and the project files they import) swapped through engine.gen.hot,
// and extension-dispatched asset hot reload: PNG textures, and models (.glb/.gltf/.fbx/.obj) with the images beside them.
import { randomUUID } from 'node:crypto';
import { watch, existsSync, readFileSync, realpathSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isAsyncFunction } from 'node:util/types';
import * as THREE from 'three/webgpu';
import { decodeImage } from '../../tools/lib/image.mjs';
import { codedError } from '../../engine/core/base/errorHints.js';
import { isThenable, syncOnly } from '../../engine/core/base/validate.js';
import { keyMaker, genModules, kindHashes, changedKeys, fileInputHashes, fileInputPaths } from '../../tools/vite/vite-threedog-cache.js';
import { genUrl } from './three-src-hooks.mjs';
import { importHotSource, invalidateScreen } from './host/devBridge.js';
import { responseSource } from '../../engine/render/terms.js';
import { collectMaterialSlots, prepareMaterialSlots, verifyMaterialCandidate, commitMaterialSlots } from './hotMaterialVerify.js';

// shortcut: 30ms per-file debounce for Windows fs.watch duplicate events; upgrade if high-frequency atomic renames drop events.
const DEBOUNCE_MS = 30;
let genVersion = 0;   // numeric ?v= is propagated to helper imports by three-src-hooks, including across reopen

// Node caches successful and failed imports for the process, beyond a coordinator's lifetime.
// Per-path request IDs only order competing edits. Give each import its own cache key.
const hotUrl = abs => pathToFileURL(abs).href + '?threedogHot=' + randomUUID();
const handlesOf = result => Array.isArray(result) ? result : result ? [result] : [];

export class NativeHot {
  constructor(engine, root = process.cwd()) {
    this._root = root;
    this.engine = engine;
    this._watchers = [];
    this._moduleRequests = new Map();
    this._failedInstalls = new Set();
    this._modules = new Map();        // absPath -> { handles, version, mod }
    this._editingSystems = false;
    this._materials = new Map();      // absPath -> { material, version }
    this._materialReqIds = new Map(); // absPath -> monotonic requestId allocated before await import
    this._textures = new Map();       // absPath -> THREE.DataTexture
    this._textureRequests = new Map();
    this._pending = [];               // queue items: { task, state, settled, resolve, reject }
    this._scheduleTimer = null;
    this._draining = null;
    this._closed = false;
    this._timers = new Map();
    this._listeners = new Set();
    this._waiters = new Set();
    this.lastSwap = null;
    this._gen = null;                 // current generator subscription and hashes of the last applied inputs

    // Extension dispatch table (NcDevWatch.h kind-table style).
    this._handlers = new Map([
      ['.js', p => this._onScriptChange(p)],
      ['.mjs', p => this._onScriptChange(p)],
      ['.ts', () => this._reloadGen()],
      ...['.png', '.jpg', '.jpeg', '.webp', '.ktx2', '.bin', '.mtl'].map(ext => [ext, p => this._onAssetInput(p)]),
      ['.glb', p => this._reloadModel(p)],
      ['.gltf', p => this._reloadModel(p)],
      ['.fbx', p => this._reloadModel(p)],   // same path: assets.reload() reads the raw file (legacy.js) and bakes it
      ['.obj', p => this._reloadModel(p)],
    ]);
  }

  /** Register a custom hot-reload handler for a file extension (e.g. '.json', '.wgsl'). */
  register(ext, handler) {
    this._assertOpen();
    this._handlers.set(ext.toLowerCase(), handler);
  }

  /** Subscribe to completed hot-swap events. Returns { remove() }. */
  onSwap(fn) {
    this._assertOpen();
    this._listeners.add(fn);
    return { remove: () => { this._listeners.delete(fn); } };
  }

  /** Resolve on the next completed swap (optionally filtered by kind). Settles exactly once on match, timeout, or close(). */
  waitForSwap(kind = null, timeoutMs = 5000) {
    if (this._closed) return Promise.reject(codedError('native-hot-closed', 'hot reload coordinator is closed'));
    return new Promise((res, rej) => {
      let done = false;
      const cleanup = () => {
        clearTimeout(timer);
        sub.remove();
        this._waiters.delete(waiter);
      };
      const waiter = {
        resolve: ev => {
          if (done) return;
          done = true;
          cleanup();
          res(ev);
        },
        reject: err => {
          if (done) return;
          done = true;
          cleanup();
          rej(err);
        },
      };
      const timer = setTimeout(() => {
        waiter.reject(new Error(`hot.waitForSwap(${kind || '*'}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const sub = this.onSwap(ev => {
        if (kind && ev.kind !== kind) return;
        waiter.resolve(ev);
      });
      this._waiters.add(waiter);
    });
  }

  /** Emit swap event while isolating listener exceptions from the already-committed swap transaction. */
  _emit(ev) {
    invalidateScreen(this.engine);
    this.lastSwap = ev;
    for (const fn of [...this._listeners]) {
      if (this._closed) break;
      try { fn(ev); }
      catch (err) { console.error('[hot] onSwap listener error:', err); }
    }
  }

  // Node and Windows may spell the same script differently. A watcher, the
  // loader and an explicit RPC must all find its original handles and request IDs.
  _scriptPath(filePath) {
    const abs = resolve(filePath);
    return existsSync(abs) ? realpathSync.native(abs) : abs;
  }

  _assertOpen() {
    if (this._closed) throw codedError('native-hot-closed', 'hot reload coordinator is closed');
  }

  // Allocate before the first await. Check again at the point a candidate can become visible.
  _request(ids, abs) {
    this._assertOpen();
    const next = (ids.get(abs) ?? 0) + 1;
    ids.set(abs, next);
    return next;
  }

  async _importSystem(abs) {
    const id = this._request(this._moduleRequests, abs);
    const { mod, source } = await importHotSource(hotUrl(abs));
    if (this._closed || this._moduleRequests.get(abs) !== id) throw Error('System reload closed or superseded: ' + abs);
    if (typeof mod.install !== 'function') {
      throw codedError('native-hot-module', `hot.loadModule('${abs}') must export function install(engine)`);
    }
    // A data layout edit surrounds a synchronous install. Reject a
    // declared async callback before removing the previous working handles.
    if (isAsyncFunction(mod.install)) {
      throw codedError('native-hot-module', `hot.loadModule('${abs}') requires a synchronous install(engine). Await preparation at module scope.`);
    }
    return { mod, id, source };
  }

  // Try every handle once even if a sibling throws. A malformed async handle
  // must never escape as an unhandled rejection or become an active system.
  _retire(handles) {
    let first;
    for (const h of new Set(handles)) {
      try {
        if (isThenable(h)) {
          Promise.resolve(h).then(result => this._retire(handlesOf(result)))
            .catch(err => console.error('[hot] asynchronous install failed:', err))
            .finally(() => invalidateScreen(this.engine));
        } else {
          const result = h?.remove?.();
          if (isThenable(result)) {
            Promise.resolve(result).catch(err => console.error('[hot] asynchronous remove failed:', err))
              .finally(() => invalidateScreen(this.engine));
            syncOnly(result, 'hot module remove()', true);
          }
        }
      } catch (err) { first ??= err; }
    }
    if (first) throw first;
  }

  _retireModules() {
    const handles = [...this._modules.values()].flatMap(entry => entry.handles);
    this._modules.clear();
    this._retire(handles);
  }

  // A failed import is harmless. Once game code starts running, no source
  // hash can prove it left no effects, even after a later successful retry.
  async _applySystem(abs, { mod, id, source }, started) {
    const check = () => {
      if (this._closed || this.engine._runtime?.closed || this.engine.signal?.aborted)
        throw codedError('native-hot-closed', 'Hot reload closed during system replacement');
      if (this._moduleRequests.get(abs) !== id) throw Error('System reload superseded: ' + abs);
    };
    const prev = this._modules.get(abs);
    const version = (prev?.version ?? 0) + 1;
    let handles;
    const replace = retired => {
      check();
      invalidateScreen(this.engine);
      this._editingSystems = !!retired;
      try {
        if (prev) {
          const old = prev.handles;
          prev.handles = [];
          this._retire(old);
          check();
        }
        handles = handlesOf(mod.install(this.engine));
        syncOnly(handles.find(isThenable), 'hot module install(engine)', true);
        check();
        this._modules.set(abs, { handles, version, mod, source });
      } catch (err) {
        if (handles) {
          try { this._retire(handles); } catch (cause) { console.error('[hot] rollback failed:', cause); }
        }
        // The data world restores only its own suspended system handles.
        if (prev && retired) prev.handles = [...retired.keys()];
        if (!this._closed) {
          this._failedInstalls.add(abs);
          this._lastInstallFailure = { file: abs, message: String(err?.message ?? err), action: 'restart' };
        }
        invalidateScreen(this.engine);
        throw err;
      } finally { this._editingSystems = false; }
    };
    let schema = false;
    if (this.engine._runtime?.editSystems) {
      let result;
      try { result = await this.engine._runtime.editSystems(replace); }
      catch (err) {
        // Closing inside install/remove aborts the transaction. Retire the restored
        // systems after rollback, or the data world would bring them back.
        if (this._closed && this._modules.size) {
          try { this._retireModules(); } catch (cause) { console.error('[hot] rollback cleanup failed:', cause); }
        }
        throw err;
      }
      check();
      if (!result) throw codedError('native-hot-closed', 'System replacement cancelled');
      schema = result.schema;
    } else replace();
    if (started !== undefined) this._emit({
      kind: schema ? 'schema' : 'system', version, file: abs,
      ms: +(performance.now() - started).toFixed(2),
      entities: this.engine._runtime.entityCount?.() ?? 0,
    });
    return handles;
  }

  /** Load a system module exporting synchronous install(engine) and track its handles for hot reload. */
  async loadModule(filePath) {
    const abs = this._scriptPath(filePath);
    return this._applySystem(abs, await this._importSystem(abs));
  }

  _isLiveMaterial(mat) {
    return mat && (responseSource(mat) !== mat ||
      [...this._materials.values()].some(entry => entry.material === mat) || collectMaterialSlots(this.engine, mat).length > 0);
  }

  /** Load a TSL/material module exporting `createMaterial(engine)` and track it for shader hot reload. */
  async loadMaterial(filePath) {
    const abs = this._scriptPath(filePath);
    const reqId = this._request(this._materialReqIds, abs);
    const check = () => {
      if (this._closed) throw codedError('native-hot-closed', 'hot reload coordinator closed during loadMaterial');
      if (this._materialReqIds.get(abs) !== reqId) throw Error('Material load superseded: ' + abs);
    };
    const { mod, source } = await importHotSource(hotUrl(abs));
    check();
    if (typeof mod.createMaterial !== 'function') {
      throw codedError('native-hot-module', `hot.loadMaterial('${abs}') must export function createMaterial(engine)`);
    }
    const prev = this._materials.get(abs);
    const version = (prev?.version || 0) + 1;
    const mat = await mod.createMaterial(this.engine);
    try { check(); }
    catch (error) {
      if (!this._isLiveMaterial(mat)) mat?.dispose?.();
      throw error;
    }
    this._materials.set(abs, { material: mat, version, source });
    return mat;
  }

  /** Load an image file (PNG, JPEG, WebP...) into a THREE.DataTexture and track it for asset hot reload. */
  async loadTexture(filePath) {
    const abs = this._scriptPath(filePath), id = this._request(this._textureRequests, abs);
    const { width, height, data } = await decodeImage(readFileSync(abs));
    this._assertOpen();
    if (this._textureRequests.get(abs) !== id) throw Error('Texture load superseded: ' + abs);
    const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = true;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    this._textures.set(abs, tex);
    return tex;
  }

  /** Watch a directory (or array of directories) recursively with fs.watch and dispatch changes by extension. */
  watch(dir) {
    this._assertOpen();
    if (Array.isArray(dir)) {
      const handles = [];
      try { for (const d of dir) handles.push(this.watch(d)); }
      catch (err) { for (const h of handles) h.remove(); throw err; }
      return { remove: () => { for (const h of handles) h.remove(); } };
    }
    const absDir = resolve(dir);
    let active = true;
    const watcher = watch(absDir, { recursive: true }, (_eventType, filename) => {
      if (!filename || !active || this._closed) return;
      const abs = resolve(absDir, filename.toString());
      if (this._gen?.filePaths.has(abs.toLowerCase())) {   // a file a kind reads as an input
        clearTimeout(this._timers.get('gen-files'));
        this._timers.set('gen-files', setTimeout(() => {
          this._timers.delete('gen-files');
          if (active && !this._closed) this._reloadGen().catch(err => console.error('[hot] gen file reload failed:', err));
        }, DEBOUNCE_MS));
      }
      const handler = this._handlers.get(extname(abs).toLowerCase());
      if (!handler) return;
      clearTimeout(this._timers.get(abs));
      this._timers.set(abs, setTimeout(() => {
        this._timers.delete(abs);
        if (!active || this._closed) return;
        // a deleted file has nothing to load, but a deleted generator kind changes the set
        if (!existsSync(abs)) { if (this._gen && /\.(?:m?js|ts)$/i.test(abs)) this._reloadGen().catch(err => console.error(`[hot] reload failed for ${abs}:`, err)); return; }
        Promise.resolve().then(() => handler(abs)).catch(err => {
          console.error(`[hot] reload failed for ${abs}:`, err);
        });
      }, DEBOUNCE_MS));
    });
    this._watchers.push(watcher);
    return {
      remove: () => {
        active = false;
        watcher.close();
        const i = this._watchers.indexOf(watcher);
        if (i >= 0) this._watchers.splice(i, 1);
      },
    };
  }

  async _onScriptChange(filePath) {
    const abs = this._scriptPath(filePath);
    if (this._materials.has(abs)) {
      const result = await this._reloadMaterial(abs);
      if (!result.applied && result.reason !== 'superseded') console.warn('[hot] material unchanged:', abs, result.reason, result.detail ?? '');
      return result;
    }
    if (this._modules.has(abs)) return this._reloadSystemModule(abs);
    if (this._gen) return this._reloadGen();
  }

  /**
   * Watch a game folder for generator changes: a file in picture/gen or a project file one of them imports. Same rule as the vite plugin's hot update: only a changed code hash
   * (the file and what it imports) swaps, so a save that changes nothing a kind is made of does nothing. The swap is engine.gen.hot with the rebuilt virtual module's url;
   * emits { kind: 'gen', file, ms, swap } (swap: describe().gen.lastSwap). A dev native game gets this from createEngine.
   * @param {string} root the game folder (the one holding picture/gen)
   * @returns {{ remove: () => void } | null} null when the folder has no generator kinds
   */
  watchGen(root = this._root) {
    this._assertOpen();
    const abs = resolve(root), files = genModules(abs);
    if (!files.length) return null;
    const keyOf = keyMaker(abs);
    const state = { root: abs, keyOf, hashes: kindHashes(files, keyOf), fileHashes: fileInputHashes(abs, files, '.'),
      filePaths: this._inputPaths(abs, files), retryCode: false, retryInputs: false,
      remove: () => {
        handle.remove();
        if (this._gen === state) this._gen = null;
      } };
    const handle = this.watch(abs);
    this._gen?.remove();
    this._gen = state;
    return { remove: state.remove };
  }

  _inputPaths(root, files) {
    return new Set(fileInputPaths(files).map(p => resolve(root, p).toLowerCase()));
  }

  // Script and file changes share one queue. Compare against the last successful swap inside
  // it, so a duplicate event is cheap and saving the same bytes after a failure retries them.
  async _reloadGen() {
    const g = this._gen, gen = this.engine.gen;
    if (!g || !gen) return;
    // A generator mount can span several frames of jobs. Never make the frame's
    // swap queue (and flush) wait for work which needs the next frame.
    const run = async () => {
      try { await this.engine._tickInFlight; } catch { /* the loop reports tick errors */ }
      if (this._gen !== g || this.engine.gen !== gen) return;
      const t0 = performance.now(), files = genModules(g.root);
      const hashes = kindHashes(files, g.keyOf), fileHashes = fileInputHashes(g.root, files, '.');
      const codeChanged = g.retryCode || changedKeys(g.hashes, hashes).length > 0;
      const inputsChanged = g.retryInputs || changedKeys(g.fileHashes, fileHashes).length > 0;
      if (!codeChanged && !inputsChanged) return;
      // A partial swap can change live state even on failure. Retry a return to the original
      // bytes as well. Watch new file inputs if a failed generator is waiting for them.
      g.retryCode = codeChanged;
      g.retryInputs = inputsChanged;
      if (codeChanged) g.filePaths = this._inputPaths(g.root, files);
      const swap = codeChanged ? await gen.hot({ url: genUrl(g.root, ++genVersion), inputsChanged }) : await gen.filesChanged();
      if (this._gen !== g || this.engine.gen !== gen) return;
      if (Object.values(swap?.chunks ?? {}).some(c => c.failed))
        throw codedError('gen-kind', 'Generator refresh failed for one or more cells. Check the reported generator error and save again.');
      g.retryCode = g.retryInputs = false;
      g.hashes = hashes;
      g.fileHashes = fileHashes;
      this._emit({ kind: 'gen', file: g.root, ms: +(performance.now() - t0).toFixed(2), swap });
    };
    const next = (g.tail ?? Promise.resolve()).then(run);
    g.tail = next.catch(() => {});   // the caller owns the failure, the next save may retry
    return next;
  }

  async _reloadSystemModule(abs) {
    const started = performance.now();
    const candidate = await this._importSystem(abs);
    return this._enqueue(() => this._applySystem(abs, candidate, started));
  }

  /**
   * Transactional material hot reload:
   *   1. Monotonic per-path requestId allocated before await import (never reuses stale ESM URLs).
   *   2. Collects exact live slots without mutating the scene; rejects 0-target or unverifiable variants.
   *   3. Verifies candidate offscreen under NativeBackend compile scope (propagates device-lost, keeps shaderFaults clean).
   *   4. Queues ONLY the final synchronous commit, re-checking requestId/scene/deviceGen/slots and rolling back in reverse on throw.
   */
  async _reloadMaterial(abs, opts = {}) {
    const t0 = performance.now();
    const entry = this._materials.get(abs);
    if (!entry) return { applied: false, reason: 'untracked', replaced: 0 };
    const reqId = this._request(this._materialReqIds, abs);
    const expectedScene = this.engine.scene;
    const expectedDeviceGen = this.engine.renderer?.backend?.deviceGen ?? 0;
    const oldMat = entry.material;

    const staleReason = () => {
      if (this._closed) return 'closed';
      if (this._materials.get(abs) !== entry) return 'untracked';
      if (this._materialReqIds.get(abs) !== reqId) return 'superseded';
      if (this.engine.scene !== expectedScene) return 'scene-changed';
      if ((this.engine.renderer?.backend?.deviceGen ?? 0) !== expectedDeviceGen) return 'device-changed';
      if (entry.material !== oldMat) return 'entry-changed';
      return null;
    };


    const url = hotUrl(abs);
    const { mod, source } = typeof opts.importFn === 'function' ? { mod: await opts.importFn(url, reqId) } : await importHotSource(url);
    const afterImport = staleReason();
    if (afterImport) return { applied: false, reason: afterImport, replaced: 0, reqId };

    if (typeof mod?.createMaterial !== 'function') {
      throw codedError('native-hot-module', `hot reload '${abs}' material module must export function createMaterial(engine)`);
    }

    const slots = collectMaterialSlots(this.engine, oldMat);
    const rejected = (reason, extra = {}) => ({ applied: false, reason, replaced: 0, reqId, ...extra });
    if (!slots.length) return rejected('no-targets');

    const candidate = await mod.createMaterial(this.engine);
    // A factory may accidentally return a live local copy. It is borrowed, never a disposable draft.
    if (candidate !== oldMat && this._isLiveMaterial(candidate))
      return rejected('unverifiable-variant', { detail: 'createMaterial returned another live material. Return a fresh material.' });

    const swaps = new Map();
    let committed = false;
    try {
      const afterCreate = staleReason();
      if (afterCreate) return rejected(afterCreate);
      const detail = prepareMaterialSlots(this.engine, slots, oldMat, candidate, swaps);
      if (detail) return rejected('unverifiable-variant', { detail });

      if (candidate !== oldMat) candidate.needsUpdate = true;
      const verified = await verifyMaterialCandidate(this.engine, candidate, slots, reqId, opts.verify ?? null);
      const afterVerify = staleReason();
      if (afterVerify) return rejected(afterVerify);
      if (!verified.ok) return rejected(verified.reason, { faults: verified.faults });

      // Only the final synchronous recheck and swap run between frames.
      return await this._enqueue(() => {
        const beforeCommit = staleReason();
        if (beforeCommit) return rejected(beforeCommit);
        const outcome = commitMaterialSlots(this.engine, slots, oldMat);
        if (!outcome.ok) return rejected(outcome.reason);
        for (const swap of swaps.values()) swap.commit();
        entry.material = candidate;
        entry.source = source;
        entry.version += 1;
        committed = true;
        this._emit({
          kind: 'material', file: abs, ms: +(performance.now() - t0).toFixed(2),
          replaced: outcome.replaced, version: entry.version, reqId,
        });
        return { applied: true, reason: null, replaced: outcome.replaced, version: entry.version, reqId };
      });
    } catch (err) {
      if (err?.code === 'native-hot-closed') return rejected('closed');
      throw err;
    } finally {
      for (const swap of swaps.values()) {
        try { swap.dispose(committed); } catch { /* keep retiring other variants */ }
      }
      if (oldMat !== candidate) {
        const retired = committed ? oldMat : candidate;
        try { if (!this._isLiveMaterial(retired)) retired?.dispose?.(); } catch { /* best effort */ }
      }
    }
  }

  /** Standalone textures update in place. A model includes its external files in its bake key. */
  async _onAssetInput(abs) {
    await this._onTextureChange(this._scriptPath(abs));
    for (const source of this.engine.assets?.modelsUsingImage(abs) ?? []) await this._reloadModel(source);
  }

  /**
   * A model source changed. Stage 1: the raw file is read and swapped into every live copy in the next macrotask (under a second for ordinary models).
   * Stage 2: engine.assets bakes it in the worker and swaps the baked version in. Each stage emits { kind: 'model', stage: 'raw' | 'baked', file, ms, copies },
   * ms counted from the file change. Files that are not a loaded model's source (baked outputs written under a watched folder) are ignored.
   */
  async _reloadModel(abs, { force = false } = {}) {
    const assets = this.engine.assets, t0 = performance.now();
    if (!assets.recordOf(abs)) return;
    const defer = fn => this._enqueue(() => fn());
    const emit = stage => this._emit({ kind: 'model', stage, file: abs, ms: +(performance.now() - t0).toFixed(2), copies: assets.recordOf(abs)?.copies.size ?? 0 });
    await assets.reload(abs, { force, defer, onStage: emit });
  }

  async _onTextureChange(abs) {
    const tex = this._textures.get(abs);
    if (!tex) return;
    const t0 = performance.now(), id = this._request(this._textureRequests, abs);
    const { width, height, data } = await decodeImage(readFileSync(abs));
    if (this._textureRequests.get(abs) !== id) return;
    return this._enqueue(() => {
      if (this._textureRequests.get(abs) !== id || this._textures.get(abs) !== tex) return;
      tex.image = { data, width, height };
      tex.needsUpdate = true;
      this._emit({
        kind: 'texture',
        file: abs,
        width,
        height,
        ms: +(performance.now() - t0).toFixed(2),
      });
    });
  }

  /**
   * Queue a swap and schedule its serial application one macrotask later, after any in-flight tick ends.
   * Each queued item has an explicit lifecycle state and settles exactly once; an item error never drops subsequent items.
   */
  _enqueue(task) {
    if (this._closed) {
      return Promise.reject(codedError('native-hot-closed', 'hot reload coordinator is closed'));
    }
    let resolve, reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    const item = { task, state: 'queued', settled: false, resolve, reject };
    this._pending.push(item);
    this._scheduleDrain();
    return promise;
  }

  _scheduleDrain() {
    if (this._closed || this._draining || this._scheduleTimer !== null || !this._pending.length) return;
    this._scheduleTimer = setTimeout(() => {
      this._scheduleTimer = null;
      this._startDrain().catch(err => console.error('[hot] swap drain error:', err));
    }, 0);
  }

  _cancelDrainTimer() {
    if (this._scheduleTimer === null) return;
    clearTimeout(this._scheduleTimer);
    this._scheduleTimer = null;
  }

  _settleItem(item, ok, value) {
    if (item.settled) return;
    item.settled = true;
    if (ok) item.resolve(value);
    else item.reject(value);
  }

  async _startDrain() {
    if (this._draining) return this._draining;
    const drainPromise = (async () => {
      while (this._pending.length > 0) {
        if (this._closed) {
          this._cancelPending();
          break;
        }
        try { await this.engine._tickInFlight; } catch { /* tick errors are owned by loop */ }
        if (this._closed) {
          this._cancelPending();
          break;
        }
        const item = this._pending.shift();
        if (!item || item.settled) continue;
        item.state = 'running';
        try {
          const val = await item.task();
          item.state = 'done';
          this._settleItem(item, true, val);
        } catch (err) {
          item.state = 'failed';
          this._settleItem(item, false, err);
        }
      }
    })();
    this._draining = drainPromise;
    try {
      await drainPromise;
    } finally {
      if (this._draining === drainPromise) this._draining = null;
      this._scheduleDrain();
    }
  }

  _cancelPending() {
    const err = codedError('native-hot-closed', 'hot reload coordinator closed before queued swap ran');
    while (this._pending.length > 0) {
      const item = this._pending.shift();
      if (!item || item.settled) continue;
      item.state = 'cancelled';
      this._settleItem(item, false, err);
    }
  }

  /** Apply all currently queued swaps serially (each item error is isolated). Fast no-op when empty. */
  async flush() {
    this._cancelDrainTimer();
    if (this._draining) {
      await this._draining;
      if (this._pending.length === 0) return;
    }
    if (this._pending.length === 0) return;
    await this._startDrain();
  }

  /** Idempotent close: stops watchers/timers and settles every active waiter and queued item exactly once. */
  close() {
    if (this._closed) return;
    this._closed = true;
    this._cancelDrainTimer();
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    const closeErr = codedError('native-hot-closed', 'hot reload coordinator closed');
    for (const waiter of [...this._waiters]) waiter.reject(closeErr);
    this._waiters.clear();
    for (const w of this._watchers) w.close();
    this._watchers.length = 0;
    this._cancelPending();
    this._listeners.clear();
    this._moduleRequests.clear();
    this._failedInstalls.clear();
    this._lastInstallFailure = null;
    this._materialReqIds.clear();
    this._materials.clear();
    this._textureRequests.clear();
    this._textures.clear();
    this._gen = null;
    if (!this._editingSystems) this._retireModules();
  }
}
