// Post effects in five public slots. The render profile can install exposure and AO.
// The game's effects enter through engine.gfx.post.add and share the same handles, diagnostics and rollback.
// An effect promises a name, params and on/off; it draws through its node() (a TSL node); neighbouring node effects are compiled by three into one fullscreen pass.
//
// This file holds the list, slots and ownership; the chain itself is render/fx/postWebGPU.tsl.js (RenderPipeline).
import * as THREE from 'three/webgpu';
import { codedError, coded } from '../core/base/errorHints.js';
import { warnOnce } from '../core/base/validate.js';
import { reportError } from '../core/base/errors.js';
import { readParams, keysSchema } from '../core/base/params.js';
import { syncChain, stageParamChange, chainOwner, disposeChain, renderChain, drawDirect, chainSamples } from './fx/postWebGPU.tsl.js';
import { autoExposure } from './fx/autoExposure.tsl.js';
import { ao } from './fx/ao.tsl.js';
import { fxaaEffect } from './fx/fxaa.tsl.js';
import { upscaleEffect } from './fx/upscale.tsl.js';
import { LEVELS } from './graphics.js';
import { defineOwned } from '../core/ops/owned.js';
import { unscale, writeRatio, renderRatio } from '../core/scene/pixelRatio.js';
import { watchOwnFrame } from './ownFrame.js';
import { MSAA_SAMPLES, borrowRenderer } from './backend.js';
import { preparePostViewSwap, restorePostEffects } from './postSwap.js';
import { runsHere } from './postRuns.js';
import { SLOTS, ORDER, EXCLUSIVE, ADD_KEYS, finiteParams, freeImpl, effectOf, levelsOf, paramsAt, normalizePostKeys } from './postSpec.js';
/** @import { Engine } from '../types/core' */
/** @typedef {'off' | 'fxaa' | 'msaa' | 'taa'} AntialiasMethod */

/** The antialias methods, the values of the shared point post.antialias */
const AA_METHODS = ['off', 'fxaa', 'msaa', 'taa'];
/** The engine's upscale effect: its presence says the engine owns a chain it can upscale in; whether it runs is the 'render.upscaler' method (off | auto) */
const UPSCALE = 'upscale';
// A held WebGPU graph can still draw effects removed from the requested list.
function releaseRemovedStages(stages) {
  for (const stage of stages ?? []) if (stage.e?._removed) freeImpl(stage.e, true);
}
/** @param {any} m @param {string} where @returns {AntialiasMethod} */
function checkMethod(m, where) {
  if (!AA_METHODS.includes(m)) throw codedError('post-effect', `${where}: the antialias method is ${AA_METHODS.map(x => `'${x}'`).join(' | ')}; got ${JSON.stringify(m)}${typeof m === 'boolean' ? ` (on / off became a method: ${m ? "'msaa' or 'fxaa'" : "'off'"})` : ''}`);
  return m;
}

