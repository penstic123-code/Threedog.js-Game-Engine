// Adapter capability probing, quality level tables, and render-path/upscaler method resolution (split from quality.js).
import { UPSCALER_CHAIN, UPSCALERS, RAY_EFFECTS, ALL_RAY_EFFECTS } from './options.js';
export { defaultRays } from './options.js';
import { Vector2 } from 'three/src/math/Vector2.js';
import { native } from '../addon.js';
import { QUALITY_RATIOS } from '../upscale/UpscaleNode.js';
import { codedError } from '../../../engine/core/base/errorHints.js';
import { LEVELS, PRESETS, POINT_LEVELS, hasPreset, levelIn } from '../../../engine/render/graphics.js';


// What each level of a graphics point turns into here: precision levers only, the same on both paths.
// lights (gfx.lightShadows): how many shadow-casting local lights keep exact shading + shadow map (the rest of the many lights are clustered, or ReSTIR's on the ray path,
// see lighting.js); the slots are allocated for the card's ceiling when the scene is prepared, the level only moves how many are used.
// regir (gfx.gi): slots per cell of the ReGIR grid (regir.js; candidates for ReSTIR and hit shading's RIS drawn from the cell around the point). The buffer is made for the
// ceiling's count once, so a level change only changes a uniform. Whether the grid runs at all is the regir option (auto: above REGIR_MIN_LIGHTS local lights).
// cache (gfx.gi): the ray path's radiance cache (radianceCache.js, the light past rtGI's traced bounce): scale = cell fineness (a visible cell is about 1 / scale of its
// distance wide), down = one update path per down x down pixels up to the level's 1080p paths count. radianceCache.js sizes the table for the densest level's
// down (CACHE_TABLE_DOWN), not the window: a resize and a level change keep it, with no rebuild and no shader compile.
// The sun's shadow-map size is the browser's table too (render/shadows.js SUN_MAP, gfx.shadows).
// One row per level the point has (gfx.lightShadows: low, high; gfx.gi: low, medium, high); a card's ceiling is held at the point's top level (levelCap)
export const LIGHTS = { low: 4, medium: 8, high: 16 };
export const REGIR = { low: 64, medium: 128, high: 256 };
export const CACHE = { low: { scale: 25, down: 8 }, medium: { scale: 35, down: 6 }, high: { scale: 50, down: 4 } };
/** The level the card holds a point at: its ceiling, but never above the top level the point declares (the buffers are not made bigger than the point can ever use) */
export const levelCap = (ceiling, point) => { const top = POINT_LEVELS[point].at(-1); return LEVELS.indexOf(ceiling) > LEVELS.indexOf(top) ? top : ceiling; };
export const CACHE_TABLE_DOWN = Math.min(...Object.values(CACHE).map(c => c.down));
// the levels each point declares are the engine's (POINT_LEVELS, render/graphics.js): a level a preset names that the point lacks lands on its nearest
/** The settings of a preset of the engine's table (render/graphics.js PRESETS): { shadows, lightShadows, gi, renderScale }, what Quality reads. Tools and tests that have no engine pass this. @param {string} name */
export function presetSettings(name) {
  if (!hasPreset(PRESETS, name)) throw codedError('native-quality-option', `quality: unknown preset '${String(name)}' (expected ${Object.keys(PRESETS).join(' | ')})`);
  const p = PRESETS[name];
  return { ...Object.fromEntries(Object.entries(POINT_LEVELS).map(([k, lv]) => [k, levelIn(p, k, lv)])), renderScale: p.renderScale ?? 1 };
}
// the 'ao' effect's defaults (render/fx/ao.tsl.js), for a Quality that has no engine to ask
export const HIGH = presetSettings('high');   // a Quality with no settings source (a tool, the scoreboard) runs the top preset
export function qualityBoolean(key,value) {
  if(typeof value!=='boolean') throw codedError('native-quality-option','quality.'+key+' expects a boolean',TypeError);
  return value;
}

