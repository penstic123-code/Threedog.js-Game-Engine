// Default PCF shadow filters for un-held local shadow maps (PointLight cube maps and perspective / un-held 2D shadow maps).
// Why: three 0.187's PointShadowFilter and PCFShadowFilter compare every Vogel-disk tap against the center fragment's radial distance or
// projected z, with zero texel quantization margin when light.shadow.bias is left at three's default 0. On any flat wall, ceiling or floor
// at an angle to the light, the uphill half of the disk and of each hardware 2x2 compare footprint lies closer to the light than the center
// point, self-shadowing in concentric rings unless the game tunes shadow.bias / normalBias by hand.
// Engine-sized directional lights and cascades set shadow.filterNode (render/shadowBlur.tsl.js) and bypass getShadowFilterFn; this patch
// covers plain three lights whose shadow properties stay untouched (hard rule 4). No screen derivatives (dFdx/dFdy), so it compiles inside
// any WGSL branch.
import * as TSL from 'three/tsl';
import { PointShadowNode, ShadowNode, PCFShadowMap, BasicShadowMap } from 'three/webgpu';
import { notePatch, patchOn } from '../../core/scene/threePatches.js';
import { shadowPlaneSlope } from '../shadowBlur.tsl.js';

const { Fn, Loop, float, vec3, abs, max, min, clamp, sqrt, dot, cross, normalize,
  reference, renderGroup, texture, cubeTexture, screenCoordinate, interleavedGradientNoise, vogelDiskSample,
  normalWorldGeometry, faceDirection, PCFShadowFilter, PointShadowFilter } = TSL;

/** Point-light 5-tap Vogel-disk PCF on the receiver tangent plane, clamped toward the light so downhill taps never leak. */
const pointShadowPCF = Fn(/** @param {any} a @param {any} builder */ ({ depthTexture, bd3D, distance, shadow }, builder) => {
  if (builder.renderer.logarithmicDepthBuffer === true) return /** @type {any} */ (PointShadowFilter)({ depthTexture, bd3D, distance, shadow });
  const radius = reference('radius', 'float', shadow).setGroup(renderGroup);
  const mapSize = reference('mapSize', 'vec2', shadow).setGroup(renderGroup);
  const near = reference('near', 'float', shadow.camera).setGroup(renderGroup);
  const far = reference('far', 'float', shadow.camera).setGroup(renderGroup);
  const bias = reference('bias', 'float', shadow).setGroup(renderGroup);

  const invMap = float(1).div(max(mapSize.x, 1)).toConst();
  const texelSize = radius.mul(invMap).toConst();
  const cubeTexel = invMap.mul(2).toConst();

  const n = normalWorldGeometry.mul(faceDirection).toConst();
  const cosRaw = dot(bd3D.negate(), n).toConst();
  // Gate out back-facing and >85-degree grazing surfaces (e.g. normal-mapped walls in an adjacent room)
  // while keeping full tangent-plane alignment on front-facing DoubleSide and single-sided room ceilings, walls and floors.
  const facingGate = clamp(cosRaw.sub(0.05).div(0.12), 0, 1).toConst();
  const cosA = clamp(cosRaw, 0.08, 1).toConst();
  const tanA = min(sqrt(max(float(1).sub(cosA.mul(cosA)), 0)).div(cosA), 4);
  // Hardware 2x2 compare spans neighboring cube texels; shift radial distance by the half-texel plane rise toward the light.
  const hwMargin = distance.mul(cubeTexel.mul(0.75).mul(tanA).add(cubeTexel.mul(0.15))).mul(facingGate);
  const minNear = near.mul(1.0001).toConst();
  const baseDist = max(distance.sub(hwMargin), minNear).toConst();
  const minRatio = max(float(1).sub(max(texelSize, cubeTexel).mul(4).mul(facingGate)), 0.5).toConst();

  const absDir = /** @type {any} */ (bd3D.abs());
  const tangent = normalize(cross(bd3D, absDir.x.greaterThan(absDir.z).select(vec3(0, 1, 0), vec3(1, 0, 0)))).toConst();
  const bitangent = cross(bd3D, tangent).toConst();
  const phi = interleavedGradientNoise(screenCoordinate.xy).mul(6.28318530718).toConst();

  const depthRange = far.sub(near).toConst();
  const nearFar = near.mul(far).div(depthRange).toConst();
  const reversed = builder.renderer.reversedDepthBuffer === true;
  const depthA = (reversed ? near.div(depthRange).add(bias).negate() : far.div(depthRange).add(bias)).toConst();
  const depthOf = (/** @type {any} */ zFace) => reversed ? depthA.add(nearFar.div(zFace)) : depthA.sub(nearFar.div(zFace));

  const result = float(0).toVar();
  Loop(5, ({ i }) => {
    const sample = vogelDiskSample(i, float(5), phi);
    const direction = bd3D.add(tangent.mul(sample.x).add(bitangent.mul(sample.y)).mul(texelSize)).toConst();
    const dirLen = max(direction.length(), 1e-6);
    const cosTap = dot(direction.negate(), n).div(dirLen);
    const planeRatio = clamp(cosA.div(max(cosTap, cosA)), minRatio, 1);
    const absD = /** @type {any} */ (direction.abs());
    const maxAbsHat = max(absD.x, max(absD.y, absD.z)).div(dirLen);
    const zFace = max(baseDist.mul(planeRatio).mul(maxAbsHat), minNear);
    result.addAssign(cubeTexture(depthTexture, direction).compare(depthOf(zFace)));
  });
  return result.mul(0.2);
});

