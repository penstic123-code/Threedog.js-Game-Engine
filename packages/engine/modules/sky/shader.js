// Dome shader (gradient + sun + moon + stars + clouds), its uniforms, and neutral fallback keyframes. Start values come from sky({ ... }).
import * as THREE from 'three/webgpu';
import { resolveClouds, cloudUniforms } from './clouds.js';
import { codedError } from '../../core/base/errorHints.js';
import * as skyNodes from '../../render/fx/sky.tsl.js';
import { drawOnly } from '../../core/scene/drawOnly.js';

// Keyframes (engine.gfx.sky.override({ keyframes: rows }), light.js): [time 0-1, zenith color, horizon color (= fog color), sun color, ambient intensity]. They are an
// override of the physical sky (the dome draws their gradient instead of the atmosphere's table); with none given the model draws it.

/**
 * Check keyframes: sorted by time, from 0 to 1, no duplicate times. Anything else would extrapolate (black sky) or divide by
 * zero (NaN colors), so it throws with the fix.
 */
export function checkKeyframes(kf) {
  const times = Array.isArray(kf) ? kf.map(k => k?.[0]) : [];
  const bad = times.length < 2 || times[0] !== 0 || times[times.length - 1] !== 1
    || kf.some(k => !Array.isArray(k) || k.length !== 5) || times.some((t, i) => i > 0 && !(t > times[i - 1]));
  if (bad) throw codedError('sky-option', `sky keyframes must be [time, zenith, horizon, sunColor, ambientIntensity] rows sorted by time, starting at 0 and ending at 1, with no time repeated; got times [${times.join(', ')}]`);
}

/**
 * Dome uniforms from the sky({ ... }) start values. The picture numbers (moon, stars, gradient, dome clouds) are the Sky's own { value } objects, engine.gfx.sky.uniforms:
 * a write to .value moves the dome on both renderers and a game's shader reads the same object; engine.gfx.uniforms' uCloudShadowScale / uCloudShadowSpeed are the shadows on the ground.
 */
export function makeSkyUniforms(st, E, lightUniforms) {
  const cl = resolveClouds(st.clouds);   // throws on a bad kind / custom uniform before anything is built
  const num = v => ({ value: v }), color = c => ({ value: new THREE.Color(c) }), built = cloudUniforms(st.clouds, cl.kind);
  return {
    ...built, ...cl.uniforms, ...lightUniforms,
    uTop: { value: new THREE.Color() }, uHorizon: { value: new THREE.Color() },
    uSunDir: E.uSunDir, uSunColor: E.uSunColor, uNight: { value: 0 },
    uMoonBrightness: num(st.moonBrightness ?? 3),
    uMoonSize: num(1400), uMoonColor: color(st.moonColor ?? 0xdcdcdc),
    uTime: E.uTime, uWeatherCloud: E.uWeatherCloud, uCloudCover: num(st.clouds?.coverage ?? (st.clouds ? 1 : 0)),
    uSkyCloudScale: num(st.clouds?.scale ?? 0.35), uSkyCloudPhase: E.uSkyCloudPhase, uSkyCloudSpeed: { value: new THREE.Vector2(...(st.clouds?.speed ?? [0.004, 0.002])) },
    uCloudColor: color(st.clouds?.color ?? 0xf4f4f4), uCloudShade: color(st.clouds?.shade ?? 0xaaaaaa),
    uStars: num(st.starDensity ?? 0.0025), uStarCloudDim: { value: st.dim?.stars === false ? 0 : 1 }, uStarScale: num(260), uSkyCurve: num(0.55),
  };
}

/**
 * The sky dome: a back-faced sphere that follows the camera and is scaled to 0.9 of its far plane (drawn first, no depth).
 * Built with render/fx/sky.tsl.js's node material over the sky uniforms.
 */
export function makeDome(uniforms, st, extra, engine) {
  const cl = resolveClouds(st.clouds);
  const dome = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), skyNodes.domeMaterial(uniforms, st, cl.kind, { layers: extra?.layers }));
  dome.frustumCulled = false; dome.renderOrder = -1000; dome.userData.budgetTag = 'sky';
  // Start at sky scale before the first frame so scene bounds queries (e.g. native GI bounds) never see a 2m sphere.
  if (engine?.camera?.far) dome.scale.setScalar(engine.camera.far * 0.9);
  drawOnly(dome);
  const savedPos = new THREE.Vector3(), savedScale = new THREE.Vector3();
  let saved = false;
  dome.onBeforeRender = (r, sc, cam) => {
    if (cam !== engine?.camera) { savedPos.copy(dome.position); savedScale.copy(dome.scale); saved = true; }
    cam.getWorldPosition(dome.position);
    dome.scale.setScalar(/** @type {THREE.PerspectiveCamera} */ (cam).far * 0.9);
    dome.updateMatrixWorld();
  };
  dome.onAfterRender = () => {
    if (!saved) return;
    saved = false;
    dome.position.copy(savedPos);
    dome.scale.copy(savedScale);
    dome.updateMatrixWorld();
  };
  return dome;
}

/** Panorama skybox (engine.gfx.sky.replace(name)): hides the gradient dome once the texture is wanted, becomes the scene background when loaded */
export function loadSkybox(sky, name) {
  const e = sky.engine;
  sky.dome.visible = false; sky._panorama = name;
  // the load can end after another replace(): only the panorama still asked for is shown
  e.assets.useTexture(name, t => { if (sky._panorama !== name) return; t.mapping = THREE.EquirectangularReflectionMapping; e.scene.background = t; sky.skybox = t; sky._oBg?.mark(); },
    { where: 'sky skybox', instead: 'no panorama shows (the gradient dome stays hidden)' });
}
