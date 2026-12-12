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
 * @param {{ tsl: { mrt: any, normalView: any, rtt: any, screenUV: any, context: any, mix: any, float: any },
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
  // GTAO's 4x4 noise pattern shows as grain: three's DenoiseNode (as in three's AO example), drawn once into its own target the scene pass samples
  const smooth = denoise ? denoise(gtao.getTextureNode(), depth, normal, camera) : null;
  const map = tsl.rtt(smooth ?? gtao.getTextureNode(), null, null, { resolutionScale: 1 });
  let occlusion = map.sample(tsl.screenUV).r;
  if (strength) occlusion = tsl.mix(tsl.float(1), occlusion, strength);
  // The render scale s (the scene pass draws the buffer times s): the prepass must have the scene pass's pixels (GTAO compares its depth with what the
  // scene pass shades), the denoised map is sampled by the scene pass at its uv, and GTAO runs at s times the effect's own precision aoRes.
  // aoRes left out: the caller's GTAO reads its precision live (the browser's 'ao' effect: a uniform the player moves, gtao.resolutionScale a getter on it times `scale`)
  const out = { prePass, depth, normal, gtao, map, context: tsl.context(null, { getAO: aoOf(occlusion) }), nodes: [prePass, prePass.overrideMaterial, gtao, smooth, map].filter(Boolean), scale: 1,
    /** @param {number} s @param {number} [aoRes] */
    setScale(s, aoRes) {
      out.scale = s;
      prePass.setResolutionScale(s);
      map.setResolutionScale(s);
      if (aoRes != null) gtao.resolutionScale = s * aoRes;
    } };
  return out;
}
