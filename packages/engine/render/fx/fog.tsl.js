// The fog's shader half (modules/fog owns the numbers): exponential height fog integrated in closed form along the view ray, as the scene's fogNode,
// and the same integral along a direction to the fog's end for the sky (toEnd). With a volume (render/fx/froxel.tsl.js) both read it inside the main camera's
// view and keep this closed form for everything outside it and past the volume's `distance`: one medium, so turning the volume off loses only the shafts.
// With no volume (WebGL2, WARP) the closed form's sun is still shadowed: the mean of the sun's visibility (sunVisibility.tsl.js, the volume's own test) at a few
// jittered points along the ray inside the shadow maps' reach, placed by how much each distance adds to the in-scatter (meanVis), scales the sun over that
// stretch, and the air past the reach is lit. The volume's tail past
// its `distance` takes the same test (froxel.tsl.js) as a plain mean over its stretch, so both paths shadow the air with one test; the volume resolves it per cell.
// Why a fogNode and not a post pass: three wraps scene.fogNode round every NodeMaterial's output (NodeMaterial.setupFog), so opaque, transparent, particle
// and water draws all read one fog with no extra pass.
// Why positionWorld and cameraPosition and not screenUV: a reflection, a CubeCamera or a second viewport draws with another camera, and screen coordinates
// would answer for the wrong one; world positions are right for any camera.
// Every uniform is read back in the render group (uniforms.tsl.js says why): a draw whose material has no node of its own would otherwise keep the first
// frame's values.
import { AdditiveBlending } from 'three/webgpu';
import { Fn, Loop, float, int, vec3, vec4, select, mix, exp, max, min, abs, clamp, dot, fwidth, output, positionWorld, cameraPosition, interleavedGradientNoise, screenCoordinate } from 'three/tsl';
import { valueNode } from './uniforms.tsl.js';
import { skyBackdropRadiance } from './sky.tsl.js';

// Intersect a ray interval with a vertical slab, including parallel rays and cameras inside it.
/** @internal */
export function bandInterval(U, origin, dir, a, b) {
  const n = vec3(U.bandAngle.sin(), 0, U.bandAngle.cos());
  const delta = U.bandCenter.sub(dot(origin, n)), half = U.bandWidth.mul(.5);
  const slope = dot(dir, n), parallel = abs(slope).lessThan(1e-6);
  const scale = select(parallel, float(1), slope);
  const left = delta.sub(half).div(scale), right = delta.add(half).div(scale);
  return [select(parallel, a, clamp(min(left, right), a, b)),
    select(parallel, select(abs(delta).lessThanEqual(half), b, a), clamp(max(left, right), a, b))];
}

// the weather thins the fog's distance by uWeatherFog (clear 1, fog 0.25), so it multiplies density by its inverse; the floor stops a signal of 0 from
// dividing by zero and caps the thickening at 10x
export const WEATHER_FLOOR = 0.1;

/** Henyey-Greenstein phase: how much light scatters toward the viewer at cos (1 = looking into the sun) for anisotropy g */
export const phase = (cosT, g) => float(1).sub(g.mul(g)).div(float(Math.PI * 4).mul(float(1).add(g.mul(g)).sub(cosT.mul(g).mul(2)).pow(1.5)));

/**
 * The fog's two shader entries over a bag of { value } objects the module keeps current.
 * @param {any} engine
 * @param {{ density: { value: number }, height: { value: number }, falloff: { value: number }, albedo: { value: any }, anisotropy: { value: number },
 *   ambient: { value: any }, end: { value: number }, sunRadiance: { value: any }, sunDirection: { value: any } }} S density is before the weather; ambient is the isotropic sky radiance already scaled
 * @param {any} [volume] froxelVolume(...): read inside the main camera's view while its `on` value is 1; null draws the closed form only (no texture is bound)
 * @param {{ vis: (p: any) => any, steps: any, reach: any } | null} [sun] with no volume: the sun's visibility at a world point (sunVisibility.tsl.js), the samples
 *   per ray (a float node; 0 = the sun unshadowed) and the shadow maps' reach from the camera in metres; null: the sun unshadowed
 * @returns {{ fogNode: any, toEnd: (dir: any) => any }} toEnd(dir): vec4(scattered radiance, transmittance) along the unit direction dir from the camera to the fog's end
 */
