import { measuresOf, defineMeasure } from '../../core/base/measures.js';
// The sky() module definition (split out of Sky.js): install, per-frame update, the fixed scenario time, describe. Time, day, seasons, their
// timers and saves are the calendar's (modules/calendar); the sky reads engine.calendar each frame to draw.
// Usage and the engine.gfx.sky API are documented in Sky.js.
import { acquireJobs } from '../../core/threads/Jobs.js';
import { Sky, disposeDome } from './Sky.js';
import { skyKey } from './environment.js';
import { luminance } from '../../render/fxNumbers.js';
import { resetSignals, trackPhase, DRIFT_WRAP } from '../../render/effects.js';
import { dropDefaultEnvironment, ensureDefaultEnvironment } from '../../render/lights.js';
import { dropOwned } from '../../core/ops/owned.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { parseClock } from '../../core/time/dayTime.js';
import { coded } from '../../core/base/errorHints.js';
import { warnOnce } from '../../core/base/validate.js';
/** @import { ModuleDef } from '../../types/core' */
/** @import { SkyOptions } from '../../types/world' */

// Options sky() accepts: the time drawn without a calendar, mode ('stylized' default | 'physical'),
// stylized palette overrides, physical atmosphere, and dome start values.
const SKY_OPTIONS = ['time', 'mode', 'zenith', 'mid', 'horizon', 'glow', 'mie', 'sunIntensity', 'ambient',
  'atmosphere', 'clouds', 'backdrop', 'moonColor', 'moonBrightness', 'starDensity', 'dim'];
const SKY_PARAMS = keysSchema(SKY_OPTIONS);   // keys only: the values take several shapes (time: 'HH:MM' | 0-1), Sky checks them
// Signals the sky rewrites every frame: handed back to neutral on removal. The rest go back only if this sky last wrote them and nobody took them since:
// the season / cover tint when it was painted (_seasoned / _covered: a game may write the tint itself), the sun direction when the engine still owns it (_oSun)
const SKY_SIGNALS = ['uSunColor', 'uSkyTop', 'uSkyHorizon', 'uGroundCover'];
const TINT_SIGNALS = ['uFoliageTint', 'uGroundTint', 'uFoliageMix', 'uGroundMix'];
const STRINGS = {
  timeTwice: 'calendar owns the time of day while it is installed, so sky({ time }) is unused. Move the starting time to calendar({ time }) and remove sky({ time })',
  noSeason: "applyState({ season }): seasons are the calendar's; install calendar({ seasons: [...] }) (sky alone draws one fixed time)",
};

/**
 * Sky dome and the sun / daylight / sky-color signals, from the time of day (engine.calendar; without one a fixed time) -> engine.gfx.sky
 * @param {SkyOptions} [opts]
 * @returns {ModuleDef<Sky>}
 */
