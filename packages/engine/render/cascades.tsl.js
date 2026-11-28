// Cascaded shadows on WebGPURenderer (the WebGPU half of cascades.js; loaded only through threedog/tsl, render/fx/index.js).
// Why three's CSMShadowNode and not the WebGL design: the cascades become the shadow node of the one light (light.shadow.shadowNode),
// so a material is lit by that light once and shadowed by whichever cascade covers it. Nothing is patched and the scene is never walked:
// the 'csm' patch, the per-frame scene visitor and engine.shadows.include() exist on WebGL only because there every cascade is a full
// DirectionalLight that would light an unpatched material N times (user decision 4, docs/plans/2026-11-03-webgpu-phase2.md).
// How it differs from the node used as-is, each one because the plain node would break something here:
// - The light's shadow camera gets near 1 / far lightMargin + 2 * maxFar before the node clones it into the cascades. The node only sizes
//   each cascade sideways and puts its light lightMargin behind the slice; with the old far kept, the far cascades' ground lies past far
//   and draws no shadow at all (what E2 saw). Three's WebGL CSM sets the same lightFar itself.
// - The cascades are built with engine.camera, never with whatever camera compiles first (a probe or photo render would own them).
// - Placement waits for frames whose cascade maps redraw (engine.shadows.budget): moving the cascade lights while the maps stay old
//   shifts every shadow, the same reason cascades.js only calls csm.update() on shadow frames.
// - Switching it on or off tells three's light node to rebuild its shadow (the light's 'dispose' event): the node caches the shadow it
//   built first and would keep drawing the old one.
import { Object3D } from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { redrawLightShadow, lightShadowPending, leftQuarter, registerWebGPUPart, rebuildShadow, syncProjection } from './backend.js';
import { initCascadeShadowNode, cascadeShadowNodesOf } from './threeCompat.js';

