// The shadow filter of a light whose blur the engine holds in meters (render/shadowBias.js holdShadow: the engine sun, a box, cascades). It is three's own PCF
// (ShadowFilterNode.js PCFShadowFilter: Vogel-disk taps turned per pixel by interleaved gradient noise, each a hardware 2x2 compare, offsets radius x one texel)
// with one change: the taps follow the disk's area, one per shadow texel it covers (pi x radius^2), at least three's 5 and at most the 'gfx.shadows' level's cap.
// three's five taps over a disk of about 4 texels sat 3 texels apart, and the edge broke into noise and stripes.
// No full receiver-plane depth bias on grazing walls (that leaked light under eaves); instead each Vogel-disk tap gets a clamped analytic plane offset
// computed from normalWorldGeometry and shadow.matrix (no dFdx/dFdy, so it is legal inside CSMShadowNode's non-uniform If branches on WebGPU/WGSL),
// shifted only toward the light (dz >= 0 under reversed depth, dz <= 0 otherwise) so flat sunlit ground at tilted sun angles does not self-shadow across a wide blur disk while contact shadows stay tight.
// Another renderer.shadowMap.type (basic, VSM) gets three's filter of that type: VSM blurs its map by the same radius itself.
import { Fn, Loop, float, vec2, vec3, dot, cross, clamp, select, max, min, texture, reference, uniform, renderGroup, screenCoordinate, interleavedGradientNoise, vogelDiskSample, normalWorldGeometry, faceDirection, BasicShadowFilter, VSMShadowFilter } from 'three/tsl';
import { BasicShadowMap, VSMShadowMap } from 'three/webgpu';

/**
 * Most taps per pixel at each 'gfx.shadows' level: the cost bound of a wide blur (the engine sun's nearest cascade holds its blur in tens of texels). Below it every
 * texel of the disk is read once; above it the taps spread wider and the same edge carries more noise. The levels only change this count, never the filter
 */
const BLUR_TAPS = { low: 12, medium: 20, high: 32, ultra: 64 };
/** three's own PCF tap count: a small disk keeps at least these */
const MIN_TAPS = 5;

// Native sees the light's camera during the depth draw, not the light. Tie
// the correction to the filter that compiled it, including individual cascades.
const corrected = new WeakMap();
/** @internal @param {object} camera */
export function usesReceiverPlane(camera) {
  const entry = corrected.get(camera);
  return !!entry && entry.shadow.filterNode === entry.filter;
}

/**
 * Exact projective receiver-plane depth slope in shadow (u, v, z) space without screen derivatives (legal inside non-uniform WGSL branches),
 * shared by the held directional blur below and un-held local 2D shadow maps (render/fx/shadowFilter.tsl.js).
 * For projective s = (M * X).xyz / (M * X).w, G_k = row_k.xyz - s_k * row_3.xyz gives ds_k = (G_k · dP) / w (orthographic: row_3.xyz = 0, G_k = row_k.xyz),
 * and shadowCoord.y = 1 - s_y flips ds_y = -dv. Clamped toward the light only so sunlit ground never self-shadows while eaves never leak.
 * @param {any} shadow @param {any} shadowCoord @param {boolean} reversed
 */
