// Cascaded shadows of one DirectionalLight on WebGPURenderer: 2-4 maps along the view via three's CSMShadowNode, sharp near the camera, wide far away.
// One light, no material patch, no scene walk. The one cascade implementation of both backends: the engine's sun policy and the game's engine.gfx.shadows.add({ kind: 'cascades' })
// (render/shadows.js, native included) both build a CascadeNode.
// Why three's CSMShadowNode: the cascades become the shadow node of the one light (light.shadow.shadowNode),
// so a material is lit by that light once and shadowed by whichever cascade covers it. Nothing is patched and the scene is never walked.
// How it differs from the node used as-is, each one because the plain node would break something here:
// - The light's shadow camera gets near 1 / far lightMargin + 2 * maxFar before the node clones it into the cascades. The node only sizes
//   each cascade sideways and puts its light lightMargin behind the slice; with the old far kept, the far cascades' ground lies past far
//   and draws no shadow at all (what E2 saw). Three's WebGL CSM sets the same lightFar itself.
// - lightMargin, left out by the game, follows the casters' height (render/shadows.js marginFollower): setMargin moves every cascade camera's far plane with it.
// - Bias comes from meters per cascade (render/shadows.js writeBias): three's bias is a 0-1 depth, so one number meant a different offset in every cascade.
// - The cascades are built with engine.camera, never with whatever camera compiles first (a probe or photo render would own them).
// - Placement waits for frames whose cascade maps redraw (engine.gfx.shadows.add({ kind: 'budget' })): moving the cascade lights while the maps stay old
//   shifts every shadow, so frame() only updates the node on shadow frames.
// - Switching it on or off tells three's light node to rebuild its shadow (the light's 'dispose' event): the node caches the shadow it
//   built first and would keep drawing the old one.
import { Object3D } from 'three/webgpu';
import { CSMShadowNode } from 'three/addons/csm/CSMShadowNode.js';
import { engineOwned } from '../core/scene/things.js';
import { codedError } from '../core/base/errorHints.js';
import { redrawLightShadow, lightShadowPending, leftQuarter, rebuildShadow, syncProjection } from './backend.js';
import { initCascadeShadowNode, cascadeShadowNodesOf, prepareCamera } from './threeCompat.js';
import { writeBias, writeBlur, DEFAULT_BLUR } from './shadowBias.js';
import { slackReach } from './shadowBounds.js';
import { dropShadowFade } from './shadowFade.tsl.js';


