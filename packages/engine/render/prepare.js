// Ready content that arrives after start before it is first drawn: engine.gfx.prepare(obj), and the step engine.stream takes for what it builds. start() compiles the startup scene behind the loading screen (core/engine/startup.js); content that brings a material the renderer has not seen compiled it inside the frame that first drew it (the hitch the player sees), and uploaded its textures there.
// Content added while playing goes through this one step instead: textures uploaded with renderer.initTexture, unseen materials compiled with
// renderer.compileAsync(object, camera, scene) against the scene's own lights and environment and the target the scene draws into, as start() does.
// Shown only once that settles; content whose materials are all known (the common case: kits, terrain, plants) is shown at once.
// Plain three.js equivalent: for (const t of textures) renderer.initTexture(t); await renderer.compileAsync(obj, camera, scene); scene.add(obj)
import { codedError } from '../core/base/errorHints.js';
import { freeParts } from '../core/base/freeParts.js';
import { programCount } from './backend.js';
import { compileForFrame } from './passCompile.js';

const addTextures = (m, out) => { for (const k in m) if (m[k]?.isTexture) out.add(m[k]); };

/** Every texture the materials under root hold in a slot (map, normalMap...); a texture reached only through a TSL node is uploaded by the compile @param {any} root @param {Set<any>} [out] */
export function texturesOf(root, out = new Set()) {
  root.traverse(o => { for (const m of [].concat(o.material || [])) addTextures(m, out); });
  return out;
}

/** How an object is drawn: the same material builds a different program for each (an instanced or batched mesh has its own vertex stage, a skinned one its bones) @param {any} o */
const drawKind = o => o.isBatchedMesh ? 'batch' : o.isInstancedMesh ? 'instanced' : o.isSkinnedMesh ? 'skinned' : 'plain';

// Match the renderer's material selection. A parent's layer does not hide its children.
function visitDraws(root, camera, visit) {
  root.traverseVisible(o => {
    const material = o.material;
    if (!material || !o.layers.test(camera.layers)) return;
    const kind = drawKind(o);
    if (!Array.isArray(material)) {
      if (material.visible) visit(material, kind);
      return;
    }
    for (const group of o.geometry.groups) {
      const m = material[group.materialIndex];
      if (m?.visible) visit(m, kind);
    }
  });
}

