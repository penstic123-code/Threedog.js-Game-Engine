// TSL wind: wind(position, origin, amplitude) -> vec3, the object-space sway offset (render/effects.js 'wind' patch).
// position = the object-space vertex before the instance transform (positionGeometry in TSL, not positionLocal: positionNode
// runs after the instance transform), origin = the object's world origin (objectOrigin()), amplitude in metres per metre of height; returns an object-space offset
// (with rotated / scaled instances, pass it through instanceOffset() (threedog/tsl) before adding to positionLocal, since a vertex offset goes before the instance transform).
// Uniforms are not parameters: the Fn reads the global uWindPhase / uWind (uWindPhase: effects.js advances it from uTime, uWindFreq and uWind); here the engine is found at build time from the compiling renderer.
import { instanceMatrixOf } from './objectOrigin.tsl.js';
import { Fn, attribute, vec3, vec4, sin, max, dot, length, modelWorldMatrix, modelNormalMatrix, transpose } from 'three/tsl';
import { codedError } from '../../core/base/errorHints.js';
import { engineNodes } from './uniforms.tsl.js';
import { WIND as N } from '../fxNumbers.js';

/** @template {string} T @typedef {import('three/webgpu').Node<T>} Nd */

/** Object-space sway offset: higher vertices sway more, each object gets its phase from its own world origin */
export const wind = Fn(/** @param {[Nd<'vec3'>, Nd<'vec3'>, Nd<'float'>]} a @param {any} builder */ ([position, origin, amplitude], builder) => {
  /** @type {{ uWindPhase: Nd<'vec2'>, uWind: Nd<'float'>, uWindDir: Nd<'vec2'>, uWindGust: Nd<'float'> }} */
  const u = engineNodes(builder, 'wind');
  const sw = sin(u.uWindPhase.x.add(origin.x.mul(N.phase[0])).add(origin.z.mul(N.phase[1]))).mul(N.weight)
    .add(sin(u.uWindPhase.y.add(origin.x.mul(N.phase2[0])).add(origin.z.mul(N.phase2[1]))).mul(N.weight2));
  const dir = u.uWindDir.div(max(length(u.uWindDir), 1e-6));
  const gust = max(sin(u.uWindPhase.x.sub(dot(origin.xz, dir).mul(N.gustSpatialFrequency))), 0);
  const sway = sw.add(u.uWind.sub(1).mul(N.lean)).add(gust.mul(gust).mul(u.uWindGust));

  // The patch runs before instancing. Measure height along the transformed local up
  // axis, then undo both transforms so rotated and scaled copies bend downwind.
  const m = instanceMatrixOf(builder);
  const up = m ? m.column(1).xyz : vec3(0, 1, 0);
  // Resolve per geometry at build time. Three keys programs by attribute layout,
  // so merged meshes and ordinary meshes can share a material and shadow patch.
  const geometry = builder.object.geometry;
  const weight = geometry.getAttribute('windWeight');
  if (weight && (weight.itemSize !== 1 || weight.count !== geometry.getAttribute('position').count ||
    weight.isInstancedBufferAttribute || weight.data?.isInstancedInterleavedBuffer)) {
    throw codedError('tsl-misuse', 'windWeight needs one scalar per vertex. Use geometry.setAttribute("windWeight", new THREE.Float32BufferAttribute(weights, 1)).');
  }
  const bend = weight ? attribute('windWeight', 'float') : position.y;
  const height = max(bend, 0).mul(length(modelWorldMatrix.mul(vec4(up, 0)).xyz));
  const delta = vec3(dir.x, 0, dir.y).mul(height.mul(amplitude).mul(u.uWind).mul(sway));
  // A displacement has no translation. The transpose of Three's normal
  // matrix is the inverse linear transform, including non-uniform scale.
  const local = transpose(modelNormalMatrix).mul(delta);
  if (!m) return local;
  // InstancedMesh TRS has orthogonal columns. A collapsed axis contributes zero.
  const offset = local.toVar(); // Share the complete sway calculation across all three projections.
  const component = (/** @type {Nd<'vec3'>} */ axis) => dot(offset, axis).div(max(dot(axis, axis), 1e-12));
  return vec3(component(m.column(0).xyz), component(up), component(m.column(2).xyz));
});