export class CascadeNode extends CSMShadowNode {
  /** @param {{ camera: any, renderer: any }} e the engine, whose camera the cascades split @param {any} light @param {any} S the cascade fields */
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
    this._compactEnd = 0;
    this._blur = S.blur ?? DEFAULT_BLUR;   // meters at every cascade (each has its own texel), or undefined: the light's own radius in texels is copied (a game wrote it)
    this._bias = S.bias;   // { depth, normal } meters at the nearest cascade, or undefined: half a texel of each cascade
    const sc = light.shadow.camera;
    this._box = { near: sc.near, far: sc.far };   // Only depth changes on the original. Keep game edits to the lateral bounds on drop().
    Object.assign(sc, { near: 1, far: S.lightMargin + 2 * S.maxFar }); sc.updateProjectionMatrix();
    dropShadowFade(light);   // the engine's fading single-map node gives way (disposed, not left orphaned); it is mounted again once the cascades leave
    this.isEngineCascade = true;
    light.shadow.shadowNode = this;
    rebuildShadow(light);
    this.shadowParams();
  }
  setup(builder) {
    // initCascadeShadowNode runs three's first-build step (cascade stand-in lights, frustums) with the engine's camera instead of builder.camera
    if (this.camera === null) initCascadeShadowNode(this, this._engine.camera, builder.renderer);
    // the stand-in lights three makes in that step (and their targets) join the scene at its first updateBefore: the engine's, not the game's things (core/scene/things.js)
    for (const l of this.lights) engineOwned('cascades', l, l.target);
    // the game's filter (pcss from threedog/tsl, or its own) reaches every cascade: three's LightShadow.copy, which made them, leaves filterNode out
    for (const l of this.lights) l.shadow.filterNode = /** @type {any} */ (this.light).shadow.filterNode;
    return super.setup(builder);
  }
  updateFrustums() {
    // three splits this.camera's projectionMatrix in the renderer's clip space. The first build can run in a pass drawn with another camera (native's raster
    // path), before the renderer has drawn engine.camera, whose matrix is then still in three's WebGL default; frame() re-splits only when fov / aspect /
    // near / far change, so the cascades would keep that wrong frustum
    prepareCamera(this._engine.renderer, this.camera);
    super.updateFrustums();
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
  // Refit the existing maps. Two maps can fit a compact set of casters
  // without reducing reach. Extended ranges retain their first practical split.
  setReach(far, base, compact = 0) {
    if (far === this.maxFar && compact === this._compactEnd) return;
    this._compactEnd = compact;
    if (!this._originalSplit) this._originalSplit = [this.mode, this.customSplitsCallback];
    this.maxFar = far;
    if (compact) {
      this.mode = 'custom';
      this.customSplitsCallback = (_n, _near, end, out) => { out.push(compact / end, 1); };
    } else if (far > base) {
      this.mode = 'custom';
      this.customSplitsCallback = (n, near, end, out) => {
        const first = .5 * (near + (base - near) / n + near * (base / near) ** (1 / n));
        for (let i = 0; i < n - 1; i++) out.push((first / end) ** (1 - i / (n - 1)));
        out.push(1);
      };
    } else [this.mode, this.customSplitsCallback] = this._originalSplit;
    for (const light of [this.light, ...this.lights]) {
      const camera = light.shadow.camera;
      camera.far = this.lightMargin + 2 * far;
      camera.updateProjectionMatrix();
    }
    if (this.camera) this.updateFrustums();
    redrawLightShadow(this.light);
  }
  /** @param {{ depth?: number, normal?: number } | undefined} b meters at the nearest cascade */
  setBias(b) { this._bias = b; }
  /** @param {number | undefined} m meters of blur in every cascade; undefined: copy the light's radius (texels) as the game wrote it */
  setBlur(m) { this._blur = m; }
  /** A new lightMargin: the light distance behind each slice (three reads it each update) and every cascade camera's far plane with it @param {number} m */
  setMargin(m) { moveMargin(this, m); }
  /** The light's shadow values reach the cascades. Blur from meters per cascade (writeBlur: each cascade's own texel). Bias from meters per cascade (writeBias): given meters scale with each cascade's frustum width over the nearest one's (capped at 8x), left out it is half a texel of each */
  shadowParams() {
    const s = /** @type {any} */ (this.light).shadow, lights = this.lights;
    for (let i = 0; i < lights.length; i++) {
      const ls = lights[i].shadow;
      ls.mapSize.copy(s.mapSize);
      if (this._blur === undefined) ls.radius = s.radius; else writeBlur(ls, this._blur);
      ls.blurSamples = s.blurSamples;
      ls.intensity = s.intensity;
      ls.autoUpdate = s.autoUpdate;
      if (s.needsUpdate) ls.needsUpdate = true;   // a budget asks on the light handed in; every cascade redraws with it
    }
    writeCascadeBias(this, this._bias);
    if (lights.length) s.needsUpdate = false;   // with cascades the light's own map is never drawn, so nothing else clears it
  }
  /**
   * Per frame: follow a new camera / projection, update early after a jump. The node reads the light's direction itself
   * @param {number} updateEvery 1 = the shadow maps redraw every frame
   */
  frame(updateEvery) {
    const e = this._engine, cam = e.camera;
    if (this.camera === null || !cam) { this.shadowParams(); return; }   // not built yet: setup() takes engine.camera
    const projChanged = syncProjection(cam, this._proj);
    let force = false;
    if (this.camera !== cam || projChanged) { this.camera = cam; this.updateFrustums(); force = true; }
    this.shadowParams();
    cam.updateMatrixWorld();
    if (updateEvery <= 1) return;
    // not updating every frame: also update early when the camera left a quarter of the nearest cascade (teleport, fast travel)
    const near = this.breaks[0] * Math.min(cam.far, this.maxFar), w = cam.matrixWorld.elements, p = this._pos;
    p.x = w[12]; p.y = w[13]; p.z = w[14];
    if (force || leftQuarter(this._at, p, near)) { redrawLightShadow(this.light); this._at.x = p.x; this._at.y = p.y; this._at.z = p.z; }
    else if (lightShadowPending(this.light)) { this._at.x = p.x; this._at.y = p.y; this._at.z = p.z; }
  }
  /** Switch off: the cascade lights and maps go, the light gets its plain shadow and its own shadow box back, and that map is asked to draw (a light whose map
   *  does not redraw by itself, autoUpdate false or a frame budget, must not keep the picture from before the cascades) */
  drop() {
    const light = /** @type {any} */ (this.light), sc = light.shadow.camera;
    if (light.shadow.shadowNode === this) light.shadow.shadowNode = null;
    this.free();
    Object.assign(sc, this._box); sc.updateProjectionMatrix();
    rebuildShadow(light);
    redrawLightShadow(light);
  }
  /** Free the cascade maps and this node without touching the light: for a node the game has already replaced on light.shadow.shadowNode */
  free() {
    for (const n of cascadeShadowNodesOf(this)) n.dispose();   // the node's own dispose() leaves the cascade maps on the GPU
    this.dispose();
  }
}