class CascadeNode extends CSMShadowNode {
  /** @param {any} e @param {any} light @param {any} S the cascade fields */
  constructor(e, light, S) {
    const custom = typeof S.split === 'function';
    super(light, { cascades: S.cascades, maxFar: S.maxFar, mode: custom ? 'custom' : S.split, customSplitsCallback: custom ? S.split : undefined, lightMargin: S.lightMargin });
    this.isCascadeNode = true;
    this.fade = S.fade;
    this._engine = e;   // underscore names: three walks a node's public fields looking for child nodes
    this._at = { x: Infinity, y: 0, z: 0 };   // camera position at the last early update
    this._pos = { x: 0, y: 0, z: 0 };
    this._aim = new Object3D();   // the light's target in world space, for three's node (updateBefore)
    this._proj = {};
    this._initBias = light.shadow.bias;
    this._initNormalBias = light.shadow.normalBias;
    const sc = light.shadow.camera;
    Object.assign(sc, { near: 1, far: S.lightMargin + 2 * S.maxFar }); sc.updateProjectionMatrix();
    light.shadow.shadowNode = this;
    rebuildShadow(light);
  }
  setup(builder) {
    // initCascadeShadowNode runs three's first-build step (cascade stand-in lights, frustums) with engine.camera instead of builder.camera
    if (this.camera === null) initCascadeShadowNode(this, this._engine.camera, builder.renderer);
    // the game's filter (pcss from threedog/tsl, or its own) reaches every cascade: three's LightShadow.copy, which made them, leaves filterNode out
    for (const l of this.lights) l.shadow.filterNode = /** @type {any} */ (this.light).shadow.filterNode;
    return super.setup(builder);
  }
  /** @param {any} frame @returns {boolean} false would make three call it again this frame (NodeFrame) */
  updateBefore(frame) {
    if (this.lights.length && !this.lights.some(l => l.shadow.autoUpdate || l.shadow.needsUpdate)) return true;   // no cascade map redraws this frame
    // three's node aims with light.target.position, a local value: a target under a parent gave shadows another direction than the light's own shading
    // (and than WebGL). The light is a child of the scene (checked at the call), so its position needs no such step
    const light = /** @type {any} */ (this.light), target = light.target;
    target.updateWorldMatrix(true, false);
    this._aim.position.setFromMatrixPosition(target.matrixWorld);
    light.target = this._aim;
    try { return super.updateBefore(frame); } finally { light.target = target; }
  }
  fit() {}
  gameMaterials() { return []; }
  /** The light's shadow values reach the cascades: bias and normalBias scale with each cascade's frustum width ratio (capped at 8x, aligned with WebGL) */
  shadowParams() {
    const s = /** @type {any} */ (this.light).shadow, lights = this.lights;
    const c0 = lights[0]?.shadow?.camera, w0 = c0 ? Math.abs(c0.right - c0.left) : 0;
    for (let i = 0; i < lights.length; i++) {
      const ls = lights[i].shadow, sc = ls.camera;
      const wi = sc ? Math.abs(sc.right - sc.left) : 0;
      const k = i === 0 ? 1 : (w0 > 1e-6 && wi > 1e-6 ? Math.min(8, Math.max(1, wi / w0)) : Math.min(8, i + 1));
      ls.bias = s.bias === this._initBias ? s.bias * k : s.bias;
      ls.normalBias = s.normalBias === this._initNormalBias ? s.normalBias * k : s.normalBias;
      ls.radius = s.radius;
      ls.blurSamples = s.blurSamples;
      ls.intensity = s.intensity;
      ls.autoUpdate = s.autoUpdate;
      ls.mapSize.copy(s.mapSize);
      if (s.needsUpdate) ls.needsUpdate = true;   // a budget asks on the light handed in; every cascade redraws with it
    }
    if (lights.length) s.needsUpdate = false;   // with cascades the light's own map is never drawn, so nothing else clears it
  }
  /**
   * Per frame: follow a new camera / projection, update early after a jump. The node reads the light's direction itself, so the first argument (the WebGL
   * cascades' direction) is unused @param {any} _ @param {number} updateEvery 1 = the shadow maps redraw every frame
   */
  frame(_, updateEvery) {
    const e = this._engine, cam = e.camera;
    if (this.camera === null) { this.shadowParams(); return; }   // not built yet: setup() takes engine.camera
    const projChanged = syncProjection(cam, this._proj);
    let force = false;
    if (this.camera !== cam || projChanged) { this.camera = cam; this.updateFrustums(); force = true; }
    this.shadowParams();
    cam.updateMatrixWorld();
    if (updateEvery <= 1) return;
    // not updating every frame: also update early when the camera left a quarter of the nearest cascade (teleport, fast travel)
    const near = this.breaks[0] * Math.min(cam.far, this.maxFar), w = cam.matrixWorld.elements, p = this._pos;
    p.x = w[12]; p.y = w[13]; p.z = w[14];
    if (force || leftQuarter(this._at, p, near)) { redrawLightShadow(e.renderer, this.light); this._at.x = p.x; this._at.y = p.y; this._at.z = p.z; }
    else if (lightShadowPending(e.renderer, this.light)) { this._at.x = p.x; this._at.y = p.y; this._at.z = p.z; }
  }
  /** Switch off: the cascade lights and maps go, the light gets its plain shadow back */
  drop() {
    const light = /** @type {any} */ (this.light);
    delete light.shadow.shadowNode;   // three tests `!== undefined`: null would count as a node
    for (const n of cascadeShadowNodesOf(this)) n.dispose();   // the node's own dispose() leaves the cascade maps on the GPU
    this.dispose();
    rebuildShadow(light);
  }
}

// cascades.js looks this up when the renderer is a WebGPURenderer (the WebGL bundle never imports three/webgpu); nothing to call
registerWebGPUPart('cascades', Object.freeze({ create: (e, light, S) => new CascadeNode(e, light, S) }));