export function fogNodes(engine, S, volume = null, sun = null) {
  const U = Object.fromEntries(Object.entries(S).map(([k, v]) => [k, valueNode(v)]));
  const rho = U.density.div(max(engine.gfx.uniforms.uWeatherFog, WEATHER_FLOOR));

  /** Along the unit direction dir from origin (the camera drawing), distances a to b: vec4(scattered radiance, transmittance). Density is rho above U.height thinning at U.falloff per metre, rho below it.
   *  sunVis scales the sun's share: the volume's tail passes the shadow maps' mean visibility past its end; the closed form elsewhere takes the sun as unblocked (1) */
  const integrate = (dir, a, b, origin = cameraPosition, sunVis = float(1)) => {
    const T = transmit(dir, a, b, origin);
    const cosS = dot(dir, U.sunDirection);
    // Directional aerial-perspective sky in-scatter via shared skyBackdropRadiance():
    // keep uMie = 0 so Henyey-Greenstein phase() stays the sole forward sun-scatter lobe (no double sun-glow),
    // and scale by U.ambientScale so aerialPerspective preserves fog({ ambient }) energy balance across day and night.
    let ambLight = U.ambient;
    if (U.aerialPerspective) {
      const skyDir = skyBackdropRadiance(dir, {
        uTop: U.skyTop, uMid: U.skyMid, uHorizon: U.skyHorizon, uGlow: U.skyGlow,
        uSunDir: U.sunDirection, uMie: float(0), uSkyAmbient: U.skyAmbient,
        uSkyStylized: U.skyStylized, uSkyGain: vec3(1, 1, 1), uSkyCurve: float(0.55), uNight: U.skyNight,
      }).mul(U.ambientScale);
      ambLight = mix(U.ambient, skyDir, clamp(U.aerialPerspective, 0, 1));
    }
    // in-scatter: albedo * (sun along the phase * its visibility + sky) * (1 - T)
    const light = U.sunRadiance.mul(phase(cosS, U.anisotropy)).mul(sunVis).add(ambLight);
    return vec4(vec3(U.albedo).mul(light).mul(T.oneMinus()), T);
  };
  /** The transmittance along dir from origin over distances a to b (integrate()'s medium) */
  function transmit(dir, a, b, origin) {
    if (U.bandWidth) [a, b] = bandInterval(U, origin, dir, a, b);
    const dy = dir.y, y0 = origin.y, k = U.falloff, h = U.height;
    // where the ray crosses the fog's height, clamped into [a, b]; a level ray is wholly above or wholly below
    const level = abs(dy).lessThan(1e-5), rising = dy.greaterThanEqual(0).or(level);
    const crossAt = select(level, select(y0.greaterThan(h), a, b), h.sub(y0).div(select(level, float(1), dy)));
    const c = clamp(crossAt, a, b);
    const aboveFrom = select(rising, c, a), aboveTo = select(rising, b, c);
    const belowLen = select(rising, c.sub(a), b.sub(c));
    // the part above the height: tau = rho * e^(-k (y - h)) * L * (1 - e^(-k dy L)) / (k dy L), which is rho * L when k dy L is 0
    // Integrate from the lower endpoint in either direction to avoid exp(+large) on descending rays.
    const lower = select(rising, aboveFrom, aboveTo);
    const lenA = max(aboveTo.sub(aboveFrom), 0), kdy = k.mul(abs(dy)).mul(lenA);
    const ratio = select(abs(kdy).lessThan(1e-4), float(1).sub(kdy.mul(0.5)), float(1).sub(exp(kdy.negate())).div(kdy));
    const tauA = rho.mul(exp(k.negate().mul(max(y0.add(dy.mul(lower)).sub(h), 0)))).mul(lenA).mul(ratio);
    return exp(tauA.add(rho.mul(belowLen)).negate());
  }

  /** The sun's visibility over 0..r along dir from the camera, weighted as the in-scatter weighs it: the light scattered at t reaches the eye times
   *  sigma(t) T(t), so the visibility's share is sigma(t) T(t) / (1 - T(r)), and a plain mean over distance would let lit far air wash out shaded near air.
   *  The samples are placed by that weight instead (inverse CDF) and averaged with equal weights: with the stretch's mean extinction sigma = tau(r) / r,
   *  u in 0..1 goes to t = -ln(1 - u (1 - T(r))) / sigma, exact for a fog of one density (falloff 0 or the ray below the fog's height). u is stratified, one
   *  per step jittered inside its own share by a per-pixel noise (more steps: less noise, the same mean); 1 with no steps. Tr: transmit(dir, 0, r) */
  const meanVis = (dir, r, Tr) => {
    const [begin, end] = U.bandWidth ? bandInterval(U, cameraPosition, dir, float(0), r) : [float(0), r];
    const span = end.sub(begin);
    const sum = float(0).toVar(), j = interleavedGradientNoise(screenCoordinate);
    // tau(r): a stretch with almost no fog has a near-uniform weight, and there the log's ratio loses its digits, so the samples go evenly instead
    const tau = max(Tr.max(1e-30).log().negate(), 1e-6), thin = tau.lessThan(1e-3);
    Loop({ start: int(0), end: int(sun.steps), type: 'int', condition: '<', name: 'sv' }, ({ sv }) => {
      const u = float(sv).add(j).div(sun.steps);
      const t = begin.add(select(thin, u.mul(span), float(1).sub(u.mul(Tr.oneMinus())).log().negate().mul(span).div(tau)));
      sum.addAssign(sun.vis(cameraPosition.add(dir.mul(t))));
    });
    return select(sun.steps.greaterThan(0.5), sum.div(max(sun.steps, 1)), float(1));
  };
  /** integrate() from the camera along dir to d with the sun shadowed: the stretch inside the maps' reach takes its mean visibility, the rest is lit, composited front to back */
  const shadowed = (dir, d) => {
    if (!sun) return integrate(dir, float(0), d);
    const r = min(d, sun.reach), near = integrate(dir, float(0), r, cameraPosition, meanVis(dir, r, transmit(dir, float(0), r, cameraPosition))), far = integrate(dir, r, d);
    return vec4(near.rgb.add(far.rgb.mul(near.a)), near.a.mul(far.a));
  };

  // additive materials (lightShaft, glow particles) only lose light to the fog: adding fog colour to them would draw a haze where the beam should fade
  // the volume's distances are from the volume camera (the main camera), the closed form's from the camera drawing: the same point for the main view
  const fromVolume = (dir, a, b, sunVis) => integrate(dir, a, b, volume.camPos, sunVis);
  const fogNode = Fn((/** @type {any} */ builder) => {
    const toP = positionWorld.sub(cameraPosition), d = max(toP.length(), 1e-4);
    // an additive material only reads the transmittance (st.a), which the sun's visibility does not touch: skip the sample loop shadowed() would add for nothing
    const additive = builder.material.blending === AdditiveBlending;
    let st = additive ? integrate(toP.div(d), float(0), d) : shadowed(toP.div(d), d);
    if (volume) {
      const toV = positionWorld.sub(volume.camPos), dv = max(toV.length(), 1e-4), v = volume.sample(positionWorld, dv, toV.div(dv), fromVolume, fwidth(dv));
      st = select(v.inside, v.st, st);
    }
    return additive ? vec4(output.rgb.mul(st.a), output.a) : vec4(output.rgb.mul(st.a).add(st.rgb), output.a);
  })();

  // the sky: the volume's last slice where the ray leaves it (camera + dir * distance), then the closed form from `distance` to the fog's end
  const toEnd = dir => {
    const st = shadowed(dir, U.end);
    if (!volume) return st;
    const v = volume.sample(volume.camPos.add(dir.mul(volume.distance)), U.end, dir, fromVolume, float(0));
    return select(v.inside, v.st, st);
  };
  return { fogNode, toEnd };
}
