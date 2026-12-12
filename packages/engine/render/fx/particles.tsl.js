// Node-material versions of the particle and weather shaders (modules/particles/shaders.js, modules/weather/shaders.js) for WebGPURenderer.
// modules/particles and modules/weather import it.
// Why sprites, not Points: WebGPU draws point primitives 1 pixel wide whatever the size, so each particle is an instance of a quad
// (three's Sprite + PointsNodeMaterial, see PointsNodeMaterial.js header); sizeNode then sets its on-screen size.
// The modules keep their { value } uniform objects (game and engine code writes .value) and the nodes read them
// back each render; sizes are device pixels like gl_PointSize (sizeNode is in CSS pixels, so it is divided by the pixel ratio), sprite uv is
// flipped to gl_PointCoord's y-down so textures and rotation land the same way.
// Fog: particles and weather use the node material's own fog (rain and snow fade into fog). It is mixed before the output transform; mixing after tone mapping / color space would differ, which
// only matters straight on the canvas: in a linear target (every frame with post on) those chunks do nothing and both match (fog parity in
// tests/specs/fx-particles.mjs, mean within 0.01%). On the canvas WebGPU differs anyway for every material: it blends and fogs in its linear
// frame buffer, WebGL on the encoded canvas (9-15% on the test puff, as much without fog), and three's own WebGL materials fog in that same
// late order, so reordering here would only make particles disagree with the fogged meshes around them on WebGPU.
import * as TSL from 'three/tsl';
import { Sprite, PointsNodeMaterial, LineBasicNodeMaterial, InstancedBufferAttribute, DataTexture, SRGBColorSpace,
  NormalBlending, AdditiveBlending, PhongLightingModel, BasicEnvironmentNode } from 'three/webgpu';
import { uniformNodes } from './uniforms.tsl.js';
import { sceneLinearDepth } from './sceneDepth.tsl.js';

const { Fn, texture, cameraProjectionMatrix, BRDF_Lambert, diffuseColor, normalView, positionViewDirection, instancedDynamicBufferAttribute, attribute, varying, positionGeometry, modelViewMatrix, screenDPR, uv, cameraNear, cameraFar,
  float, vec2, vec3, vec4, select, min, max, cos, sin, mod, smoothstep, step, dot, length, If, Discard } = TSL;

/** @template {string} T @typedef {import('three/webgpu').Node<T>} N */
/** The particle uniforms as nodes @typedef {{ uScale: N<'float'>, uMaxPx: N<'float'>, uHasMap: N<'float'>, uSoft?: N<'float'> }} ParticleNodes */
/**
 * The weather uniforms as nodes (modules/weather/particles.js; streaks have uWindDir / uLen, sprites uPx / uMaxPx / uSway / uSwayAmp / uUseMap).
 * Colors are typed vec3 (what they are in the shader): @types/three's 'color' node type lacks the vec3 operators.
 * @typedef {{ uCam: N<'vec3'>, uSize: N<'float'>, uFallOff: N<'float'>, uOpacity: N<'float'>, uColor: N<'vec3'>, uWindDir?: N<'vec2'>,
 *   uLen?: N<'float'>, uPx?: N<'float'>, uMaxPx?: N<'float'>, uSway?: N<'float'>, uSwayAmp?: N<'float'>, uUseMap?: N<'float'> }} WeatherNodes
 */
/** A per-instance attribute node of the given node type @type {<T extends string>(a: any, type: T) => N<T>} */
const at = (a, type) => /** @type {any} */ (instancedDynamicBufferAttribute(a, type));

// sRGB like the textures games load, so swapping in a real one does not change the colour conversion the node was built with
const white = () => { const t = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); t.colorSpace = SRGBColorSpace; t.needsUpdate = true; return t; };

/**
 * uniforms.uMap as a texture node: writing .value swaps the texture and rebuilds the material.
 * The white stand-in for "no texture" is the slot's own (made here, so freed here): disposed when a real texture replaces it and with the material.
 * A texture the game passes in stays the game's. `.own` is true while the stand-in is drawn: a copy of these values (weather's rebuild) skips it,
 * since the stand-in is freed with this material and a new slot would take it for the game's
 */
function mapSlot(u, mat) {
  let own = null;
  const blank = () => (own ??= white());
  const node = texture(u.uMap?.value || blank());
  u.uMap = { get own() { return !!own && node.value === own; }, get value() { return node.value; }, set value(t) {
    const old = own;
    if (t) own = null;
    node.value = t || blank();
    if (old && old !== node.value) old.dispose();
    mat.needsUpdate = true;
  } };
  // own stays named after the dispose: a copy made after the old system is dropped (weather's rebuild) still sees it is not the game's
  mat.addEventListener('dispose', () => own?.dispose());
  return node;
}

