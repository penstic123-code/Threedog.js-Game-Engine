// Hot reload coordinator: system module swap preserving data world columns,
// schema-change save->reset->restore fallback (through engine.saves' StateReplace, the one turn queue),
// TSL shader/material swap (disposing old material so pipelines don't leak),
// generator kinds (picture/gen and the project files they import) swapped through engine.gen.hot,
// and extension-dispatched asset hot reload: PNG textures, and models (.glb/.gltf/.fbx/.obj) with the images beside them (two-stage swap, see _reloadModel).
import { watch, existsSync, readFileSync } from 'node:fs';
import { resolve, extname } from 'node:path';
import { pathToFileURL } from 'node:url';
import * as THREE from 'three/webgpu';
import { decodeImage } from '../../tools/lib/image.mjs';
import { codedError } from '../../engine/core/base/errorHints.js';
import { keyMaker, genModules, kindHashes, changedKeys, fileInputHashes, fileInputPaths } from '../../tools/vite/vite-threedog-cache.js';
import { genUrl } from './three-src-hooks.mjs';

// shortcut: 30ms per-file debounce for Windows fs.watch duplicate events; upgrade if high-frequency atomic renames drop events.
const DEBOUNCE_MS = 30;

export class NativeHot {
  constructor(engine) {
    this.engine = engine;
    this._watchers = [];
    this._modules = new Map();    // absPath -> { handles, version, mod }
    this._materials = new Map();  // absPath -> { material, version }
    this._textures = new Map();   // absPath -> THREE.DataTexture
    this._pending = [];
    this._scheduled = false;
    this._timers = new Map();
    this._listeners = new Set();
    this._waiters = new Set();
    this.lastSwap = null;
    this._gen = null;             // { root, keyOf, hashes, version } once watchGen has run

    // Extension dispatch table (NcDevWatch.h kind-table style).
    this._handlers = new Map([
      ['.js', p => this._onScriptChange(p)],
      ['.mjs', p => this._onScriptChange(p)],
      ['.png', p => this._onImageChange(p)],
      ['.jpg', p => this._onImageChange(p)],
      ['.jpeg', p => this._onImageChange(p)],
      ['.glb', p => this._reloadModel(p)],
      ['.gltf', p => this._reloadModel(p)],
      ['.fbx', p => this._reloadModel(p)],   // same path: assets.reload() reads the raw file (legacy.js) and bakes it
      ['.obj', p => this._reloadModel(p)],
    ]);
  }

  /** Register a custom hot-reload handler for a file extension (e.g. '.json', '.wgsl'). */
  register(ext, handler) {
    this._handlers.set(ext.toLowerCase(), handler);
  }

  /** Subscribe to completed hot-swap events. Returns { remove() }. */
  onSwap(fn) {
    this._listeners.add(fn);
    return { remove: () => { this._listeners.delete(fn); } };
  }

