// @ts-check
// Outlines and rim light: three ways to make a silhouette read against a background of the same value.
//   post outline  -> @threedog/post-effects outline() (one full-screen pass on the depth buffer; nothing here, see picture/post.js)
//   inverted hull -> addHull(): a slightly larger back-face copy of the mesh drawn in the line color, per object
//   rim light     -> rimPatch(): an edge light added in the material's own lighting, no extra draw at all
// Copy this file into a game; it imports only three and threedog.
import * as THREE from 'three';
import { applyEffects } from 'threedog';
import { mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

// one resolution uniform shared by every screen-space hull: updated once per frame by trackResolution, not per material
const resolution = { value: new THREE.Vector2(1280, 720) };
/** Keep the screen-space hulls' pixel width right after resizes @param {{ renderer: import('threedog').EngineRenderer, onFrame: (fn: () => void) => any }} engine */
export function trackResolution(engine) {
  return engine.onFrame(() => engine.renderer.getDrawingBufferSize(resolution.value));
}

/**
 * Inverted-hull outline: a copy of the mesh, pushed out along its normals, drawn back faces only, in the line color. Unlit
 * (MeshBasicMaterial) but it keeps fog, so far lines fade with the scene. It costs one more draw of that mesh, nothing full-screen.
 * The hull uses smooth normals (vertices welded): a box's split face normals would push its faces apart and leave gaps at the corners.
 * @param {THREE.Mesh} mesh
 * @param {{ thickness?: number, units?: 'world' | 'screen', color?: THREE.ColorRepresentation }} [o] thickness: meters (world) or device
 *   pixels (screen). World lines get thinner with distance like a real rim of paint; screen lines stay the same width like ink.
 */
export function addHull(mesh, { thickness = 0.03, units = 'world', color = 0x1e1e24 } = {}) {
  const g = mesh.geometry.clone();
  for (const k of Object.keys(g.attributes)) if (k !== 'position') g.deleteAttribute(k);   // weld by position only
  const smooth = mergeVertices(g);
  smooth.computeVertexNormals();
  const m = new THREE.MeshBasicMaterial({ color, side: THREE.BackSide });
  const scale = mesh.getWorldScale(new THREE.Vector3()).x || 1;
  const uHull = { value: thickness / scale }, uHullPx = { value: thickness };
  applyEffects(m, { clouds: false, patches: [units === 'world'
    // object space: divide by the mesh's scale so `thickness` stays in meters
    ? { name: 'hull', cacheKey: 'world', uniforms: { uHull }, slot: /** @type {const} */ ('position'),
      tsl: (/** @type {any} */ c) => c.position.add(c.tsl.normalLocal.mul(c.fx.patchUniform(uHull))) }
    // clip space: push along the screen direction of the normal; * w undoes the perspective divide, so the width is in pixels
    : { name: 'hull', cacheKey: 'screen', uniforms: { uHullPx, uHullRes: resolution }, slot: /** @type {const} */ ('clipPosition'),
      tsl: (/** @type {any} */ c) => {
        const { cameraProjectionMatrix, cameraViewMatrix, modelNormalMatrix, normalLocal, normalize, vec2, vec4 } = c.tsl;
        const clip = c.clipPosition;
        const nView = normalize(cameraViewMatrix.mul(vec4(modelNormalMatrix.mul(normalLocal), 0)).xyz);
        const dir = cameraProjectionMatrix.mul(vec4(nView, 0)).xy;
        const off = normalize(dir.add(vec2(1e-6))).mul(c.fx.patchUniform(uHullPx)).mul(2).div(c.fx.patchUniform(resolution)).mul(clip.w);
        return vec4(clip.xy.add(off), clip.zw);
      } }] });
  const hull = new THREE.Mesh(smooth, m);
  hull.name = 'hull'; hull.castShadow = false;   // a hull casting a shadow would fatten the object's shadow
  mesh.add(hull);
  return hull;
}

/**
 * Rim light as a patch on any lit material: a fresnel edge light added to the ambient part (threedog/tsl `rim`, recipe 22).
 * `shadowSide` 1 = only on the side turned away from the sun, a back light that separates the
 * shaded side from a dark background; 0 = all round.
 * @param {{ color?: THREE.ColorRepresentation, strength?: number, power?: number, shadowSide?: number }} [o]
 */
export function rimPatch({ color = 0xdfe8ff, strength = 0.8, power = 3, shadowSide = 0.6 } = {}) {
  const uRimC = { value: new THREE.Color(color) }, uRimK = { value: new THREE.Vector3(strength, power, shadowSide) };
  return {
    name: 'rim', cacheKey: 'v1',
    uniforms: { uRimC, uRimK },
    tsl: {
      lighting: {
        start: (/** @type {any} */ c) => { c.state.hasSun = false; c.state.nl = c.tsl.float(0).toVar('rimNl'); },
        direct: (/** @type {any} */ light, /** @type {any} */ c) => {
          if (light.directional && !c.state.hasSun) {
            c.state.hasSun = true;
            c.state.nl.assign(c.tsl.dot(c.tsl.normalView, light.direction));
          }
        },
        after: (/** @type {any} */ c) => {
          const k = c.fx.patchUniform(uRimK);
          const ss = c.state.hasSun ? k.z : c.tsl.float(0);
          const add = c.fx.rim(c.tsl.normalView, c.tsl.positionViewDirection, c.fx.patchUniform(uRimC), k.x, k.y, ss, c.state.nl);
          return { indirectDiffuse: c.indirectDiffuse.add(add) };
        },
      },
    },
  };
}
