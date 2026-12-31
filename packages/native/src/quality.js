// Zero-knob picture quality orchestrator: mounts the managed RenderPipeline + AO + upscaler + ray/GI wheels.
// Capability/method tables live in quality/resolve.js, exposure/post buffers in quality/exposurePost.js, lighting/GI helpers in quality/gi.js.
import { attachViewSampling, useLighting } from '../../engine/render/fx/postWebGPU.tsl.js';
import { syncDaylight } from './picturePolicy.js';
import { ensureDefaultEnvironment } from '../../engine/render/lights.js';
import { ScenePass } from './quality/ScenePass.js';
import RenderPipeline from 'three/src/renderers/common/RenderPipeline.js';
import { Vector2 } from 'three/src/math/Vector2.js';
import * as TSL from 'three/tsl';
import { pass, mrt, output, specularColorBlended, vec3, vec4, uniform, Fn, rtt } from 'three/tsl';
import { ao } from 'three/addons/tsl/display/GTAONode.js';
import { denoise } from 'three/addons/tsl/display/DenoiseNode.js';
import { hasCustomShadow } from './ray/lightingModel.js';
import { getRTUniforms, rtSegmentShadow } from './rtNodes.js';
import { upscale, upscaleMRT, renderSizeOf, QUALITY_RATIOS } from './upscale/UpscaleNode.js';
import { createGiPass, getGiPass } from './gi/registry.js';
import './gi/ddgiPass.js';
import { ensureNativeRt } from './gi/rtLoader.js';
import { setRegirLevers, describeRegir, describeEmitters, describeIgnoredNodes, describeRayDiagnostics, updateRaytracingScene } from './raytracing.js';
import { UnsignedByteType, DoubleSide, PerspectiveCamera, OrthographicCamera, NodeMaterial } from 'three/webgpu';
import { LEVELS, POINT_LEVELS, levelIn } from '../../engine/render/graphics.js';
import { AUTO_EXPOSURE } from '../../engine/render/exposureCore.js';
import { indirectAO } from '../../engine/render/aoCore.js';
import { coded, codedError } from '../../engine/core/base/errorHints.js';
import { warnOnce } from '../../engine/core/base/validate.js';
import { sceneVisitor } from '../../engine/core/scene/sceneDelta.js';
import { prepareLevel } from '../../engine/core/assets/assetLod.js';
import { canDisplayLevel } from './scene/detail.js';
import { setFramePass, framePassOf, registerGuide } from '../../engine/render/passCompile.js';
import { restorePostEffects } from '../../engine/render/postSwap.js';
import { SUN_MAP } from '../../engine/render/shadows.js';
import { POST_BYTE_BUFFERS, resolvePostBuffers } from './quality/postBuffers.js';
import { probeChoice, LIGHTS, REGIR, CACHE, levelCap, CACHE_TABLE_DOWN, presetSettings, HIGH, AO_DEFAULTS, PATHS, defaultRays, RES, presetForShare, probeCaps, pickUpscaleMode, resolveMethod, methodChoices, devicePreset, cameraTypeError } from './quality/resolve.js';
import { planPostBuffers, resolveExposure, describeExposure, buildExposure, syncExposure, readExposure, syncAO, setLinearView, readLinearView } from './quality/exposurePost.js';
import { createPostTransactionManager } from './quality/postTransaction.js';
import { setupQualityLighting, syncQualityLightingHistory, setupQualityGI, receivesProbes, releaseQualityGI, onQualityLightingJump, applyQualityRestir, syncRestirPool, describeGiState, describeRenderPath, describeGiInfo } from './quality/gi.js';

export { presetSettings, defaultRays, resolveMethod, methodChoices, devicePreset };

// A material may be used by thousands of objects. Each new attachment layout invalidates it once.
export function invalidateSceneMaterials(scene) {
  const unique = new Set();
  scene.traverse(({ material }) => {
    if (Array.isArray(material)) {
      for (const item of material) if (item) unique.add(item);
    } else if (material) unique.add(material);
  });
  for (const material of unique) material.needsUpdate = true;
}
// Disposal is irreversible. A target listener must neither mask the original
// build error nor roll a committed replacement back onto disposed resources.
function release(name, fn) {
  try { fn(); }
  catch (error) {
    warnOnce(coded('module-dispose', 'Quality: ' + name + ' cleanup failed. Check dispose listeners. ' + String(error)), 'pipeline-dispose:' + name);
  }
}

const _v2 = new Vector2();
const DEFAULT_SUN_SIZE = 0.5;

