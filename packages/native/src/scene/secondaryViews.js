// Native secondary views share the existing adaptive ladder. No second
// frame clock, no flags written to a light, and no camera or target clones.
// Leave authored budgets alone. Hold the previous shadow *before* Three
// computes its new matrices, keeping the sampled depth and transform paired.
import { BasicShadowMap, PCFShadowMap, PCFSoftShadowMap, Matrix4, Object3D } from 'three/webgpu';
import { cascadeShadowNodesOf, drawnShadowMap } from '../../../engine/render/threeCompat.js';
import { Inputs, stockCascadeUpdates } from './cascadeReuse.js';
import { mirrorInputs } from './mirrorInputs.js';
import { DetailDraws } from './detail.js';
import { CascadeFit } from './cascadeFit.js';

const { onBeforeRender, onAfterRender } = Object3D.prototype;
const depthOnly = type => type === BasicShadowMap || type === PCFShadowMap || type === PCFSoftShadowMap;
const FAR = 2, SLOW = 1, STILL = 0, CUT = -1;

function safe(r, scene) {
  return r._renderDepth > 0 && r.drawingPipeline === r._nativeDrawing && r._nativeDrawing.policy?.views !== false &&
    r.records.enabled && !r.records.probe && !r._nativeDrawing.verify &&
    !r.backend._stream.step && !r.backend._compileScope &&
    !r._precompilationState && !r._currentRenderBundle &&
    scene.onBeforeRender === onBeforeRender && scene.onAfterRender === onAfterRender;
}

function motion(prev, camera) {
  const a = prev.elements, b = camera.matrixWorld.elements;
  if (prev.equals(camera.matrixWorld)) return STILL;
  const d2 = (a[12] - b[12]) ** 2 + (a[13] - b[13]) ** 2 + (a[14] - b[14]) ** 2;
  let angle = 0;
  for (let i = 0; i < 12; ++i) angle += (a[i] - b[i]) ** 2;
  // Never carry history through a camera cut, large turn or teleport.
  if (!(d2 < 1 && angle < 0.045)) return CUT;
  return d2 < 0.0025 && angle < 0.00045 ? SLOW : FAR;
}

function lens(k, c, jitter) {
  k.add(c); k.add(c.layers.mask); k.add(c.near); k.add(c.far);
  k.add(c.zoom); k.add(c.fov); k.add(c.aspect); k.add(c.reversedDepth);
  const p = c.projectionMatrix.elements;
  // Upscalers jitter the offsets every frame. Only an adaptive, one-frame
  // hold may ignore jitter. Lossless reuse always compares the full lens.
  for (let i = 0; i < 16; i++) if (!jitter || (i !== 8 && i !== 9)) k.add(p[i]);
}

export class SecondaryViews {
  constructor() {
    this.level = 0;
    this.detail = new DetailDraws();
    this.lastShadow = this.lastMirror = this.lastLOD = -Infinity;
    this.frame = this.epoch = this.shadowEpoch = this.fullShadowEpoch = -1;
    this.pose = new Matrix4();
    this.projection = new Matrix4();
    this.cameraInputs = new Inputs();
    this.fit = new CascadeFit();
    this.depth = new WeakMap();
    this.children = new WeakMap();
    this.mirrors = new WeakMap();
    this.targets = new WeakMap();
    this.mirrorMaterials = new WeakSet();
  }

  attach(engine) {
    this.engine = engine;
    if (engine.host?.nativeFrames) return; // Fixed native projections need no adaptive JS controller.
    const a = engine.view.adaptive;
    // Keep the same registration even when bypassed: registration order
    // determines priority and explicit step lists may name native.views.
    this.knob = {
      name: 'native.views',
      down: () => {
        if (!engine.quality || engine.draw || !a.on || engine.renderer?._nativeDrawing?.policy?.views === false) return false;
        const f = engine.renderer.info.frame;
        if (this.level === 0 && f - Math.max(this.lastShadow, this.lastMirror) <= 2) this.level = 1;
        else if (this.level === 1 && f - this.lastLOD <= 2) this.level = 2;
        else return false;
        return true;
      },
      up: () => { this.level = Math.max(0, this.level - 1); },
    };
    this.step = a.register(this.knob, { at: 'lighting' });
  }

  disableViews() {
    if (!this.knob) return;
    // Undo only our own notches. The game can replace a named step.
    const held = this.engine.view.adaptive.held;
    while (held?.get(this.knob.name)?.step === this.knob) held.get(this.knob.name).undo();
    this.level = 0;
    this.resetHistory();
  }