/**
 * @typedef {'scene' | 'hdr' | 'tone' | 'ldr' | 'final'} PostSlot
 *   scene: replaces the scene render (one at a time, e.g. a pixelating render); hdr: linear color before tone mapping (bloom, AO,
 *   outline); tone: replaces the engine's tone-mapping output stage (one at a time: an own curve, a filmic grade; it receives linear HDR
 *   color and must output display color, tone mapped AND converted to the output color space, as three's OutputPass / renderOutput do);
 *   ldr: sRGB color after tone mapping (LUT, palette, grain, vignette); final: last of all (SMAA, a game's own overlay).
 *   Between tone and ldr runs the engine's own resolve slot (fxaa, then upscale), where a scene drawn below the buffer is upscaled: everything before it is at
 *   the render resolution, everything after at the display resolution. Not a slot add() takes.
 * @typedef {(renderer: any, draw: () => any, opts?: { scene?: import('three/webgpu').Scene, camera?: import('three/webgpu').Camera, clean?: boolean }) => any} BorrowRenderer
 *   borrowRenderer(renderer, draw, { scene, camera, clean }): run draw() with the renderer borrowed, the engine's one
 *   borrow (render/backend.js): target with cube face and mip, viewport, scissor, clear color, autoClear, tone mapping, shadowMap.autoUpdate (and with scene
 *   / camera their overrideMaterial, background, fog, layers) are put back afterwards, also when draw throws. For an effect that draws an extra pass of
 *   its own; its targets and materials stay the effect's. clean (WebGPU): start from three's reset state (no MRT), for a quad drawn inside a node frame.
 * @typedef {{ engine: Engine, scene: import('three/webgpu').Scene, camera: import('three/webgpu').Camera, width: number, height: number, params: Record<string, any>, upscaled: 'easu' | 'taau' | null,
 *   time: import('three/src/nodes/core/Node.js').default<'float'>, uv: any, pixelSize: any, sample: (uv: any) => any, sampleOffset: (x: any, y: any) => any,
 *   projectWorld: (point: any) => { uv: any, depth: any, onScreen: any },
 *   scenePass: any, buffer: (name: string) => any, tsl: any, fx: Record<string, Function>, display: Record<string, Function>, p: Record<string, any>, borrowRenderer: BorrowRenderer }} PostNodeContext
 *   width / height record the drawing buffer size at node build time. For UV offsets that follow resize and scene scaling use pixelSize or sampleOffset.
 *   A shader inside the scene render reads three's screenSize. upscaled: 'easu' | 'taau' | null, who
 *   upscales the scene now (null at the whole ratio); an effect that reads it is rebuilt when it changes.
 *   time: the engine time node in seconds, wrapped every 64 seconds.
 *   WebGPU only. scenePass: the scene's pass() node (.getTextureNode('depth'), getViewZNode() ...); buffer(name): a needsBuffers output as a texture node
 *   ('normal' | 'diffuse' | 'velocity' | 'metalRough', the last as .x metalness, .y roughness: it may share velocity's target, so read it here, not from scenePass); tsl: three/tsl; display: three's display nodes (bloom, denoise from three/addons/tsl/display) plus
 *   indirectAO(strength) (GTAO that the scene render applies to indirect light only, render/aoCore.js; returns its handles), pass (an extra scene render), texture (the color so far as a texture to sample at other uvs) and own (a node the effect made itself, disposed with the chain),
 *   handed in so the main entry of an effect package never imports three/webgpu (its /tsl subpath may, a WebGL game never loads that) and so the nodes they make are disposed with the chain;
 *   fx: the threedog/tsl functions (wind, season ...), handed in for the same reason;
 *   p: live uniforms for numbers, booleans (0 / 1), colors (THREE.Color instances) and vectors. Plain hex numbers like 0xffb86c are scalar floats.
 *   Reading ctx.params during node() bakes a value into the graph. Changing a baked value or the required buffers rebuilds the chain.
 * @typedef {{ name: string, node?: (input: any, ctx: PostNodeContext) => any, slot?: PostSlot | (string & {}), order?: number, enabled?: boolean,
 *   needsBuffers?: ('normal' | 'diffuse' | 'velocity' | 'metalRough')[] | ((params: Record<string, any>) => ('normal' | 'diffuse' | 'velocity' | 'metalRough')[] | undefined), backend?: 'webgpu', levels?: Partial<Record<'low' | 'medium' | 'high', Record<string, any> | null>>, facts?: () => Record<string, any> | null, about?: Record<string, any>,
 *   params?: Record<string, any>, update?: (impl: any, params: Record<string, any>) => void }} PostEffect
 *   An effect as data, the form post.add() takes. node() builds the output color from input and can run again on graph changes.
 *   Use ctx.p for live uniform parameters.
 *   slot: a PostSlot; typed as any string too because a slot in a plain JS object (an effect returned from a function) is a string to
 *   TypeScript, and the chain throws on an unknown slot naming the valid ones.
 *   order: position inside the slot, low first; ties keep the order the names were first added in (a name keeps that place when it is
 *   switched off and on: handle.enabled = false pauses it in place).
 *   update is accepted for compatibility. Node effects use ctx.p and ctx.params and do not call update().
 *   needsBuffers (WebGPU): extra outputs of the one scene render, merged across every effect that is on, so two effects never overwrite each other's setMRT:
 *   'normal' (view space, raw), 'diffuse' (surface color), 'velocity' (a temporal resolve follows, so the scene pass runs without MSAA), 'metalRough' (metalness, roughness).
 *   A function (params) => list instead: the outputs follow the effect's params (an outline in depth mode needs no normals).
 *   More targets than the device takes (WebGPU's default: 32 bytes per pixel, four with the color) throws naming the effects.
 *   backend: 'webgpu' = needs three's WebGPU backend itself (storage textures; WebGPURenderer on its WebGL2 backend cannot run it, so it is held there).
 *   levels: the effect's precision levels, { low: { quality: 0.25 }, medium: { ... }, high: null }: each names lower values of its own params, null (and 'high' when not named)
 *   runs the params as the game wrote them. With levels, add() defines the precision point 'gfx.<name>' (render/graphics.js) and removes it with the effect, so the
 *   effect joins the presets, the settings menu and auto quality like the engine's own; each preset only picks a level, the algorithm stays the same. A level only lowers
 *   (a number the game set lower stays the game's). Only params that change in place belong here (live uniforms): a param that rebuilds the chain would bring the hitch
 *   auto quality lowers a level to cure.
 *   facts: read by describe().render.post (a voxel size, what the effect still misses).
 *   about: what the picture menu (engine.dev.catalog('picture')) prints for it: { cost, on, recipe, limits, acts? } (acts: 'glow' | 'exposure' | 'ao' | 'antialias', what the combination checks, the settings rows and photo read in place of a name); @threedog/post-effects puts the same object on each factory as fn.about.
 * @typedef {{ readonly name: string, readonly slot: PostSlot, readonly order: number, enabled: boolean, readonly params: Record<string, any>,
 *   set(params: Record<string, any>): void, remove(): void }} PostHandle
 *   What add() and get() return. enabled reads what runs now; writing it is the game's choice on the shared point post.<name>.enabled, so a settings
 *   restriction above it still holds it off. set: params by name, unknown names throw. remove: takes it out of the chain.
 */

/** @typedef {PostEffect | NonNullable<PostEffect['node']>} PostInput */