export class Quality {
  /** @param {{settings?: (() => Record<string, any>) | null, upscaler?: string, log?: boolean, rt?: boolean, restir?: string, exposure?: { ev100?: number }, exposureSource?: (() => any) | null, shadowSwitch?: boolean}} opts
   *  shadowSwitch: true (default, a bare Quality: tools, the scoreboard) turns renderer.shadowMap.enabled on while it lives and puts it back; the engine passes false, its shadows.enabled point owns the switch and Quality only reads the flag (no shadow map on the raster path, no shadow ray on the ray path);
   *  settings: the graphics levels now, read every frame: { shadows, lightShadows, gi (levels of those points: low | medium | high | ultra), renderScale (a share, 0.5 to 1) }; a missing key runs at the point's top level.
   *  engine.js passes the engine's own points (engine.gfx.quality); a bare Quality (a tool, the scoreboard) gives none and gets the 'high' preset, or presetSettings(name) for another;
   *  upscaler: 'auto' (default: DLSS, else FSR3, else none) | 'off' | 'dlss' | 'fsr3' (a method, not a precision: the ray path always uses DLSS Ray Reconstruction); a method the card lacks throws native-quality-unsupported;
   *  rt: false (default) turns ray tracing off (the raster path: three's plain lighting);
   *  restir: 'auto' (on when the scene has more local lights than the level's analytic slots on the ray path) | 'on' | 'off' | 'reference' (ReSTIR's lights, brute force with a shadow ray per light: for comparing images);
   *  restirSpatial: ReSTIR's spatial reuse, 'biased' (default; cheapest, darkens pixels next to thin occluders) | 'unbiased' (up to 11 visibility rays per pixel, about +0.4 ms at 1280x720; noisier with many lights; restir.js tsl_rsSpatial);
   *  regir: 'auto' (the ReGIR grid runs when there are more than REGIR_MIN_LIGHTS local lights) | 'on' (whatever the light count: tests, calibration) | 'off';
   *  exposure: { ev100 }: a fixed exposure in EV100 (engine/render/units.js: multiplier = UNIT / (1.2 * 2^EV100), clear sun is 15) that replaces the metering (an authored exposure; the fixed look of tools and the lighting gate). renderer.toneMappingExposure stays a trim on top of either, as in three.
   *  exposureSource: the engine's 'autoExposure' effect as a function ({ key, speedUp, speedDown, min, max, pivot, keepDark, keepBright, areas? } read every frame, or null = the effect is off and exposure stays 1): the one owner of auto exposure, the same effect the browser runs
   *  (histogram metering, centre weighted, darkest / brightest tenth dropped, compensation curve: engine/render/exposureCore.js). No source (a bare Quality, the scoreboard): the effect's own defaults, exposureCore.js AUTO_EXPOSURE;
   *  clock: the picture's time `{ time, dt }` in seconds (the engine passes { get time() { return engine.time.now('ambient'); } }; the object is read live): auto exposure adapts on it, so it holds still while a still freeze does; needed unless exposure.ev100 is given */
  constructor(renderer, { owner = null, settings = null, upscaler = 'auto', log = true, holdShadow = null, rt = defaultRays(), restir = 'auto', restirSpatial = 'biased', regir = 'auto', exposure = {}, exposureSource = null, clock = null, aoSource = null, shadowSwitch = true, postBuffers = undefined, maxPostAttachments = null, ddgi = undefined, giPass = null, sceneColor = null } = {}) {
    if (sceneColor !== null && typeof sceneColor !== 'function') throw codedError('native-quality-option', 'quality.sceneColor must be a TSL builder function');
    this._owner = owner;
    this.sceneColor = sceneColor;
    this._pipelineBuilds = 0;
    if (giPass !== null && (typeof giPass !== 'string' || !giPass.trim())) {
      throw codedError('native-quality-option', `quality: giPass must be a non-empty pass id or null, got ${JSON.stringify(giPass)}`);
    }
    // An explicit pass selects the GI stage. The launch override must also
    // remove its probe selector, otherwise setupQualityGI can recreate it.
    const disableProbes = owner?._attribution?.cliNoDdgi === true;
    const namedProbe = getGiPass(giPass)?.stage === 'probe';
    this.giPassOpt = disableProbes && namedProbe ? null : giPass;
    this.exposureOpt = resolveExposure(exposure);
    const { fixed } = this.exposureOpt;
    if (fixed === null && !(clock && Number.isFinite(clock.time))) throw codedError('native-quality-clock', `new Quality(renderer, { clock }): auto exposure adapts on the picture's clock, pass clock: { time } (the engine's ambient time, engine.time.now('ambient'); a tool may pass { get time() { return performance.now() / 1000; } }) or exposure: { ev100 }`, TypeError);
    this.clock = clock;
    this._ownsShadowSwitch = shadowSwitch;
    this.settingsSource = settings ?? (() => HIGH);
    // what the engine's 'ao' post effect asks for ({ radius, intensity, resolutionScale }, or null = no AO): the one owner of the AO knobs, the same effect the browser runs.
    // No source (a bare Quality, the scoreboard): the effect's own defaults
    this.aoSource = aoSource ?? (() => AO_DEFAULTS);
    // what the engine's 'autoExposure' effect asks for (its params, or null = off), read every frame by _syncExposure; no source: the effect's own defaults
    this.exposureSource = exposureSource ?? (() => AUTO_EXPOSURE);
    this._expAreas = null;
    this._postBuild = null;
    this._baseOutputNode = null;
    this._hdrOutputNode = null;
    this._finalOutputNode = null;
    this._finalColorTransform = true;
    this._linSrc = null;
    this._postTx = createPostTransactionManager(this);
    this.postBuffersOn = resolvePostBuffers(postBuffers);
    this._postBuffers = [];
    this._postBuffersKey = '';
    this._sceneSamples = 0;
    this._postBuffersPacked = false;
    this._maxPostAttachments = maxPostAttachments;
    this.renderer = renderer;
    this._was = { shadowMap: renderer.shadowMap.enabled, lighting: renderer.lighting, raytracing: renderer.raytracing, engineGI: renderer.engineGI, fogRayVisibility: renderer.fogRayVisibility };   // what dispose() puts back
    this.log = log;
    this._holdShadow = holdShadow;       // the engine's one writer of a light's shadow.autoUpdate (core/scene/gameLights.js holdShadow); a bare Quality (a tool) has none and writes the flag itself
    if (!['auto', 'on', 'off', 'reference'].includes(restir)) throw codedError('native-quality-option', `quality: unknown restir '${restir}' (expected auto | on | off | reference)`);
    this.restirOpt = restir;
    if (!['biased', 'unbiased'].includes(restirSpatial)) throw codedError('native-quality-option', `quality: unknown restirSpatial '${restirSpatial}' (expected biased | unbiased)`);
    this.restirSpatial = restirSpatial;
    if (!['auto', 'on', 'off'].includes(regir)) throw codedError('native-quality-option', `quality: unknown regir '${regir}' (expected auto | on | off)`);
    this.regirOpt = regir;
    this.restirOn = false;
    this.restir = null;                  // the ReSTIR passes once mounted (see _setupLighting / _setupPipeline)
    this.scenePass = null;               // the pipeline's scene pass once mounted (frame generation tags its depth and velocity)
    this.restirWhy = 'not checked yet';
    this.restirActive = null;            // the runtime switch (null until the first _apply)
    this._restirFits = true;             // the render size is inside the ReSTIR buffers (render() re-checks each frame; outside = the lights go clustered)
    // what this wrote on the game's own objects, put back by dispose(). shadows: light -> { hold } (a light whose map it froze for the ray path)
    this._written = { shadows: new Map(), pool: null };
    this.content = { changes: 0, last: null };   // describe(): what contentChanged() re-decided
    this._rtRequested = !!rt;
    this.caps = probeCaps(renderer, { rt, upscaler });
    if (this.caps.path === 'rays' || this.caps.upscale === 'dlss-rr' || restir === 'on' || restir === 'reference' || giPass === 'rtgi' || giPass === 'restir') {
      ensureNativeRt(giPass || (this.caps.path === 'rays' ? 'rt' : restir));
    }
    const choice = probeChoice(owner,ddgi,giPass,namedProbe,disableProbes);
    this.ddgiSource = choice.source;
    this.ddgiOpt = choice.requested;
    this.ddgiOn = this.ddgiOpt && this.caps.path === 'raster' && !!this.caps.rayHardware;
    this._autoProbes = this.ddgiOn && this.ddgiSource === 'profile-auto';
    this.upscaleMode = pickUpscaleMode(this.caps, upscaler);
    // At HD and below, a 1.5x scale starts with at most 720p. Resolve at display
    // resolution when the raster driver can do that, retaining the adaptive steps.
    this._nativeAA = !!owner && this.upscaleMode === 'dlss' && this.caps.dlaa && !['low','medium'].includes(this.caps.ceiling);
    // A refused or pending point still contains what the player asked for.
    // Only the accepted request may change the active DLAA/DLSS resolution.
    this._upscalerChoice = upscaler;
    this._autoNotch = this._manualNotch = 0;
    this._lv = this._readLevels();
    this._sig = '';
    this.prepared = false;
    this._disposed = false;
    this._aoSet = null;
    this._lastDecidedScene = null;
    // Ray code is compiled into materials only when the GPU can use it. The fog reads ray visibility whenever the ray path is on, with the local lights' rays.
    this._fogRay = null;
    if (this.caps.path === 'rays') {
      this._writeRaytracing();
      this._fogRay = {
        segment: rtSegmentShadow,
        // metres the fog volume covers by default with ray visibility (the fog option `distance` wins; the module's own default is 96): measured at 1080p within the 1 ms budget (colonnade 0.197 ms, 16 lamps 0.772 ms)
        defaultDistance: 160,
      };
      this.renderer.fogRayVisibility = this._fogRay;
    } else if (this.ddgiOn) {
      // Lightweight RayQuery probe GI: sync TLAS/lights/sky for probes only (zero per-pixel ray shadows or reflections).
      this._writeRaytracing();
    }
  }

  /** The one writer of renderer.raytracing (what the materials compile ray code for); the gates are written only in _apply, the GI wheel in _setupGI. */
  _writeRaytracing(sunAngularSize = DEFAULT_SUN_SIZE) {
    this.renderer.raytracing = this.caps.path === 'rays'
      ? { shadows: true, reflections: true, sunAngularSize }
      : { shadows: false, reflections: false, probes: !this._autoProbes || !!this.renderer.engineGI?.ddgi, sunAngularSize };
  }

  /** The upscale node of the pipeline (null without an upscaler): frame generation reads its camera jitter. */
  get upscaler() { return this._upscale ?? null; }
  get _resNotch() { return this._manualNotch + this._autoNotch; }

