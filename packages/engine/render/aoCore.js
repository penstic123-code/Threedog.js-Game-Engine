// The one screen-space AO setup, shared by 3.x (ao() in @threedog/post-effects, an engine.gfx.post effect) and 3dog.native (src/quality.js, its managed pipeline).
// Ambient occlusion only blocks light that comes from all around (sky, environment, probes, bounce), not the sun or a lamp. A post pass that multiplies the
// finished picture cannot tell those apart, so this follows three's GTAONode route: GTAO runs on a depth / normal prepass and the scene pass reads the result
// through a builtinAOContext of its own (aoOf below), so three's lighting model multiplies only the indirect diffuse / specular (PhysicalLightingModel's ambientOcclusion).
// A pass cannot read an AO made from its own depth in the same frame, hence the prepass.
// Why no imports: native runs its own copy of three (packages/native/node_modules), and two copies of three's node classes cannot mix in one graph,
// so each caller hands in its own TSL functions and classes (as exposureCore.js does).

import { RESERVED_LAYERS } from './layers.js';

/**
 * three's builtinAOContext rule (the occlusion multiplies the material's own AO; a transparent material has none), plus one: an unlit MeshBasic material (three hands the lighting model the plain or the node class) is left alone.
 * three's basic lighting model has no direct light, its whole colour is "baked indirect light times AO times the diffuse colour", so the occlusion would darken every
 * flat-coloured or pixel-art surface by whatever GTAO measured there (a plane facing the camera still lost a level of 255). A basic material with a lightMap is baked
 * indirect light and keeps the occlusion here; on the raster path the indirect-owner patch (render/fx/patchNodes.tsl.js) then takes it off every lightmapped material,
 * since the bake already holds the occlusion.
 * @param {any} occlusion the screen-space occlusion node
 */
const aoOf = occlusion => (inputNode, { material }) => {
  if (material.transparent === true || ((material.isMeshBasicMaterial || material.isMeshBasicNodeMaterial) && !material.lightMap)) return inputNode;
  return inputNode !== null ? inputNode.mul(occlusion) : occlusion;
};

/**
 * Replaces a GTAONode instance's horizon march with a [0, 1) phase jitter and a 2-pixel near-field floor.
 * Why: three 0.187's GTAONode sums two [0, 1] noises plus 1.0 (`t = (j + 1 + IGN + rand) / STEPS`), so at radius = 1 m step 0 jumps
 * straight to 11..25 cm (skipping contact crevices under chair legs, vases, books and wall-mounted panels) while steps 4..5 overshoot
 * radius where distFacSq = 1 turns them into no-ops. Wrapping this instance's setup keeps both copies of three (browser and native)
 * on one implementation without touching GTAONode's prototype.
 * @param {any} gtao @param {any} tsl
 */