// Resolve once on request. Only a single scalar crosses the frame boundary.
export function resolveFrameRays(value) {
  if(value===false || value===undefined) return 0;
  if(value===true || value==='pathtrace') return ALL_RAY_EFFECTS;
  if(!value || typeof value!=='object' || Array.isArray(value) || !Object.keys(value).length)
    throw codedError('native-quality-option','quality.rt expects a boolean, "pathtrace" or a nonempty selection of '+Object.keys(RAY_EFFECTS).join(', '),TypeError);
  let mask=0;
  for(const [key,enabled] of Object.entries(value)) {
    if(!Object.hasOwn(RAY_EFFECTS,key))
      throw codedError('native-quality-option','Unknown quality.rt.'+key+'. Choose '+Object.keys(RAY_EFFECTS).join(', '),TypeError);
    if(qualityBoolean('rt.'+key,enabled)) mask|=RAY_EFFECTS[key];
  }
  if(mask && mask!==ALL_RAY_EFFECTS && !native.residentRaySelection)
    throw codedError('native-scene-contract','Rebuild the Native addon before selecting individual ray effects.');
  return mask;
}

// Shared policy for the game frame and standalone Quality tools.
export function probeChoice(owner, ddgi, giPass, named, disabled) {
  const env = process.env.THREEDOG_NATIVE_DDGI;
  if (disabled) return { source:'--no-ddgi', requested:false };
  if (giPass) return { source:'quality.giPass', requested:named };
  if (ddgi!==undefined) return { source:'quality.ddgi', requested:!!ddgi };
  if (env!==undefined) return { source:'THREEDOG_NATIVE_DDGI', requested:env!=='0' && env!=='false' };
  return { source:'profile-auto', requested:!['unlit-flat','game'].includes(owner?._renderProfile?.name) };
}

export const AO_DEFAULTS = { radius: 1, intensity: 1, resolutionScale: 1 };

// The two hardware paths: what algorithm lights the picture, the same on every level of the path.
// rays: per-pixel ray-traced GI (wheels/rtGI.js) is the whole indirect light, ray shadows and reflections, ReSTIR for many local lights; no screen-space AO (the GI rays
//   already carry the occlusion, AO on top would darken it twice); needs DLSS Ray Reconstruction, the denoiser of the per-pixel light.
// raster: three's plain lighting: scene.environment (sky PMREM), the sun's shadow map, GTAO on the indirect light (engine/render/aoCore.js); Quality builds no GI here,
//   but a game's GI volumes (engine.gfx.gi: the probe brick pool read through one GIPoolLight, engine/render/gi.js) light the materials on this path as in the browser.
//   the sun's cascades are the engine's (render/shadows.js sunPolicy), not decided here.
// shortcut: a GPU with ray hardware but no Ray Reconstruction takes the raster path (per-pixel GI without a denoiser is grain), upgrade with the engine's own TSL denoiser (GI foundation design §5)
export const PATHS = {
  rays:   { rtShadow: true,  rtSpecular: true,  restir: true,  ao: false },
  raster: { rtShadow: false, rtSpecular: false, restir: false, ao: true },
};
// The highest level the card's video memory holds (the ReGIR and light slots are allocated for it): below 3000 MB low, 6000 medium, 10000 high, else ultra.
// This is also the preset a native card starts on (devicePreset); a level above it is held at it, a card that small cannot hold the bigger buffers
const VRAM_LEVELS = [[3000, 'low'], [6000, 'medium'], [10000, 'high']];
const vramLevel = mb => VRAM_LEVELS.find(([lim]) => mb < lim)?.[1] ?? 'ultra';
export const RES = ['quality', 'balanced', 'performance'];   // the upscaler's render-resolution presets, best first
// renderScale is a share (0.5 to 1) of the best preset's render fraction: 1 draws at 1 / QUALITY_RATIOS.quality of the window, 0.75 at half of it
const BEST_FRACTION = 1 / QUALITY_RATIOS.quality;
export const presetForShare = share => RES.reduce((best, r) => Math.abs(1 / QUALITY_RATIOS[r] - share * BEST_FRACTION) < Math.abs(1 / QUALITY_RATIOS[best] - share * BEST_FRACTION) ? r : best);
const _v2 = new Vector2();
const VENDORS = { 0x10de: 'NVIDIA', 0x1002: 'AMD', 0x8086: 'Intel', 0x1414: 'Microsoft' };