// A tool can halt after a batch has already subscribed to the next frame.
// Release both subscriptions on every exit. The caller checks the abort reason.
function nextBatch(engine, signal) {
  return new Promise(resolve => {
    const finish = () => {
      frame.remove();
      halt.remove();
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const frame = engine.onFrame(finish);
    const halt = engine.mod.get('halt').watch(() => { if (engine._runtime.halted) finish(); });
    signal.addEventListener('abort', finish, { once: true });
  });
}

/** @internal The prepare step behind engine.gfx.prepare (one per engine, on engine.gfx._prep; core calls it through engine.gfx.prepareStep / markCompiled) */
export class Prepare {
  constructor(engine) {
    this.engine = engine;
    // material -> (draw kind -> true (compiled) or the Promise of its compile), so a second object with it waits for the same compile instead of drawing it half-done.
    // By identity, not by program: a fresh material with a cached program costs one cheap compileAsync and a frame of delay, never a stall.
    // The kind is part of the mark: a material compiled for a plain mesh has not built the program of the same material on an instanced or skinned one
    const store = { known: new WeakMap() };   // the listener holds this only: a game material that outlives the engine must not keep the engine alive
    this._store = store;
    // a disposed material lost its program: one a game reuses across builds must compile again when the player walks back
    this._forget = ev => store.known.delete(ev.target);
    /** compileAsync calls made during play (inspect perf, the streaming test) */ this.compiles = 0;
    /** @internal Synchronous collections reached through a Promise continuation. */ this.chainedCount = 0;
    /** @internal */ this.chainedMs = 0;
    // WebGPU: one compileAsync at a time (WebGL's parallel compile is safe: render/backend.js compileThrough). Three r188 restores state before a yield. Serialize each mesh and its guide passes as one job so that pending materials have a single readiness promise.
    /** @internal the compile in flight, or null */ this._busy = null;
  }
  /** @internal compileAsync(obj) for what the frame really draws through: the post chain's scene pass, else the canvas (render/passCompile.js) */
  _compile(obj, chained = false) {
    const e = this.engine, r = e.renderer;
    if (e.host?.nativeFrames) return Promise.resolve(); // The host publishes native surfaces at admission.
    if (e._runtime.closed) return Promise.resolve();   // a chained compile whose engine went away meanwhile
    // Each pass collects synchronously. Never leave culling disabled while
    // another draw or asynchronous pipeline compilation is in progress.
    return compileForFrame(r, obj, e.camera, e.scene, start => {
      // The initial collection is timed by run(). Chained objects and later
      // guide passes collect after it returns. Exclude the async wait itself.
      const deferred = chained;
      chained = true;
      const t0 = deferred ? performance.now() : 0;   // measure
      const culled = [], before = programCount(r);
      obj.traverse(o => { if (o.frustumCulled) { culled.push(o); o.frustumCulled = false; } });
      try { return Promise.resolve(start()); } catch (err) { return Promise.reject(err); } finally {
        for (const o of culled) o.frustumCulled = true;
        // Discount only programs made inside this collection, never an intervening draw.
        const after = programCount(r), c = e._runtime.budget?.cost;
        if (before != null && after != null && c?._programs >= 0) c._programs += after - before;
        if (deferred) {
          const ms = performance.now() - t0;   // measure
          this.chainedCount++;
          this.chainedMs += ms;
          c?.add('upload', ms);
          e.jobs?._chargePrepare?.(ms);
        }
      }
    });
  }
  /** @internal what is known of material m drawn as `kind`: true, the Promise of its compile, or undefined */
  get(m, kind) { return this._store.known.get(m)?.get(kind); }
  /** @internal Track m as drawn by `kind` (three's addEventListener skips a listener already added) */
  _know(m, kind, v) {
    m.addEventListener('dispose', this._forget);
    let k = this._store.known.get(m);
    if (!k) this._store.known.set(m, k = new Map());
    k.set(kind, v);
  }
  /** @internal Drop every mark: the main scene pass was rebuilt (other samples, MRT or camera), so nothing compiled for the old one counts */
  forgetAll() { this._store.known = new WeakMap(); }
  /**
   * Materials under root count as compiled, each as the kind of object that holds it (start() calls it on the whole scene after compiling all of it).
   * Only what compileAsync collects: three's _projectObject skips an invisible object with its whole subtree and an object the camera's layers do not see,
   * so those were not compiled and must stay unknown (prepare compiles them when they are shown or the layer is turned on).
   * @param {any} root
   */
  mark(root) {
    visitDraws(root, this.engine.camera, (m, kind) => this._know(m, kind, true));
  }
  // The array overload explicitly opts into precompiling independent geometry,
  // including chunks that share an already compiled material. No reparenting.
  async batch(roots, { perFrame = 1, signal } = {}) {
    if (!Number.isSafeInteger(perFrame) || perFrame < 1)
      throw codedError('gfx-prepare-arg', 'gfx.prepare: perFrame must be a positive integer, e.g. 2.', TypeError);
    const e = this.engine, list = [...roots];
    if (list.some(o => !o?.isObject3D))
      throw codedError('gfx-prepare-arg', 'gfx.prepare: pass an array of Object3D chunks (meshes or groups).', TypeError);
    const stop = signal ? AbortSignal.any([e.signal, signal]) : e.signal;
    stop.throwIfAborted();
    if (!e.ready) return;
    for (let i = 0; i < list.length; i++) {
      if (i && i % perFrame === 0 && !e._runtime.headless && !e._runtime.halted) {
        await nextBatch(e, stop);
        stop.throwIfAborted();
      }
      await this.run(list[i], false, true);
      stop.throwIfAborted();
    }
  }
  /**
   * Upload obj's textures and compile its unseen materials. null: nothing to wait for, show it now. Otherwise a Promise that resolves (never rejects:
   * a shader error is the renderer's to report, and the object is shown as it would have been) when it may be shown.
   * @param {any} obj @param {boolean} [placed] @param {boolean} [geometry] @returns {Promise<void> | null}
   */
  run(obj, placed = false, geometry = false) {
    const e = this.engine, r = e.renderer;
    if (!e.ready || e.phase === 'disposed' || r.initialized === false) return null;   // loading: start() compiles everything in the scene; a WebGPURenderer before init has no device
    const t0 = performance.now();   // measure: the 'upload' stage of engine._runtime.budget?.cost
    const shapes = placed ? e.gfx.batching?.warmup(obj) : null;
    const target = shapes ?? obj;
    // Warmup owns only the temporary instance buffers. All mesh parts belong to the placement.
    const release = () => freeParts(shapes, () => false, { own: o => o.isInstancedMesh });
    const tex = new Set(), waits = new Set(), fresh = [], seen = new Map();
    try {
      visitDraws(target, e.camera, (m, kind) => {
        let kinds = seen.get(m);
        if (!kinds) { addTextures(m, tex); seen.set(m, kinds = new Set()); }
        if (kinds.has(kind)) return;
        kinds.add(kind);
        const k = this.get(m, kind);
        if (k === undefined) fresh.push([m, kind]); else if (k !== true) waits.add(k);
      });
      for (const t of tex) r.initTexture(t);
    } catch (err) { if (shapes) release(); throw err; }
    if (shapes && !fresh.length) release();
    if (fresh.length || (geometry && seen.size)) {
      this.compiles++;
      // Keep the readiness chain independent of frames: a halt or disposal
      // can prevent another jobs.run() while a caller is awaiting preparation.
      const previous = this._busy;
      const compile = async () => {
        try { return await this._compile(target, !!previous); }
        finally { if (shapes) release(); }
      };
      const p = previous ? previous.then(compile) : compile();
      // a failed compile leaves no mark: the next object with the material tries again (the renderer reports the error itself, and the object is shown as it would have been)
      const done = p.then(() => true, () => false).then(ok => {
        for (const [m, kind] of fresh) if (this.get(m, kind) === done) { if (ok) this._know(m, kind, true); else this._store.known.get(m).delete(kind); }   // disposed meanwhile: forgotten, stays out
        if (this._busy === done) this._busy = null;
      });
      this._busy = done;
      for (const [m, kind] of fresh) this._know(m, kind, done);
      waits.add(done);
    }
    if (tex.size || fresh.length || geometry) e._runtime.budget?.cost.add('upload', performance.now() - t0);   // measure
    return waits.size ? Promise.all(waits).then(() => {}) : null;
  }
}