  /** The render-resolution preset in force: the one renderScale asks for, pressed down by the notches auto quality took. */
  get _baseResolution() {
    if (this._nativeAA && this._lv.renderScale >= 1 && this._upscalerChoice === 'auto') {
      const size = this.renderer.getDrawingBufferSize(_v2);
      if (size.width * size.height <= 1920 * 1080) return 'native';
    }
    return presetForShare(this._lv.renderScale);
  }
  get res() {
    const index = RES.indexOf(this._baseResolution) + this._resNotch;
    return index < 0 ? 'native' : RES[Math.min(RES.length - 1, index)];
  }
  /** The levers in force: what the graphics levels turn into on this card, and the algorithm of its path. */
  get levers() {
    const l = this._lv, cap = lv => LEVELS.indexOf(lv) > LEVELS.indexOf(this.caps.ceiling) ? this.caps.ceiling : lv;
    const path = PATHS[this.caps.path];
    return { shadow: SUN_MAP[l.shadows], lights: LIGHTS[cap(l.lightShadows)], regir: REGIR[cap(l.gi)], cache: CACHE[cap(l.gi)], ...path, ao: path.ao && !!this._aoWanted && !this._disposed };
  }
  /** The levels the settings source gives now, a missing point at its top level and a level the point lacks at its nearest (render/graphics.js levelIn). */
  _readLevels() {
    const s = this.settingsSource();
    return { ...Object.fromEntries(Object.entries(POINT_LEVELS).map(([k, lv]) => [k, levelIn(s, k, lv)])), renderScale: s.renderScale ?? 1 };
  }
  /** The compile-time ceiling of the slots the scene is prepared with: the level the card holds (caps.ceiling) */
  get _maxLevers() { return { lights: LIGHTS[levelCap(this.caps.ceiling, 'lightShadows')], regir: REGIR[levelCap(this.caps.ceiling, 'gi')] }; }

  /** Build everything that depends on the scene: GI wheel, ray wheels, pipeline. Call once the scene has its content, before the first render.
   *  The pipeline draws from a camera of its own (this.camera), kept equal to the game's every frame (see _syncCamera), so the game may swap its camera later. */
  async prepare(scene, camera) {
    if (this.prepared) return;
    const r = this.renderer;
    if (this._owner?.quality === this) this._owner.scene = scene;
    this.scene = scene;
    this.camera = camera.isOrthographicCamera ? new OrthographicCamera() : new PerspectiveCamera();
    this.camera.matrixWorldAutoUpdate = false;   // its world matrix is the game camera's, copied in
    this._syncCamera(camera);
    this._preparedAt = r.info.frame;
    if (this._ownsShadowSwitch) r.shadowMap.enabled = true;   // the raster path draws shadow maps; on the ray path no material sets a shadow node up (raytracing.js setupRayShadow), so none is drawn
    const sunSize = scene.userData.sunAngularSize;
    if ((this.caps.path === 'rays' || this.ddgiOn) && sunSize !== undefined) this._writeRaytracing(sunSize);

    this._setupLighting(scene);
    this._setupGI(scene);
    this._setupPipeline(scene, this.camera);
    this._lastDecidedScene = scene;
    this._watchScene(scene);
    this.prepared = true;
    this._apply();
  }

  /** Watch the drawn scene for content the decisions read. A plain scene.add tells nobody, and a game that loads its model and lights after the first frame
   *  (prepare runs on the first drawable frame, often an empty scene) kept the decisions of the empty scene. Only what can change a decision marks the scene:
   *  a light (the light road), any mesh while the ray path has no GI wheel. Not seen: castShadow switched on an
   *  object already in the scene or a changed shadowNode (call contentChanged() then). */
  _watchScene(scene) {
    this._watch?.remove();
    for (const light of this._written.shadows.keys()) this._thaw(light);
    this._sceneLights = new Set();
    this._managedLods = new Set();
    this._authoredLods = { observed: 0, selected: 0, reduced: 0, manual: 0, incompatible: 0, excluded: 0 };
    this._probeMeshes = this._autoProbes ? new Set() : null;
    const needsGI = this.caps.path === 'rays' || this.ddgiOn || this.giPassOpt;
    let meshes = 0;
    this._watch = sceneVisitor(scene, {
      enter: o => {
        if (o.isLOD) this._managedLods.add(o);
        if (o.isMesh) this._probeMeshes?.add(o);
        if (o.isLight) { this._sceneLights.add(o); this._contentDirty = true; }
        if (o.isMesh && needsGI) {
          meshes++;
          if (!this.renderer.engineGI) this._contentDirty = true;
        }
      },
      leave: o => {
        if (o.isLOD) this._managedLods.delete(o);
        this._probeMeshes?.delete(o);
        if (o.isLight) { this._sceneLights.delete(o); this._thaw(o); }
        if (o.isLight || (o.isMesh && needsGI && --meshes === 0 && this._ownedGI)) this._contentDirty = true;
      },
    });
    this._watch.sync();   // the walk of what is there now: prepare / the re-decision just read it
    this._contentDirty = false;
  }

  /** Copy the game camera's pose and lens into the pipeline's camera. Not Camera.copy: that clones children and userData every frame. */
  _syncCamera(src) {
    const c = this.camera;
    if (!!c.isPerspectiveCamera !== !!src.isPerspectiveCamera) throw cameraTypeError(c, src);
    // A camera replacement starts a shot. Ordinary motion reuses its exposure and reconstruction.
    if (this._sourceCamera && this._sourceCamera !== src) {
      this.resetHistory();
    }
    this._sourceCamera = src;
    src.updateWorldMatrix(true, false);
    c.matrix.copy(src.matrix);
    c.matrixWorld.copy(src.matrixWorld);
    c.matrixWorldInverse.copy(src.matrixWorldInverse);
    src.matrixWorld.decompose(c.position, c.quaternion, c.scale);
    c.layers.mask = src.layers.mask;
    c.near = src.near; c.far = src.far; c.zoom = src.zoom;
    if (c.isPerspectiveCamera) { c.fov = src.fov; c.aspect = src.aspect; c.focus = src.focus; c.filmGauge = src.filmGauge; c.filmOffset = src.filmOffset; }
    else { c.left = src.left; c.right = src.right; c.top = src.top; c.bottom = src.bottom; }
    c.view = src.view ? { ...src.view } : null;
    c.updateProjectionMatrix();
  }

  /** The game swapped its camera (engine.camera = c). Checked at once so a camera of the wrong projection fails at the assignment, not in the middle of a frame; the pose and lens are copied each frame by render(). */
  setCamera(camera) {
    // The projection is fixed before user stage builders run, not just after prepare returns.
    if (this.camera && !!this.camera.isPerspectiveCamera !== !!camera.isPerspectiveCamera) throw cameraTypeError(this.camera, camera);
  }

  /** Four-step transaction hook for `engine.camera = camera`: validates projection in prepare, resets temporal/exposure history only on commit. */
  prepareCameraSwap(camera) {
    this.setCamera(camera);
    if (!this.prepared) return null;
    return {
      commit: () => {
        this.invalidatePostCandidates('camera-changed');
        this.resetHistory();
        this._sourceCamera = camera;
        this._syncCamera(camera);
      },
    };
  }

  /** Many local lights: mount NativeLighting (clustered + the level's analytic slots). Decided here, so no material recompiles later.
   *  Re-run by contentChanged(): the clustered road can still be mounted late; ReSTIR cannot (it is in the scene pass's MRT and the pipeline), so a ReSTIR that is
   *  newly wanted is only reported in restirWhy. Returns what changed: { lighting, restirMissed }. */
  _setupLighting(scene) { return setupQualityLighting(this, scene); }
  _setupGI(scene) {
    const state = setupQualityGI(this, scene);
    const rays = this.renderer.raytracing;
    if (this._autoProbes && rays?.probes !== !!this.renderer.engineGI?.ddgi) {
      try { this._writeRaytracing(rays?.sunAngularSize); }
      catch (error) {
        // Another renderer may own the shared ray inputs. A refused request
        // must not leave a new pass mounted or touch a borrowed one.
        if (state === 'built') releaseQualityGI(this);
        throw error;
      }
    }
    return state;
  }

