// The shadow filter of a light whose blur the engine holds in meters (render/shadowBias.js holdShadow: the engine sun, a box, cascades). It is three's own PCF
// (ShadowFilterNode.js PCFShadowFilter: Vogel-disk taps turned per pixel by interleaved gradient noise, each a hardware 2x2 compare, offsets radius x one texel)
// with one change: the taps follow the disk's area, one per shadow texel it covers (pi x radius^2), at least three's 5 and at most the 'gfx.shadows' level's cap.
// three's five taps over a disk of about 4 texels sat 3 texels apart, and the edge broke into noise and stripes.
// No receiver-plane depth bias: comparing each tap with the receiver's plane leaked light under eaves (a wall nearly along the light extends its plane past the
// roof that shades it), and the half texel of bias (writeBias) already keeps lit walls and ground free of acne at these radii.
// Another renderer.shadowMap.type (basic, VSM) gets three's filter of that type: VSM blurs its map by the same radius itself.
import { Fn, Loop, float, texture, reference, uniform, renderGroup, screenCoordinate, interleavedGradientNoise, vogelDiskSample, BasicShadowFilter, VSMShadowFilter } from 'three/tsl';
import { BasicShadowMap, VSMShadowMap } from 'three/webgpu';

/**
 * Most taps per pixel at each 'gfx.shadows' level: the cost bound of a wide blur (the engine sun's nearest cascade holds its blur in tens of texels). Below it every
 * texel of the disk is read once; above it the taps spread wider and the same edge carries more noise. The levels only change this count, never the filter
 */
const BLUR_TAPS = { low: 12, medium: 20, high: 32, ultra: 64 };
/** three's own PCF tap count: a small disk keeps at least these */
const MIN_TAPS = 5;

/** The one filter of an engine, for light.shadow.filterNode; level() sets the tap cap @returns {{ filterNode: any, level(name: string): void }} */
export function createShadowBlur() {
  const cap = uniform(BLUR_TAPS.high).setGroup(renderGroup);   // per render, as three's own shadow uniforms (ShadowFilterNode.js getShadowUniforms)
  const filterNode = Fn(/** @param {any} a @param {any} builder */ ({ depthTexture, shadowCoord, shadow, depthLayer }, builder) => {
    const type = builder.renderer.shadowMap.type;
    if (type === BasicShadowMap) return BasicShadowFilter({ depthTexture, shadowCoord, depthLayer });
    if (type === VSMShadowMap) return VSMShadowFilter({ depthTexture, shadowCoord, depthLayer });
    const lit = (/** @type {any} */ uv) => { let d = /** @type {any} */ (texture(depthTexture, uv)); if (depthTexture.isArrayTexture) d = d.depth(depthLayer); return d.compare(shadowCoord.z); };
    const radius = reference('radius', 'float', shadow).setGroup(renderGroup);
    const spread = radius.div(reference('mapSize', 'vec2', shadow).setGroup(renderGroup));   // the disk's radius in map uv
    const taps = radius.mul(radius).mul(Math.PI).ceil().clamp(MIN_TAPS, cap).toInt().toVar();
    const phi = interleavedGradientNoise(screenCoordinate.xy).mul(6.283185307);
    const sum = float(0).toVar();
    Loop({ start: 0, end: taps, type: 'int', condition: '<' }, ({ i }) => { sum.addAssign(lit(shadowCoord.xy.add(vogelDiskSample(i, taps, phi).mul(spread)))); });
    return sum.div(float(taps));
  });
  return { filterNode, level(name) { cap.value = BLUR_TAPS[name]; } };
}