export function sky(opts = {}) {
  readParams('sky', SKY_PARAMS, opts);
  let s = null, own = () => {};
  // undo everything the sky put on the engine; also after an install that threw half way. The default ambient map comes back once the sky's map is gone
  const teardown = e => {
    delete e.scene.userData.raySky;
    if (s._volCloudShadowPrev != null) {
      e.gfx.uniforms.uCloudShadow.value = s._volCloudShadowPrev.shadow;
      e.gfx.uniforms.uCloudShadowScale.value = s._volCloudShadowPrev.scale;
    }
    s.light.dispose(); resetSignals(e, SKY_SIGNALS); if (s._seasoned || s._covered) resetSignals(e, TINT_SIGNALS); if (s._oSun.on) resetSignals(e, ['uSunDir']); s._envOff(); s._entries.dispose(); dropOwned(s.engine, s._owned); disposeDome(s.dome); ensureDefaultEnvironment(e);
  };
  return {
    name: 'sky', skipKind: 'none', type: 'picture', mount: 'gfx.sky', label: 'Sky', params: SKY_PARAMS, options: opts, stage: 'environment',
    // the one sky: a game's own sky module takes over with engine.use(mySky(), { replaces: 'sky' }) (this one unloads with its picture changes)
    provides: ['sky'],
    // weather: only its name for the picture context; calendar: the time drawn (without it one fixed time, sky({ time }))
    // fog: the dome gets the fog module's layer (the fog module adds it itself when it is installed after this sky)
    optional: ['weather', 'calendar', 'fog'],
    install(e, ctx) {
      ctx.track(acquireJobs(e));
      e.i18n.set({ 'zh-CN': { 'module.sky': '天空' }, en: { 'module.sky': 'sky' } });
      // the environment map's precision (face size, rebuild interval; environment.js). It cannot be turned off (the sky is the light), so no switch.
      // Auto moves only the rebuild interval (sky.env): the face size stays, a new size would allocate a new target
      ctx.track(e.mod.define('gfx.environment', { levels: ['low', 'medium', 'high'], switch: null }));
      // a level change is rebuilt at the next draw, not after the rebuild interval (up to 4 s on low): the setting has to show at once, as the probes' level does
      ctx.track(e.mod.get('gfx.environment').watch(() => { if (s?._env) s._env.deferred = true; }));
      ctx.track(e.gfx.quality.addAutoStep('gfx.environment', { name: 'sky.env', at: 'lighting' }));
      // If calendar is installed without its own explicit time, seed it quietly from sky({ time });
      // warn time-owner-conflict only when both explicitly passed different times.
      if (opts.time != null) {
        const syncCalendarTime = () => {
          if (!e.calendar) return;
          const skyTod = parseClock(opts.time, e.calendar.hoursPerDay) % 1;
          const seeded = e.calendar.seedDefaultTime?.(skyTod) ?? false;
          if (!seeded) warnOnce(coded('time-owner-conflict', STRINGS.timeTwice), 'sky-time-calendar');
        };
        if (e.calendar || e.ready) syncCalendarTime();
        else ctx.track(e.events.on('engine:ready', syncCalendarTime));
      }
        s = new Sky(e, opts);
        if (opts.clouds?.kind === 'volumetric') {
          s._volCloudShadowPrev = { shadow: e.gfx.uniforms.uCloudShadow.value, scale: e.gfx.uniforms.uCloudShadowScale.value };
          e.gfx.uniforms.uCloudShadow.value = opts.clouds.shadow ?? 0.58;
          e.gfx.uniforms.uCloudShadowScale.value = opts.clouds.scale ?? 0.002;
        }
      // all or nothing: a throw below takes the dome, the sun box and the rest of the sky off again (the module system drops only what ctx tracked)
      try {
        ctx.track(trackPhase(e, 'uSkyCloudPhase', () => s.uniforms.uSkyCloudSpeed.value, DRIFT_WRAP));   // the dome's drift offset moves at the speed the sky holds now
        // what a ray tracer reads as the sky (native src/sky.js): the dome's picture without its sun disc, while the dome is the sky that is drawn (a skybox or a backdrop
        // is scene.background, which that reader takes as it is). The hook sits on the scene it is drawn in, the one place both sides can find it.
        // key() returns a fast allocation-free numeric signature so native raySky caches its 6-face CubeCamera in steady state (0 passes/frame).
        e.scene.userData.raySky = {
          get scene() { return s.dome.visible ? s._skyScene() : null; },
          capture: on => s.rayCapture(on),
          key: () => skyKey(s, true),
        };
        // the sky is the one writer of the sun light, the background and the environment now: its map replaces the default ambient map
        dropDefaultEnvironment(e);
        // the environment map of the sky for the raster materials, unless the game already put its own on the scene or lights the world itself (createEngine({ lights: false }):
        // such a game asks for the map with engine.gfx.sky.addEnvironment() when it wants it, as the baseline map is skipped there too, render/lights.js)
        if (e.gfx.lights.sun.parent && !e.scene.environment && !e.scene.environmentNode) s.addEnvironment({ into: e.scene });
        // a time jump (a load, a scenario, a skip) is not a frame of the day: the sky-view table is built whole there instead of sliced over frames that would show the old sky
        for (const name of ['state:replaced', 'time:skip']) ctx.track(e.events.on(name, () => s.light.jump()));
        if (e.has('fog')) s.layer('fog', e.gfx.fog.skyLayer);
        // without a calendar the drawn sun tells day from night (night glow reads the measure); a calendar installed later registers its own over it
        const measures = [['daylight', () => s.daylight], ['timeOfDay', () => s.drawnTime]];
        own = () => { for (const [n, f] of measures) if (!measuresOf(e).has(n)) ctx.track(defineMeasure(e, n, f)); };
        own();
        // the sky's light level for a baked lightmap's sky layers (render/lightmapSign.js lightLevels): luminance of the sky's irradiance, the same reading the bake wrote per key
        const lum = (/** @type {number[] | null} */ c) => c ? luminance(c[0], c[1], c[2]) : null;
        ctx.track(defineMeasure(e, 'skyIrradiance', () => lum(s.light.view || s.light._shape || s.light.mode === 'stylized' ? s.light.skyIrradiance : null)));
        // the environment map is checked right before the draw, after the game's onRender: picture code sets the fog colour the dome blends in there,
        // and a map built earlier in the frame (a jump, the first build) kept the colour of the frame before until the interval passed
        ctx.track(e.onBeforeDraw(() => s._envCheck(), { late: true }));
      } catch (err) { teardown(e); throw err; }
      return s;
    },
    // a calendar removed mid-game takes its measures with it: the sky takes the signals back at once, or uDaylight / uTimeOfDay would freeze
    // loading waits for the sky's environment map (environment.js _envSettled): the first picture is not drawn without the sky light
    isReady() { return s._envSettled(); },
    frame(dt) { own(); s.update(); s._envFrame(dt); },

    // the dome goes too: a sky swapped with replaces must not leave the old dome drawn behind the new one
    dispose(e) { teardown(e); },
    // scenario params time / season go to the calendar when there is one (its own applyState); without it time sets the fixed time drawn
    stateKeys: ['time', 'season'],
    applyState(e, { time, season }) {
      if (e.calendar) return;
      if (time != null) s.fixedTime = parseClock(time) % 1;
      if (season != null) return { refused: { season: STRINGS.noSeason } };   // the rest of applyState has already run: a throw here would leave it half done
    },
    // describe().time is the calendar's; without one the sky reports the fixed time it draws
    describe(e, ctx) { ctx.out.sky = s.light.describe(); if (!e.calendar) Object.assign(ctx.out.time, { timeOfDay: Math.round(s.fixedTime * 1000) / 1000, fixed: true }); },
  };
}

export const handRolled = 'none: a sky of its own is plain three.js, used on purpose';