  // In-place material/visibility changes do not emit Object3D membership events.
  _needsProbes() {
    for (const mesh of this._probeMeshes) if (receivesProbes(mesh, this.scene)) return true;
    return false;
  }
  _onLightingJump() { onQualityLightingJump(this); }

  /** Request or clear on-demand scene MRT attachments for external post effects (experimental quality.postBuffers). */
  setPostBuffers(requested = [], install = null, samples = this._sceneSamples) {
    if (this._buildingStage) throw codedError('native-post-conflict', 'Cannot change buffers while building a scene stage');
    if (!this.postBuffersOn) {
      if (requested.length > 0) {
        throw codedError('native-post-conflict', 'native post buffers require experimental quality.postBuffers: true (or THREEDOG_NATIVE_POST_BUFFERS=1)');
      }
    }
    // Samples and attachments must change atomically, including rollback on a failed post build.
    const sceneSamples = this.upscaleMode ? 0 : samples;
    const plan = planPostBuffers(this, requested);
    if (plan.key === this._postBuffersKey && sceneSamples === this._sceneSamples) return false;
    // An upscaler already supplies velocity. Changing only that request changes visibility, not the MRT.
    const sameLayout = this.upscaleMode && this._postBuffers.filter(b => b !== 'velocity').join(',') ===
      plan.list.filter(b => b !== 'velocity').join(',');
    const layout = { _sceneSamples: sceneSamples, _postBuffers: plan.list, _postBuffersKey: plan.key, _postBuffersPacked: plan.packed };
    if (!sameLayout && this._pipeline && this.prepared) {
      if (this._postHeld?.()) throw codedError('native-post-conflict', 'Release post.take() before changing post buffers');
      this._setupPipeline(this.scene, this.camera, { install, layout });
      this._apply();
      return true;
    }
    Object.assign(this, layout);
    return !sameLayout;
  }

  /** Return the TSL node for an active on-demand post buffer, or null if not allocated. */
  postBufferNode(name) {
    if (!this.postBuffersOn || !this.scenePass || !this._postBuffers.includes(name)) return null;
    if (name === 'metalRough' && this._postBuffersPacked) return this.scenePass.getTextureNode('velocity').zw;
    return this.scenePass.getTextureNode(name);
  }

  get _gtao() { return this._aoSet?.gtao; }
  get _aoPrePass() { return this._aoSet?.prePass; }
  get _aoDenoised() { return this._aoSet?.smooth; }

  _makeAO(scene, camera, strength) {
    const set = indirectAO(scene, camera, { tsl: TSL, three: { NodeMaterial, DoubleSide }, pass, gtao: ao, denoise: this.caps.software ? null : denoise, strength, bentNormals: !!this.renderer.engineGI?.ddgi, contact: true });
    set.prePass.renderTarget.name = 'aoPrePass';
    set.map.value.name = 'aoDenoise';
    return set;
  }

  // DDGI can appear after an empty prepare, or disappear with the last
  // receiver. Only its AO guide changes layout. Preserve the scene buffers,
  // exposure, upscaler, post ownership and temporal history.
  _syncAOGuide(scene) {
    const old = this._aoSet;
    if (!old || !!old.context.value.aoBentNormalWorld === !!this.renderer.engineGI?.ddgi) return false;
    const next = this._makeAO(scene, this.camera, this._aoStrength);
    next.setScale(old.scale, this._aoRes);
    next.nodes.push(registerGuide(this.scenePass, next.prePass, () => this.levers.ao));
    this._aoSet = next;
    this.scenePass._matrixGuide = next.prePass;
    useLighting(next.nodes, this.scenePass, next.context);
    // PassNode builds the context's update list into its parent graph.
    // Invalidate it even when the final post output still has the same identity.
    this._pipeline.needsUpdate = true;
    this._releaseAO(old);
    return true;
  }

  // User scene stages can reject the new layout. Build against an unpublished pass
  // and release only its resources on failure, leaving the live camera and output intact.
  _buildSceneStage(scene, camera, buffers, samples) {
    const r = this.renderer;
    const scenePass = new ScenePass(scene, camera, samples);
    scenePass.renderTarget.name = 'scene';
    let restir = null, aoSet, sampledSource = null;
    this._buildingStage = true;
    try {
      const extra = {};
      // ReSTIR shades the lights from the G-buffer: the RR guides already carry albedo, normal + roughness and velocity, f0 is the one thing it adds
      // Pack RGB transmission into three unused guide alphas instead of allocating
      // a full-resolution color target. The guide RGB stays on the opaque surface.
      if (this.restirOn) extra.f0 = vec4(specularColorBlended, Fn(builder => builder.material.isSheetFilter ? output.b : output.a)());
      // Experimental N2 on-demand scene buffers: zero extra attachments when none are requested.
      const packed = !this.upscaleMode && buffers.includes('velocity') && buffers.includes('metalRough');
      if (this.postBuffersOn && buffers.length > 0) {
        const want = new Set(buffers);
        const hasUpscaleVel = !!this.upscaleMode;
        if (want.has('normal')) extra.normal = TSL.normalView;
        if (want.has('diffuse')) extra.diffuse = TSL.diffuseColor;
        if (want.has('velocity') && !hasUpscaleVel) {
          extra.velocity = packed ? TSL.vec4(TSL.velocity, TSL.vec2(TSL.metalness, TSL.roughness)) : TSL.velocity;
        }
        if (want.has('metalRough') && !packed) extra.metalRough = TSL.vec2(TSL.metalness, TSL.roughness);
      }
      // The scene pass's MRT belongs to Quality alone: output + what the upscaler needs + what ReSTIR reads + active N2 post buffers.
      const sceneMRT = this.upscaleMode ? upscaleMRT(this.upscaleMode, extra) : mrt({ output, ...extra });
      // under ReSTIR the guides are the G-buffer it shades: blended surfaces off it (lighting.js offGBuffer, lit by the roads instead) do not write them (NativeBackend)
      if (this.restirOn) sceneMRT.opaqueGuides = true;
      sceneMRT.raySheets = true;
      scenePass.setMRT(sceneMRT);
      for (const b of POST_BYTE_BUFFERS) if (b in extra) scenePass.getTexture(b).type = UnsignedByteType;
      const beauty = scenePass.getTextureNode('output');
      // lights shaded by ReSTIR (radiance at render resolution, written after the scene pass) join the beauty before GI
      let lit = beauty.rgb;
      if (this.restirOn) {
        const size = r.getDrawingBufferSize(new Vector2()), ratio = Math.min(...Object.values(QUALITY_RATIOS));
        restir = createGiPass('restir', { scenePass, camera, maxSize: [Math.ceil(size.width / ratio), Math.ceil(size.height / ratio)], mode: this.restirOpt === 'reference' ? 'reference' : 'restir', spatial: this.restirSpatial });
        const weight = vec3(...['albedo', 'specularAlbedo', 'f0'].map(name => scenePass.getTextureNode(name).a));
        lit = lit.add(restir.node.rgb.mul(weight));
      }
      // Ambient occlusion on the indirect light only: the shared setup (engine/render/aoCore.js says why: a depth / normal prepass, GTAO, its denoise and
      // builtinAOContext on the scene pass, so the lighting model multiplies only its indirect diffuse / specular). The raster path's AO; the ray path gates it off (PATHS).
      // Measured on the bedroom (RTX 5060 laptop, 200 frames): prepass 0.03 ms + denoise 0.1-0.3 ms GPU on low / medium, so the cheaper-looking
      // alternative (last frame's AO reprojected by velocity) is not worth its ghosting at disocclusions and the velocity it needs on the non-upscaled path.
      // shortcut: the software adapter (WARP) fails to create the denoise pipeline (cause not investigated), so it gets the raw AO; look into it if a software adapter ever matters
      // radius / intensity / resolution come from the engine's 'ao' effect (aoSource, applied every frame by _syncAO); GTAO's other knobs stay at three's defaults, as in the browser
      const strength = uniform(1);
      aoSet = this._makeAO(scene, camera, strength);
      scenePass._matrixGuide = aoSet.prePass;
      scenePass.contextNode = TSL.context({});
      useLighting(aoSet.nodes, scenePass, aoSet.context);
      const source = this.restirOn ? vec4(lit, beauty.a) : beauty;
      // Raster already has a texture. A computed composite needs a snapshot only for offset samples.
      const sampleInput = () => source === beauty ? beauty : (sampledSource ??= rtt(source, null, null, { resolutionScale: 1 }));
      const composite = this.sceneColor ? this.sceneColor(source, attachViewSampling({ scenePass, camera, scene, tsl: TSL }, sampleInput))
        : this.restirOn ? source : null;
      if (this.sceneColor && !composite?.isNode) throw codedError('native-quality-option', 'quality.sceneColor must return a TSL vec4 node');
      return { scenePass, restir, aoSet, strength, composite, sampledSource };
    } catch (error) {
      this._releasePipeline({ scenePass, _aoSet: aoSet, restir, sampledSource });
      throw error;
    } finally { this._buildingStage = false; }
  }