/** Projective 2D 5-tap Vogel-disk PCF (SpotLight, ProjectorLight, un-held DirectionalLight) with exact projective receiver-plane slope. */
const projectiveShadowPCF = Fn(/** @param {any} a @param {any} builder */ ({ depthTexture, shadowCoord, shadow, depthLayer }, builder) => {
  if (builder.renderer.logarithmicDepthBuffer === true && !shadow.camera.isOrthographicCamera) {
    return /** @type {any} */ (PCFShadowFilter)({ depthTexture, shadowCoord, shadow, depthLayer });
  }
  const reversed = builder.renderer.reversedDepthBuffer === true;
  const { bias, texelSize, spread, slopeU, slopeV, zPerTexel, facingGate, planeDz } = shadowPlaneSlope(shadow, shadowCoord, reversed);
  const hwSlope = min(abs(slopeU).mul(texelSize.x).add(abs(slopeV).mul(texelSize.y)).mul(0.75), zPerTexel.mul(2)).add(zPerTexel.mul(0.15)).mul(facingGate);
  const margin = max(float(0), hwSlope.sub(abs(bias))).toConst();
  const baseZ = (reversed ? shadowCoord.z.add(margin) : shadowCoord.z.sub(margin)).toConst();

  const phi = interleavedGradientNoise(screenCoordinate.xy).mul(6.28318530718).toConst();
  const sum = float(0).toVar();
  Loop(5, ({ i }) => {
    const off = vogelDiskSample(i, float(5), phi).mul(spread);
    let d = /** @type {any} */ (texture(depthTexture, shadowCoord.xy.add(off)));
    if (depthTexture.isArrayTexture) d = d.depth(depthLayer);
    sum.addAssign(d.compare(baseZ.add(planeDz(off))));
  });
  return sum.mul(0.2);
});

/** Install the receiver-plane PCF shadow filters once on ShadowNode and PointShadowNode. */
export function installShadowFilters() {
  const SP = /** @type {any} */ (ShadowNode.prototype), PP = /** @type {any} */ (PointShadowNode.prototype);
  const baseGet = SP.getShadowFilterFn, pointGet = PP.getShadowFilterFn;
  if (pointGet._threedogPlane) return;
  SP.getShadowFilterFn = Object.assign(function (/** @type {number} */ type) {
    if (type === PCFShadowMap && patchOn('local-shadow-filter')) return projectiveShadowPCF;
    return baseGet.call(this, type);
  }, { _threedogPlane: true });
  PP.getShadowFilterFn = Object.assign(function (/** @type {number} */ type) {
    if (type !== BasicShadowMap && patchOn('local-shadow-filter')) return pointShadowPCF;
    return pointGet.call(this, type);
  }, { _threedogPlane: true });
  notePatch('local-shadow-filter', 'ShadowNode / PointShadowNode.prototype.getShadowFilterFn: PCF taps of un-held local shadow maps project onto the receiver tangent plane with a half-texel slope margin (render/fx/shadowFilter.tsl.js)',
    () => {}, { scope: 'engine renderer', lost: 'plain PointLight and SpotLight shadows with default bias 0 compare Vogel-disk taps at constant depth, leaving concentric self-shadow rings across walls, ceilings and floors' });
}
