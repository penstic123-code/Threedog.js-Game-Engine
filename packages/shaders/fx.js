// Pure TSL shader building blocks for WebGPURenderer (WebGPU WGSL + WebGL2 GLSL).
// Zero GLSL ShaderMaterial, zero onBeforeCompile, zero engine uniforms, zero global side effects.
import {
  Fn,
  If,
  Loop,
  abs,
  clamp,
  cross,
  dFdx,
  dFdy,
  dot,
  faceDirection,
  float,
  floor,
  fract,
  int,
  length,
  max,
  min,
  mix,
  mx_noise_float,
  normalView,
  normalWorld,
  normalize,
  positionView,
  positionViewDirection,
  positionWorld,
  pow,
  select,
  sign,
  sin,
  smoothstep,
  texture,
  time,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl';
import { Color } from 'three/webgpu';

/** Convert a TSL node, THREE.Color, hex number, CSS string, or RGB array into a TSL vec3 node. */
function toVec3Color(input, fallback) {
  const value = input === undefined ? fallback : input;
  if (value?.isNode) return vec3(value);
  if (value?.isColor) return vec3(value.r, value.g, value.b);
  if (Array.isArray(value) && value.length >= 3) return vec3(value[0], value[1], value[2]);
  if (typeof value === 'number' || typeof value === 'string') {
    const c = new Color(value);
    return vec3(c.r, c.g, c.b);
  }
  return vec3(value);
}

/** Convert a TSL node, Vector2, number, or [x, y] pair into a TSL vec2 node. */
function toVec2(input, fallback) {
  const value = input === undefined ? fallback : input;
  if (value?.isNode) return vec2(value);
  if (value?.isVector2) return vec2(value.x, value.y);
  if (Array.isArray(value) && value.length >= 2) return vec2(value[0], value[1]);
  if (typeof value === 'number') return vec2(value, value);
  return vec2(value);
}

/** Sin-free deterministic 3D-to-3D lattice hash (Dave Hoskins) identical across WGSL and WebGL2. */
const hash33 = Fn(([pIn]) => {
  const p3 = fract(pIn.mul(vec3(0.1031, 0.1030, 0.0973))).toVar();
  p3.addAssign(dot(p3, p3.yxz.add(33.33)));
  return fract(p3.xxy.add(p3.yxx).mul(p3.zyx));
}).setLayout({
  name: 'tdShaderHash33',
  type: 'vec3',
  inputs: [{ name: 'pIn', type: 'vec3' }],
});

/**
 * Internal 3D cellular Voronoi returning vec3(f1, f2 - f1, cellHash).
 * Uses a real TSL Loop + Fn layout so WGSL/GLSL codegen stays compact and compiles instantaneously.
 */
const voronoi3dRaw = Fn(([pIn, jitterIn]) => {
  const j = clamp(jitterIn, 0, 1);
  const n = floor(pIn);
  const f = fract(pIn);

  const f1 = float(8.0).toVar();
  const f2 = float(8.0).toVar();
  const cellId = float(0.0).toVar();

  Loop(
    { start: int(-1), end: int(1), type: 'int', condition: '<=', name: 'vz' },
    { start: int(-1), end: int(1), type: 'int', condition: '<=', name: 'vy' },
    { start: int(-1), end: int(1), type: 'int', condition: '<=', name: 'vx' },
    ({ vz, vy, vx }) => {
      const g = vec3(float(vx), float(vy), float(vz));
      const rnd = hash33(n.add(g));
      const offset = mix(vec3(0.5), rnd, j);
      const diff = g.add(offset).sub(f);
      const dist = length(diff).toVar();
      If(dist.lessThan(f1), () => {
        f2.assign(f1);
        f1.assign(dist);
        cellId.assign(rnd.x);
      }).ElseIf(dist.lessThan(f2), () => {
        f2.assign(dist);
      });
    },
  );

  return vec3(clamp(f1, 0, 1), clamp(f2.sub(f1), 0, 1), cellId);
}).setLayout({
  name: 'tdShaderVoronoi3d',
  type: 'vec3',
  inputs: [
    { name: 'pIn', type: 'vec3' },
    { name: 'jitterIn', type: 'float' },
  ],
});

/**
 * 3D cellular Voronoi noise returning nearest feature distance in [0, 1].
 * @param {any} p 3D coordinate node (e.g. `positionWorld.mul(2)`)
 * @param {any} [jitter=1.0] cell jitter in [0, 1]
 * @returns {any} float TSL node
 */
export function voronoiNoise(p, jitter = 1.0) {
  return voronoi3dRaw(vec3(p), float(jitter)).x;
}

/**
 * 3D cellular Voronoi returning `vec3(dist, edge, id)` (`f1` nearest distance, `f2 - f1` border distance, and per-cell hash in [0, 1]).
 * @param {any} p 3D coordinate node (e.g. `positionWorld.mul(2)`)
 * @param {any} [jitter=1.0] cell jitter in [0, 1]
 * @returns {any} vec3 TSL node
 */
export function voronoiCells(p, jitter = 1.0) {
  return voronoi3dRaw(vec3(p), float(jitter));
}

/**
 * Multi-octave 3D Perlin fractional Brownian motion (fBm) or ridged noise normalized to [0, 1].
 * @param {any} p 3D coordinate node
 * @param {{ octaves?: number, lacunarity?: number, gain?: number, ridged?: boolean }} [opts]
 * @returns {any} float TSL node
 */
export function fbmNoise(p, { octaves = 4, lacunarity = 2.0, gain = 0.5, ridged = false } = {}) {
  const oct = Math.max(1, Math.min(8, Math.round(Number(octaves))));
  const lac = float(lacunarity);
  const g = float(gain);
  return Fn(() => {
    const pos = vec3(p).toVar();
    const sum = float(0).toVar();
    const amp = float(0.5).toVar();
    const norm = float(0).toVar();
    Loop({ start: int(0), end: int(oct), type: 'int', condition: '<', name: 'fbmI' }, () => {
      const n = mx_noise_float(pos, 1, 0.5);
      const v = ridged ? float(1).sub(abs(n.mul(2).sub(1))) : n;
      sum.addAssign(v.mul(amp));
      norm.addAssign(amp);
      pos.assign(pos.mul(lac).add(vec3(17.3, -11.7, 23.1)));
      amp.mulAssign(g);
    });
    return clamp(sum.div(max(norm, 1e-5)), 0, 1);
  })();
}

/**
 * 3D Perlin domain warping: displaces coordinate `p` by a smooth 3D vector offset of amplitude `amount`.
 * @param {any} p 3D coordinate node
 * @param {any} [amount=0.35] warp displacement amplitude
 * @param {any} [scale=1.0] frequency scale of the warp field
 * @returns {any} vec3 TSL node
 */
export function domainWarp(p, amount = 0.35, scale = 1.0) {
  const q = vec3(p).mul(float(scale));
  const offset = vec3(
    mx_noise_float(q, 1, 0),
    mx_noise_float(q.add(vec3(19.7, -37.2, 11.4)), 1, 0),
    mx_noise_float(q.add(vec3(-29.1, 13.8, -41.6)), 1, 0),
  );
  return vec3(p).add(offset.mul(float(amount)));
}

/**
 * World-space triplanar height-to-normal perturbation for UV-free CSG, extrusions, and cliffs.
 * Evaluates a 2D height sampler `(uv2) => float` (or Texture/TextureNode whose `.r` is height) across XY/ZY/XZ planes,
 * blends by `pow(|worldNormal|, sharpness)`, and perturbs `normalView` via Mikkelsen screen-space derivatives.
 * @param {any} heightOrNormalFn `(uv2) => float` or THREE.Texture / TextureNode
 * @param {any} [worldPos=positionWorld]
 * @param {any} [worldNormal=normalWorld]
 * @param {any} [scale=1.0]
 * @param {any} [sharpness=4.0]
 * @param {any} [strength=1.0]
 * @returns {any} view-space normal vec3 TSL node for `material.normalNode`
 */
export function triplanarNormal(
  heightOrNormalFn,
  worldPos = positionWorld,
  worldNormal = normalWorld,
  scale = 1.0,
  sharpness = 4.0,
  strength = 1.0,
) {
  const p = vec3(worldPos).mul(float(scale));
  const wRaw = pow(abs(normalize(vec3(worldNormal))), vec3(max(float(sharpness), 0.1)));
  const w = wRaw.div(max(wRaw.x.add(wRaw.y).add(wRaw.z), 1e-5));
  const toH = v => (v?.isNode ? (typeof v.x === 'object' ? v.x : float(v)) : float(v));
  const h = toH(sample2D(heightOrNormalFn, p.zy)).mul(w.x)
    .add(toH(sample2D(heightOrNormalFn, p.xz)).mul(w.y))
    .add(toH(sample2D(heightOrNormalFn, p.xy)).mul(w.z))
    .toVar();
  const sx = dFdx(positionView), sy = dFdy(positionView);
  const r1 = cross(sy, normalView), r2 = cross(normalView, sx);
  const det = dot(sx, r1).mul(faceDirection);
  return normalize(
    abs(det).mul(normalView).sub(
      float(strength).mul(sign(det)).mul(dFdx(h).mul(r1).add(dFdy(h).mul(r2))),
    ),
  );
}

/** 3D potential field used by curlNoise via native MaterialX 3D Perlin noise. */
const curlPotential = Fn(([p]) => vec3(
  mx_noise_float(p, 1, 0),
  mx_noise_float(p.add(vec3(31.416, -47.853, 12.679)), 1, 0),
  mx_noise_float(p.add(vec3(-23.14, 19.73, -53.21)), 1, 0),
)).setLayout({
  name: 'tdShaderCurlPotential',
  type: 'vec3',
  inputs: [{ name: 'p', type: 'vec3' }],
});

const curlNoiseFn = Fn(([pIn, epsIn]) => {
  const e = max(epsIn, 1e-4);
  const inv2e = float(0.5).div(e);

  const dx = curlPotential(pIn.add(vec3(e, 0, 0))).sub(curlPotential(pIn.sub(vec3(e, 0, 0)))).mul(inv2e);
  const dy = curlPotential(pIn.add(vec3(0, e, 0))).sub(curlPotential(pIn.sub(vec3(0, e, 0)))).mul(inv2e);
  const dz = curlPotential(pIn.add(vec3(0, 0, e))).sub(curlPotential(pIn.sub(vec3(0, 0, e)))).mul(inv2e);

  return vec3(dy.z.sub(dz.y), dz.x.sub(dx.z), dx.y.sub(dy.x));
}).setLayout({
  name: 'tdShaderCurlNoise',
  type: 'vec3',
  inputs: [
    { name: 'pIn', type: 'vec3' },
    { name: 'epsIn', type: 'float' },
  ],
});

/**
 * Divergence-free 3D curl noise vector computed by central finite differences over 3D Perlin noise.
 * @param {any} p 3D coordinate node
 * @param {any} [eps=0.01] finite-difference step
 * @returns {any} vec3 TSL node
 */
export function curlNoise(p, eps = 0.01) {
  return curlNoiseFn(vec3(p), float(eps));
}

/** Sample a THREE.Texture, TSL TextureNode, or callable `(uvNode) => colorNode` at a 2D UV coordinate. */
function sample2D(texOrFn, uv2) {
  if (typeof texOrFn === 'function') return texOrFn(uv2);
  if (texOrFn?.isTexture) return texture(texOrFn, uv2);
  if (typeof texOrFn?.sample === 'function') return texOrFn.sample(uv2);
  throw new Error('[shaders] expected a THREE.Texture, a TSL TextureNode, or a (uv) => Node sampler function');
}

/**
 * Seamless world-space triplanar texture or procedural sampler.
 * @param {any} texOrFn THREE.Texture, TSL TextureNode, or `(uv2) => Node`
 * @param {any} [worldPos=positionWorld]
 * @param {any} [worldNormal=normalWorld]
 * @param {any} [scale=1.0]
 * @param {any} [sharpness=4.0]
 * @returns {any} blended color node
 */
export function triplanarMap(
  texOrFn,
  worldPos = positionWorld,
  worldNormal = normalWorld,
  scale = 1.0,
  sharpness = 4.0,
) {
  const p = vec3(worldPos).mul(float(scale));
  const wRaw = pow(abs(normalize(vec3(worldNormal))), vec3(max(float(sharpness), 0.1)));
  const wSum = max(wRaw.x.add(wRaw.y).add(wRaw.z), 1e-5);
  const w = wRaw.div(wSum);

  const sx = sample2D(texOrFn, p.zy);
  const sy = sample2D(texOrFn, p.xz);
  const sz = sample2D(texOrFn, p.xy);

  return sx.mul(w.x).add(sy.mul(w.y)).add(sz.mul(w.z));
}

/**
 * Procedural dissolve effect returning `{ color, alpha, edge }` for seamless alphaTest or transparent blending.
 * @param {any} colorNode base RGB node or color value
 * @param {any} noiseNode scalar noise field in [0, 1]
 * @param {any} [threshold=0.5] dissolve cutoff in [0, 1]
 * @param {any} [edgeWidth=0.08] glowing burn-edge width
 * @param {any} [edgeColor=vec3(1.0, 0.45, 0.1)] glowing edge color
 * @returns {{ color: any, alpha: any, edge: any }}
 */
export function dissolve(
  colorNode,
  noiseNode,
  threshold = 0.5,
  edgeWidth = 0.08,
  edgeColor = vec3(1.0, 0.45, 0.1),
) {
  const base = toVec3Color(colorNode, [1, 1, 1]);
  const eCol = toVec3Color(edgeColor, [1.0, 0.45, 0.1]);
  const n = float(noiseNode);
  const t = clamp(float(threshold), 0, 1);
  const w = max(float(edgeWidth), 1e-4);

  const alpha = smoothstep(t.sub(0.002), t.add(0.002), n);
  const edge = smoothstep(t, t.add(w), n).oneMinus().mul(alpha);
  const color = mix(base, eCol, edge);

  return { color, alpha, edge };
}

/**
 * Stylized sci-fi hologram node with view-space Fresnel rim, world scanlines, and subtle temporal flicker.
 * Returns `vec4(rgb, alpha)`.
 * @param {any} [baseColor=vec3(0.15, 0.85, 1.0)]
 * @param {any} [timeNode=time]
 * @param {object} [opts]
 * @returns {any} vec4 TSL node
 */
export function hologram(baseColor = vec3(0.15, 0.85, 1.0), timeNode = time, opts = {}) {
  const {
    scanlineDensity = 24.0,
    scanlineSpeed = 2.0,
    fresnelPower = 2.5,
    flickerSpeed = 12.0,
    flickerAmount = 0.12,
    opacity = 0.85,
    rimStrength = 1.4,
  } = opts;

  const col = toVec3Color(baseColor, [0.15, 0.85, 1.0]);
  const t = float(timeNode);

  return Fn(() => {
    const nDotV = abs(dot(normalize(normalView), normalize(positionViewDirection)));
    const fresnel = pow(float(1.0).sub(clamp(nDotV, 0, 1)), float(fresnelPower));
    const scanWave = sin(positionWorld.y.mul(float(scanlineDensity)).sub(t.mul(float(scanlineSpeed)))).mul(0.5).add(0.5);
    const scan = smoothstep(0.2, 0.85, scanWave);
    const fl1 = sin(t.mul(float(flickerSpeed))).mul(0.5).add(0.5);
    const fl2 = sin(t.mul(float(flickerSpeed).mul(2.37)).add(1.7)).mul(0.5).add(0.5);
    const flicker = float(1.0).sub(float(flickerAmount).mul(fl1).mul(fl2));

    const rgb = col.mul(float(0.35).add(scan.mul(0.55)).add(fresnel.mul(float(rimStrength)))).mul(flicker);
    const alpha = clamp(fresnel.mul(0.85).add(scan.mul(0.25)).add(0.15), 0, 1).mul(float(opacity)).mul(flicker);
    return vec4(rgb, alpha);
  })();
}

/**
 * Energy force-field node combining 3D Voronoi cellular rim facets with a pulsing Fresnel shell.
 * Returns `vec4(rgb, alpha)`.
 * @param {any} [baseColor=vec3(0.2, 0.7, 1.0)]
 * @param {any} [timeNode=time]
 * @param {object} [opts]
 * @returns {any} vec4 TSL node
 */
export function forceField(baseColor = vec3(0.2, 0.7, 1.0), timeNode = time, opts = {}) {
  const {
    scale = 4.0,
    fresnelPower = 3.0,
    pulseSpeed = 2.5,
    rimStrength = 1.6,
    patternStrength = 0.7,
    opacity = 0.85,
  } = opts;

  const col = toVec3Color(baseColor, [0.2, 0.7, 1.0]);
  const t = float(timeNode);

  return Fn(() => {
    const nDotV = abs(dot(normalize(normalView), normalize(positionViewDirection)));
    const fresnel = pow(float(1.0).sub(clamp(nDotV, 0, 1)), float(fresnelPower));
    const cell = voronoi3dRaw(positionWorld.mul(float(scale)), float(0.75));
    const edgeLines = smoothstep(0.02, 0.18, cell.y).oneMinus();
    const pulse = sin(positionWorld.y.mul(3.0).sub(t.mul(float(pulseSpeed)))).mul(0.5).add(0.5);

    const energy = fresnel.mul(float(rimStrength)).add(edgeLines.mul(float(patternStrength)).mul(float(0.55).add(pulse.mul(0.45))));
    const rgb = col.mul(float(0.25).add(energy));
    const alpha = clamp(fresnel.mul(0.9).add(edgeLines.mul(0.45)).add(0.12), 0, 1).mul(float(opacity));
    return vec4(rgb, alpha);
  })();
}

/**
 * Animated dual-layer 3D Voronoi water caustics returning a scalar light-intensity node.
 * @param {any} [worldPos=positionWorld]
 * @param {any} [timeNode=time]
 * @param {object} [opts]
 * @returns {any} float TSL node
 */
export function caustics(worldPos = positionWorld, timeNode = time, opts = {}) {
  const {
    scale = 0.6,
    speed = 0.45,
    intensity = 1.0,
    sharpness = 2.4,
  } = opts;

  const p = vec3(worldPos);
  const t = float(timeNode);

  return Fn(() => {
    const sc = float(scale);
    const sp = float(speed);
    const p1 = vec3(p.x, t.mul(sp).mul(0.4), p.z).mul(sc).add(vec3(t.mul(sp).mul(0.3), 0, t.mul(sp).mul(0.2)));
    const p2 = vec3(p.x, t.mul(sp).mul(-0.35), p.z).mul(sc.mul(1.37)).add(vec3(t.mul(sp).mul(-0.25), 5.2, t.mul(sp).mul(0.31)));

    const c1 = voronoi3dRaw(p1, float(0.9)).x;
    const c2 = voronoi3dRaw(p2, float(0.9)).x;
    const ridge = clamp(min(c1, c2).mul(0.5).add(c1.mul(c2)), 0, 1);
    return pow(ridge, float(sharpness)).mul(float(intensity));
  })();
}

/**
 * Painterly edge-preserving Kuwahara filter node returning filtered RGB (`vec3`).
 * Evaluates four axis-aligned quadrants around `uvNode` and selects the quadrant mean with lowest variance.
 *
 * @param {any} texNode THREE.Texture, TSL TextureNode, or `(uv2) => colorNode`
 * @param {any} [uvNode=uv()]
 * @param {any} [texelSize=vec2(1/256, 1/256)]
 * @param {number} [radius=2] integer kernel radius clamped to [1, 6]
 * @returns {any} vec3 TSL node
 */
export function kuwahara(texNode, uvNode = uv(), texelSize = vec2(1 / 256, 1 / 256), radius = 2) {
  const r = Math.max(1, Math.min(6, Math.round(Number(radius) || 2)));
  const count = (r + 1) * (r + 1);
  const invCount = 1 / count;
  const baseUv = toVec2(uvNode, [0.5, 0.5]);
  const stepUv = toVec2(texelSize, [1 / 256, 1 / 256]);
  const lumaWeights = vec3(0.299, 0.587, 0.114);

  const quadrants = [
    [-r, 0, -r, 0],
    [0, r, -r, 0],
    [-r, 0, 0, r],
    [0, r, 0, r],
  ];

  return Fn(() => {
    const bestMean = vec3(0).toVar();
    const bestVar = float(1e6).toVar();

    for (let q = 0; q < 4; q++) {
      const [x0, x1, y0, y1] = quadrants[q];
      const sum = vec3(0).toVar();
      const sumSq = vec3(0).toVar();
      Loop(
        { start: int(y0), end: int(y1), type: 'int', condition: '<=', name: `ky${q}` },
        { start: int(x0), end: int(x1), type: 'int', condition: '<=', name: `kx${q}` },
        ({ [`ky${q}`]: ky, [`kx${q}`]: kx }) => {
          const offset = vec2(float(kx), float(ky)).mul(stepUv);
          const s = sample2D(texNode, baseUv.add(offset)).rgb;
          sum.addAssign(s);
          sumSq.addAssign(s.mul(s));
        },
      );
      const mean = sum.mul(invCount).toVar();
      const varianceVec = max(sumSq.mul(invCount).sub(mean.mul(mean)), vec3(0));
      const variance = dot(varianceVec, lumaWeights).toVar();
      const isBetter = variance.lessThan(bestVar);
      bestMean.assign(select(isBetter, mean, bestMean));
      bestVar.assign(select(isBetter, variance, bestVar));
    }

    return bestMean;
  })();
}