export class PostFX {
  /**
   * @param {Engine} engine
   * @param {{ antialias?: AntialiasMethod }} [opts] antialias: the method this game starts with (createEngine works it out from its antialias option and the device)
   * @internal
   */
  constructor(engine, { antialias = 'msaa' } = {}) {
    /** @internal */ this.engine = engine;
    /** @internal */ this._list = /** @type {any[]} */ ([]);
    // effect name -> its tie-break place in a slot, given the first time the name is added; a handle's remove() frees it
    /** @internal */ this._seq = new Map();
    /** @internal */ this._seqN = 0;
    /** @internal numbers the names of node functions added without a name */ this._autoN = 0;
    /** @internal the built RenderPipeline chain (render/fx/postWebGPU.tsl.js), null until an effect is on */ this._pipe = null;
    /** @internal the small scene -> renderOutput pipeline of renderOnce(target) */ this._pipeOut = null;
    /** @internal the camera the built chain draws with */ this._camera = engine.camera;
    /**
     * @internal The scene scale s: the scene pass draws the drawing buffer times s and the chain upscales it (core/scene/pixelRatio.js splits the ratio; only it
     * calls setSceneScale). Read-only outside: renderRatio / renderSize there are the readers' entries.
     */
    this.sceneScale = 1;
    /** @internal what follows s: render-resolution textures of the built chain (setResolutionScale(s)), each removed when its stage is disposed */ this._followers = new Set();
    // The antialias method is one shared point: base = the game's and device's start, the game's write on the game layer, the player's choice on the settings
    // layer (settingsSet: a method is picked, not restricted). A method, not a precision level: no preset changes it (render/graphics.js)
    /** @internal */ this._aaPoint = engine.mod.define('post.antialias', { kind: 'value', base: checkMethod(antialias, 'createEngine'), save: false, settingsSet: true, onChange: () => this._sync() }).point;
    watchOwnFrame(engine);   // a game that renders the canvas itself (own EffectComposer) takes the frame; the loop yields (ownFrame.js)
    // post.take(): the game takes the built chain (pipeline.outputNode) and the engine stops rebuilding it; handing it
    // back rebuilds from the list. read is a constant: a direct write to object() is not a takeover (the next chain change replaces it)
    /** @internal active post.take() hold tokens so ownership locks even before first build and supports nested/repeated take-release cycles */
    this._takeTokens = new Set();
    /** @internal */ this._own = defineOwned(engine, { id: 'post.chain', part: 'post', key: 'chain', read: () => 0,
      // handed back: the kept WebGPU stages go too, the game may have edited those nodes while it owned them, so the declared chain is rebuilt whole
      levels: { manual: 'engine.gfx.post.take()' }, onChange: o => {
        if (!o.on) {
          this._driver?.onTake?.('post.take()');
          return;
        }
        const pipe = this._pipe, stages = pipe?.stages, key = pipe?.key;
        if (pipe) { pipe.key = null; pipe.stages = []; }
        try { this._sync(); }
        catch (error) {
          // The external driver keeps the original graph on a rejected build.
          if (pipe) { pipe.key = key; pipe.stages = stages; }
          throw error;
        }
        // Explicit release and session reclamation share this commit point.
        // A rejected rebuild leaves all outstanding holds available for retry.
        this._takeTokens.clear();
        if (!this._driver) releaseRemovedStages(stages);
      } });
    // the upscaler method row: 'off' stretches a smaller buffer in the browser, 'auto' upscales in the chain (a native host reads the point itself and sizes its own picture)
    engine.mod.get('render.upscaler').watch(() => { if (engine.host.canAdaptResolution()) this._sync(); });
    // resolveRenderProfile() already resolved picture: false + explicit autoExposure/ao overrides into engine._createParams.
    const bare = engine._createParams?.picture === false;
    const comp = engine._renderProfile?.compensation ?? 0;
    if (engine._createParams?.autoExposure !== false) this._add(autoExposure({ ...engine._renderProfile?.meter, compensation: comp }));
    if (engine._createParams?.ao !== false) this._add(ao());
    if (!bare) this._add(fxaaEffect());   // off until _syncAA (run by every _sync) says the 'fxaa' method is wanted
    // the upscale stage: held until the scene is drawn below the buffer (_held); whether it runs is the upscaler row's (render.upscaler 'off' or 'auto')
    /** @internal */ this._upscaleDef = bare ? null : upscaleEffect();
    if (!bare) this._add(this._upscaleDef);
    this._sync();
  }
  /**
   * Whether MSAA draws the scene pass: the method is 'msaa' and no temporal effect resolves the picture (it asks for 'velocity', which three's MSAA scene pass cannot write).
   * @internal
   */
  get _msaa() { return this.antialias === 'msaa'; }
  /**
   * The effect that already resolves the picture over time (it asks for 'velocity'), or undefined: it is the antialiasing, MSAA and FXAA would only add cost.
   * @internal
   */
  _temporalEffect() {
    return this._list.find(e => e.enabled && this._readsVelocity(e));
  }
  /**
   * The temporal effect that is the antialiasing (about.acts 'antialias'), or undefined: the one that upscales a scene drawn below the buffer (TAAU). A game's own effect that
   * only asks for 'velocity' (motion blur) is a temporal effect but not this one, and must not decide who upscales.
   * @internal
   */
  _taauEffect() {
    return this._list.find(e => e._def.about?.acts === 'antialias' && e.enabled && this._readsVelocity(e));
  }
  /** @internal @param {any} e */
  _readsVelocity(e) {
    const nb = e._def.needsBuffers;
    return !!(typeof nb === 'function' ? nb(e.params) : nb)?.includes('velocity');
  }
  /** @internal Called by _sync. An external host may already own a pipeline even with no user effects. */
  _syncAA() {
    // the point's base, not a game-layer write: the engine's own default, so a player's or game's switch on it still sits above
    // A direct canvas path still needs another effect to carry the resolve.
    const fx = this.get('fxaa'), sh = this.get(UPSCALE);
    if (!fx) return;   // no resolve stage on a bare canvas
    if (this._driver?.temporalAA) {
      const requested = this._aaPoint.value();
      this.switchPoint('post.fxaa.enabled').setBase(requested === 'fxaa' || requested === 'taa');
      return;
    }
    const carried = this._list.some(x => x !== fx && x !== sh && x.enabled);
    this.switchPoint('post.fxaa.enabled').setBase(this.antialias === 'fxaa' && carried);
  }
  /**
   * @internal Called by _sync: the split of the ratio follows the one predicate. A bypass starting or the upscaler method going off puts s back to 1; the
   * engine able to upscale again splits the ratio it draws at.
   */
  _rescale() {
    const e = this.engine;
    if (!e.mod.has('render.pixelRatio')) return;   // during createEngine, before the ratio's point exists: defineRatio writes it once
    const how = this._upscaleHow();
    if (how !== 'easu' && how !== 'taau') { if (this.sceneScale < 1) unscale(e); }
    else if (this.sceneScale === 1) writeRatio(e, renderRatio(e));
  }