  _setupPipeline(scene, camera, { install = this._postBuild, layout = null, deferRetire = false } = {}) {
    const r = this.renderer;
    const prevFramePass = framePassOf(r);
    const { scenePass, restir, aoSet, strength, composite, sampledSource } = this._buildSceneStage(scene, camera, layout?._postBuffers ?? this._postBuffers, layout?._sceneSamples ?? this._sceneSamples);
    const next = {
      ...layout,
      scenePass, restir, sampledSource, _aoStrength: strength,
      _aoSet: aoSet, _aoWanted: !!this.aoSource(), _aoRes: 1,
      _pipeline: new RenderPipeline(r), _composite: null, _upscale: null, _ae: null, _expP: null,
      _baseOutputNode: null, _hdrOutputNode: null, _finalOutputNode: null, _finalColorTransform: true,
      _lin: null, _linSrc: null,
    };
    // Keep the previous resources alive through synchronous extension callbacks.
    const previous = Object.fromEntries(Object.keys(next).map(key => [key, this[key]]));
    Object.assign(this, next);
    try {
      if (composite) {
        this._composite = rtt(composite, null, null, { resolutionScale: 1 });
        this._composite.renderTarget.name = 'composite';
      }
      const exposure = this._exposure();
      this._upscale = this.upscaleMode ? upscale(scenePass, { mode: this.upscaleMode, quality: this.res, color: this._composite, prebuild: RES.slice(Math.max(0, RES.indexOf(this.res))), exposure: exposure.texture }) : null;
      const out = this._upscale || this._composite || scenePass.getTextureNode('output');
      this._baseOutputNode = TSL.vec4(out.rgb.mul(exposure.value), out.a);
      this.installPost(null);
      install?.();
    } catch (error) {
      this._releasePipeline(this);
      Object.assign(this, previous);
      throw error;
    }
    setFramePass(r, scenePass);
    aoSet.nodes.push(registerGuide(scenePass, aoSet.prePass, () => this.levers.ao));
    if (!deferRetire && previous._pipeline) {
      this._releasePipeline(previous);
      r.releaseRenderObjectsOf(camera);
      invalidateSceneMaterials(scene);
    }
    this._applyScale();
    // Match PassNode.updateBefore at startup. A 1x1 target makes the first
    // draw replace the clustered light buffer and invalidate compiled materials.
    const size = r.getDrawingBufferSize(_v2);
    scenePass.setSize(size.width, size.height);
    aoSet.prePass.setSize(size.width, size.height);
    this._pipelineBuilds++;
    return { previous, prevFramePass };
  }

  /** Attach or refresh TSL post stages (hdr / tone / ldr / final) on top of Quality's base output node; null restores plain Quality output. */
  setPostBuilder(fn, held = null) {
    this._postHeld = held;
    this._postBuild = fn;
    if (!this._pipeline) return;
    if (this._postHeld?.()) return;
    if (fn) fn();
    else this.installPost(null);
  }

  /** Stage an async GPU-verified post graph candidate committed only at a valid frame boundary. */
  stagePostCandidate(spec) { return this._postTx.stage(spec); }

  /** Invalidate any in-flight or ready async post candidate (called on resize, scene swap, post.take(), or dispose). */
  invalidatePostCandidates(reason = 'invalidated') { this._postTx.invalidate(reason); }

  // Only Quality writes its output pipeline. The host supplies a graph builder.
  installPost(build) {
    const pipeline = this._pipeline;
    if (!pipeline) return null;
    // Post builders borrow the same view as the scene stage. Replacing it here
    // would either recurse into this builder or silently lose the new scene.
    const previous = this._buildingStage;
    let graph;
    this._buildingStage = true;
    try { graph = build?.(this._baseOutputNode); }
    finally { this._buildingStage = previous; }
    this._hdrOutputNode = graph?.hdrNode ?? this._baseOutputNode;
    this._finalOutputNode = graph?.outputNode ?? this._baseOutputNode;
    this._finalColorTransform = !graph;
    if (pipeline.outputNode !== this._finalOutputNode || pipeline.outputColorTransform !== !graph) {
      pipeline.outputColorTransform = !graph;
      pipeline.outputNode = this._finalOutputNode;
      pipeline.needsUpdate = true;
    }
    return graph ? { pipeline, scenePass: this.scenePass, stages: graph.stages } : null;
  }

  /** The exposure the output is multiplied by: metered on the GPU each frame (shared with 3.x autoExposure), or the game's fixed multiplier. */
  _exposure() { return buildExposure(this); }
  _syncExposure() { syncExposure(this); }
  /** Camera cut with the same object. Ordinary lens and pose updates keep history. */
  resetHistory() {
    this.resetExposure();
    this.renderer._nativeDrawing?.secondary?.resetHistory();
    this._upscale?.resetHistory();
    this.restir?.reset();
    this.renderer.engineGI?.ddgi?.clear();
  }

  resetExposure() { this._exposureS?.reset(); }
  readExposure() { return readExposure(this); }

  /** Render-resolution scale of the effect and the composite target follows the upscale preset (the scene pass is scaled by the upscaler itself). */
  _applyScale() {
    const s = this._upscale ? 1 / this._upscale.ratio : 1;
    this._aoSet?.setScale(s, this._aoRes);   // the shared AO follows the render size (engine/render/aoCore.js): prepass, denoised map, GTAO at s x the 'ao' effect's own level (gfx.ao)
    this._composite?.setResolutionScale(s);
    this.sampledSource?.setResolutionScale(s);
  }


  _syncAO() { syncAO(this); }
  _applyRestir(t) { applyQualityRestir(this, t); }

  // Query the actual scale after the upscaler has accepted this frame's size.
  _fitRestir() {
    const d = this.renderer.getDrawingBufferSize(_v2), [w, h] = renderSizeOf(this._upscale?.ratio ?? 1, d.width, d.height);
    const fits = this.restir.fits(w, h);
    if (fits === this._restirFits) return false;
    this._restirFits = fits;
    if (this.log) console.warn(`[quality] restir ${fits ? 'back on' : `off: render size ${w}x${h} exceeds its buffers (${this.restir.describe().bufferSize.join('x')}); local lights are clustered`}`);
    return true;
  }