  dispose() {
    this.step?.remove();
    this.detail.retire(Infinity);
    this.knob = this.step = this.engine = null;
  }

  get adaptive() {
    const e = this.engine;
    return this.level > 0 && e?.view.adaptive.on && e.quality && !e.draw && !e.quality.pending;
  }

  // Quality copies the source pose into its own render camera. Matching
  // the game's camera here would reject every real scene-pass request.
  get camera() { return this.engine?.quality?.camera; }

  resetHistory() {
    this.fit = new CascadeFit();
    this.frame = this.epoch = this.shadowEpoch = this.fullShadowEpoch = -1;
    this.lastShadow = this.lastMirror = this.lastLOD = -Infinity;
    this.mirrors = new WeakMap();
    this.targets = new WeakMap();
    this.children = new WeakMap();
    this.depth = new WeakMap();
  }

  detailView(r, scene, camera, view, depthPass) {
    const e = this.engine;
    if (!e || !e.view.adaptive.on || e.draw || !this.camera || e.scene !== scene ||
        !safe(r, scene) || r.getMRT() || r.getRenderTarget()?.scissorTest) return false;
    if (view?.active) return view.node.bounces === false && !view.node.depth && view.source === this.camera &&
      !view.node.forceUpdate && !r.raytracing?.reflections && !scene.overrideMaterial && !r.getRenderObjectFunction();
    const sun = e._cascades;
    if (!depthPass || !sun || !sun.light.shadow.autoUpdate || r.shadowMap.autoUpdate === false ||
        e._gameLights?.budgeted(sun.light) || r.shadowMap.transmitted || !depthOnly(r.shadowMap.type)) return false;
    for (const l of sun.lights) if (l.shadow.camera === camera) return l.shadow.autoUpdate;
    return false;
  }

  describe() {
    const e = this.engine;
    if (!e || !e.quality || e.draw) return { mode: 'unmanaged', level: 0 };
    const f = e.renderer.info.frame;
    const lods = e.quality._authoredLods;
    return { mode: e.view.adaptive.on ? 'adaptive' : 'fixed', level: this.adaptive ? this.level : 0,
      authoredLods: lods ? { selected: lods.selected, reduced: lods.reduced } : null,
      cascadesSeen: f - this.lastShadow <= 2, reflectionsSeen: f - this.lastMirror <= 2, lodSeen: f - this.lastLOD <= 2 };
  }

  // The same main camera and gather drive all nested views. A second
  // top-level draw in one frame is never a continuation of this history.
  measure(r, scene, c) {
    if (this.epoch === r._renderEpoch) {
      // A later node can replace the managed camera or change its pose.
      // Invalidate the next comparison too: earlier draws used a different
      // source, so no single pose describes this frame's history.
      if (this.measuredCameraId !== c.id || !this.pose.equals(c.matrixWorld) || !this.projection.equals(c.projectionMatrix)) {
        this.frame = -1;
        this.speed = CUT;
      }
      return this.speed;
    }
    const f = r.info.frame, k = this.cameraInputs;
    k.begin();
    k.add(scene); k.add(this.engine.camera); k.add(this.level);
    if (this.engine.quality?.upscaleMode) k.matrix(this.engine.camera.projectionMatrix);
    lens(k, c, !!this.engine.quality?.upscaleMode);
    const previous = k.generation;
    this.speed = k.finish() === previous && f === this.frame + 1 ? motion(this.pose, c) : CUT;
    this.pose.copy(c.matrixWorld);
    this.projection.copy(c.projectionMatrix);
    this.measuredCameraId = c.id;
    this.frame = f;
    this.epoch = r._renderEpoch;
    return this.speed;
  }