  /**
   * The antialias method of the picture: 'off', 'fxaa' (one pass over the finished picture, cheap), 'msaa' (samples on the chain's targets) or 'taa' (a temporal
   * effect such as @threedog/post-effects temporalAA resolves it over frames). Reading gives what runs: 'taa' while a temporal effect is on, whatever was chosen;
   * 'taa' chosen with no temporal effect added runs 'fxaa'. Writing is the game's choice (shared point post.antialias, game layer): the player's choice in the
   * settings menu sits above it. With no effect on, the direct canvas path uses the renderer's own samples.
   * @example engine.gfx.post.antialias = 'fxaa';
   * @type {AntialiasMethod}
   * @experimental
   */
  get antialias() {
    if (this._driver?.temporalAA) {
      if (this._driver.temporalAA() || this._taauEffect()) return 'taa';
      if (this.get('fxaa')?.enabled) return 'fxaa';
      return this._aaPreferred === 'msaa' && this._driver.sceneSamples ? 'msaa' : 'off';
    }
    if (this._temporalEffect()) return 'taa';
    const m = this._aaPoint.value();
    return m === 'taa' ? 'fxaa' : m;
  }
  set antialias(m) {
    this._assertEditable();
    if (this._driver?.antialiasReason) this._driver.antialiasReason(m, this.antialias);
    else checkMethod(m, 'engine.gfx.post.antialias');
    if (this._aaPoint._map()?.get('game')?.value === m) return;   // a game writing its settings each frame writes the same value: nothing to rebuild
    this._aaPoint.take({ owner: 'game', set: m });
  }
  /** @internal The request and any hold follow the same point, even after an upscaler switch. */
  get _aaPreferred() { return this._aaPoint.value(); }
  /** @internal */
  get _aaHeld() { return this._driver?.antialiasReason?.(this._aaPreferred, this.antialias) ?? null; }
  /**
   * Whether the post chain runs: an effect is on
   * @returns {boolean}
   */
  get active() { return this._list.some(e => e.enabled); }

