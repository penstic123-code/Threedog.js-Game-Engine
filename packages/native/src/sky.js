// The one owner of sky radiance: what a ray that leaves the scene sees, by direction, for every ray effect (rtGI, rtSpecular, the reference path tracer).
// The ray path drops three's unoccluded ambient (scene.environment's diffuse part, the hemisphere and ambient lights; raytracing.js indirectDiffuse) and reads the same light
// here, so a missed ray sees what the raster path lights with and both paths get the same ambient:
//   scene.environment (or environmentNode) x environmentIntensity, turned by environmentRotation, by direction (three's own PMREM node reads it, as the raster
//   path's EnvironmentNode does: a PMREM, an equirect or a cube map alike), plus the hemisphere light as the radiance field whose irradiance three lights with:
//   color * intensity / PI over its upper half, groundColor * intensity / PI over its lower half (exact: three's mix(ground, sky, 0.5 + 0.5 n.up) is that field's
//   cosine integral for every normal), plus the ambient lights as a radiance color * intensity / PI in every direction (three's irradiance color * intensity
//   on every normal is that field's cosine integral, the same rule). Only a scene with none of them is lit by its background (Color, equirect Texture,
//   CubeTexture, a TSL backgroundNode).
// three draws the source: a CubeCamera renders a proxy scene that carries it as its background into a small half-float cube, which the rays sample through the
// bindless heap (rtNodes.js _rtSky). The cube is redrawn when the source changed, every frame for a node or a render-target map (their uniforms, the sun, the clock,
// a PMREM refill move without the scene noticing). The engine sky module's dome is drawn as it is (it is the sky the module's environment map is made from).
import * as THREE from 'three/webgpu';
import { pmremTexture, positionWorldDirection, select, uniform, vec3 } from 'three/tsl';

const FACE = 32;   // sky radiance is low frequency; the sun itself is an analytic light (rtNodes sun disc), not read from here
const _byRenderer = new WeakMap();
const KEY = 14;   // the numbers a redraw depends on besides the source object: intensity, hemisphere (+ ambient) sky / ground, up, rotation, texture version

function stateOf(renderer) {
  let s = _byRenderer.get(renderer);
  if (!s) {
    const rt = new THREE.CubeRenderTarget(FACE, { type: THREE.HalfFloatType, generateMipmaps: false });
    s = { rt, cam: new THREE.CubeCamera(0.1, 10, rt), proxy: new THREE.Scene(), color: new THREE.Color(), envIntensity: uniform(1),
      hemispheres: [], source: null, inputs: {} };
    reserveHemispheres(s, 1);
    _byRenderer.set(renderer, s);
  }
  return s;
}

// Grow only on a new high-water mark. Hidden lights zero their slot, so
// toggling visibility changes uniforms without rebuilding the node graph.
function reserveHemispheres(s, count) {
  if (s.hemispheres.length >= count) return;
  while (s.hemispheres.length < count) {
    const sky = uniform(new THREE.Color()), ground = uniform(new THREE.Color()), up = uniform(new THREE.Vector3(0, 1, 0));
    const field = select(positionWorldDirection.dot(up).greaterThanEqual(0), vec3(sky), vec3(ground));
    s.hemiField = s.hemiField ? s.hemiField.add(field) : field;
    s.hemispheres.push({ sky, ground, up });
  }
  s.withEnv = new WeakMap();
  s.valid = false;
  s.key = new Float64Array(KEY + 9 * (count - 1));
  s.drawn = new Float64Array(s.key.length);
}