  /** Push the current levels into the runtime levers. Only uniforms, target sizes and probe state: no shader changes. */
  _apply(levels = this._readLevels()) {
    this._lv = levels;
    this._sig = this._signature();
    const t = this.levers;
    if (this.caps.path === 'rays') {
      const u = getRTUniforms();
      this._was.rayQuality ??= { samples: u.sunShadowSamples.value, cutoff: u.specRoughCutoff.value };
      // DLSS-RR denoises 1-2 rotated sun-disc rays. Very rough non-metals reuse RTGI.
      u.sunShadowSamples.value = this.upscaleMode === 'dlss-rr' ? (this._lv.shadows === 'high' || this._lv.shadows === 'ultra' ? 2 : 1) : 8;
      u.specRoughCutoff.value = 0.80;
    }
    // AO off: prepass, GTAO and its denoise are not run at all and the scene pass samples a white stand-in (= no occlusion).
    // Disabled means no depth prepass, even during startup. Enabling the
    // effect later can pay a first-use compilation cost.
    const aoOn = t.ao;
    const aoWhy = PATHS[this.caps.path].ao ? "ao off (the 'ao' effect is off or removed)" : "ao off (the ray path's GI carries the occlusion)";
    this.renderer.frame.gate(this._gtao, aoOn, { why: aoWhy, standIn: this._aoDenoised ? null : 'white', outputs: [this._gtao.getTextureNode().value] });
    this.renderer.frame.gate(this._aoPrePass, aoOn, { why: aoWhy, standIn: null });   // only GTAO reads it
    if (this._aoDenoised) this.renderer.frame.gate(this._aoDenoised, aoOn, { why: aoWhy, standIn: 'white', outputs: [this._aoSet.map.value] });
    if (this.lighting) { this.lighting.analyticSlots = t.lights; this.lighting.rayShadows = t.rtShadow; }   // NativeLightsNode.setLights re-scores against it every frame: fewer shadow-casting local lights keep a map and exact shading
    if (this._upscale) { this._upscale.setQuality(this.res); this._applyScale(); }
    if (this.restir) this._fitRestir();
    this._applyRestir(t);
    this.renderer.engineGI?.ddgi?.setLevel?.(this._lv.gi);
    if (this.caps.path === 'rays' || this.ddgiOn) setRegirLevers(this.renderer, { mode: this.regirOpt, maxSlots: this._maxLevers.regir, slots: t.regir });
    // the ray path's shadows (the sun's, point and spot lights': raytracing.js) come from rays, so their maps stop redrawing; the raster path draws them again.
    // The sun's map size and cascades are the engine's (render/lights.js, render/shadows.js), not written here
    for (const l of this._sceneLights) {
      if (!t.rtShadow || !(l.isDirectionalLight || l.isPointLight || l.isSpotLight) || !l.castShadow || !l.shadow || l.userData.lightPoolReal || hasCustomShadow(l)) { this._thaw(l); continue; }
      if (this._written.shadows.has(l) || !l.shadow.autoUpdate) continue;   // a map the game keeps static itself is not ours to switch
      const hold = this._holdShadow?.(l) ?? null;
      this._written.shadows.set(l, { hold });
      if (hold) hold.draw(false); else l.shadow.autoUpdate = false;
    }
  }

  /** Give a light's map back to drawing every frame after the ray path froze it @param {any} l */
  _thaw(l) {
    const w = this._written.shadows.get(l);
    if (!w) return;
    this._written.shadows.delete(l);
    if (w.hold) w.hold.release(); else { l.shadow.autoUpdate = true; l.shadow.needsUpdate = true; }
  }

  /** What _apply read: the levels and the resolution notches. render() compares it every frame (a handful of reads), so a preset, a player's pick or core's adaptive step lands at once. */
  _signature() { const l = this._lv; return `${l.shadows}|${l.lightShadows}|${l.gi}|${l.renderScale}|${this._resNotch}|${this.res}`; }

  /** The render resolution as one step of core's adaptive controller (nativeHost resolutionStep): down = the next coarser upscaler preset, up = back; the player's renderScale is the ceiling.
   *  No upscaler, no step (the picture's size is the window's). */
  resolutionStep(automatic = false) {
    // Explicit Quality steps (e.g. tools) do not belong to the host ladder.
    const key = automatic ? '_autoNotch' : '_manualNotch';
    const room = () => this._upscale && RES.indexOf(this.res) < RES.length - 1;
    return {
      down: () => { if (!room()) return false; this[key]++; this._apply(); return true; },
      up: () => { if (this[key] > 0) { this[key]--; this._apply(); } },
      lowered: () => this[key] > 0,
      text: () => `resolution preset ${this._baseResolution} -> ${this.res}`,   // loweredText: the notice names it like the browser's resolution step
    };
  }

  /** Draw one frame of the scene through the managed pipeline, from `camera` (any camera of the projection it was prepared for). A scene other than the prepared one
   *  must be announced first (contentChanged(scene)). Before prepare() the frame is drawn plain. */
  render(scene, camera) {
    const r = this.renderer;
    if (!this.prepared) { r.render(scene, camera); return; }
    if (scene !== this.scene) throw codedError('native-quality-scene', `Quality.render: the scene is not the one the pipeline was prepared for; call quality.contentChanged(scene) when the game swaps its scene (engine.scene = s does)`);
    this._watch.sync();
    if (this._owner?.host?.daylightFallback && syncDaylight(this._owner, scene, this._sceneLights, camera)) ensureDefaultEnvironment(this._owner);
    this._owner?._defaultEnv?.sync?.();
    const daylight = scene.environmentNode ? null : scene.environment?.userData?.managedDaylight ? scene.environment : null;
    if (daylight !== this._lastDaylight) {
      if (this._lastDaylight !== undefined) invalidateSceneMaterials(scene);
      this._lastDaylight = daylight;
    }
    if (this._autoProbes && this._needsProbes() !== this._probeDemand) this._contentDirty = true;
    this._flushContent();
    this._syncCamera(camera);
    if (this._focus) this._focus.setFromMatrixPosition(this.camera.matrixWorld);
    const levels = this._readLevels();
    if (this._autoNotch) {
      const a = this._owner?.view.adaptive;
      if (!a?.on || (a.steps && !a.steps.includes('resolution')) || levels.renderScale !== this._lv.renderScale) this._autoNotch = 0;
    }
    this._lv = levels;
    if (this._signature() !== this._sig) this._apply(levels);
    else if (this.restir && this._fitRestir()) this._applyRestir(this.levers);
    // The scene pass uses a camera copy. Choose authored levels using the
    // source view before ray collection, once for the entire managed draw.
    const decisions = this._authoredLods;
    decisions.observed = decisions.excluded = this._managedLods.size;
    decisions.selected = decisions.reduced = decisions.manual = decisions.incompatible = 0;
    if (this._managedLods.size && this._owner?.camera === camera && this._owner.scene === scene) {
      const selected = this._selectedLevels ??= [];
      const start = selected.length;
      try {
        for (const lod of this._managedLods) {
          if (!lod.autoUpdate) {
            decisions.manual++;
            decisions.excluded--;
            continue;
          }
          const state = prepareLevel(lod, this._owner, canDisplayLevel);
          if (state) {
            selected.push(state);
            decisions.selected++;
            decisions.excluded--;
            if (state.incompatible) decisions.incompatible++;
            if (lod.getCurrentLevel() > 0) decisions.reduced++;
          }
        }
        return this._renderPrepared(scene, camera);
      } finally {
        while (selected.length > start) selected.pop().held = false;
      }
    }
    return this._renderPrepared(scene, camera);
  }