// A change of the sun between two frames that counts as "the lighting jumped" (the temporal caches start over, _onLightingJump): LIGHT_JUMP of its colour (lightStore.js, the same
// rule as for every other light), or 5 degrees. A time of day that runs at any watchable speed moves far less per frame; a light that is switched moves all of it.
export const LIGHT_JUMP_COS = Math.cos(5 * Math.PI / 180);

/**
 * Capabilities of the adapter the renderer runs on as a pure plain-data snapshot (zero side-effecting getters).
 * Hardware facts (adapter, vendor, vramMB, software, rayHardware) are read without loading vendor runtimes.
 * Vendor upscalers (dlss, dlaa, dlssRR, fsr3) remain 'unknown' unless explicitly requested or already probed.
 */
export function probeCaps(renderer, { rt = false, upscaler = 'off', probe = false } = {}) {
  const a = native.queryAdapter();
  const be = renderer.backend;
  let up = be?.upscaleInfo ?? renderer.info?.upscale ?? { fsr3: 'unknown', dlss: 'unknown', dlaa: 'unknown', dlssRR: 'unknown', reason: '' };
  const probeFn = typeof be?.probeUpscale === 'function' ? req => (up = be.probeUpscale(req)) : null;
  if (probeFn) {
    if (probe) {
      probeFn({ fsr3: true, dlss: true, dlssRR: true });
    } else {
      const needRR = !!rt && !!be.raytracingSupported;
      if (needRR) probeFn({ dlssRR: true, dlss: false, fsr3: false });
      if (!needRR || up.dlssRR !== true) {
        const needDlss = upscaler === 'dlss' || upscaler === 'auto';
        const needFsr = upscaler === 'fsr3';
        if (needDlss || needFsr) probeFn({ dlssRR: false, dlss: needDlss, fsr3: needFsr });
        if (upscaler === 'auto' && up.dlss !== true) probeFn({ dlssRR: false, dlss: false, fsr3: true });
      }
    }
  }
  const rayHardware = !!be.raytracingSupported;
  const rayQuery = !!rt && rayHardware;
  const dlssRR = up.dlssRR === undefined ? 'unknown' : up.dlssRR;
  const dlss = up.dlss === undefined ? 'unknown' : up.dlss;
  const dlaa = up.dlaa === undefined ? dlss : up.dlaa;
  const fsr3 = up.fsr3 === undefined ? 'unknown' : up.fsr3;
  const path = rayQuery && dlssRR === true ? 'rays' : 'raster';
  const ceiling = vramLevel(a.vramMB);
  const why = !rayQuery ? (rt ? 'no rayQuery' : 'ray tracing off') : dlssRR !== true ? (dlssRR === 'unknown' ? 'DLSS-RR not probed' : 'no DLSS-RR') : null;
  return {
    adapter: be.adapter,
    vendor: VENDORS[a.vendorId] || `0x${a.vendorId.toString(16)}`,
    vramMB: a.vramMB,
    software: a.software,
    rayHardware,
    rayQuery,
    dlaa,
    dlss,
    dlssRR,
    fsr3,
    path,
    ceiling,
    why: `${be.adapter} (${VENDORS[a.vendorId] || `0x${a.vendorId.toString(16)}`}), ${a.vramMB}MB: ${why ? `raster path (${why})` : 'ray path'}, levels up to ${ceiling}`,
  };
}

/** The upscaler method a path runs: the ray path's is fixed (Ray Reconstruction), else the one asked for, 'auto' the best the card has (null: none); a method the card lacks throws native-quality-unsupported. */
export function pickUpscaleMode(c, want) {
  if (!UPSCALERS.includes(want)) throw codedError('native-quality-option', `quality: unknown upscaler '${want}' (expected ${UPSCALERS.join(' | ')})`);
  if (c.path === 'rays') return 'dlss-rr';
  if (want === 'off') return null;
  if (want !== 'auto' && c[want] !== true) throw codedError('native-quality-unsupported', `quality: upscaler '${want}' is not available on ${c.adapter} (${c.why})`);
  if (want !== 'auto') return want;
  return c.dlss === true ? 'dlss' : c.fsr3 === true ? 'fsr3' : null;
}

const UPSCALER_NAMES = { dlss: 'DLSS', fsr3: 'FSR 3' };


/**
 * What a request for { rt, upscaler } runs on this card, worked out without initializing unrequested vendor runtimes: { method: { rt, upscaler }, notes }.
 * @param {any} renderer @param {{ rt: boolean, upscaler: string }} want
 */