/**
 * A new lightMargin on a CascadeNode: the light distance behind each slice (three reads it each
 * update) and every cascade camera's far plane with it, held with slack (render/shadows.js slackReach): a sun that sinks a little each frame, or casters streaming
 * in and out, re-project and redraw the maps seldom, not every frame
 * @param {any} csm @param {number} m
 */
function moveMargin(csm, m) {
  const to = slackReach(csm.lightMargin, m);
  if (to === csm.lightMargin) return;
  csm.lightMargin = to;
  for (const l of [csm.light, ...csm.lights]) { const c = l.shadow.camera; c.far = to + 2 * csm.maxFar; c.updateProjectionMatrix(); }
  redrawLightShadow(csm.light);
}

/**
 * Each cascade's bias from meters (writeBias), every frame on a CascadeNode: three copies the
 * light's 0-1 bias into the cascades once, times (i + 1), so a far plane that moves with the margin, or a light bias written for another box, gave every cascade the wrong offset.
 * Given meters scale with each cascade's frustum width over the nearest one's (capped at 8x); left out, half a texel of each cascade
 * @param {any} csm @param {{ depth?: number, normal?: number } | undefined} spec meters at the nearest cascade
 */
function writeCascadeBias(csm, spec) {
  const lights = csm.lights, c0 = lights[0]?.shadow?.camera, w0 = c0 ? Math.abs(c0.right - c0.left) : 0;
  for (let i = 0; i < lights.length; i++) {
    const sc = lights[i].shadow.camera, wi = sc ? Math.abs(sc.right - sc.left) : 0;
    const k = i === 0 ? 1 : (w0 > 1e-6 && wi > 1e-6 ? Math.min(8, Math.max(1, wi / w0)) : Math.min(8, i + 1));
    writeBias(lights[i].shadow, spec, k);
  }
}

/**
 * Build the cascades of a light (CascadeNode) in the browser engine's one slot. One set per engine.
 * @param {any} e @param {any} light @param {{ cascades: number, maxFar: number, fade: boolean, lightMargin: number, split: any }} S
 * @param {string} who the entry, for the errors
 * @returns {any}
 */
export function createCascades(e, light, S, who) {
  if (e._cascades) throw codedError('shadow-cascades', `${who}: cascaded shadows are already on for light '${e._cascades.light.name || e._cascades.light.type}', and an engine draws one set. Switch those off first (handle.remove())`);
  return (e._cascades = new CascadeNode(e, light, S));
}

/** Remove the engine's cascades, if any (CascadeNode.drop: the light's shadow box comes back and the plain map redraws) @param {any} e */
export function dropCascades(e) {
  e._cascades?.drop();
  e._cascades = null;
}