  _renderPrepared(scene, camera) {
    const r = this.renderer;
    // Synchronize the raytracing scene once per frame after onBeforeDraw hooks and before the scene pass
    updateRaytracingScene(r, scene, { camera });
    if (r.engineGI) syncQualityLightingHistory(this);
    // the radiance cache / DDGI clipmap probes / custom GI passes are updated after the ray scene went up and before the scene pass reads them
    r.engineGI?.perPixel?.cache?.update(r, this.camera, this.levers.cache, CACHE_TABLE_DOWN);
    r.engineGI?.ddgi?.update(r, this.camera);
    r.engineGI?.custom?.update?.(r, this.camera);
    this._syncAO();
    this._syncExposure();
    // Commit any verified async post candidate strictly at the frame boundary before pipeline.render().
    this._postTx.commitAtFrameBoundary();
    // RenderPipeline restores these fields and runs its after callbacks only on success.
    const tone = r.toneMapping, space = r.outputColorSpace, xr = r.xr.enabled;
    try {
      this._pipeline.render();
    } catch (error) {
      r.xr.enabled = xr;
      r.toneMapping = tone;
      r.outputColorSpace = space;
      this._upscale?.clearViewOffset();
      this._upscale?.resetHistory();
      throw error;
    }
  }

  /** The scene's content changed (assets loaded, a model hot-reloaded or its baked version swapped in) or the game swapped its scene: decide again what prepare() decided from
   *  the content. Re-decided: the GI wheel (made once the scene has meshes), the clustered light road, the sun's size. Not re-decidable: ReSTIR (restirWhy says so).
   *  Shaders: a decision that changes what materials compile (the GI wheel, a newly mounted light road) rebuilds them here, inside this call, which the
   *  engine makes at load / reload time; the same decisions again compile nothing. Several calls before the next frame are one re-decision (see flushContent()); the promise resolves with the list of what changed once that frame's flush ran.
   *  @param {import('three').Scene} [scene] the scene to draw from now on (default: the same one) */
  contentChanged(scene = this.scene) {
    if (this.prepared && this._owner?.quality === this && scene !== this.scene) {
      this._owner.scene = scene;   // public compatibility path; the engine stages it below before publishing
      return this._contentBatch();
    }
    return this._changeContent(scene);
  }

  /** Four-step transaction hook for `engine.scene = scene`: stages candidate pipeline/post without retiring outgoing passes or resetting history until commit/retire. */
  prepareSceneSwap(scene) {
    if (this._buildingStage && scene !== this.scene) throw codedError('native-post-conflict', 'Cannot swap scenes while building a scene stage');
    if (!this.prepared || scene === this.scene) return null;
    if (this.sceneColor && this._postHeld?.()) throw codedError('native-post-conflict', 'Release post.take() before swapping scenes with quality.sceneColor');
    this.invalidatePostCandidates('scene-changed');

    const previousScene = this.scene;
    const post = this._owner?.gfx?.post ?? null;
    const prevPostPipe = post ? post._pipe : null;
    const prevEffects = post ? post._list.map(e => ({ e, impl: e._impl, read: e._read, bufKey: e._bufKey })) : [];
    const prevBuilds = this._pipelineBuilds;
    const prevHdr = this._hdrOutputNode;
    const prevFinal = this._finalOutputNode;
    const prevCT = this._finalColorTransform;
    const prevPipeOut = this._pipeline?.outputNode;
    const prevPipeCT = this._pipeline?.outputColorTransform;

    const restoreEffects = () => {
      restorePostEffects(prevEffects);
      if (post) post._pipe = prevPostPipe;
      if (!this.sceneColor) {
        this.scenePass.scene = this._aoPrePass.scene = previousScene;
        this._hdrOutputNode = prevHdr;
        this._finalOutputNode = prevFinal;
        this._finalColorTransform = prevCT;
        if (this._pipeline && (this._pipeline.outputNode !== prevPipeOut || this._pipeline.outputColorTransform !== prevPipeCT)) {
          this._pipeline.outputNode = prevPipeOut;
          this._pipeline.outputColorTransform = prevPipeCT;
          this._pipeline.needsUpdate = true;
        }
      }
    };

    let retiredPipeline = null;
    let stagedPost = [];
    if (post) post._stagingRetire = [];
    this.scene = scene;
    try {
      if (this.sceneColor) {
        retiredPipeline = this._setupPipeline(scene, this.camera, { deferRetire: true });
      } else {
        this.scenePass.scene = this._aoPrePass.scene = scene;
        this._postBuild?.();
      }
      stagedPost = post?._stagingRetire ?? [];
    } catch (error) {
      restoreEffects();
      this.scene = previousScene;
      throw error;
    } finally {
      if (post) post._stagingRetire = null;
    }

    return {
      rollback: () => {
        restoreEffects();
        if (retiredPipeline) {
          this._releasePipeline(this);
          Object.assign(this, retiredPipeline.previous);
          this._pipelineBuilds = prevBuilds;
          setFramePass(this.renderer, retiredPipeline.prevFramePass);
          this._applyScale();
        }
        this.scene = previousScene;
      },
      commit: () => {
        this._lastDecidedScene = null;
        this._contentDirty = true;
        this.resetHistory();
        if (this.renderer.engineGI) this._onLightingJump();
      },
      retire: () => {
        for (const { impl, final } of stagedPost) impl?.dispose?.(final);
        if (retiredPipeline?.previous?._pipeline) {
          this._releasePipeline(retiredPipeline.previous);
          this.renderer.releaseRenderObjectsOf(this.camera);
          invalidateSceneMaterials(scene);
        }
      },
    };
  }

  _changeContent(scene) {
    if (this._buildingStage && scene !== this.scene) throw codedError('native-post-conflict', 'Cannot swap scenes while building a scene stage');
    if (!this.prepared) return Promise.resolve([]);   // prepare() has not run: it reads the content itself
    if (scene !== this.scene) {
      if (this.sceneColor && this._postHeld?.()) throw codedError('native-post-conflict', 'Release post.take() before swapping scenes with quality.sceneColor');
      this.invalidatePostCandidates('scene-changed');
      const previous = this.scene;
      // Validate scene-dependent effects at the assignment boundary. A rejected
      // scene must not surface as an unobserved rejection on a later frame.
      this.scene = scene;
      try {
        if (this.sceneColor) this._setupPipeline(scene, this.camera);
        else {
          this.scenePass.scene = this._aoPrePass.scene = scene;
          this._postBuild?.();
        }
      } catch (error) {
        this.scene = this.scenePass.scene = this._aoPrePass.scene = previous;
        throw error;
      }
      this._lastDecidedScene = null;
    }
    // Only marks: several changes before the next frame (a batch of models swapping in) are one re-decision, run by flushContent() at the start of render().
    return this._contentBatch();
  }

  _contentBatch() {
    if (!this._pending) {
      this._pending = Promise.withResolvers();
      // Asset notifications need no return value. The frame also reports the
      // failure synchronously. An awaiting author still gets the original error.
      this._pending.promise.catch(() => {});
    }
    return this._pending.promise;
  }

  /** Flush pending content re-decisions before startup compilation (engine.js onPrepare):
   *  settles lighting/GI choices before the first compiled frame so materials are not recompiled twice. */
  async settle() {
    if (!this.prepared || this._disposed) return;
    this._flushContent();
  }

  /** Run the re-decision for every contentChanged() since the last flush, once. render() calls it at the start of each frame; call it yourself to apply a change without drawing.
   *  Resolves with what changed (also what the contentChanged() promises of that batch resolve with). */
  flushContent() {
    if (!this._pending && !this._contentDirty) return Promise.resolve([]);
    const batch = this._contentBatch();
    this._flushContent(false);
    return batch;
  }

  // Decide before drawing. A first compile without GI can otherwise stay cached.
  _flushContent(throwOnError = true) {
    const p = this._pending;
    if (!p && !this._contentDirty) return;
    this._pending = null;
    this._contentDirty = false;
    try {
      const changed = this._redecide(this.scene);
      this._retryContent = false;
      p?.resolve(changed);
    } catch (error) {
      // A prior step may already have installed GI. Retry downstream work
      // even when the next decision merely keeps that same pass.
      this._contentDirty = this._retryContent = true;
      p?.reject(error);
      if (throwOnError) throw error;
    }
  }