  // Only ordinary engine-managed directional cascades are eligible. A
  // shadow with a custom update interval already has an owner.
  cascades(frame, node) {
    const r = frame.renderer, e = this.engine, scene = frame.scene, c = frame.camera;
    if (!e || e.draw || e.quality?.pending || node !== e._cascades || this.shadowEpoch === r._renderEpoch ||
        c !== this.camera || c.isArrayCamera || scene !== e.scene || !safe(r, scene)) return;
    this.shadowEpoch = r._renderEpoch;
    const light = node.light, s = light.shadow;
    // Three r188 WebGPU has no global autoUpdate field by default. Only
    // an explicit false is a veto. The per-light flags remain authoritative.
    if (e._gameLights?.budgeted(light)) {
      if (r._nativeDrawing.evidence) r._nativeDrawing.evidence.budgeted++;
      return;
    }
    if (!s.autoUpdate || r.shadowMap.autoUpdate === false) return;
    if (!depthOnly(r.shadowMap.type) || r.shadowMap.transmitted || !r.shadowMap.enabled ||
        s.mapSize.x < 1 || s.mapSize.y < 1 || node.lights.length < 2) return;
    this.lastShadow = r.info.frame;
    const g = r._nativeDrawing._gathers.get(scene);
    if (!g?.current(r._renderEpoch) || !stockCascadeUpdates(node, g)) return;
    const speed = this.measure(r, scene, c);
    if (!this.adaptive) {
      this.fit.place(frame, node, g, speed === CUT, e.gfx?.shadows?._blur?.filterNode);
      return;
    }
    const input = r._nativeDrawing.cascades.inputsFor(g, this.level > 1);
    if (!input) return;
    const children = cascadeShadowNodesOf(node);
    for (let i = 0; i < children.length; i++) {
      const child = children[i], shadow = child.shadow, t = child.shadowMap;
      if (!shadow.autoUpdate || !t?.depthTexture || t.textures.length || t.scissorTest) continue;
      let state = this.children.get(shadow);
      if (!state) {
        state = { inputs: new Inputs(), frame: -1, epoch: -1, counted: -1 };
        this.children.set(shadow, state);
      }
      const k = state.inputs, before = k.generation;
      k.begin();
      k.add(node); k.add(input); k.add(input.generation);
      k.add(this.level); k.add(c.layers.mask); k.add(shadow.camera.layers.mask);
      k.matrix(light.matrixWorld); k.matrix(light.target.matrixWorld);
      k.matrix(shadow.camera.projectionMatrix); k.add(shadow.mapSize.x); k.add(shadow.mapSize.y);
      k.add(r.shadowMap.type); k.add(r.getClearDepth()); k.add(r.opaque); k.add(r.transparent);
      k.viewState(r.backend);
      k.add(t); k.add(t.depthTexture); k.add(t.depthTexture.version); k.add(t.width); k.add(t.height);
      const v = t.viewport;
      k.add(v.x); k.add(v.y); k.add(v.z); k.add(v.w);
      const same = k.finish() === before;
      this.depth.set(t.depthTexture, state);
      state.epoch = r._renderEpoch;
      if (state.gather?.deref() !== g) state.gather = new WeakRef(g);
      state.serial = g.serial;
      state.far = i > 0;
      state.mask = c.layers.mask;
      state.type = r.shadowMap.type;
      state.version = t.depthTexture.version;
      state.hold = same && speed > STILL && (speed !== SLOW || i > 0) &&
        r.info.frame % 2 === 1 && state.frame === r.info.frame - 1 &&
        !s.needsUpdate && !r.shadowMap.needsUpdate && !shadow.needsUpdate &&
        drawnShadowMap(r, shadow) === t && t.width === shadow.mapSize.x && t.height === shadow.mapSize.y;
    }
  }

  hold(frame, node) {
    const r = frame.renderer, state = this.children.get(node.shadow);
    if (!state?.hold || state.epoch !== r._renderEpoch || frame.scene !== this.engine?.scene ||
        (frame.camera !== this.camera && r._reflectionViews?.get(frame.camera)?.source !== this.camera) ||
        !r.shadowMap.enabled || r.shadowMap.autoUpdate === false ||
        state.mask !== frame.camera.layers.mask || node.shadow.needsUpdate ||
        !node.shadow.autoUpdate || r.shadowMap.needsUpdate || !this.adaptive ||
        state.frame !== r.info.frame - 1) return false;
    // A nested view or another node may run between the scheduling
    // decision and Three's update. The original owner still has veto.
    const sun = this.engine._cascades?.light, target = node.shadowMap, c = this.camera;
    const g = r._nativeDrawing._gathers.get(frame.scene);
    if (!g?.current(r._renderEpoch) || state.gather.deref() !== g || g.serial !== state.serial) return false;
    if (!sun?.shadow.autoUpdate || sun.shadow.needsUpdate || this.engine._gameLights?.budgeted(sun) ||
        !target?.depthTexture || this.depth.get(target.depthTexture) !== state ||
        state.type !== r.shadowMap.type || r.shadowMap.transmitted || !state.inputs.sameViewState(r.backend) ||
        target.depthTexture.version !== state.version || target.scissorTest ||
        target.width !== node.shadow.mapSize.x || target.height !== node.shadow.mapSize.y ||
        drawnShadowMap(r, node.shadow) !== target || !safe(r, frame.scene) ||
        !stockCascadeUpdates(this.engine._cascades, g) ||
        !c || this.measure(r, frame.scene, c) === CUT) return false;
    if (state.counted !== state.epoch) {
      state.counted = state.epoch;
      r.frame.views.deferredCascades++;
    }
    return true;
  }

