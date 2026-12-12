// Ready content that arrives after start before it is first drawn: engine.gfx.prepare(obj), and the step engine.stream takes for what it builds. start() compiles the startup scene behind the loading screen (core/engine/startup.js); content that brings a material the renderer has not seen compiled it inside the frame that first drew it (the hitch the player sees), and uploaded its textures there.
// Content added while playing goes through this one step instead: textures uploaded with renderer.initTexture, unseen materials compiled with
// renderer.compileAsync(object, camera, scene) against the scene's own lights and environment and the target the scene draws into, as start() does.
// Shown only once that settles; content whose materials are all known (the common case: kits, terrain, plants) is shown at once.
// Plain three.js equivalent: for (const t of textures) renderer.initTexture(t); await renderer.compileAsync(obj, camera, scene); scene.add(obj)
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
    // WebGPU: one compileAsync at a time (WebGL's parallel compile is safe: render/backend.js compileThrough). WebGPURenderer (three 0.187) keeps one precompile state: a second call whose items interleave with the first's ends the
    // first's state (its _finishPreCompile then throws on null) and leaves _callDepth one too high, so every later frame draws in a fresh render context and
    // each object gets new records that are never freed (found by tests/specs/stream-prepare.mjs: +4 records and 7 uniform buffers per walk out and back)
    /** @internal the compile in flight, or null */ this._busy = null;
  }
  /** @internal compileAsync(obj) for what the frame really draws through: the post chain's scene pass, else the canvas (render/passCompile.js) */
  _compile(obj) {
    const e = this.engine, r = e.renderer;
    if (e.phase === 'disposed') return Promise.resolve();   // a chained compile whose engine went away meanwhile
    // WebGPU's compileAsync culls by the camera frustum: content streaming in behind the player would compile nothing and still count as known
    const culled = [];
    obj.traverse(o => { if (o.frustumCulled) { culled.push(o); o.frustumCulled = false; } });
    try { return Promise.resolve(compileForFrame(r, obj, e.camera, e.scene)); } catch (err) { return Promise.reject(err); } finally {
      for (const o of culled) o.frustumCulled = true;
      // WebGL compiled the programs just now, before this frame's render: that render must not read the new count as a compile stall
      const n = programCount(r), c = e.dev.budget.cost; if (n != null && c._programs >= 0) c._programs = n;
    }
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
    const cam = this.engine.camera;
    const walk = o => {
      if (o.visible === false) return;
      if (o.layers.test(cam.layers)) for (const m of [].concat(o.material || [])) this._know(m, drawKind(o), true);
      for (const c of o.children) walk(c);
    };
    walk(root);
  }
  /**
   * Upload obj's textures and compile its unseen materials. null: nothing to wait for, show it now. Otherwise a Promise that resolves (never rejects:
   * a shader error is the renderer's to report, and the object is shown as it would have been) when it may be shown.
   * @param {any} obj @returns {Promise<void> | null}
   */
  run(obj) {
    const e = this.engine, r = e.renderer;
    if (!e.ready || e.phase === 'disposed' || r.initialized === false) return null;   // loading: start() compiles everything in the scene; a WebGPURenderer before init has no device
    const t0 = performance.now();   // measure: the 'upload' stage of engine.dev.budget.cost
    // one walk: the textures to upload, the compiles to wait for, and the (material, kind) pairs nobody has compiled (each once)
    const tex = new Set(), waits = new Set(), fresh = [], seen = new Set();
    obj.traverse(o => {
      const kind = drawKind(o);
      for (const m of [].concat(o.material || [])) {
        addTextures(m, tex);
        const k = this.get(m, kind);
        if (k === undefined) { const id = `${m.id}|${kind}`; if (!seen.has(id)) { seen.add(id); fresh.push([m, kind]); } } else if (k !== true) waits.add(k);
      }
    });
    for (const t of tex) r.initTexture(t);
    if (fresh.length) {
      this.compiles++;
      // idle: compiled now, inside the caller's job (its node build is timed below). Busy: chained after the one in flight.
      // shortcut: a chained compile's node build runs in a promise callback, outside the job budget; batch the waiting objects into one call if that shows in applyUploadMs
      const p = this._busy ? this._busy.then(() => this._compile(obj)) : this._compile(obj);
      // a failed compile leaves no mark: the next object with the material tries again (the renderer reports the error itself, and the object is shown as it would have been)
      const done = p.then(() => true, () => false).then(ok => {
        for (const [m, kind] of fresh) if (this.get(m, kind) === done) { if (ok) this._know(m, kind, true); else this._store.known.get(m).delete(kind); }   // disposed meanwhile: forgotten, stays out
        if (this._busy === done) this._busy = null;
      });
      this._busy = done;
      for (const [m, kind] of fresh) this._know(m, kind, done);
      waits.add(done);
    }
    if (tex.size || fresh.length) e.dev.budget.cost.add('upload', performance.now() - t0);   // measure
    return waits.size ? Promise.all(waits).then(() => {}) : null;
  }
}