  _redecide(scene) {
    if (this._disposed || !this.prepared) return [];
    const r = this.renderer, changed = [];
    const sceneSwapped = scene !== this._lastDecidedScene;
    if (sceneSwapped) {
      this._watchScene(scene);
      this.resetExposure();
      this._onLightingJump();   // no old-scene reservoirs or irradiance, even under an identical sun
      this._giLit = null;
    }
    const sunSize = scene.userData.sunAngularSize ?? DEFAULT_SUN_SIZE;
    if ((this.caps.path === 'rays' || this.ddgiOn) && sunSize !== r.raytracing?.sunAngularSize) {
      this._writeRaytracing(sunSize);
      changed.push('sunAngularSize');
    }
    const light = this._setupLighting(scene);
    if (light.lighting) changed.push('lighting');
    if (light.restirMissed) console.warn(`[quality] ${this.restirWhy}`);
    const gi = this._setupGI(scene);
    if (gi === 'built' || gi === 'dropped') changed.push('gi');
    const guideChanged = this._syncAOGuide(scene);
    const recompile = guideChanged || this._retryContent || changed.length > 0;
    if (recompile) invalidateSceneMaterials(scene);
    this._apply();
    if (this.scenePass && recompile && !sceneSwapped) this._postBuild?.();
    this._lastDecidedScene = scene;
    this.content = { changes: this.content.changes + 1, last: { frame: r.info.frame, scene: scene.name || scene.uuid, changed, restirMissed: light.restirMissed } };
    return changed;
  }

  _releaseAO(set) {
    if (!set) return;
    const r = this.renderer;
    for (const n of [set.gtao, set.prePass, set.smooth]) if (n) release('frame', () => r.frame.release(n));
    release('AO stand-in', () => r.frame.standIn(set.map.value, null));
    release('AO render objects', () => r.releaseRenderObjectsOf(set.prePass.camera));
    for (const n of set.nodes) release('AO node', () => n.dispose?.());
  }

  _releasePipeline(state) {
    const r = this.renderer;
    if (state.restir?.node) release('frame', () => r.frame.release(state.restir.node));
    this._releaseAO(state._aoSet);
    release('scene pass', () => state.scenePass?.dispose());
    for (const key of ['restir', '_ae', '_composite', 'sampledSource', '_upscale', '_pipeline', '_lin']) {
      if (state[key]) release(key, () => state[key].dispose?.());
    }
  }

  _disposePipeline() {
    const r = this.renderer;
    const ownsFramePass = this.scenePass && framePassOf(r) === this.scenePass;
    this._releasePipeline(this);
    this._lin = this._linSrc = null;
    if (this.camera) release('render objects', () => r.releaseRenderObjectsOf(this.camera));   // the game's meshes as this pipeline's passes drew them (three would keep them for the renderer's life)
    this._pipeline = this._baseOutputNode = this._hdrOutputNode = this._finalOutputNode = this.scenePass = this._aoSet = this.sampledSource = this._composite = this._upscale = this._ae = this.restir = null;
    this._finalColorTransform = true;
    if (ownsFramePass) setFramePass(this.renderer, null);
  }

  /** Put back everything this wrote on the renderer and on the game's objects, and free what it built. */
  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    release('post candidates', () => this.invalidatePostCandidates('disposed'));
    this._sourceCamera = null;
    this._owner = null;
    this._sceneLights?.clear();
    this._managedLods?.clear();
    this._probeMeshes?.clear();
    release('scene watch', () => this._watch?.remove());
    const r = this.renderer;
    this._disposePipeline();
    release('exposure', () => this._exposureS?.dispose()); this._exposureS = null;
    release('lighting', () => this.lighting?.dispose());
    this.lighting = null;
    if (this.caps.path === 'rays' || this.ddgiOn) setRegirLevers(r, null);
    releaseQualityGI(this);
    if (this._was.rayQuality) {
      const u = getRTUniforms();
      u.sunShadowSamples.value = this._was.rayQuality.samples;
      u.specRoughCutoff.value = this._was.rayQuality.cutoff;
    }
    if (this.caps.path === 'rays' || this.ddgiOn) r.raytracing = this._was.raytracing;
    r.lighting = this._was.lighting; r.fogRayVisibility = this._was.fogRayVisibility;
    if (this._ownsShadowSwitch) r.shadowMap.enabled = this._was.shadowMap;
    for (const l of this._written.shadows.keys()) release('shadow', () => this._thaw(l));
    release('light pool', () => syncRestirPool(this, null, false));
    this._pending?.resolve([]); this._pending = null;   // a change nobody applied before dispose is dropped
    this.prepared = false;
  }

  /** The ReGIR grid as the last frame left it (raytracing.js owns it), plus its two passes' GPU time (regir.presample + regir.build) from the frame's pass table. */
  _describeRegir() {
    const d = describeRegir(this.renderer.backend);
    const f = d.on ? this.renderer.frame?.describe?.() : null;
    const ms = f ? (f.passes || f.nodes || []).filter(n => n.name?.startsWith('regir.') && n.gpuMs != null).map(n => n.gpuMs) : [];
    return { ...d, buildMs: ms.length ? +ms.reduce((a, b) => a + b, 0).toFixed(3) : null };
  }

  /** Find the GIPoolLight mounted on the scene root by gi.js, if any. */
  _giPoolLight() { return this.scene?.children.find(o => o.isGIPool) ?? null; }

  /** Has the game put engine GI volumes (GIPoolLight, mounted on the scene root by gi.js) in the scene? */
  _hasGIPool() { return !!this._giPoolLight(); }

  /** Six-state GI status (requested, actualPath, mounted, enabled, baked/coveredProbes, contributing) from live renderer/pool state. */

  _giState() { return describeGiState(this); }
  _path(gs) { return describeRenderPath(this, gs); }
  linearView(on) { setLinearView(this, on); }
  readLinear() { return readLinearView(this); }
  _giInfo() { return describeGiInfo(this); }

  describe() {
    const gs = this._giState();
    const leverGi = gs.state === 'per-pixel' ? 'per-pixel' : gs.state === 'ddgi' ? 'ddgi' : gs.state === 'volumes' ? 'volumes' : gs.state === 'cold' ? 'volumes-cold' : gs.state === 'disabled' ? 'disabled' : 'none';
    return {
      pipeline: this._pipeline ? {
        builds: this._pipelineBuilds,
        sceneColor: this.sceneColor ? 'custom' : 'default',
        projection: this.camera.isOrthographicCamera ? 'orthographic' : 'perspective',
        postBuffers: [...this._postBuffers],
      } : null,
      levels: { ...this._readLevels(), resolutionNotches: this._resNotch },
      why: this.caps.why,
      levers: { ...this.levers, localLights: !this.restirOn ? (this.lighting ? 'clustered' : 'per-light') : this.restirActive ? 'restir' : 'clustered', upscaleMode: this.upscaleMode, upscalePreset: this.res, gi: leverGi },
      lighting: this.lighting?.describe() || null,
      lightPool: this.scene?.userData.lightPool?.describe() || null,
      regir: this._describeRegir(),
      emitters: describeEmitters(this.renderer.backend),
      rayIgnoredNodes: describeIgnoredNodes(this.renderer.backend),
      rayDiagnostics: describeRayDiagnostics(this.renderer.backend),
      restir: { why: this.restirWhy, compiled: this.restirOn, active: !!this.restirActive, fits: this._restirFits, ...this.restir?.describe() },
      content: { preparedAtFrame: this._preparedAt ?? null, ...this.content },
      exposure: describeExposure(this),
      path: this._path(gs),
      gi: this._giInfo(),
      giState: gs,
      postBuffers: {
        enabled: this.postBuffersOn,
        requested: [...this._postBuffers],
        attachments: Object.keys(this.scenePass?.getMRT()?.outputNodes ?? {}),
        packed: !!this._postBuffersPacked,
      },
      caps: this.caps,
    };
  }
}