  /**
   * What the chain runs in, for reading, or null while no post work has run yet (built the first time an effect is on; it is not built here, so asking never costs a
   * render target): `{ pipeline, scenePass }`, three's RenderPipeline and the scene's pass() node. Read-only by rule, not by lock:
   * the engine owns it, rebuilds the chain whenever the list changes and disposes it with the engine. To add a pass use post.add,
   * to own the whole chain post.take() (recipe 21). Why public: a game reading the chain had to dig into an internal field (review 2026-11-03)
   * @returns {any}
   * @experimental
   */
  object() { return this._pipe ? { pipeline: this._pipe.pipeline, scenePass: this._pipe.scenePass } : null; }
  /**
   * The one way to add a post effect. x is a TSL node function (input, ctx) => node, or an effect
   * { name, node, slot, order, params, needsBuffers, backend, levels, facts }. A wrong shape throws with nothing added.
   * needsBuffers ('normal' | 'diffuse' | 'velocity' | 'metalRough'), backend ('webgpu': needs three's WebGPU backend itself), levels (its precision levels: the
   * point 'gfx.<name>' joins presets, the settings menu and auto quality) and facts (shown by describe().render.post) are explained on PostEffect.
   * @example engine.gfx.post.add({ name: 'dim', node: (color, { tsl: T }) => T.vec4(color.rgb.mul(0.9), color.a), slot: 'ldr' });
   * @overload
   * @param {PostInput} x
   * @param {{ name?: string, slot?: PostSlot | (string & {}), order?: number, node?: never }} [o]
   * @returns {PostHandle}
   */
  /**
   * Add several effects in one pipeline sync. Handles follow input order.
   * @overload
   * @param {PostInput} x
   * @param {PostInput} second
   * @param {...PostInput} more
   * @returns {PostHandle[]}
   */
  add(x, ...rest) {
    this._assertEditable();
    // Variadic form: engine.gfx.post.add(bloom(), lut(), vignette()) adds all effects with a single pipeline sync.
    // Single-effect form with options: engine.gfx.post.add(fn, { name, slot, order }) returns one PostHandle.
    const isEffectArg = v => typeof v === 'function' || (v && typeof v === 'object' && ('node' in v || 'render' in v || 'about' in v || 'params' in v || 'needsBuffers' in v));
    if (rest.length > 1 || (rest.length === 1 && isEffectArg(rest[0]))) {
      const items = [x, ...rest];
      // Defer observable adds until the outermost sync commits. Nested adds share the same journal.
      const outer = !this._pendingAdds;
      const pending = this._pendingAdds ??= [];
      const start = pending.length;
      const handles = [];
      try {
        for (const item of items) {
          const effect = effectOf(this, item, {}), s = effect.slot ?? 'hdr';
          if (!SLOTS.includes(s)) throw codedError('post-effect', `post effect '${effect.name}': unknown slot '${s}', use ${SLOTS.join(' | ')}`);
          handles.push(this._add(effect));
        }
        // Validation by the host happens at sync. Keep it inside the transaction.
        if (outer) this._sync();
      } catch (err) {
        for (const h of pending.splice(start).reverse()) h.remove();
        if (outer) this._sync();
        throw err;
      } finally {
        if (outer) this._pendingAdds = null;
      }
      if (outer) for (const h of pending) if (!h._removed) this._publishAdd(h);
      return handles;
    }
    const o = rest[0] ?? {};
    const opts = normalizePostKeys(o, 'engine.gfx.post.add(x, opts)', ADD_KEYS);
    readParams('engine.gfx.post.add(x, opts)', keysSchema(ADD_KEYS), opts);
    const effect = effectOf(this, x, opts), s = effect.slot ?? 'hdr';
    // the public slots; the engine's own 'resolve' (fxaa, upscale) is reached only by _add
    if (!SLOTS.includes(s)) throw codedError('post-effect', `post effect '${effect.name}': unknown slot '${s}', use ${SLOTS.join(' | ')}`);
    return this._add(effect);
  }
  /** @internal */
  _add(effect) {
    if (this.get(effect.name)) throw codedError('post-effect', `post effect '${effect.name}' is already added; change it with engine.gfx.post.get('${effect.name}').set({ <param>: value }), give this one another name (add(x, { name })), or drop the first with its handle.remove()`);
    const s = effect.slot ?? 'hdr';
    if (!ORDER.includes(s)) throw codedError('post-effect', `post effect '${effect.name}': unknown slot '${s}', use ${SLOTS.join(' | ')}`);
    const other = s in EXCLUSIVE && this._list.find(e => e.slot === s);
    if (other) throw codedError('post-effect', `post slot '${s}' already holds '${other.name}'; remove it first (only one effect can ${EXCLUSIVE[s]})`);
    const levels = levelsOf(effect);   // checked before anything is defined: a wrong levels table adds nothing
    finiteParams(effect.name, effect.params, 'params');
    if (levels) this._checkLevelPoint(effect.name, levels);
    // the switch first, then the level: whoever follows points coming (the settings menu) finds the switch beside the level
    // the engine's upscale stage has no switch: the method point render.upscaler and the scene scale decide (_held), so it is no row and no game's switch
    const post = this, managed = effect === this._upscaleDef, point = managed ? null : this.switchPoint(`post.${effect.name}.enabled`);
    point?.release('game'); point?.setBase(effect.enabled ?? true);   // only the game's own word starts over: the player's off and any other owner's hold stay on the effect that comes back
    let level = /** @type {any} */ (null);   // the precision point, made once the handle exists (its auto step reads the built pass's uniforms)
    let on = point ? !!point.value() : true, follow = /** @type {{ remove(): void } | null} */ (null);   // follow is set after this effect's own setBase: no extra sync here
    const h = {
      name: effect.name, slot: s, order: effect.order ?? 0, seq: this._place(effect.name),
      // params: what runs (the game's values at the effect's level); _own: the game's own values, what a level lowers from and the top level gives back
      params: { ...effect.params }, _own: { ...effect.params }, _def: effect, _impl: /** @type {any} */ (null), _removed: false, _on: () => on,
      get enabled() { return on && !post._held(h); },
      set enabled(v) {
        post._assertEditable();
        if (typeof v !== 'boolean') throw codedError('post-effect', `post effect '${h.name}': enabled is true or false, got ${JSON.stringify(v)}`);
        if (h._removed) return;   // a stale handle: a later effect of this name has its own switch
        if (!point) throw codedError('post-effect', `post effect '${h.name}' has no switch: whether it runs is the upscaler method's (engine.mod.get('render.upscaler'), 'auto' | 'off')`);
        const was = point._map()?.get('game')?.value;
        // the chain rebuild runs inside take and may throw (a create() that fails, an order that breaks depth): the game's entry goes back with it
        try { point.take({ owner: 'game', set: v }); } catch (err) { if (was === undefined) point.release('game'); else point.take({ owner: 'game', set: was }); throw err; }
      },
      set(p) {
        if (h._removed) return;
        post._assertEditable();
        const unknown = Object.keys(p ?? {}).filter(k => !Object.hasOwn(h.params, k));
        if (!p || typeof p !== 'object' || Array.isArray(p) || unknown.length) throw codedError('post-effect', `post effect '${h.name}': set(params) takes ${Object.keys(h.params).join(', ') || 'nothing, it has no params'}; unknown: ${unknown.join(', ') || JSON.stringify(p)}${unknown.includes('enabled') ? ' (on / off: handle.enabled = false)' : ''}`);
        finiteParams(h.name, p, 'set(params)');
        const own = { ...h._own, ...p };
        // the game's new word runs through the effect's level: a level holding a param lower keeps it lower until the level rises
        const at = paramsAt(h._def, own, level?.now());
        const changed = Object.fromEntries(Object.keys(p).filter(k => h.params[k] !== at[k]).map(k => [k, at[k]]));
        if (Object.keys(changed).length) post._applyChanged(h, changed);
        h._own = own;
      },
      /** New params on the built part; returns staged transaction record so rollback never disposes previous impl or runs a second build */
      _apply(p) {
        return stageParamChange(post, h, p);
      },
      remove() {
        if (h._removed) return;
        post._assertEditable();
        // Removing the last user of an attachment can fail when the host rebuilds.
        // Keep the original resources and subscriptions until the new layout commits.
        const index = post._list.indexOf(h);
        if (index < 0) return;
        post._change(() => { post._list.splice(index, 1); }, () => { post._list.splice(index, 0, h); });
        h._removed = true;
        follow?.remove(); follow = null; point?.release('game');
        level?.remove();
        post._seq.delete(h.name);
        const heldStage = !post._driver && !post._own.on && post._pipe?.stages?.some(stage => stage.e === h);
        if (!heldStage) freeImpl(h, true);
        if (h._published) post.engine.gfx.quality?._changedPoints(h.name, false);   // and its row goes
      },
    };
    // a settings restriction or a hold ending turns it on or off here; a rebuild that throws leaves it as it was
    follow = point?.watch(() => { const was = on, now = !!point.value(); if (now !== was) this._change(() => { on = now; }, () => { on = was; }); }) ?? null;
    if (levels) { level = this._levelPoint(h, levels); h.params = paramsAt(effect, h.params, level.now()); }
    // a level change (a preset, the player's row, an auto step) writes the level's params: live uniforms, no rebuild unless a param needs one
    level?.watch(() => {
      if (h._removed) return;
      const at = paramsAt(h._def, h._own, level.now()), changed = Object.fromEntries(Object.entries(at).filter(([k, v]) => h.params[k] !== v));
      if (!Object.keys(changed).length) return;
      this._applyChanged(h, changed);
    });
    // a create() that throws or an order that breaks depth leaves no half-added effect behind
    try { this._change(() => this._list.push(h), () => { freeImpl(h, true); this._list = this._list.filter(e => e !== h); }); }
    catch (err) { follow?.remove(); follow = null; level?.remove(); this._seq.delete(h.name); throw err; }
    if (this._pendingAdds) this._pendingAdds.push(h);
    else this._publishAdd(h);
    return h;
  }