function same(a, b) {
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/** The environment's radiance by direction (x environmentIntensity) plus the hemisphere / ambient field: what the proxy draws when the scene has any of them. */
function lightNode(s, env) {
  if (!env) return s.hemiField;
  let n = s.withEnv.get(env);
  if (!n) s.withEnv.set(env, n = (env.isNode ? env : pmremTexture(env)).mul(s.envIntensity).add(s.hemiField));
  return n;
}

// Both sources overwrite the same six faces. A failed update invalidates even the previous key.
function captureSky(s, renderer, scene, ray) {
  s.valid = false;
  const mrt = renderer.getMRT(), target = renderer.getRenderTarget();
  const face = renderer.getActiveCubeFace(), level = renderer.getActiveMipmapLevel();
  const xr = renderer.xr.enabled, mipmaps = s.rt.texture.mipmapsAutoUpdate;
  renderer.setMRT(null);
  try {
    ray?.capture(true);
    try {
      s.cam.update(renderer, scene);
    } catch (err) {
      // CubeCamera restores these only on its normal return.
      renderer.xr.enabled = xr;
      s.rt.texture.mipmapsAutoUpdate = mipmaps;
      renderer.setRenderTarget(target, face, level);
      throw err;
    }
  } finally {
    try { ray?.capture(false); } finally { renderer.setMRT(mrt); }
  }
  s.valid = true;
}

// Probe invalidation and cube capture must agree on which sky is actually lighting the world.
// The camera can scale ambient lights, so each caller supplies its own field-presence flag.
export function skyInputs(scene, field, out) {
  out.raySky = scene.userData.raySky?.scene ?? null;
  out.env = out.raySky ? null : scene.environmentNode ?? scene.environment;
  out.bg = out.raySky || out.env || field ? null : scene.backgroundNode ?? scene.background;
  return out;
}

/** Redraws the sky cube if its source changed and returns the cube texture (rays read it by direction; its backend handle gives the heap index).
 *  hemi: all visible hemisphere lights; ambient: the sum of its ambient lights' color * intensity (black without one).
 *  Allocation-free in the steady state (rt-sync-check counts bytes per frame): the source is compared number by number with what was drawn last. */
export function updateSkyMap(renderer, scene, hemi, ambient) {
  const s = stateOf(renderer);
  const field = hemi.length > 0 || ambient.r + ambient.g + ambient.b > 0;
  const { raySky, env, bg } = skyInputs(scene, field, s.inputs);
  if (raySky) {   // the sky module's dome: cached by sky key (0 CubeCamera passes/frame in steady state; refreshes on >=0.25 deg sun move, lighting jump, or 0.25 s cloud drift)
    const ray = scene.userData.raySky;
    const rk = typeof ray.key === 'function' ? ray.key() : null;
    if (s.valid && rk !== null && s.raySkyScene === raySky && s.raySkyKey === rk) return s.rt.texture;
    captureSky(s, renderer, raySky, ray);
    s.raySkyScene = raySky;
    s.raySkyKey = rk;
    s.source = null;   // the cache below describes the proxy scene, not this
    return s.rt.texture;
  }
  reserveHemispheres(s, hemi.length);
  const k = s.key;
  k.fill(0);
  let source, rot, tex = null;
  if (env || field) {
    for (let j = 0; j < s.hemispheres.length; j++) {
      const slot = s.hemispheres[j], light = hemi[j];
      const sky = slot.sky.value, ground = slot.ground.value, up = slot.up.value;
      if (light) {
        const i = light.intensity / Math.PI;
        sky.copy(light.color).multiplyScalar(i);
        ground.copy(light.groundColor).multiplyScalar(i);
        up.setFromMatrixPosition(light.matrixWorld).normalize();
      } else {
        sky.setRGB(0, 0, 0); ground.setRGB(0, 0, 0);
      }
      if (!j) {
        const a = 1 / Math.PI;
        sky.setRGB(sky.r + ambient.r * a, sky.g + ambient.g * a, sky.b + ambient.b * a);
        ground.setRGB(ground.r + ambient.r * a, ground.g + ambient.g * a, ground.b + ambient.b * a);
      }
      const offset = j === 0 ? 1 : KEY + 9 * (j - 1);
      sky.toArray(k, offset); ground.toArray(k, offset + 3); up.toArray(k, offset + 6);
    }
    s.envIntensity.value = scene.environmentIntensity ?? 1;
    source = lightNode(s, env);
    rot = env ? scene.environmentRotation : null;
    tex = env?.isTexture ? env : null;
    k[0] = s.envIntensity.value;
  } else {   // no ambient light at all: the background is the sky
    source = bg;
    rot = scene.backgroundRotation;
    if (source?.isColor) { source.toArray(k, 1); source = s.color; }
    else tex = source?.isTexture ? source : null;
    k[0] = scene.backgroundIntensity ?? 1;
  }
  if (rot) { k[10] = rot.x; k[11] = rot.y; k[12] = rot.z; }
  k[13] = tex?.userData?.daylightRevision ?? tex?.version ?? 0;
  // a node or a render-target map (the sky module's PMREM, refilled in place: its version never moves) can change unseen
  const live = env || field ? !!env?.isNode || (!!env?.isRenderTargetTexture && !env.userData?.managedDaylight) : !!source?.isNode || !!tex?.isRenderTargetTexture;
  if (s.valid && !s.raySkyScene && !live && s.source === source && same(s.drawn, k)) return s.rt.texture;
  const proxy = s.proxy;
  proxy.backgroundNode = source?.isNode ? source : null;
  proxy.background = source === s.color ? s.color.fromArray(k, 1) : source?.isNode ? null : source ?? s.color.setRGB(0, 0, 0);
  proxy.backgroundIntensity = env || field ? 1 : k[0];   // the environment's intensity is in its node, the hemisphere / ambient field is not scaled by it
  if (rot) proxy.backgroundRotation.copy(rot); else proxy.backgroundRotation.set(0, 0, 0);
  captureSky(s, renderer, proxy);
  s.raySkyScene = null;
  s.raySkyKey = null;
  s.source = source; s.drawn.set(k);
  return s.rt.texture;
}

/** Frees the cube with `renderer`. */
export function disposeSkyMap(renderer) {
  const s = _byRenderer.get(renderer);
  if (!s) return;
  s.rt.dispose();
  _byRenderer.delete(renderer);
}