function tuneGTAO(gtao, tsl) {
  const { Fn, float, uv, Loop, vec2, vec3, vec4, int, dot, max, min, pow, abs, If, textureSize, sin, cos, PI, mat3,
    normalize, cross, mix, acos, clamp, fract, interleavedGradientNoise, screenCoordinate, rand, context,
    isBackgroundDepth, projectionDepth, getNormalFromDepth, getViewPosition, getScreenPositionFromClip } = tsl;
  // Store scalar AO in .r and octahedral view-space bent normal in .gb so DenoiseNode filters both in one RGBA8 pass.
  if (gtao._aoRenderTarget?.texture) gtao._aoRenderTarget.texture.format = 1023;   // RGBAFormat
  const signNZ = (/** @type {any} */ x) => x.greaterThanEqual(0).select(float(1), float(-1));
  const octEnc = (/** @type {any} */ v0) => {
    const v = v0.div(max(abs(v0.x).add(abs(v0.y)).add(abs(v0.z)), 1e-6));
    const fold = vec2(abs(v.y).oneMinus(), abs(v.x).oneMinus()).mul(vec2(signNZ(v.x), signNZ(v.y)));
    return v.z.lessThan(0).select(fold, v.xy);
  };
  gtao.setup = function (builder) {
    const uvNode = uv();
    const sampleDepth = u => projectionDepth(this.depthNode.sample(u).r, this._cameraNear, this._cameraFar);
    const sampleCenterDepth = u => {
      const g = this.depthNode.gather().sample(u);
      const d = builder.renderer.reversedDepthBuffer === true ? max(max(g.x, g.y), max(g.z, g.w)) : min(min(g.x, g.y), min(g.z, g.w));
      return projectionDepth(d, this._cameraNear, this._cameraFar);
    };
    const sampleNoise = u => this._noiseNode.sample(u);
    const sampleNormal = u => (this.normalNode !== null) ? this.normalNode.sample(u).rgb.normalize() : getNormalFromDepth(u, this.depthNode.value, this._cameraProjectionMatrixInverse);
    const isValidSample = Fn(([u, centerTexel, size]) => {
      const texel = u.mul(size).floor().toConst();
      return u.x.greaterThan(0).and(u.x.lessThan(1)).and(u.y.greaterThan(0)).and(u.y.lessThan(1))
        .and(texel.x.notEqual(centerTexel.x).or(texel.y.notEqual(centerTexel.y)));
    }, { uv: 'vec2', centerTexel: 'vec2', size: 'vec2', return: 'bool' });

    this._ao = Fn(() => {
      const depth = this._resolutionScale.lessThan(1).select(sampleCenterDepth(uvNode), sampleDepth(uvNode)).toConst();
      isBackgroundDepth(depth).discard();
      const depthSize = vec2(textureSize(this.depthNode, 0)).toConst();
      const centerTexel = uvNode.mul(depthSize).floor().toConst();
      const viewPosition = getViewPosition(uvNode, depth, this._cameraProjectionMatrixInverse).toConst();
      const viewNormal = sampleNormal(uvNode).toConst();
      const radius = this.radius;
      const invRadius = radius.reciprocal().toConst();
      const maxThick = max(this.thickness, radius).toConst();
      const horizonBias = abs(viewPosition.z).mul(1e-3).toConst();
      const viewDir = (this._camera.isPerspectiveCamera === true) ? normalize(viewPosition.xyz.negate()).toConst() : vec3(0, 0, 1).toConst();
      const clipPosition = this._cameraProjectionMatrix.mul(vec4(viewPosition, 1.0)).toConst();

      const noiseResolution = textureSize(this._noiseNode, 0);
      const noiseUv = vec2(uvNode.x, uvNode.y.oneMinus()).mul(this._resolution.div(noiseResolution));
      const randomVec = sampleNoise(noiseUv).xyz.mul(2.0).sub(1.0);
      const tangent = vec3(randomVec.xy, 0.0).normalize();
      const bitangent = vec3(tangent.y.mul(-1.0), tangent.x, 0.0);
      const kernelMatrix = mat3(tangent, bitangent, vec3(0.0, 0.0, 1.0));

      const SAMPLES = this.samples.value;
      const DIRECTIONS = SAMPLES < 30 ? 3 : 5;
      const STEPS = Math.ceil(SAMPLES / DIRECTIONS);
      const invSteps = 1 / STEPS;
      const ao = float(0).toVar();
      const bent = vec3(0).toVar();
      const noiseJitterIdx = this._temporalDirection.mul(0.02);
      const stepJitter = fract(
        interleavedGradientNoise(screenCoordinate.add(this._temporalOffset))
          .add(rand(uvNode.add(noiseJitterIdx).mul(2).sub(1))),
      ).toConst();

      Loop({ start: int(0), end: int(DIRECTIONS), type: 'int', condition: '<' }, ({ i }) => {
        const angle = float(i).div(DIRECTIONS).mul(PI).add(this._temporalDirection).toConst();
        const sampleDir = kernelMatrix.mul(vec3(cos(angle), sin(angle), 0)).toConst();
        const clipDirRadius = this._cameraProjectionMatrix.mul(vec4(sampleDir, 0.0)).mul(radius).toConst();
        const pixelSpan = clipDirRadius.xy.div(max(abs(clipPosition.w).mul(2.0), 1e-5)).mul(depthSize).length();
        const minDist = min(float(2.0).div(max(pixelSpan, 2.0)), 0.5).toConst();

        const sliceBitangent = normalize(cross(sampleDir, viewDir)).toConst();
        const sliceTangent = cross(sliceBitangent, viewDir).toConst();
        const projNRaw = viewNormal.sub(sliceBitangent.mul(dot(viewNormal, sliceBitangent))).toConst();
        const projNLen = projNRaw.length().toConst();
        const projN = projNRaw.div(max(projNLen, float(0.0001))).toConst();
        const nSin = dot(projN, sliceTangent).toConst();
        const nCos = clamp(dot(projN, viewDir), 0, 1).toConst();
        const angleN = nSin.greaterThanEqual(0).select(float(1), float(-1)).mul(acos(nCos)).toConst();
        const cosHorizon = dot(viewDir, cross(projN, sliceBitangent)).toConst();
        const cosHorizons = vec2(cosHorizon, cosHorizon.negate()).toVar();

        Loop({ end: int(STEPS), type: 'int', name: 'j', condition: '<' }, ({ j }) => {
          const t = float(j).add(stepJitter).mul(invSteps).toConst();
          const sampleDist = mix(minDist, float(1.0), t.mul(t)).toConst();
          const clipOffset = clipDirRadius.mul(sampleDist).toConst();

          const posX = getScreenPositionFromClip(clipPosition.add(clipOffset)).toConst();
          const viewX = getViewPosition(posX, sampleDepth(posX), this._cameraProjectionMatrixInverse).sub(viewPosition).toConst();
          const lenX = viewX.length().toConst();
          const sHX = dot(viewDir, viewX).sub(horizonBias).div(max(lenX, float(0.0001)));
          const facX = min(lenX.mul(invRadius), 1);
          If(isValidSample(posX, centerTexel, depthSize).and(abs(viewX.z).lessThan(maxThick)), () => {
            cosHorizons.x.assign(mix(max(cosHorizons.x, sHX), cosHorizons.x, facX.mul(facX)));
          });

          const posY = getScreenPositionFromClip(clipPosition.sub(clipOffset)).toConst();
          const viewY = getViewPosition(posY, sampleDepth(posY), this._cameraProjectionMatrixInverse).sub(viewPosition).toConst();
          const lenY = viewY.length().toConst();
          const sHY = dot(viewDir, viewY).sub(horizonBias).div(max(lenY, float(0.0001)));
          const facY = min(lenY.mul(invRadius), 1);
          If(isValidSample(posY, centerTexel, depthSize).and(abs(viewY.z).lessThan(maxThick)), () => {
            cosHorizons.y.assign(mix(max(cosHorizons.y, sHY), cosHorizons.y, facY.mul(facY)));
          });
        });

        const hPos = acos(cosHorizons.y).toConst();
        const hNeg = acos(cosHorizons.x).negate().toConst();
        const termPos = cos(hPos.mul(2).sub(angleN)).negate().add(nCos).add(hPos.mul(2).mul(nSin));
        const termNeg = cos(hNeg.mul(2).sub(angleN)).negate().add(nCos).add(hNeg.mul(2).mul(nSin));
        ao.addAssign(projNLen.mul(termPos.add(termNeg).mul(0.25)));
        // Analytic slice bent normal (Jimenez 2016 Eq. 8); 2x on sliceTangent compensates 2D XY average (1/2) vs viewDir (1) so unoccluded bent == viewNormal.
        const bentT = cos(hPos.mul(2).sub(angleN)).negate().add(hPos.mul(2).mul(nSin))
          .sub(cos(hNeg.mul(2).sub(angleN)).negate().add(hNeg.mul(2).mul(nSin)));
        const bentV = sin(hPos.mul(2).sub(angleN)).add(hPos.mul(2).mul(nCos))
          .sub(sin(hNeg.mul(2).sub(angleN)).add(hNeg.mul(2).mul(nCos)));
        bent.addAssign(sliceTangent.mul(bentT.mul(2)).add(viewDir.mul(bentV)).mul(projNLen));
      });

      ao.assign(clamp(ao.div(DIRECTIONS), 0, 1));
      ao.assign(pow(ao, this.scale));
      const bentDir = bent.length().greaterThan(1e-4).select(bent.normalize(), viewNormal);
      return vec4(ao, octEnc(bentDir).mul(0.5).add(0.5), 1.0);
    });

    this._sharedContext = builder.getSharedContext();
    this._currentSamples = this.samples.value;
    this._material.contextNode = context(this._sharedContext);
    this._material.fragmentNode = this._ao();
    this._material.needsUpdate = true;
    return this._textureNode;
  };
}