  /** @internal */
  _publishAdd(h) {
    h._published = true;
    this.engine._picture?.added('post effect', h, h.name);   // dev: a picture part removed with this still on is reported (core/inspect/pictureWriters.js)
    this.engine.events.emit('post:add', h.name);
    if (!h._removed) this.engine.gfx.quality?._changedPoints(h.name, true);
  }
  /**
   * Why an effect the game has on does not run now, or null (an effect the game has off is simply off). Held, not switched off: the game's value stays, so a device change gives it back.
   * A device that cannot run an effect holds it; an effect with no node is a mistake and throws by name in add().
   * @param {any} h @returns {string | null} @internal
   */
  _held(h) {
    if (!h._on()) return null;
    if (h._failed) return h._failed;
    // held, not switched off: the player's choice stays on render.upscaler (core/scene/pixelRatio.js splits the ratio by it through _upscaleState), and the stage runs exactly while s < 1
    if (h.name === UPSCALE && h._def === this._upscaleDef && this.sceneScale >= 1) return 'the scene is drawn at the buffer size: nothing to upscale';
    if (h.slot === 'resolve' && h.name === 'fxaa' && this._driver?.temporalAA && (this._driver.temporalAA() || this._taauEffect()))
      return 'temporal antialiasing already resolves the picture';
    const w = runsHere(h._def, this.engine);
    if (!w) {
      const role = h._def.about?.acts;
      return this._driver?.held(role, role === 'antialias' && this._readsVelocity(h)) ?? null;
    }
    warnOnce(`post effect '${h.name}' held off: ${w.why}`);
    return w.why;
  }
  /**
   * The device refused a pipeline of this material (render/shaderErrors.js). When one effect's own pass draws with it, that effect is held and the chain
   * rebuilt without it: an invalid pipeline fails every frame it is drawn in, the whole frame with it. It stays held until it is removed and added again
   * (a new handle), since the same shader on the same device fails the same way.
   * @param {number} id material id @returns {string} what was done, '' when no effect owns the material @internal
   */
  _pipelineFailed(id) {
    const h = chainOwner(this, id);
    if (!h) return '';
    if (!h._failed) {
      h._failed = 'the device refused its shader (the page error names it); held until it is removed and added again';
      try { this._sync(); } catch (err) { reportError(this.engine, err, 'post chain', { soft: true }); }   // from a device callback: nothing above to catch it
    }
    return coded('post-effect-failed', `it draws post effect '${h.name}', which is now held off so the rest of the frame draws (describe().render.post says so)`);
  }
  /**
   * What antialiases the picture now: the samples really in effect, and the effect standing in for MSAA (asking for 'velocity' means a temporal resolve, so the scene pass runs without samples).
   * @returns {{ samples: number, replacedBy: string | null }} @internal
   */
  _antialiasNow() {
    const samples = this._driver?.sceneSamples?.() ?? chainSamples(this);
    return { samples, replacedBy: this.antialias !== 'off' && !samples ? (this._temporalEffect() ?? (this.get('fxaa')?.enabled ? this.get('fxaa') : undefined))?.name ?? null : null };
  }
  /** @internal Check before claiming a sequence number, resetting a switch or attaching a listener. */
  _checkLevelPoint(name, levels) {
    const S = this.engine.mod, q = this.engine.gfx.quality, full = `gfx.${name}`;
    if (S.has(full)) {
      if (!q._rowMade.has(full)) throw codedError('post-effect', `post effect '${name}': '${full}' is already a precision point of another effect; a post effect's level point is its own. Give the effect another name (add(x, { name }))`);
      const have = S.get(full).levels;
      if (have?.join() !== levels.join()) throw codedError('post-effect', `post effect '${name}': levels ${JSON.stringify(levels)}, but '${full}' is already defined with levels ${JSON.stringify(have)}. One effect, one set of levels: give the effect another name or the same levels`);
    }
  }
  /**
   * The precision point 'gfx.<name>' of an effect with levels, defined for it and removed with it: { point, now(), watch(fn), remove() }. now() is the level its
   * params run at: the point's, or lower while an auto step holds it down. Its switch is the effect's own post.<name>.enabled.
   * A point there already is the effect's only when the game's settings.define made it for this name with the same levels (followed, not owned: it stays
   * when the effect goes). Any other point of that name throws: a game's post effect named like an engine effect ('fog', 'shadows') would otherwise
   * share that effect's level and silently take its row.
   * Auto step: only when every level holds numbers, and only while each of them is a live uniform of the built pass (setParams writes it in place);
   * a param the pass reads as a constant or a level of another kind would rebuild the chain, so auto leaves that effect to the player and presets.
   * @param {any} h the effect's handle @param {string[]} levels @internal
   */
  _levelPoint(h, levels) {
    const S = this.engine.mod, q = this.engine.gfx.quality, name = h.name, full = `gfx.${name}`, follows = [];
    const made = S.has(full) ? null : S.define(full, { levels, switch: `post.${name}.enabled` });
    const point = S.get(full), def = h._def;
    const lowered = Object.values(def.levels ?? {}).flatMap(p => Object.entries(p ?? {}));
    const live = () => lowered.every(([k]) => h._u?.[k] != null && !h._read?.has(k));
    const auto = lowered.length && lowered.every(([, v]) => typeof v === 'number')
      ? q.addAutoStep(full, { name: `postfx.${name}`, at: [].concat(def.about?.acts ?? []).includes('ao') ? 'lighting' : 'post', can: live, apply: () => { for (const fn of fns) fn(); } })
      : null;
    const fns = [];
    return { point,
      now: () => auto?.level() ?? point.value(),
      watch(fn) { fns.push(fn); follows.push(point.watch(fn)); },
      remove() { auto?.remove(); for (const f of follows.splice(0)) f.remove(); made?.remove(); } };
  }
  /**
   * The shared point of an effect's switch ('post.<name>.enabled'), made on first asking. It outlives the effect (the registry has no delete) and may come before it: settings installs before
   * the game's boot code adds its effects, and add() starts under whatever is held here. @param {string} id @internal
   */
  switchPoint(id) {
    const S = this.engine.mod;
    return S.has(id) ? S.get(id) : S.define(id, { kind: 'value', base: true, save: false }).point;
  }
  /**
   * An added effect's handle (as add() returns it), or undefined.
   * @example engine.gfx.post.get('bloom').set({ strength: 0.6 });
   * @param {string} name
   * @returns {PostHandle | undefined}
   */
  get(name) { return this._list.find(e => e.name === name); }
  /**
   * The added effects that declare this role in about.acts ('glow', 'ao', 'exposure'): found by what they do, never by name; the settings rows and
   * photo follow every one of them. Only when NO effect declares the role does the effect named `name` stand in (a game's own 'bloom' written before
   * roles existed); with no `name` that case gives [].
   * @param {string} role
   * @param {string} [name] fallback effect name
   * @returns {PostHandle[]}
   * @experimental
   * @internal
   */
  byRole(role, name) { const by = this._list.filter(h => h._def?.about?.acts === role); return by.length || !name ? by : this._list.filter(h => h.name === name); }
  /**
   * Hand the built chain to the game: the engine stops rebuilding it, so the pipeline's outputNode
   * (post.object().pipeline) is the game's to edit. The handle's remove() gives it back and rebuilds from the list. describe().owned shows who has it.
   * @example const hold = engine.gfx.post.take(); engine.gfx.post.object().pipeline.outputNode = myNode; hold.remove();
   * @returns {{ remove(): void }}
   * @experimental
   */
  take() {
    this._assertEditable();
    const token = Symbol('post.take');
    this._takeTokens.add(token);
    if (this._own.on) this._own.manual(true);
    else this._driver?.onTake?.('post.take()');
    unscale(this.engine);   // the game's chain has no upscale stage: the buffer becomes the ratio, stretched by the browser
    return { remove: () => {
      if (!this._takeTokens.has(token)) return;
      this._assertEditable();
      if (this._takeTokens.size === 1) this._own.manual(false);
      else this._takeTokens.delete(token);
    } };   // handed back: the sync it runs splits the ratio again (_rescale)
  }
  /**
   * @internal Who upscales a scene drawn below the buffer, the one predicate of "may the scene scale drop below 1" (core/scene/pixelRatio.js writeRatio reads it):
   * { how, why }. how 'native' (the host's upscaler, s stays 1), 'taau' (a temporal antialias effect resolves at the output size), 'easu' (the resolve slot's
   * upscale effect) or null with why: the engine has no chain stage to upscale in, so the browser stretches the buffer.
   */
  _upscaleState() {
    const e = this.engine;
    if (!e.host.canAdaptResolution()) return { how: 'native', why: null };
    const why = this.get(UPSCALE)?._def !== this._upscaleDef ? 'the game draws the picture (picture: false)' : e._pixelSize != null ? 'pixelSize' : !e._oPixelRatio?.on ? 'the game took the pixel ratio'
      : !this._own.on ? 'post.take()' : e.mod.get('render.upscaler').value() === 'off' ? 'player' : null;
    if (why) return { how: null, why };
    return { how: this._taauEffect() ? 'taau' : 'easu', why: null };
  }
  /** @internal see _upscaleState @returns {'native' | 'taau' | 'easu' | null} */
  _upscaleHow() { return /** @type {any} */ (this._upscaleState().how); }
  /**
   * @internal The scene scale s. Only core/scene/pixelRatio.js calls it (tests/specs/pixel-size.mjs guards that). Inside (0, 1) a change only moves the scene pass
   * and its followers (no rebuild); crossing 1 switches the upscale stage, so the chain syncs.
   * @param {number} s
   */
  setSceneScale(s) {
    const was = this.sceneScale;
    if (Math.abs(was - s) < 1e-6) return;
    this._applySceneScale(s);
    if ((was < 1) !== (s < 1)) {
      try { this._sync(); }
      catch (error) { this._applySceneScale(was); throw error; }
    }
  }
  /** @internal */
  _applySceneScale(s) {
    this.sceneScale = s;
    this._pipe?.scenePass?.setResolutionScale(s);
    for (const f of this._followers) f.setResolutionScale(s);
  }
  /**
   * Effects in render order: [{ name, slot, order, enabled }]
   * @returns {{ name: string, slot: PostSlot, order: number, enabled: boolean }[]}
   * @internal
   */
  list() { return this._sorted().map(({ name, slot, order, enabled }) => ({ name, slot, order, enabled })); }