/** A sprite drawing `count` instances with its own copy of the quad (engine.remove disposes the geometry; Sprite's default one is shared) */
function sprite(mat, count, attrs) {
  const s = new Sprite(mat);
  s.geometry = s.geometry.clone();
  for (const [name, a] of Object.entries(attrs)) s.geometry.setAttribute(name, a);   // listed so dispose frees their GPU buffers too
  s.count = count;
  return s;
}

/**
 * three's Lambert with two changes for a thin scattering puff instead of a solid surface. three has already multiplied shadow and distance falloff into
 * lightColor before direct(), so both still apply.
 * - a wrapped terminator: (N.L + WRAP) / (1 + WRAP), so light reaches a little past the side facing it and fades out without a line
 * - forward scattering: smoke and dust scatter most light onward, so a particle between the eye and the light glows (a warm rim against a low sun)
 *   instead of going black: (-L.V)^FWD_POW times FWD
 * Ambient, hemisphere, probes and the environment stay three's (indirect() is inherited).
 */
const WRAP = 0.4, FWD_POW = 4, FWD = 0.8;
class ParticleLighting extends PhongLightingModel {
  constructor() { super(false); }   // false: no specular
  direct({ lightDirection, lightColor, reflectedLight }) {
    const wrapNL = normalView.dot(lightDirection).add(WRAP).div(1 + WRAP).clamp();
    const fwd = dot(lightDirection, positionViewDirection).negate().max(0).pow(FWD_POW);
    reflectedLight.directDiffuse.addAssign(lightColor.mul(wrapNL.add(fwd.mul(FWD))).mul(BRDF_Lambert({ diffuseColor: diffuseColor.rgb })));
  }
}

/**
 * The material of a `lit: true` effect: the scene's lights, shadows and environment lighting by three, set up as MeshLambertNodeMaterial does
 * (three/src/materials/nodes/MeshLambertNodeMaterial.js) but with ParticleLighting, on the sprite quads of PointsNodeMaterial.
 */
class LitPointsNodeMaterial extends PointsNodeMaterial {
  constructor(params) { super(params); this.lights = true; }
  setupEnvironment(builder) { const env = super.setupEnvironment(builder); return env ? new BasicEnvironmentNode(env) : null; }
  setupLightingModel() { return new ParticleLighting(); }
}

/** gl_PointCoord (y down) from the sprite uv (y up) */
const pointCoord = () => vec2(uv().x, uv().y.oneMinus());

/** Same as modules/particles/shaders.js, per particle from instanced attributes. Returns { material, object }; material.uniforms holds the { value } objects. */
function particles({ attrs, count, fog, additive, maxPixels, soft, lit = false }) {
  const u = { uScale: { value: 400 }, uMaxPx: { value: maxPixels }, uHasMap: { value: 0 }, uMap: { value: null }, ...(soft ? { uSoft: { value: soft } } : {}) };
  const m = new (lit ? LitPointsNodeMaterial : PointsNodeMaterial)({ transparent: true, depthWrite: false, fog, sizeAttenuation: false, blending: additive ? AdditiveBlending : NormalBlending });
  /** @type {ParticleNodes} */ const U = uniformNodes(u);
  const map = mapSlot(u, m);
  const pos = at(attrs.aPos, 'vec3'), size = at(attrs.aSize, 'float'), alpha = at(attrs.aAlpha, 'float');
  m.positionNode = pos;
  const z = modelViewMatrix.mul(vec4(pos, 1)).z;
  // an orthographic camera (projection [2][3] is 0, -1 for perspective) has no shrink with distance: uScale is pixels per meter
  const dist = select(/** @type {any} */ (cameraProjectionMatrix).element(2).element(3).lessThan(-0.5), max(0.1, z.negate()), float(1));
  m.sizeNode = Fn(() => {
    return select(alpha.lessThanEqual(0), float(0), min(size.mul(U.uScale).div(dist), U.uMaxPx)).div(screenDPR);
  })();
  // meters between the particle and what is drawn behind it; sceneLinearDepth is the one copy of the depth buffer per render, shared by every effect that reads it (render/fx/sceneDepth.tsl.js)
  const gap = soft ? sceneLinearDepth.mul(cameraFar.sub(cameraNear)).add(cameraNear).add(varying(z)) : null;
  const vAlpha = varying(alpha), vAngle = varying(at(attrs.aAngle, 'float')), vColor = varying(at(attrs.aColor, 'vec3'));
  m.colorNode = Fn(() => {
    const p0 = pointCoord().sub(0.5), c = cos(vAngle), s = sin(vAngle);
    const p = vec2(c.mul(p0.x).sub(s.mul(p0.y)), s.mul(p0.x).add(c.mul(p0.y)));
    const tex = select(U.uHasMap.greaterThan(0.5), map.sample(p.add(0.5)), vec4(1, 1, 1, smoothstep(0.2, 0.5, length(p)).oneMinus()));   // = smoothstep(0.5, 0.2, x): reversed edges are undefined in WGSL
    const a = soft ? tex.a.mul(vAlpha).mul(gap.div(U.uSoft).clamp()) : tex.a.mul(vAlpha);
    If(a.lessThan(0.01), () => { Discard(); });
    return vec4(vColor.mul(tex.rgb), a);
  })();
  if (lit) {
    // Facing: each particle is shaded as a gently rounded card, its view-space normal bending out to about 30 degrees at the rim (not rotated with
    // the texture's spin): a puff is brighter on the side toward a light and a hemisphere light gives sky on top, ground below. A full ball would
    // put the same crescent on every particle; a flat card would light a whole puff alike from any side
    m.normalNode = vec3(uv().sub(0.5).mul(1.2), 1).normalize();
  }
  /** @type {any} */ (m).uniforms = u;   // not a NodeMaterial field: where Particles.update / the texture loader write, as on the ShaderMaterial
  return { material: m, object: sprite(m, count, attrs) };
}

