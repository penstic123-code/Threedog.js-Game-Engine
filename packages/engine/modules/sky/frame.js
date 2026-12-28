// Sky per-frame work: sky signals, dome and the default sun. watchOwned tracks when a game takes over.
// skyModule.js installs the environment map when appropriate. Fog and exposure have their own owners.
import { defineOwned, vec3Read } from '../../core/ops/owned.js';
import { applySeason } from './season.js';
import { applyCover, skyTint } from './tint.js';
import { fogBand } from './fog.js';
import { fogLook, publishHorizon } from '../../render/fogLook.js';
import { signalWatch } from '../../render/daylight.js';
import { sunAngle } from '../../core/time/dayTime.js';
import { lumaOf } from '../../render/fxNumbers.js';
import { skyLight } from './light.js';
import { LinearSRGBColorSpace, Color, Vector3 } from 'three/webgpu';

// The copyable takeover calls each owned property's warning quotes (core/ops/owned.js): the engine yields to a direct write, these say it explicitly
const L = {
  background: { manual: 'engine.gfx.sky.dome.visible = false', back: 'engine.gfx.sky.replace(null)' },
  environment: { manual: 'engine.gfx.sky.addEnvironment().remove()', back: 'engine.gfx.sky.addEnvironment()' },
  sunDir: { manual: "engine.view.manual('sunDir')", back: "engine.view.manual('sunDir', false)" },
  sunLight: { manual: "engine.view.manual('sunLight')", back: "engine.view.manual('sunLight', false)" },
};

/**
 * Track ownership of the background, environment and sun. A direct write takes over the corresponding property. (The shadow box is engine.gfx.shadows.add({ kind: 'box' }), render/shadows.js)
 */
export function watchOwned(sky) {
  const e = sky.engine, scene = e.scene;
  sky._signals = signalWatch(e, { uSkyTop: 'engine.gfx.sky.set({ zenith: color })', uSkyHorizon: 'engine.gfx.sky.set({ horizon: color })' });
  const own = (id, part, key, read, levels, objects) => defineOwned(e, { id, part, key, read, levels, objects });
  const list = [];
  // background: the sky writes it with a backdrop / skybox; with the dome it draws over whatever scene.background holds, so a game that sets one
  // takes it, and the dome hides (onChange) so the game's background shows; handing it back shows the dome again
  // a null background draws nothing, so it is not a background to yield to: it reads as the engine's own. Yielding to it hid the dome over an empty
  // clear, a black sky (a game's own scene assigned to engine.scene starts with three's null background, and clearing the gray placeholder writes null too)
  const bg = () => scene.background ?? e.baseBackground;
  list.push(sky._oBg = own('background', 'sky', 'background', out => (out ? (out[0] = bg(), out[1] = scene.backgroundIntensity, out.length = 2, out) : [bg(), scene.backgroundIntensity]), L.background, [scene]));
  sky._oBg._onChange = o => { if (!sky._backdrop && !sky.skybox && !sky._ownSky && !sky._noSky) sky.dome.visible = o.on; };   // a replaced sky keeps the dome hidden
  // the reference is the scene as the engine made it, not what is there now: picture code runs before start() (and may run before sky()), and a write
  // with no reference to differ from would leave the dome drawn over the game's background for good
  sky._oBg.mark([e.baseBackground, 1]);
  // the environment map engine.gfx.sky.addEnvironment() writes into its `into` object: a game that writes scene.environment itself takes it, the sky stops building it (environment.js)
  list.push(sky._oEnv = own('sky.environment', 'sky', 'environment', () => sky._env?.into?.environment ?? null, L.environment, [scene]));
  sky._oEnv._onChange = o => { if (o.on && sky._env) sky._env.key = null; };   // handed back: the next interval builds it again
  // the sun: part 'view', so engine.view.manual('sunDir') is the one takeover entry. The shadow and the game's lights follow this value, so a sun at a chosen
  // direction has to survive the frame. sunDir and uSunDir are one vector (Sky.js), so a write to either name is seen here
  list.push(sky._oSun = defineOwned(e, { id: 'sky.sunDir', part: 'view', key: 'sunDir', read: vec3Read(() => sky.sunDir), levels: L.sunDir, objects: [sky] }));
  // the sun's light (colour and intensity on engine.gfx.lights.sun): the sky writes it from the atmosphere every frame; a game that writes either takes it
  const sunLight = e.gfx.lights.sun;
  list.push(sky._oSunLight = defineOwned(e, { id: 'sky.sunLight', part: 'view', key: 'sunLight', read: out => { const c = sunLight.color, i = sunLight.intensity; return out ? (out[0] = c.r, out[1] = c.g, out[2] = c.b, out[3] = i, out.length = 4, out) : [c.r, c.g, c.b, i]; }, levels: L.sunLight, objects: [sunLight, sunLight.color] }));
  // where the sun light sits (the sky puts it at the drawn sun's direction from its target): its own row, because a one-map shadow box on the sun (render/shadows.js gameBox) moves it too and re-marks this row
  // (a shared row would swallow a game's colour write at that mark). Key 'sunLight.position': engine.view.manual('sunLight') takes it together with the colour
  list.push(sky._oSunPos = defineOwned(e, { id: 'sky.sunLight.position', part: 'view', key: 'sunLight.position', read: vec3Read(() => sunLight.position), levels: L.sunLight, objects: [sunLight.position, sunLight] }));
  return list;
}