  /** @internal Host diagnostics, including requested effects blocked by the active pipeline. */
  status() {
    return {
      owner: this._nativeOwner,
      effects: this._sorted().map(h => ({
        name: h.name, enabled: h.enabled, held: this._held(h), managed: h._def === this._upscaleDef,
      })),
    };
  }

  /** @internal */
  _sorted() { return ORDER.flatMap(s => this._list.filter(e => e.slot === s).sort((a, b) => a.order - b.order || a.seq - b.seq)); }
  /** The tie-break place of an effect name, given on first use and kept @internal */
  _place(name) { if (!this._seq.has(name)) this._seq.set(name, this._seqN++); return this._seq.get(name); }
  /** @internal */
  _size() {
    const s = this.engine.renderer.getSize(new THREE.Vector2()).multiplyScalar(this.engine.renderer.getPixelRatio());
    s.x = Math.max(1, Math.round(s.x)); s.y = Math.max(1, Math.round(s.y));
    return s;
  }
  /** @internal Write the changed params of effect h through the transactional gate without mutating or disposing live objects on failure @param {any} h @param {Record<string, any>} changed */
  _applyChanged(h, changed) {
    const staged = h._apply(changed);
    if (!staged.rebuild) return;
    try {
      if (!this._pendingAdds) this._sync();
      staged.commit?.();
    } catch (err) {
      staged.rollback?.();
      this._syncAA();
      this._rescale();
      throw err;
    }
  }
  /**
   * The one gate for every change to the effect list or to a pass's swap / depth behaviour (add, remove, on / off): apply, then rebuild.
   * When _sync() throws, its staged retirements and host pipeline have already rolled back cleanly, so undo restores list/flag state without a second destructive rebuild.
   * @internal
   * @param {() => void} apply @param {() => void} undo @param {() => boolean} [rebuild]
   */
  _change(apply, undo, rebuild = () => true) {
    try { apply(); if (rebuild() && !this._pendingAdds) this._sync(); }
    catch (err) {
      undo();
      if (!this._pendingAdds) {
        if (this._driver?.sync) { this._syncAA(); this._rescale(); }
        else this._sync();
      }
      throw err;
    }
  }
  // Rebuild the chain from the list (the backend does it)
  /** @internal */
  get _nativeOwner() { return this._driver?.owner ?? null; }
  _attachDriver(driver) {
    // A pipeline driver can return null until its scene is ready. Retire the
    // local pass before the first sync so startup cannot compile its orphaned
    // targets. Keep effect handles and cross-rebuild state for the new owner.
    if (driver.sync && !this._driver?.sync) {
      for (const e of this._list) freeImpl(e);
      disposeChain(this);
    }
    this._driver = driver;
    // The external renderer owns sampling even when the project owns grading.
    if (driver.antialias) {
      if (!this.get('fxaa')) this._add(fxaaEffect());
      this._aaPoint.setBase(driver.antialias);
    }
    this._sync();
  }
  /** @internal Host releases its own pipeline. */
  _detachPipeline() { this._pipe = null; }
  /** @internal */
  _assertEditable() {
    if (this._building || this._driver?.building?.()) throw codedError('post-effect', 'Cannot change the post chain while building effects. Make changes before or after the build.');
  }
  /** @internal */
  _sync() {
    this._assertEditable();
    this._syncAA();   // any change to the list, a switch or the method can change whether FXAA is wanted (a temporal effect going off, say)
    this._rescale();
    if (!this._own.on) return;   // the game owns the chain (post.take()), even before first build
    const ownRetire = !Array.isArray(this._stagingRetire);
    const retire = ownRetire ? (this._stagingRetire = []) : this._stagingRetire;
    const retireStart = retire.length;
    this._building = true;
    try {
      if (this._driver?.sync) this._pipe = this._driver.sync();
      else if (this._pipe || this.active) syncChain(this);
    } catch (err) {
      restorePostEffects(retire.splice(retireStart));
      throw err;
    } finally {
      this._building = false;
      if (ownRetire) this._stagingRetire = null;
    }
    if (ownRetire) {
      for (const { impl, final } of retire) impl?.dispose?.(final);
    }
  }

