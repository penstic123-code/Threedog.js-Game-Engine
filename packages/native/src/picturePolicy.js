import { TONE_MAP } from '../../engine/render/pictureOptions.js';

// Bare NativeRenderer and the matching browser reference. Managed daylight has its own profile.
export const NATIVE_TONE = TONE_MAP.agx;

// Shared by the live host and offline capability index. Each owner gets fresh values.
export function nativeDaylight() {
  return {
    toneMapping: 'neutral', compensation: 0.5,
    sun: { color: 0xfff5e7, intensity: 5.6, direction: [-5, 6, 4] },
    ambient: { sky: 0xc4dfff, ground: 0x978a7d, intensity: 2.4 },
  };
}

// runGame owns an empty scene. A borrowed scene, low-level createEngine or
// custom drawing has no implicit light rig. Symbols survive launcher option
// spreads (including packed games) without adding a project configuration key.
export const managedScene = Symbol('managedScene');
export const launchPolicy = Symbol('launchPolicy');

export function nativePicture(opts, host, managed) {
  const p = opts.renderProfile;
  const named = typeof p === 'string';
  host.useDaylight = managed && !named;
  const lights = named || host.useDaylight || p?.lighting || p?.sun || p?.ambient;
  const exposure = named || host.useDaylight || p?.exposure;
  return {
    ...opts,
    renderProfile: p ?? (host.useDaylight ? 'pbr-daylight' : undefined),
    lights: opts.lights ?? (lights ? undefined : false),
    autoExposure: opts.autoExposure ?? (exposure ? undefined : false),
  };
}

// Capture the request before settleDaylight changes addSun. Inspection reuses the
// camera-visible lights from inspectLighting, including zero-intensity takeovers.
export function sunAttribution(engine, raw) {
  const pinned = raw.lights === true;
  const requested = raw.renderProfile?.sun ? 'renderProfile.sun' : pinned ? 'lights:true'
    : engine._renderProfile.addSun ? 'default' : 'none';
  return ({ sun, directions, shadowMapEnabled }) => {
    const state = engine.host.daylightFallback, key = engine.gfx.lights.sun;
    const active = directions.find(light => light.intensity !== 0);
    const effective = sun ? (active ? 'mixed' : 'engine') : (active ? 'project' : 'none');
    const source = active ?? directions[0];
    const label = source && 'DirectionalLight ' + (source.name || source.id);
    const fixes = [];
    let reason;
    if (!key.parent && state?.key && state.scene.deref() === engine.scene) {
      if (!source) return { requested, effective, reason: 'The project directional lights left this view.', fix: 'Draw again to restore the managed sun.' };
      reason = `With lights omitted, ${label} replaces ${requested === 'renderProfile.sun' ? requested : 'the managed sun'}${active ? '' : ' even at zero intensity'}.`;
      fixes.push('Hide or remove project directional lights to restore the sun, or set top-level lights:true to keep both and request the full daylight rig.');
    } else if (sun) {
      reason = active ? `${pinned ? 'lights:true keeps' : 'The scene has'} both the engine sun and ${label}.` : 'The engine sun is active.';
    } else if (requested === 'none') {
      reason = active ? `${label} supplies project lighting.` : 'No engine sun was requested.';
    } else if (!key.parent) {
      reason = 'The engine sun is detached.';
      fixes.push('To restore it, add engine.gfx.lights.sun and its target back to engine.scene.');
    } else if (!key.intensity) {
      reason = 'The engine sun has zero intensity.';
      fixes.push('To light the scene, raise engine.gfx.lights.sun.intensity.');
    } else {
      reason = 'The engine sun is hidden or outside the camera layers.';
      fixes.push('Check engine.gfx.lights.sun.visible, its parents and camera.layers.');
    }
    if ((sun || active) && !shadowMapEnabled) {
      reason += ' The global shadow switch is off.';
      fixes.push('For shadows check renderProfile.shadows and engine.gfx.shadows.enabled.');
    }
    if ((sun || active) && !(sun && key.castShadow) && !directions.some(light => light.castShadow)) {
      reason += ' No visible directional light casts shadows.';
      fixes.push('For directional shadows set castShadow=true on the intended light.');
    }
    return { requested, effective, reason, fix: fixes.join(' ') || null };
  };
}

// Settle each fallback independently after project setup, before shader preparation.
// Never detach an explicit engine rig or change lights supplied by the project.
export function settleDaylight(engine) {
  const { scene, host, gfx: { lights: { sun } }, _renderProfile: p } = engine;
  if (!host.useDaylight || !p.addSun && !p.addEnvironment) return;
  const lights = new Set();
  scene.traverse(o => { if (o.isLight) lights.add(o); });
  host.daylightFallback = { scene: new WeakRef(scene), sources: [], key: false, fill: false, wantsSun: p.addSun, wantsEnv: p.addEnvironment };
  syncDaylight(engine, scene, lights);
}

// Track only fallback components displaced by project lights. Explicitly clearing
// a map or detaching the sun is a takeover, never a request to reinstall it.
export function syncDaylight(engine, scene, lights, camera = engine.camera) {
  const state = engine?.host?.daylightFallback;
  if (!state || scene !== state.scene.deref()) return false;
  const sun = engine.gfx.lights.sun, p = engine._renderProfile;
  state.sources.length = 0;
  let fill = false;
  outer: for (const light of lights) {
    // Match Three's per-camera test. A preview or minimap light cannot replace the play camera's rig.
    if (light === sun || !light.layers.test(camera.layers)) continue;
    for (let o = light; o; o = o.parent) if (!o.visible) continue outer;
    if (light.isDirectionalLight) state.sources.push(light);
    if (light.isAmbientLight || light.isHemisphereLight) fill = true;
  }
  const key = state.sources.length > 0;
  if (state.wantsSun && key && sun.parent === scene) {
    state.key = true;
    scene.remove(sun, sun.target);
    engine.host.onSunReplaced?.(state.sources);
  } else if (state.key && !key) {
    if (!sun.parent) scene.add(sun, sun.target);
    state.key = false;
  }
  const env = engine._defaultEnv;
  const restore = state.fill && !fill && !scene.environment && !scene.environmentNode;
  if (state.wantsEnv && fill && !state.fill) {
    if (env && scene.environment === env.texture) {
      scene.environment = null;
      state.fill = true;
    } else if (!env && !scene.environment && !scene.environmentNode) state.fill = true;
  }
  if (!fill) state.fill = false;
  if (restore && env) scene.environment = env.texture;
  p.addSun = sun.parent === scene;
  p.addEnvironment = state.wantsEnv && !fill && !scene.environmentNode && (!scene.environment || scene.environment === env?.texture);
  p.lighting = p.addSun || p.addEnvironment ? 'default' : 'none';
  return restore && !env;
}