  depthReady(r, reused = false) {
    const state = this.depth.get(r.getRenderTarget()?.depthTexture);
    if (!state || state.epoch !== r._renderEpoch) return;
    state.frame = (reused || state.accepted) && state.inputs.sameViewState(r.backend) ? r.info.frame : -1;
    state.hold = false;
    if (state.far) this.fullShadowEpoch = r._renderEpoch;
  }

  written(texture) {
    const entry = texture && (texture.isDepthTexture ? this.depth.get(texture) : this.targets.get(texture));
    if (entry) { entry.frame = -1; entry.accepted = false; }
  }

  mirrorReady(r, entry) {
    entry.frame = entry.accepted && entry.inputs.sameViewState(r.backend) ? r.info.frame : -1;
  }

  mirror(r, scene, camera, view) {
    const source = view.source, node = view.node, target = r.getRenderTarget();
    const prev = this.mirrors.get(camera);
    const f = r.info.frame, last = prev?.frame;
    // A failure, forced update, facing-away clear, different source or
    // reallocation must never expose an earlier frame as a reusable draw.
    if (prev) prev.frame = -1;
    if (!target?.texture || node.bounces !== false || node.forceUpdate || node.depth || target.samples ||
        target.scissorTest || source.isArrayCamera || !safe(r, scene) || !r.autoClear ||
        scene.overrideMaterial != null || scene !== this.engine?.scene || source !== this.camera ||
        this.engine.draw || !this.engine.quality || r.raytracing?.reflections) return null;
    const g = r._nativeDrawing._gathers.get(scene);
    if (!g?.current(r._renderEpoch)) return null;
    const adaptive = !!this.adaptive;
    this.lastMirror = f;
    if (!adaptive && scene.environment) return null;
    const speed = adaptive ? this.measure(r, scene, source) : STILL;
    const entry = prev ?? { inputs: new Inputs(), frame: -1 };
    if (!prev) this.mirrors.set(camera, entry);
    // A moving fixed-quality source always draws. Leave the previous
    // frame invalid and sample fresh surfaces on the first stationary
    // draw. Adaptive holds must inspect surfaces even during motion.
    if (adaptive) entry.fixedPose = null;
    else if (!entry.fixedPose) entry.fixedPose = source.matrixWorld.clone();
    else if (!entry.fixedPose.equals(source.matrixWorld)) {
      entry.fixedPose.copy(source.matrixWorld);
      r._nativeDrawing.evidence?.skip('views.mirrorMotion');
      return null;
    }
    const k = entry.inputs, before = k.generation;
    k.begin();
    k.add(target); k.add(target.texture); k.add(target.texture.version);
    k.viewState(r.backend);
    k.add(target.width); k.add(target.height); k.add(camera.layers.mask);
    k.add(camera.coordinateSystem); k.add(camera.reversedDepth);
    const vp = target.viewport;
    k.add(vp.x); k.add(vp.y); k.add(vp.z); k.add(vp.w);
    k.add(r.getActiveCubeFace()); k.add(r.getActiveMipmapLevel());
    k.add(scene); k.add(this.engine.camera); k.add(this.level); k.add(adaptive); k.add(view.target); k.matrix(view.target.matrixWorld);
    lens(k, source, adaptive && !!this.engine.quality.upscaleMode);
    if (!adaptive) k.matrix(source.matrixWorld);
    if (!mirrorInputs(k, r, scene, g, view, this.mirrorMaterials, adaptive)) {
      k.values.length = 0;
      return null;
    }
    const same = k.finish() === before;
    this.targets.set(target.texture, entry);
    if (same && last === f - 1 && node.hasOutput && r._textures.has(target.texture)) {
      if (!adaptive) {
        entry.frame = f;
        r.frame.views.reusedReflections++;
        return true;
      }
      // Draw both planes together on the frame with reduced shadow work.
      // A moving mirror without a sun still has a maximum one-frame delay.
      if (speed > STILL && (this.fullShadowEpoch === r._renderEpoch || f % 2 === 0)) {
        r.frame.views.deferredReflections++;
        return true;
      }
    }
    return entry;
  }
}