  /**
   * Dispose the pipeline, every effect and the render targets (called by engine.dispose)
   * @internal
   */
  dispose() {
    if (!this._driver) releaseRemovedStages(this._pipe?.stages);
    for (const e of this._list) freeImpl(e, true);
    disposeChain(this);
  }
  /**
   * Draw the frame through the chain. target: a render target to draw the finished picture into instead of the canvas (engine.gfx.renderOnce(target));
   * it gets the canvas's pixels (tone mapped, output color space). Why a target argument and not "set the render target first": the pipeline draws into whatever target is set.
   * @param {number} dt @param {any} [target] @returns {void}
   */
  render(dt, target = null) {
    this._followView();
    // A manual hold freezes the built pipeline, including the direct path before the first build.
    const usePipeline = this._own.on ? this.active : !!this._pipe;
    if (!usePipeline) { drawDirect(this, target); return; }
    renderChain(this, dt, target);
  }
  /**
   * @internal engine.camera or engine.scene was assigned while post.take() held the chain, or before a build ran: catch up once the engine owns the chain again.
   */
  _followView() {
    const nowCam = this.engine.camera, nowScene = this.engine.scene;
    if (!this._own.on) return;
    if (nowCam !== this._camera) {
      this._camera = nowCam;
      for (const e of this._list) freeImpl(e);
      this._sync();
    } else if (this._pipe && this._pipe.scene && this._pipe.scene !== nowScene) {
      this._sync();
    }
  }
  /** @internal */
  _prepareSceneSwap() { return preparePostViewSwap(this, { camera: this.engine.camera }); }
  /** @internal */
  _prepareCameraSwap(next) { return preparePostViewSwap(this, { camera: next }); }
  /** @internal The renderer's clear color when it stands in for a missing background: opaque and cleared by three (not the game), else null */
  _clearColor() {
    const r = this.engine.renderer;
    return r.autoClear && r.autoClearColor && r.getClearAlpha() === 1 ? r.getClearColor(this._clear ??= new THREE.Color()) : null;
  }
}

export const handRolled = [{ kind: 'post', seen: 'an EffectComposer or post pass of its own', use: 'engine.gfx.post.add(bloom()) with @threedog/post-effects (bloom, ao, lut, outline, dof), or add({ name, node })', code: /\bnew\s+(?:THREE\.)?(?:EffectComposer|UnrealBloomPass|RenderPass|OutputPass)\b/, quiet: /\bpost\.add\b/, docRef: 'recipes/24-post.md#post-effect-chain-your-own-pass-extra-render-passes' }];