/**
 * An extra scene render: occlusion's boxes belong to the scene pass alone, drawn here they would show through an override material (outline's normal view).
 * It renders through its own view of the camera, an object that reads every property from the camera (matrices, projection, near / far, the same Layers object)
 * but is another object: three keeps one render list per scene + camera and does not guard nesting, and the AO prepass runs inside the scene pass (its texture
 * reaches every material through the scene pass's context). Rendered with the camera itself, its list would be the scene pass's list, rebuilt without the boxes
 * while the scene pass walks it: items past the new end are undefined and _renderObjects throws. Own object, own list, as three's shadow cameras have.
 * `pass` is the caller's own three/tsl pass() (two copies of three cannot mix; native has its own). Sharing the Layers object keeps occlusion's hiding test (it compares that object) and lets the box layer go off for this render alone.
 */
export function extraPass(pass, scene, camera, opts) {
  const view = Object.create(camera);
  const n = pass(scene, view, opts), run = n.updateBefore.bind(n);
  n.updateBefore = frame => {
    const mask = camera.layers.mask;
    camera.layers.disable(RESERVED_LAYERS.occlusionBox);
    try { return run(frame); } finally { camera.layers.mask = mask; }
  };
  return n;
}

/**
 * Builds the prepass, GTAO, its denoise and the context the scene pass takes. The caller sets `scenePass.contextNode = context` and owns the nodes' lifetime.
 * @param {any} scene
 * @param {any} camera
 * @param {{ tsl: any,
 *   three: { NodeMaterial: any, DoubleSide: any }, pass: (scene: any, camera: any) => any, gtao: (depth: any, normal: any, camera: any) => any,
 *   denoise: ((color: any, depth: any, normal: any, camera: any) => any) | null, strength?: any }} o
 *   pass: three's own pass(); the prepass is made through extraPass, which hides the engine's occlusion boxes from it (both backends); gtao / denoise: three's ao() and denoise() from
 *   three/addons/tsl/display (denoise null = the raw GTAO, for an adapter that cannot build it); strength: optional uniform, 0 = no occlusion, 1 = as measured.
 * @returns {{ prePass: any, depth: any, normal: any, gtao: any, map: any, context: any, nodes: any[], scale: number, setScale(s: number, aoRes?: number): void }}
 *   depth / normal: the prepass's targets, for other screen-space passes (SSGI) to share; map: the denoised AO drawn into its own target; nodes: everything
 *   with GPU resources (the prepass's stand-in material too: PassNode.dispose frees only its target), for the caller to dispose; setScale: the one place the AO follows the render scale (3.x: post.setSceneScale's followers; native:
 *   its upscaler's ratio); scale: the s last set.
 */