  /** Resolve on the next completed swap (optionally filtered by kind). */
  waitForSwap(kind = null, timeoutMs = 5000) {
    return new Promise((res, rej) => {
      const waiter = {
        cancel: () => {
          clearTimeout(timer);
          sub.remove();
          this._waiters.delete(waiter);
        },
      };
      const timer = setTimeout(() => {
        waiter.cancel();
        rej(new Error(`hot.waitForSwap(${kind || '*'}) timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const sub = this.onSwap(ev => {
        if (kind && ev.kind !== kind) return;
        waiter.cancel();
        res(ev);
      });
      this._waiters.add(waiter);
    });
  }

  _emit(ev) {
    this.lastSwap = ev;
    for (const fn of [...this._listeners]) fn(ev);
  }

  /** Load a system module exporting `install(engine)` and track its handles for hot reload. */
  async loadModule(filePath) {
    const abs = resolve(filePath);
    const prev = this._modules.get(abs);
    const version = (prev?.version || 0) + 1;
    const mod = await import(`${pathToFileURL(abs).href}?v=${version}`);
    if (typeof mod.install !== 'function') {
      throw codedError('native-hot-module', `hot.loadModule('${abs}') must export function install(engine)`);
    }
    if (prev) {
      for (const h of prev.handles) h?.remove?.();
    }
    const res = mod.install(this.engine);
    const handles = Array.isArray(res) ? res : res ? [res] : [];
    this._modules.set(abs, { handles, version, mod });
    return handles;
  }

  /** Load a TSL/material module exporting `createMaterial(engine)` and track it for shader hot reload. */
  async loadMaterial(filePath) {
    const abs = resolve(filePath);
    const prev = this._materials.get(abs);
    const version = (prev?.version || 0) + 1;
    const mod = await import(`${pathToFileURL(abs).href}?v=${version}`);
    if (typeof mod.createMaterial !== 'function') {
      throw codedError('native-hot-module', `hot.loadMaterial('${abs}') must export function createMaterial(engine)`);
    }
    const mat = mod.createMaterial(this.engine);
    this._materials.set(abs, { material: mat, version });
    return mat;
  }

  /** Load an image file (PNG, JPEG, WebP...) into a THREE.DataTexture and track it for asset hot reload. */
  async loadTexture(filePath) {
    const abs = resolve(filePath);
    const { width, height, data } = await decodeImage(readFileSync(abs));
    const tex = new THREE.DataTexture(data, width, height, THREE.RGBAFormat);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.flipY = true;
    tex.generateMipmaps = true;
    tex.needsUpdate = true;
    this._textures.set(abs, tex);
    return tex;
  }

  /** Watch a directory recursively with fs.watch and dispatch changes by extension. */
  watch(dir) {
    const absDir = resolve(dir);
    const watcher = watch(absDir, { recursive: true }, (_eventType, filename) => {
      if (!filename) return;
      const abs = resolve(absDir, filename.toString());
      if (this._gen?.filePaths.has(abs.toLowerCase())) {   // a file a kind reads as an input
        clearTimeout(this._timers.get('gen-files'));
        this._timers.set('gen-files', setTimeout(() => {
          this._timers.delete('gen-files');
          this._reloadGenFiles().catch(err => console.error('[hot] gen file reload failed:', err));
        }, DEBOUNCE_MS));
      }
      const handler = this._handlers.get(extname(abs).toLowerCase());
      if (!handler) return;
      clearTimeout(this._timers.get(abs));
      this._timers.set(abs, setTimeout(() => {
        this._timers.delete(abs);
        // a deleted file has nothing to load, but a deleted generator kind changes the set
        if (!existsSync(abs)) { if (this._gen && abs.endsWith('.js')) this._reloadGen().catch(err => console.error(`[hot] reload failed for ${abs}:`, err)); return; }
        Promise.resolve(handler(abs)).catch(err => {
          console.error(`[hot] reload failed for ${abs}:`, err);
        });
      }, DEBOUNCE_MS));
    });
    this._watchers.push(watcher);
    return {
      remove: () => {
        watcher.close();
        const i = this._watchers.indexOf(watcher);
        if (i >= 0) this._watchers.splice(i, 1);
      },
    };
  }

  async _onScriptChange(abs) {
    if (this._materials.has(abs)) return this._reloadMaterial(abs);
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
  watchGen(root) {
    const abs = resolve(root), keyOf = keyMaker(abs);
    if (!genModules(abs).length) return null;
    this._gen = { root: abs, keyOf, hashes: kindHashes(genModules(abs), keyOf), version: 0, fileHashes: new Map(), filePaths: new Set() };
    this._genFileSet();
    return this.watch(abs);
  }

  /** The files the kinds read as inputs, as the native host reads them (relative to the game folder): their hashes and the absolute paths the watcher compares events against */
  _genFileSet() {
    const g = this._gen;
    g.fileHashes = fileInputHashes(g.root, genModules(g.root), '.');
    g.filePaths = new Set(fileInputPaths(genModules(g.root)).map(p => resolve(g.root, p).toLowerCase()));
  }

  /** A file input changed on disk: only when its content hash really changed, the instances that read it are made again (engine.gen.filesChanged) */
  async _reloadGenFiles() {
    const g = this._gen, gen = this.engine.gen, was = g.fileHashes;
    if (!gen) return;
    const t0 = performance.now();
    this._genFileSet();
    if (!changedKeys(was, g.fileHashes).length) return;
    const swap = await gen.filesChanged();
    this._emit({ kind: 'gen', file: g.root, ms: +(performance.now() - t0).toFixed(2), swap });
  }

  async _reloadGen() {
    const g = this._gen, gen = this.engine.gen;
    if (!gen) return;
    const t0 = performance.now(), now = kindHashes(genModules(g.root), g.keyOf);
    if (!changedKeys(g.hashes, now).length) return;
    g.hashes = now;
    this._genFileSet();   // the new kinds may read other files
    const url = genUrl(g.root, ++g.version);
    this._enqueue(async () => {
      const swap = await gen.hot({ url });
      this._emit({ kind: 'gen', file: g.root, ms: +(performance.now() - t0).toFixed(2), swap });
    });
  }

  async _reloadSystemModule(abs) {
    const t0 = performance.now();
    const entry = this._modules.get(abs);
    const nextVersion = entry.version + 1;
    const mod = await import(`${pathToFileURL(abs).href}?v=${nextVersion}`);
    if (typeof mod.install !== 'function') {
      throw codedError('native-hot-module', `hot reload '${abs}' must export function install(engine)`);
    }
    this._enqueue(async () => {
      for (const h of entry.handles) h?.remove?.();
      entry.handles = [];
      try {
        const res = mod.install(this.engine);
        entry.handles = Array.isArray(res) ? res : res ? [res] : [];
        entry.version = nextVersion;
        entry.mod = mod;
        this._emit({
          kind: 'system',
          file: abs,
          ms: +(performance.now() - t0).toFixed(2),
          entities: this.engine.data.describe().entities,
        });
      } catch (err) {
        if (err?.code === 'schema-changed') {
          await this._schemaFallback(abs, mod, nextVersion, t0);
        } else {
          throw err;
        }
      }
    });
  }

  async _schemaFallback(changedAbs, changedMod, changedVersion, t0) {
    await this.engine.saves._replace.run('hot-schema', async () => {
      const snap = this.engine.data.snapshot();
      for (const entry of this._modules.values()) {
        for (const h of entry.handles) h?.remove?.();
        entry.handles = [];
      }
      this.engine.data.reset();
      for (const [modPath, entry] of this._modules) {
        const mod = modPath === changedAbs ? changedMod : entry.mod;
        if (modPath === changedAbs) {
          entry.version = changedVersion;
          entry.mod = changedMod;
        }
        const res = mod.install(this.engine);
        entry.handles = Array.isArray(res) ? res : res ? [res] : [];
      }
      this.engine.data.restore(snap);
      this._emit({
        kind: 'schema',
        file: changedAbs,
        ms: +(performance.now() - t0).toFixed(2),
        entities: this.engine.data.describe().entities,
      });
    });
  }

  async _reloadMaterial(abs) {
    const t0 = performance.now();
    const entry = this._materials.get(abs);
    const nextVersion = entry.version + 1;
    const mod = await import(`${pathToFileURL(abs).href}?v=${nextVersion}`);
    if (typeof mod.createMaterial !== 'function') {
      throw codedError('native-hot-module', `hot reload '${abs}' material module must export function createMaterial(engine)`);
    }
    this._enqueue(() => {
      const oldMat = entry.material;
      const newMat = mod.createMaterial(this.engine);
      newMat.needsUpdate = true;
      let replaced = 0;
      this.engine.scene.traverse(o => {
        if (!o.isMesh && !o.isPoints && !o.isLine) return;
        if (Array.isArray(o.material)) {
          let hit = false;
          o.material = o.material.map(m => (m === oldMat ? (hit = true, newMat) : m));
          if (hit) replaced++;
        } else if (o.material === oldMat) {
          o.material = newMat;
          replaced++;
        }
      });
      // Dispose old material so three's pipeline cache releases old RenderPipeline & shader programs.
      oldMat?.dispose?.();
      entry.material = newMat;
      entry.version = nextVersion;
      this._emit({
        kind: 'material',
        file: abs,
        ms: +(performance.now() - t0).toFixed(2),
        replaced,
      });
    });
  }

  /** An image changed: a texture loaded through hot.loadTexture is replaced in place, and every model whose glTF points at the file is reloaded (and rebaked: the glb itself did not change) */
  async _onImageChange(abs) {
    await this._onTextureChange(abs);
    for (const source of this.engine.assets.modelsUsingImage(abs)) await this._reloadModel(source, { force: true });
  }

  /**
   * A model source changed. Stage 1: the raw file is read and swapped into every live copy in the next macrotask (under a second for ordinary models).
   * Stage 2: engine.assets bakes it in the worker and swaps the baked version in. Each stage emits { kind: 'model', stage: 'raw' | 'baked', file, ms, copies },
   * ms counted from the file change. Files that are not a loaded model's source (baked outputs written under a watched folder) are ignored.
   */
  async _reloadModel(abs, { force = false } = {}) {
    const assets = this.engine.assets, t0 = performance.now();
    if (!assets.recordOf(abs)) return;
    const defer = fn => new Promise((res, rej) => this._enqueue(() => { try { fn(); res(); } catch (e) { rej(e); } }));
    const emit = stage => this._emit({ kind: 'model', stage, file: abs, ms: +(performance.now() - t0).toFixed(2), copies: assets.recordOf(abs)?.copies.size ?? 0 });
    await assets.reload(abs, { force, defer, onStage: emit });
  }

  async _onTextureChange(abs) {
    const tex = this._textures.get(abs);
    if (!tex) return;
    const t0 = performance.now();
    const { width, height, data } = await decodeImage(readFileSync(abs));
    this._enqueue(() => {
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
   * Queue a swap and schedule its application: one macrotask later, after an async data step in flight has ended. JS is single-threaded, so a macrotask
   * never lands inside a fixed step or a frame; the swap sees whole steps on both sides.
   */
  _enqueue(task) {
    this._pending.push(task);
    if (this._scheduled) return;
    this._scheduled = true;
    setTimeout(async () => {
      this._scheduled = false;
      try {
        await this.engine._tickInFlight;
        await this.flush();
      } catch (err) {
        console.error('[hot] swap failed:', err);
      }
    }, 0);
  }

  /** Apply the queued swaps now (the macrotask above does; a test that cannot wait calls it). Fast no-op when empty. */
  async flush() {
    if (this._pending.length === 0) return;
    const batch = this._pending.splice(0, this._pending.length);
    for (const task of batch) await task();
  }

  /** Stop all file watchers, active waiters, and pending swaps so disposal leaves no open timers. */
  close() {
    for (const timer of this._timers.values()) clearTimeout(timer);
    this._timers.clear();
    for (const waiter of [...this._waiters]) waiter.cancel();
    this._waiters.clear();
    for (const w of this._watchers) w.close();
    this._watchers.length = 0;
    this._pending.length = 0;
    this._listeners.clear();
    this._modules.clear();
    this._materials.clear();
    this._textures.clear();
  }
}