export function shadowPlaneSlope(shadow, shadowCoord, reversed) {
  if (shadow.filterNode) corrected.set(shadow.camera, { shadow, filter: shadow.filterNode });
  const radius = reference('radius', 'float', shadow).setGroup(renderGroup);
  const mapSize = reference('mapSize', 'vec2', shadow).setGroup(renderGroup);
  const bias = reference('bias', 'float', shadow).setGroup(renderGroup);
  const m = /** @type {any} */ (reference('matrix', 'mat4', shadow).setGroup(renderGroup));
  const texelSize = vec2(1).div(max(mapSize, vec2(1))).toConst();
  const spread = radius.mul(texelSize).toConst();

  const c0 = m.element(0), c1 = m.element(1), c2 = m.element(2);
  const r0 = vec3(c0.x, c1.x, c2.x), r1 = vec3(c0.y, c1.y, c2.y), r2 = vec3(c0.z, c1.z, c2.z), r3 = vec3(c0.w, c1.w, c2.w);
  const sx = shadowCoord.x, sy = shadowCoord.y.oneMinus();
  const sz = reversed ? shadowCoord.z.add(bias) : shadowCoord.z.sub(bias);
  const gx = r0.sub(r3.mul(sx)), gy = r1.sub(r3.mul(sy)), gz = r2.sub(r3.mul(sz));

  const n = normalWorldGeometry.mul(faceDirection);
  const detRaw = dot(n, cross(gy, gx));
  const det = select(detRaw.greaterThanEqual(0), max(detRaw, 1e-12), min(detRaw, -1e-12));
  const slopeU = dot(gz, cross(n, gy)).div(det).toConst();
  const slopeV = dot(gz, cross(n, gx)).div(det).toConst();
  const gzLen = max(gz.length(), 1e-12).toConst();
  const zPerTexel = gzLen.div(max(gx.length().mul(mapSize.x), 1e-12)).toConst();
  // Gate out back-facing / >85-degree grazing surfaces (where a normal map can face the light while the geometric plane is nearly parallel to the ray)
  // and cap world shift on near orthographic maps to 4.5 cm so a wide blur disk never punches through 10-15 cm architectural walls or eaves.
  const cosLight = (reversed ? dot(n, gz) : dot(n, gz).negate()).div(gzLen);
  const facingGate = clamp(cosLight.sub(0.08).div(0.12), 0, 1).toConst();
  const orthoCap = select(r3.dot(r3).lessThan(1e-12), max(gzLen.mul(0.045), zPerTexel.mul(1.5)), zPerTexel.mul(max(radius, 1)).mul(2));
  const maxDz = min(zPerTexel.mul(max(radius, 1)).mul(2), orthoCap).mul(facingGate).toConst();
  const planeDz = (/** @type {any} */ off) => {
    const raw = off.x.mul(slopeU).add(off.y.mul(slopeV)).mul(facingGate);
    return reversed ? clamp(raw, float(0), maxDz) : clamp(raw, maxDz.negate(), float(0));
  };
  return { radius, bias, texelSize, spread, slopeU, slopeV, zPerTexel, facingGate, planeDz };
}

/** The one filter of an engine, for light.shadow.filterNode; level() sets the tap cap @returns {{ filterNode: any, level(name: string): void }} */
export function createShadowBlur() {
  const cap = uniform(BLUR_TAPS.high).setGroup(renderGroup);   // per render, as three's own shadow uniforms (ShadowFilterNode.js getShadowUniforms)
  const filterNode = Fn(/** @param {any} a @param {any} builder */ ({ depthTexture, shadowCoord, shadow, depthLayer }, builder) => {
    const type = builder.renderer.shadowMap.type;
    if (type === BasicShadowMap) return /** @type {any} */ (BasicShadowFilter)({ depthTexture, shadowCoord, depthLayer });
    if (type === VSMShadowMap) return /** @type {any} */ (VSMShadowFilter)({ depthTexture, shadowCoord, depthLayer });
    const lit = (/** @type {any} */ uv, /** @type {any} */ z) => { let d = /** @type {any} */ (texture(depthTexture, uv)); if (depthTexture.isArrayTexture) d = d.depth(depthLayer); return d.compare(z); };
    const { radius, spread, planeDz } = shadowPlaneSlope(shadow, shadowCoord, builder.renderer.reversedDepthBuffer === true);
    const taps = radius.mul(radius).mul(Math.PI).ceil().clamp(MIN_TAPS, cap).toInt().toVar();
    const phi = interleavedGradientNoise(screenCoordinate.xy).mul(6.283185307);
    const sum = float(0).toVar();
    Loop({ start: 0, end: taps, type: 'int', condition: '<' }, ({ i }) => {
      const off = vogelDiskSample(i, taps, phi).mul(spread);
      sum.addAssign(lit(shadowCoord.xy.add(off), shadowCoord.z.add(planeDz(off))));
    });
    return sum.div(float(taps));
  });
  return { filterNode, level(name) { cap.value = BLUR_TAPS[name]; } };
}