const SHAPE = { round: d => step(dot(d, d), 0.25), soft: d => smoothstep(0, 0.25, dot(d, d)).oneMinus(), square: () => float(1) };

/**
 * Fall + wrap around the camera, as in weather/shaders.js (uFallOff and uSway arrive wrapped from the CPU)
 * @param {WeatherNodes} U @param {N<'vec3'>} p @param {(fall: N<'float'>) => N<'float'>} dx @param {(fall: N<'float'>) => N<'float'>} dz
 */
const wrap = (U, p, dx, dz) => {
  const fall = mod(p.y.sub(U.uFallOff), U.uSize), half = U.uSize.mul(0.5);
  return vec3(mod(p.x.sub(U.uCam.x).add(dx(fall)), U.uSize).sub(half), fall.sub(U.uSize.mul(0.35)), mod(p.z.sub(U.uCam.z).add(dz(fall)), U.uSize).sub(half)).add(U.uCam);
};

/**
 * Below the first surface overhead (modules/weather/overhead.js): 1 where world point p is above the topmost static surface over it, else 0; always 1 without a map
 * @param {((xz: any) => any) | null} top @param {any} p
 */
const open = (top, p) => top ? step(top(p.xz), p.y) : float(1);

/**
 * Weather streaks (LineSegments, 1px like WebGL lines): same attributes and uniforms as lineVert / lineFrag.
 * top: world xz -> the world y of the first surface overhead (overhead.js), or null. A streak is dropped once its lower tip reaches that surface, so none shows
 * under a roof; both of its vertices test the same tip, so a streak goes whole.
 * @param {any} u @param {((xz: any) => any) | null} [top]
 */
function weatherLines(u, top = null) {
  /** @type {WeatherNodes} */ const U = uniformNodes(u);
  const m = new LineBasicNodeMaterial({ transparent: true, depthWrite: false });
  const end = attribute('aEnd', 'float');
  const w = wrap(U, positionGeometry, f => U.uWindDir.x.mul(f).mul(0.3), f => U.uWindDir.y.mul(f).mul(0.3));
  const tail = vec3(U.uWindDir.x.mul(0.2), U.uLen, U.uWindDir.y.mul(0.2));
  m.positionNode = Fn(() => w.sub(tail.mul(end)))();
  const vA = varying(end.mul(0.8).oneMinus().mul(open(top, w.sub(tail))));
  m.colorNode = vec4(U.uColor, U.uOpacity.mul(vA));
  return m;
}

/**
 * Weather sprites (snow, drops): `geo`'s positions become the instances (geo itself is not drawn); same uniforms as pointVert / pointFrag(shape).
 * top: as weatherLines; a flake under the first surface overhead gets size 0 (no fragments).
 * @param {any} u @param {any} geo @param {string} shape @param {((xz: any) => any) | null} [top]
 */
function weatherPoints(u, geo, shape, top = null) {
  const m = new PointsNodeMaterial({ transparent: true, depthWrite: false, sizeAttenuation: false });
  /** @type {WeatherNodes} */ const U = uniformNodes(u);
  const map = mapSlot(u, m), src = geo.getAttribute('position');
  const a = new InstancedBufferAttribute(src.array, 3), p = at(a, 'vec3');
  const w = wrap(U, p, () => sin(U.uSway.mul(0.7).add(p.y)).mul(U.uSwayAmp), () => cos(U.uSway.mul(0.5).add(p.x)).mul(U.uSwayAmp));
  m.positionNode = w;
  m.sizeNode = min(U.uPx.mul(3).div(max(0.1, modelViewMatrix.mul(vec4(w, 1)).z.negate())), U.uMaxPx).div(screenDPR).mul(open(top, w));
  m.colorNode = Fn(() => {
    const pc = pointCoord(), d = pc.sub(0.5);
    const c = select(U.uUseMap.greaterThan(0.5), map.sample(pc), vec4(1, 1, 1, SHAPE[shape](d)));
    If(c.a.lessThan(0.05), () => { Discard(); });
    return vec4(U.uColor.mul(c.rgb), U.uOpacity.mul(c.a));
  })();
  return sprite(m, src.count, { aPos: a });
}

export { particles, weatherLines, weatherPoints };