export function indirectAO(scene, camera, { tsl, three, pass, gtao: makeGTAO, denoise, strength = null }) {
  const prePass = extraPass(pass, scene, camera);
  prePass.setMRT(tsl.mrt({ output: tsl.normalView }));
  // An unlit stand-in material: with the scene's own materials the prepass ran their lighting (and native's ray-query shadows, +1.8 ms GPU on medium)
  // only to write a normal. three forwards alphaTest / alphaMap / positionNode to it; not side, so both sides are drawn (a double-sided curtain must occlude);
  // normal maps are not applied (GTAO wants the geometric normal anyway).
  // Transparent objects stay out: builtinAOContext does not occlude them, and a window pane must not occlude the sill behind it.
  prePass.overrideMaterial = Object.assign(new three.NodeMaterial(), { side: three.DoubleSide });
  prePass.transparent = false;
  const depth = prePass.getTextureNode('depth'), normal = prePass.getTextureNode();
  const gtao = makeGTAO(depth, normal, camera);
  tuneGTAO(gtao, tsl);
  // GTAO's 4x4 noise pattern shows as grain: three's DenoiseNode, tuned so coplanar floors and walls smooth out while 2-8 cm depth steps
  // and 90-degree creases keep their contact shadows instead of smearing across three's 5-meter depthPhi default.
  const smooth = denoise ? denoise(gtao.getTextureNode(), depth, normal, camera) : null;
  if (smooth) {
    smooth.depthPhi.value = 0.05;
    smooth.normalPhi.value = 16;
    smooth.lumaPhi.value = 0.55;
    smooth.radius.value = 4;
  }
  const map = tsl.rtt(smooth ?? gtao.getTextureNode(), null, null, { resolutionScale: 1 });
  const aoSample = map.sample(tsl.screenUV);
  let occlusion = aoSample.r;
  if (strength) occlusion = tsl.mix(tsl.float(1), occlusion, strength);
  const bentWorld = tsl.Fn(() => {
    const e = map.sample(tsl.screenUV).gb.mul(2).sub(1);
    const z = tsl.float(1).sub(tsl.abs(e.x)).sub(tsl.abs(e.y));
    const fold = tsl.vec2(tsl.abs(e.y).oneMinus(), tsl.abs(e.x).oneMinus())
      .mul(tsl.vec2(e.x.greaterThanEqual(0).select(tsl.float(1), tsl.float(-1)), e.y.greaterThanEqual(0).select(tsl.float(1), tsl.float(-1))));
    const bv = tsl.normalize(tsl.vec3(z.lessThan(0).select(fold, e), z));
    const bw = tsl.cameraWorldMatrix.mul(tsl.vec4(bv, 0.0)).xyz.normalize();
    return strength ? tsl.normalize(tsl.mix(tsl.normalWorld, bw, strength)) : bw;
  })();
  // The render scale s (the scene pass draws the buffer times s): the prepass must have the scene pass's pixels (GTAO compares its depth with what the
  // scene pass shades), the denoised map is sampled by the scene pass at its uv, and GTAO runs at s times the effect's own precision aoRes.
  // aoRes left out: the caller's GTAO reads its precision live (the browser's 'ao' effect: a uniform the player moves, gtao.resolutionScale a getter on it times `scale`)
  const out = { prePass, depth, normal, gtao, map, context: tsl.context(null, { getAO: aoOf(occlusion), aoBentNormalWorld: bentWorld, aoScalarNode: occlusion }), nodes: [prePass, prePass.overrideMaterial, gtao, smooth, map].filter(Boolean), scale: 1,
    /** @param {number} s @param {number} [aoRes] */
    setScale(s, aoRes) {
      out.scale = s;
      prePass.setResolutionScale(s);
      map.setResolutionScale(s);
      if (aoRes != null) gtao.resolutionScale = s * aoRes;
    } };
  return out;
}