const _top = [0, 0, 0], _hor = [0, 0, 0], _kc = new Color(), _moonDir = new Vector3();
/** Pull a colour toward `tint` at the colour's own luminance (a grey rain sky keeps the model's brightness): the model's radiance is in scene units, a tint colour is not */
function tintLuma(c, tint, amount, keepLuma) {
  if (!amount) return;
  const y = lumaOf(c), ty = lumaOf(tint), k = !keepLuma ? 1 : ty > 0 ? y / ty : 0;
  c.r += (tint.r * k - c.r) * amount; c.g += (tint.g * k - c.g) * amount; c.b += (tint.b * k - c.b) * amount;
}

/** Recompute the signals, the light and the dome for this frame */
export function updateSky(sky) {
  const e = sky.engine, L = sky.light, K = L.kf, kf = K?.rows;
  applySeason(sky, e.gfx.uniforms);
  const t = sky.drawnTime, ang = sunAngle(t), elev = sky.sunHeight;   // the height is the calendar's (latitude, season), the direction around still follows the clock
  const u = sky.uniforms, scene = e.scene;
  for (const o of sky._owned) o.check();
  // the sun: the direction from the time (or the game's override of it), then its colour and illuminance from the atmosphere at that elevation (light.js)
  if (sky._oSun.on) {
    sky.sunDir.set(Math.cos(ang) * sky.orbit.sway, elev, sky.orbit.tilt).normalize();
    const od = L._latest(o => o.sun?.dir);
    if (od) sky.sunDir.copy(od.v);
  }
  // keyframes (an override, light.js) bring their own sun colour: normalised to luminance 1 like the model's, so the light's intensity stays its illuminance
  let row = null, rf = 0;
  if (kf) {
    let i = 0; while (i < kf.length - 2 && t > kf[i + 1][0]) i++;
    row = i; rf = (t - kf[i][0]) / (kf[i + 1][0] - kf[i][0]);
    const c = _kc.copy(kf[i][3]).lerp(kf[i + 1][3], rf), y = lumaOf(c);
    L.keyframeSun = y > 0 ? [c.r / y, c.g / y, c.b / y] : [1, 1, 1];
  }
  const sun = L.update(sky.sunDir);
  // a white cloud shows the light that falls on it, in the units the sky is drawn in: the model's sun and sky (light.js cloudLight) while the model draws the
  // sky; under an override that draws it (keyframes or a radiance function) the sky is in the game's own units and the cloud colours are its final colours (1).
  // A radiance override that kept the model's light (about 12 against a palette sky of 0.5) drew clouds some 20x the sky around them, and through the
  // environment map they lit every surface about 5x more than the palette gave: a grey, flat picture with washed-out sun shadows
  u.uCloudLight.value = L._shape ? 1 : L.cloudLight;
  // the sun's light: colour x illuminance in scene units. When the sun drops below the horizon in physical mode, smoothly transition the directional light to cool-blue moonlight (controlled by uMoonlight).
  const light = e.gfx.lights.sun;
  const nightAmt = Math.min(1, Math.max(0, -elev * 4));
  const moonGain = u.uMoonlight?.value ?? 1;
  const isStylized = L.mode === 'stylized' && !kf && !L._shape?.radiance;
  const useMoonLight = !kf && sun.source.illuminance === 'model' && sun.source.color === 'model'
    && (isStylized ? elev < -0.02 : sun.illuminance < 0.002) && nightAmt > 0.05 && moonGain > 0;
  if (sky._oSunLight.on) {
    if (useMoonLight) {
      if (isStylized) {
        light.color.setRGB(sun.color[0], sun.color[1], sun.color[2], LinearSRGBColorSpace);
        light.intensity = sun.illuminance * moonGain;
      } else {
        light.color.setRGB(0.52, 0.72, 1.0, LinearSRGBColorSpace);
        light.intensity = 0.0045 * nightAmt * moonGain;
      }
    } else {
      light.color.setRGB(sun.color[0], sun.color[1], sun.color[2], LinearSRGBColorSpace);
      light.intensity = sun.illuminance;
    }
  }
  if (sky._oSunPos.on) {
    // the light comes from where the drawn sun (or moon at night) is: without this the placeholder sun kept its fixed spot (45, 75, 35) while the sky's sun moved
    const t = light.target.userData.gameTarget?.() ?? light.target;
    if (useMoonLight) {
      _moonDir.set(-sky.sunDir.x, Math.max(0.28, -sky.sunDir.y), -sky.sunDir.z).normalize();
      light.position.copy(t.position).addScaledVector(_moonDir, sky.orbit.distance);
    } else {
      light.position.copy(t.position).addScaledVector(sky.sunDir, sky.orbit.distance);
    }
  }
  e.gfx.uniforms.uSunColor.value.setRGB(sun.color[0], sun.color[1], sun.color[2], LinearSRGBColorSpace);
  // the sky colours: keyframes while given, else analytic stylized 3-band + Mie, else physical atmosphere table
  let hemiI = 1;
  if (kf) {
    const a = kf[row], b = kf[row + 1];
    u.uTop.value.copy(a[1]).lerp(b[1], rf);
    u.uHorizon.value.copy(a[2]).lerp(b[2], rf);
    hemiI = a[4] + (b[4] - a[4]) * rf;
    L.keyframeSky = { top: u.uTop.value.toArray(), horizon: u.uHorizon.value.toArray(), ambient: hemiI };   // read before any tint, for describe().sky.skyIrradiance
  } else if (isStylized && L.stylizedSky) {
    const st = L.stylizedSky;
    u.uTop.value.setRGB(st.zenith[0], st.zenith[1], st.zenith[2], LinearSRGBColorSpace);
    u.uMid.value.setRGB(st.mid[0], st.mid[1], st.mid[2], LinearSRGBColorSpace);
    u.uHorizon.value.setRGB(st.horizon[0], st.horizon[1], st.horizon[2], LinearSRGBColorSpace);
    u.uGlow.value.setRGB(st.glow[0], st.glow[1], st.glow[2], LinearSRGBColorSpace);
    u.uMie.value = st.mie;
    u.uSkyAmbient.value = st.ambient;
    hemiI = st.ambient;
  } else {
    L.radiance(Math.PI / 2, 0, _top); L.radiance(0, Math.PI / 2, _hor);
    u.uTop.value.setRGB(_top[0], _top[1], _top[2], LinearSRGBColorSpace); u.uHorizon.value.setRGB(_hor[0], _hor[1], _hor[2], LinearSRGBColorSpace);
  }
  u.uStarCloudDim.value = sky.dim.stars ? 1 : 0;
  applyCover(sky, e.gfx.uniforms);   // after the season: snow / ash cover lies over the season tint
  const M = skyTint(sky, sky._tintNow), flash = sky._points.flash.value();
  const un = u.uTintNorm.value;
  if (kf) {
    // the sky's light now, 0-1 of its brightest keyframe row, read before any tint.
    const lit = !sky.dim.tint ? 1 : K.lightPeak > 0 ? Math.min(1, skyLight(u.uTop.value, u.uHorizon.value, hemiI) / K.lightPeak) : 1;
    if (M.amount || M.horizon) {
      const tint = sky._tintLit.copy(M.color).multiplyScalar(lit);
      if (M.amount) u.uTop.value.lerp(tint, M.amount);
      if (M.horizon) u.uHorizon.value.lerp(tint, M.horizon);
    }
    if (flash) { u.uTop.value.addScalar(flash * 0.4); u.uHorizon.value.addScalar(flash * 0.3); }
    u.uTintTop.value = u.uTintHorizon.value = 0; u.uFlash.value.set(0, 0);
  } else if (isStylized) {
    if (M.amount || M.horizon) {
      const lit = !sky.dim.tint ? 1 : Math.min(1, Math.max(0.12, skyLight(u.uTop.value, u.uHorizon.value, hemiI) / 0.55));
      const tint = sky._tintLit.copy(M.color).multiplyScalar(lit);
      if (M.amount) { u.uTop.value.lerp(tint, M.amount); u.uMid.value.lerp(tint, M.amount * 0.8); }
      if (M.horizon) u.uHorizon.value.lerp(tint, M.horizon);
    }
    if (flash) { u.uTop.value.addScalar(flash * 0.4); u.uMid.value.addScalar(flash * 0.35); u.uHorizon.value.addScalar(flash * 0.3); }
    u.uTintTop.value = u.uTintHorizon.value = 0; u.uFlash.value.set(0, 0);
  } else {
    // the model's radiance is in scene units: the tint keeps its luminance and only moves its hue, a flash adds light. The dome does the same per pixel from these values
    tintLuma(u.uTop.value, M.color, M.amount, sky.dim.tint); tintLuma(u.uHorizon.value, M.color, M.horizon, sky.dim.tint);
    if (flash) { u.uTop.value.addScalar(flash * 0.4); u.uHorizon.value.addScalar(flash * 0.3); }
    // dim.tint true: the tint's hue at the model's own luminance (norm = colour / its luminance, the dome multiplies the pixel's luminance); false: the colour as it is
    const ty = lumaOf(M.color), k = sky.dim.tint ? (ty > 0 ? 1 / ty : 0) : 1;
    un.set(M.color.r * k, M.color.g * k, M.color.b * k); u.uTintLuma.value = sky.dim.tint ? 1 : 0;
    u.uTintTop.value = M.amount; u.uTintHorizon.value = M.horizon; u.uFlash.value.set(flash * 0.4, flash * 0.3);
  }
  const bd = sky._backdrop;   // engine.gfx.sky.backdrop (dome.js): a flat background in place of the dome
  if (bd && sky._oBg.on) { sky.dome.visible = false; scene.background = bd.color; }
  // the drawn sky colors for game shaders (render/effects.js uSkyTop / uSkyHorizon): the horizon a game's fog can copy
  sky._signals.check();
  e.gfx.uniforms.uSkyTop.value.copy(u.uTop.value); e.gfx.uniforms.uSkyHorizon.value.copy(bd ? bd.color : u.uHorizon.value);
  sky._signals.mark();
  publishHorizon(scene, e.gfx.uniforms.uSkyHorizon.value);
  // with the fog module the dome draws the fog itself (its 'fog' dome layer), so the band that imitates a game's fog is off
  u.uFogBand.value = fogBand(e.has('fog') ? null : fogLook(scene), u.uHorizon.value);   // compared to the dome's horizon (not the backdrop): the band is drawn on the dome
  // uDaylight / uTimeOfDay are not written here: render/daylight.js writes them from the 'daylight' / 'timeOfDay' measures (one writer each)
  u.uNight.value = nightAmt;
  // a skybox is the dome's stand-in, so it dims with the sky's light: the keyframes' ambient column, or the model's daylight
  if (sky.skybox && sky._oBg.on) scene.backgroundIntensity = Math.max(0.05, kf ? (K.ambientPeak > 0 ? hemiI / K.ambientPeak : 1) : sky.daylight);
  for (const o of sky._owned) o.mark();
}