export function resolveMethod(renderer, { rt, upscaler }) {
  if (!UPSCALERS.includes(upscaler)) throw codedError('native-quality-option', `quality: unknown upscaler '${upscaler}' (expected ${UPSCALERS.join(' | ')})`);
  if (!rt && upscaler === 'off') {
    return {
      method: { rt: false, upscaler: 'off' },
      notes: [],
    };
  }
  const caps = probeCaps(renderer, { rt, upscaler }), notes = [], rays = !!rt && caps.path === 'rays';
  if (rt && !rays) {
    notes.push({
      point: 'render.rayTracing',
      asked: true,
      got: false,
      source: 'hardware-capability',
      why: !caps.rayQuery ? `no ray tracing hardware on ${caps.adapter}` : `no DLSS Ray Reconstruction on ${caps.adapter}, which the ray path needs`,
    });
  }
  if (rays) {
    if (upscaler !== 'auto' && upscaler !== 'dlss') {
      notes.push({ point: 'render.upscaler', asked: upscaler, got: 'dlss-rr', source: 'ray-path-policy', why: 'the ray path always runs DLSS Ray Reconstruction' });
    }
    return { method: { rt: true, upscaler: 'auto' }, notes };
  }
  let up = upscaler;
  if (up === 'auto') up = UPSCALER_CHAIN.find(n => caps[n] === true) ?? 'off';
  else if (up !== 'off') {
    // Only probe fallback chain entries if the explicitly requested upscaler is unavailable.
    let c = caps;
    if (c[up] !== true) {
      const rest = UPSCALER_CHAIN.slice(UPSCALER_CHAIN.indexOf(up) + 1);
      for (const next of rest) {
        c = probeCaps(renderer, { rt: false, upscaler: next });
        if (c[next] === true) break;
      }
    }
    const got = UPSCALER_CHAIN.slice(UPSCALER_CHAIN.indexOf(up)).find(n => c[n] === true) ?? 'off';
    if (got !== up) {
      notes.push({ point: 'render.upscaler', asked: up, got, source: 'vendor-probe', why: `${UPSCALER_NAMES[up]} is not available on ${c.adapter}` });
    }
    up = got;
  }
  return { method: { rt: false, upscaler: up }, notes };
}

/**
 * Pure read-only snapshot for the settings menu (never activates vendor SDKs just to display choices).
 * Unprobed vendor features are left selectable with `available: 'unknown'`.
 * @param {any} renderer @param {{ draw?: boolean }} [o]
 */
export function methodChoices(renderer, { draw = false, nativeFrames = false } = {}) {
  const caps = probeCaps(renderer, { rt: false, upscaler: 'off', probe: false });
  const own = 'the game draws its own picture (createEngine({ draw })), there is no render path to pick';
  const ask = (state, why) => {
    if (draw) return { why: own };
    if (state === true) return { available: true };
    if (state === 'unknown') return { available: 'unknown' };
    return { available: false, why };
  };
  const rtState = !caps.rayHardware ? false : caps.dlssRR;
  return {
    rayTracing: () => [
      { value: false },
      { value: true, ...ask(nativeFrames?caps.rayHardware:rtState, !caps.rayHardware ? `no ray tracing hardware on ${caps.adapter}` : `no DLSS Ray Reconstruction on ${caps.adapter}`) },
    ],
    upscaler: () => [
      { value: 'auto', ...ask(true) },
      { value: 'off' },
      ...UPSCALER_CHAIN.map(n => ({ value: n, ...ask(caps[n], `${UPSCALER_NAMES[n]} is not available on ${caps.adapter}`) })),
    ],
  };
}

/** The preset a card starts on: the highest level its memory holds (the browser-side guess is render/graphics.js deviceDefaults; once the card is known the engine's points are rebased on this). @param {{ ceiling: string }} caps */
export const devicePreset = caps => caps.ceiling;

/** The error for a game camera `src` whose projection differs from the pipeline's camera `c`. */
export function cameraTypeError(c, src) {
  return codedError('native-quality-camera-type', `Quality draws through a ${c.type}; the game camera is a ${src.type}. A pipeline built for one projection cannot take the other: create the engine with the camera type it will keep`);
}
