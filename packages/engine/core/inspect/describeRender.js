// describe().picture: what three.js holds right now, read straight off the renderer and the scene. No record, no layers: whoever wrote a value
// (the game's picture code, a module, a console line), this is the value the frame is drawn with. .writers says which line wrote it (core/inspect/pictureWriters.js).
// describe().render: renderer, post, lights and probes. Facts read from three.js and the post chain.
// This is information only: the engine never warns when a game changes the renderer or lights.
import { NoToneMapping } from 'three/webgpu';
import { toneName } from '../../render/renderProfile.js';
import { SHADOW_TYPES } from '../../render/shadowTypes.js';
import { rv } from '../base/math.js';
import { hex } from './MaterialInfo.js';
import { slotHolders } from '../scene/pictureSlots.js';
import { isShown } from '../base/util.js';
import { PROD } from '../base/validate.js';
import { backendFacts, programCount, lightKeyChanges } from '../../render/backend.js';
import { pixelSizeOn, renderRatio } from '../scene/pixelRatio.js';
import { autoLowered } from '../scene/adaptive.js';
import { pictureChecks } from './pictureChecks.js';
import { moduleOwnerOf } from '../scene/things.js';
import { mats, raysOwnIndirect } from '../../render/lit.js';

const shadowName = v => Object.keys(SHADOW_TYPES).find(k => SHADOW_TYPES[k].three === v) ?? String(v);

/** What a build without the dev server says for every picture value (core/inspect/pictureWriters.js stays out of it) */
export const NO_WRITERS = 'not tracked: source lines are only known on the dev server (threedog dev or npm run dev); a bundled build has no file:line to give';

/**
 * Whether the scene has fog / an environment: the classic field or its TSL node (WebGPU). The one reading, shared with the picture menu,
 * so a catalog row saying "on" and describe() saying "none" cannot happen for the same scene
 * @param {any} s scene
 */
export const sceneFog = s => s.fog || s.fogNode || null;
export const sceneEnvironment = s => s.environment || s.environmentNode || null;
const NODE = { type: 'Node' };   // a TSL node: its value is shader code, not data to print

/** scene.fog as data @param {any} s scene */
const fogOf = s => { const f = sceneFog(s); return !f ? null : !s.fog ? NODE : f.isFogExp2 ? { type: 'FogExp2', color: hex(f.color), density: f.density } : { type: 'Fog', color: hex(f.color), near: f.near, far: f.far }; };
/** scene.background as data: a Color by value, a texture by kind @param {any} s */
function backgroundOf(s) {
  const b = s.background;
  if (!b) return s.backgroundNode ? NODE : null;
  return b.isColor ? { type: 'Color', color: hex(b) } : { type: b.isCubeTexture ? 'CubeTexture' : 'Texture', name: b.name || null, intensity: s.backgroundIntensity };
}
/** Whether three draws with this light: every parent visible and on a layer the camera sees (the test three's renderer makes) */
const lit = (o, cam) => o.layers.test(cam.layers) && isShown(o);
const lightOf = (l, cam) => ({ type: l.type, name: l.name, color: hex(l.color), ...(l.groundColor ? { groundColor: hex(l.groundColor) } : {}), intensity: l.intensity, castShadow: !!l.castShadow, visible: lit(l, cam) });

/** Active fog mode read straight off scene.fog / scene.fogNode (no module name reference: R25). @param {any} s */
function fogModeOf(s) {
  if (s.fogNode) {
    const mode = s.fogNode.userData?.fogMode?.();
    return typeof mode === 'string' ? mode : 'node';
  }
  return s.fog ? 'three' : 'none';
}
/** Current auto-exposure summary (on, effect name, writer) read from the post chain and renderProfile. @param {any} e */
function autoExposureOf(e) {
  const list = e.gfx.post?._list ?? [];
  const fx = list.find(h => h.enabled && h._def?.about?.acts === 'exposure') ?? list.find(h => h._def?.about?.acts === 'exposure');
  if (fx) {
    const held = e.gfx.post._held(fx);
    return { on: fx.enabled, effect: fx.name, writer: e.mod.get(`post.${fx.name}.enabled`).row().writer, ...(held ? { held } : {}) };
  }
  const writer = e._createParams?.picture === false || e._createParams?.autoExposure === false
    ? (e._renderProfile?.exposureWriter ?? 'createEngine') : 'removed';
  return { on: false, effect: null, writer };
}
/** Current ambient occlusion summary (on, effect name, radius, resolutionScale, writer) read from the post chain and renderProfile. @param {any} e */
function aoOf(e) {
  const list = e.gfx.post?._list ?? [];
  const fx = list.find(h => h.enabled && h._def?.about?.acts === 'ao') ?? list.find(h => h._def?.about?.acts === 'ao');
  if (fx) {
    const held = e.gfx.post._held(fx);
    return { on: fx.enabled, effect: fx.name, radius: fx.params.radius, resolutionScale: fx.params.resolutionScale,
      writer: e.mod.get(`post.${fx.name}.enabled`).row().writer, ...(held ? { held } : {}) };
  }
  const writer = e._createParams?.picture === false || e._createParams?.ao === false
    ? (e._renderProfile?.aoWriter ?? 'createEngine') : 'removed';
  return { on: false, effect: null, writer };
}
const profileNameOf = e => e._renderProfile?.name ?? (e._createParams?.picture === false ? 'game' : 'pbr-daylight');

function toneEffectOf(e) {
  const post = e.gfx.post;
  // A host can implement an enabled effect itself. Only an installed tone stage replaces the output.
  const stages = post?._pipe?.stages;
  return stages ? stages.find(s => s.e?.slot === 'tone')?.e : post?._list?.find(h => h.slot === 'tone' && h.enabled);
}

function rendererColor(e) {
  return { profile: profileNameOf(e), toneMapping: toneName(e.renderer.toneMapping), exposure: e.renderer.toneMappingExposure, autoExposure: autoExposureOf(e) };
}

// A host-supplied draw callback and a temporarily claimed output both bypass the built-in curve.
export function outputStage(e) {
  if (typeof e.draw === 'function' || e.gfx.post?._own?.on === false) return { owner: 'game', effect: null };
  const effect = toneEffectOf(e);
  return { owner: effect ? 'post' : 'renderer', effect };
}

export function describeColor(e) {
  const { profile, toneMapping, exposure, autoExposure } = rendererColor(e);
  const { owner, effect } = outputStage(e);
  return { profile, owner, toneEffect: effect?.name ?? null, autoExposure,
    toneMapping: owner === 'renderer' ? toneMapping : null,
    trim: owner === 'renderer' && toneMapping !== 'none' ? exposure : null };
}

/**
 * describe().picture: the values the frame is drawn with, read off the three.js objects, so a direct three.js write shows at once and at full precision.
 * @param {any} e
 * @returns {{ profile: string, toneMapping: string, exposure: number, autoExposure: any, ao: any, fog: any, fogMode: string, environment: { present: boolean, intensity: number }, background: any, lights: any[], shadows: { enabled: boolean, type: string }, slots: any, writers: any }}
 */
export function describePicture(e) {
  const r = e.renderer, s = e.scene, lights = /** @type {any[]} */ ([]);
  s.traverse(o => { if (/** @type {any} */ (o).isLight && !(/** @type {any} */ (o).isLightProbeGrid)) lights.push(lightOf(o, e.camera)); });   // a probe grid has its own rows (probes)
  return { ...rendererColor(e), ao: aoOf(e),
    fog: fogOf(s), fogMode: fogModeOf(s), environment: { present: !!sceneEnvironment(s), intensity: s.environmentIntensity },
    background: backgroundOf(s), lights, shadows: { enabled: r.shadowMap.enabled, type: shadowName(r.shadowMap.type) }, slots: slotHolders(e), writers: e._picture?.list() ?? { tracked: false, note: NO_WRITERS } };
}

/**
 * Record how the renderer was made.
 * @param {any} e
 * @param {{ owned: boolean }} o owned: false when the game passed its own renderer
 */
export function recordRender(e, { owned }) {
  e._renderBase = { owned };
}

/**
 * What the engine itself still puts on the picture right now, each with how to stop it: a value the game never wrote must be findable (plan 2026-11-04,
 * section 2). What moves every frame is describe().owned; this is what stands with no game code asking.
 * @param {any} e @param {string} owner @returns {{ what: string, value: string, off: string }[]}
 */
function engineDefaults(e, owner) {
  const r = e.renderer, s = e.scene, bg = s.background, rows = [];
  if (bg && e._defaultEnv?.panorama && bg === e._defaultEnv.texture) rows.push({ what: 'scene.background', value: 'daylight panorama (shared with environment)', off: 'scene.background = your color or texture' });
  if (bg && bg === e.baseBackground && bg.getHex() === e.baseBackgroundHex) rows.push({ what: 'scene.background', value: `#${bg.getHexString()}`, off: 'scene.background = your color or texture' });
  for (const [name, l] of Object.entries(e.gfx.lights ?? {})) if (l.parent) rows.push({ what: `lights.${name}`, value: `${l.type} ${rv(l.intensity)}`, off: 'createEngine({ lights: false })' });
  if (e._defaultEnv && s.environment === e._defaultEnv.texture) rows.push({ what: 'scene.environment', value: `sky-ground ambient ${rv(s.environmentIntensity)}`, off: 'createEngine({ lights: false }) or scene.environment = null' });
  if (r.shadowMap.enabled) rows.push({ what: 'renderer.shadowMap', value: shadowName(r.shadowMap.type), off: 'engine.gfx.shadows.enabled = false' });
  // Only once the game has picked a tone curve, so a Color background agrees with the effect chain's OutputPass
  if (owner === 'renderer' && r.toneMapping !== NoToneMapping && (bg?.isColor || bg == null) && !e.gfx.post?.active) rows.push({ what: 'background tone', value: 'drawn as a 1x1 tone-mapped texture during the render; scene.background itself is not changed', off: 'renderer.toneMapping = THREE.NoToneMapping' });
  return rows;
}

/**
 * describe().render.gi: which method gives the diffuse indirect light and who chose it. The default is three's standard path (an engine-made environment map,
 * the sun's shadows, the engine's ao effect; recipes/23 "Indirect light by default"); a probe grid in the scene, the game's own map or none is the game's choice.
 * Read off the scene and the post chain, so a direct three.js write shows at once.
 * @param {any} e
 * @param {string[]} grids names of the game's own three light probe grids in the visible scene (engine.gfx.gi is one GIPoolLight, listed apart)
 */
function giOf(e, grids) {
  const r = e.renderer, s = e.scene, map = sceneEnvironment(s), maker = map ? moduleOwnerOf(map) : null;
  const room = !!e._defaultEnv && s.environment === e._defaultEnv.texture, engineMap = room || !!maker;
  const method = grids.length ? 'probes' : !map ? 'none' : maker ? maker.replace(/^engine:/, '') : room ? 'ambient' : 'environment';
  const environment = !map ? 'none' : room ? 'sky-ground ambient' : maker ? `${maker} PMREM ${s.environment?.image?.width ?? s.environment?.source?.data?.width ?? '?'}px` : s.environmentNode && !s.environment ? 'game node' : 'game map';
  const ao = aoOf(e);
  const sun = e.gfx.lights?.sun, sunShadow = sun?.parent ? { on: !!(sun.castShadow && r.shadowMap.enabled), mapSize: sun.shadow.mapSize.x, radius: rv(sun.shadow.radius) } : null;
  // volumes: the game's engine.gfx.gi volumes (L1 bounce inside them, the method above outside and where a volume cannot vouch for a pixel)
  const volumes = e.gfx.gi?.info() ?? [];
  // pool: the one brick pool the automatic bricks and every volume are laid into (null before GI needs one); noPool: why auto GI runs without one
  const pool = e.gfx.gi?.poolInfo() ?? null, noPool = e.gfx.gi?.noPoolWhy() ?? null;
  return { method, from: !grids.length && engineMap ? 'default' : 'game', environment, ...(grids.length ? { grids } : {}), volumes, ...(pool ? { pool } : {}), ...(noPool ? { noPool } : {}), ao, sunShadow };
}

/** One row of backgroundOf / fogOf on a line: 'none', 'Color #aabbcc', 'Fog #aabbcc 10..80', 'FogExp2 #aabbcc 0.02' */
const sceneWord = x => (!x ? 'none' : [x.type, x.color, x.near != null ? `${rv(x.near)}..${rv(x.far)}` : x.density].filter(v => v != null).join(' '));

/** The render section: structured data plus one compact text block (`text`) @param {any} e */
export function describeRender(e) {
  const r = e.renderer, b = e._renderBase;
  if (!b) return undefined;
  // a post effect in the 'tone' slot replaces the tone-mapping stage (render/PostFX.js): then it, not renderer.toneMapping, makes the picture
  const { owner, effect: toneFx } = outputStage(e);
  // who decides an effect's switch: the point's writer, 'default' while nobody wrote it
  const postWho = n => { const point = e.gfx.post.get(n)?._def === e.gfx.post._upscaleDef ? 'render.upscaler' : `post.${n}.enabled`;   // the engine's upscale stage is the method point's, it has no switch of its own
    return { point, writer: e.mod.get(point).row().writer }; };
  const tone = owner === 'game' ? { value: 'game-controlled output', writer: 'game' }
    : toneFx ? { value: `post effect '${toneFx.name}' (tone slot)`, ...postWho(toneFx.name) }
    : { value: toneName(r.toneMapping), writer: !e._oTone.on ? 'game' : e._renderProfile?.name === 'game' ? 'picture: false'
      : e._renderProfile ? 'renderProfile:' + e._renderProfile.name : 'engine' };
  // an exposure effect (auto exposure, on by default) multiplies the picture on the GPU: the screen shows its value x the trim, so value alone would read as a fixed exposure.
  // Found by what the effect declares (about.acts), not by name
  const request = autoExposureOf(e);
  const autoFx = request.on && e.gfx.post.get(request.effect);
  const effective = owner === 'game' ? { mode: 'game' } : e.gfx.post?._driver?.exposure?.();
  const exposure = { value: rv(r.toneMappingExposure), requestedBy: e._renderProfile?.exposureWriter,
    ...(effective && { effective }), ...(request.held && { held: request.held }),
    ...(autoFx ? { auto: { effect: autoFx.name, params: { ...autoFx.params }, ...postWho(autoFx.name) } } : {}) };
  const exposureText = effective?.mode === 'game' ? 'game-controlled'
    : effective?.mode === 'pending' ? 'pending'
    : effective?.mode === 'fixed' ? `EV100 ${effective.ev100} (x${effective.value}) x trim ${exposure.value}`
    : effective?.mode === 'off' ? `1 x trim ${exposure.value}`
    : request.held ? `held (${request.held}) x trim ${exposure.value}`
    : autoFx ? `auto (${autoFx.name}${autoFx.params.key != null ? ` key ${rv(autoFx.params.key)}, ${rv(autoFx.params.min)}-${rv(autoFx.params.max)}` : ''}; ${exposure.auto.writer}) x trim ${exposure.value}` : exposure.value;
  const shadows = { enabled: r.shadowMap.enabled, type: shadowName(r.shadowMap.type) };
  const nativeOwner = e.gfx.post?._nativeOwner ?? null;
  const post = (e.gfx.post?._list || []).map(h => {
    const held = e.gfx.post._held(h), facts = h._def.facts?.();
    return {
      name: h.name, on: h.enabled, params: { ...h.params }, ...postWho(h.name),
      ...(held ? { held } : {}),
      ...(facts ? { facts } : {}),
      ...(nativeOwner ? { requested: !!h._on(), pipelineOwner: nativeOwner } : {}),
    };
  });
  const lights = Object.entries(e.gfx.lights || {}).filter(([, l]) => l.parent)
    .map(([name, l]) => ({ name, type: l.type, intensity: rv(l.intensity), source: 'engine-default' }));
  // the game's own point / spot lights (core/scene/gameLights.js): adopted like a lightPool light, listed with the line that added them
  for (const l of e._gameLights?.list() ?? []) lights.push({ name: l.name || l.type, type: l.type, intensity: rv(l.intensity), castShadow: l.castShadow,
    source: 'game', writer: 'game', at: e._things?.entryOf(l)?.[0]?.at ?? null, ...(e._gameLights.idled(l) ? { shadowIdled: true } : {}), ...(e._gameLights.budgeted(l) ? { shadowBudget: true } : {}) });
  // One walk of the scene for everything the sections below need: the game's probe grids and lightmapped meshes count only while visible (like traverseVisible), BundleGroups anywhere
  const grids = [], bundleGroups = [];
  let receivers = 0;
  const walk = (/** @type {any} */ o, /** @type {boolean} */ shown) => {
    shown = shown && o.visible;
    if (shown && o.isLightProbeGrid) grids.push(o.name || 'grid');
    if (shown && o.isMesh && mats(o).some(m => m?.lightMap)) receivers++;
    if (o.isBundleGroup) bundleGroups.push(o);
    for (const c of o.children) walk(c, shown);
  };
  walk(e.scene, true);
  const defaults = engineDefaults(e, owner), gi = giOf(e, grids);
  const by = x => (x.writer ? ` (${x.writer})` : '');
  const antialias = e.gfx.post?._antialiasNow() ?? { samples: 0, replacedBy: null };
  const kv = x => Object.entries(x).map(([k, v]) => `${k}=${typeof v === 'number' ? rv(v) : v}`).join(' ');
  const srgb = r.outputColorSpace === 'srgb' ? '' : ' (WRONG: colors are encoded for srgb; color textures must be srgb, data maps linear, see assets.report)';
  // who draws: 'game' when createEngine({ picture: false }) (no engine default at all), and frame 'game' while the game renders the canvas itself (render/ownFrame.js)
  const profile = profileNameOf(e);
  const picture = e._createParams?.picture === false ? 'game' : 'engine', frame = e._ownFrame?.yielded ? 'game' : 'engine';
  let text = [
    `picture: ${picture}, frame: ${frame}, profile: ${profile}${frame === 'game' ? ' (the game renders the canvas; the engine post chain and adaptive resolution do not apply)' : ''}`,
    `renderer: ${tone.value}${by(tone)} exposure ${exposureText} shadows ${shadows.enabled ? shadows.type : 'off'}${b.owned ? '' : ' [game-supplied renderer]'} output ${r.outputColorSpace}${srgb}`,
    `post: ${post.map(x => `${x.name}${x.held ? ` held off: ${x.held}` : x.on ? '' : ' off'}${Object.keys(x.params).length ? `{${kv(x.params)}}` : ''} (${x.writer})`).join(', ') || 'none'}${antialias.samples ? ` + MSAA x${antialias.samples}` : antialias.replacedBy ? ` + ${antialias.replacedBy} in place of MSAA` : ''}`,
    `lights: ${lights.map(l => `${l.name} ${l.type} ${l.intensity}${l.writer ? ` (${l.writer}${l.at ? ' ' + l.at : ''})` : ''}`).join(', ')}`,
    `scene: background ${sceneWord(backgroundOf(e.scene))} fog ${sceneWord(fogOf(e.scene))} environment ${sceneEnvironment(e.scene) ? rv(e.scene.environmentIntensity) : 'none'}`,
    `engine defaults on the picture: ${defaults.map(d => d.what).join(', ') || 'none'}`,
    `gi: ${gi.method} (${gi.from}): environment ${gi.environment}, ao ${gi.ao.on ? `${gi.ao.effect} r${rv(gi.ao.radius)} x${rv(gi.ao.resolutionScale)} (${gi.ao.writer})` : gi.ao.held ? `held: ${gi.ao.held}` : 'off'}, sun shadow ${gi.sunShadow?.on ? `${gi.sunShadow.mapSize} px` : 'off'}, volumes: ${gi.volumes.map(v => `${v.name} (${v.from}) ${v.spacing ?? '?'} m ${v.baked}/${v.bricks} bricks${v.dropped ? ` (${v.dropped} dropped: ${v.droppedWhy})` : ''} ${v.state}`).join(', ') || 'none'}${gi.pool ? `, pool ${gi.pool.used}/${gi.pool.capacity} bricks ${gi.pool.memoryMB} MB${gi.pool.limitedBy ? ` (limited by ${gi.pool.limitedBy})` : ''}, auto ${gi.pool.auto.on ? `${gi.pool.auto.baked}/${gi.pool.auto.bricks} bricks${gi.pool.auto.dropped ? ` (${gi.pool.auto.dropped} dropped: pool full)` : ''}` : 'off'}` : gi.noPool ? `, no pool: ${gi.noPool}` : ''}`,
  ].join('\n');
  // probe sets (render/probes.js): how many, how dense, who made them, what they miss (light counted twice is a picture check, below)
  const probes = [...(e._probeSets ?? [])].map(s => s.info());
  if (probes.length) text += `
probes: ${probes.map(p => `${p.count} (${p.counts.join('x')}, step ${p.step.join('/')}) from ${p.source} by ${p.owner}`).join('; ')}`
    + (probes[0].outside.count ? `
  outside the probe grid (no probe light): ${probes[0].outside.count} lit object(s), ${probes[0].outside.names.join(', ')}` : '');
  const reflectionProbes = [...(e._reflectionProbes ?? [])].filter(p => !p._dead).map(p => p.info());
  if (reflectionProbes.length) text += `
reflection probes: ${reflectionProbes.map(p => `${p.resolution}px at [${p.position.join(',')}] (${p.materials} mat, by ${p.owner})`).join('; ')}`;
  const dv0 = e.dev?.viewMode?.(), dv = dv0 && dv0.mode !== 'off' ? dv0 : null;
  if (dv) text = `DEBUG VIEW "${dv.mode}" (by ${dv.owner}) is ON: ${dv.what}. This is NOT the real picture; the debug view 'off' restores it.
` + text;
  // render scale: the canvas resolution against the display. auto: the adaptive resolution lowered it at some point (it raises it back when frames are fast)
  // current is the ratio the scene is drawn at (buffer ratio x scene scale, core/scene/pixelRatio.js renderRatio). upscaled: false, or who brings it to the screen:
  // easu / taau (the post chain at scene scale s, s no lower than adaptive.min / base), native (the host's upscaler), stretch (the browser, with why the chain cannot)
  const dpr = e.host.surface.ratio(), cur = renderRatio(e), ad = e.view.adaptive, s = e.gfx.post.sceneScale, st = e.gfx.post._upscaleState();
  const below = cur < dpr - 0.01 && !pixelSizeOn(e);
  const upscaled = !below && st.how !== 'native' ? false : st.how === 'native' ? (e.host.hasUpscaler?.() ? { by: 'native', s: 1, floor: null } : false)
    : s < 1 ? { by: st.how, s: Math.round(s * 1000) / 1000, floor: ad?.base ? Math.round(ad.min / e.renderer.getPixelRatio() * 1000) / 1000 : null }
    : { by: 'stretch', s: 1, floor: null, why: st.why ?? 'the buffer itself is below the display ratio' };
  const scale = { current: Math.round(cur * 100) / 100, devicePixelRatio: dpr, upscaled, pixelSize: e._pixelSize, autoLowered: autoLowered(e),
    adaptive: !!ad?.on, hostSizesPicture: !e.host.canAdaptResolution(), floor: ad?.min ?? null, max: ad?.max ?? null };
  text += `
render scale: ${scale.current} of device pixel ratio ${dpr}${scale.pixelSize ? ` (pixelSize ${scale.pixelSize}: one art pixel is ${scale.pixelSize} screen pixels)` : ''}${scale.upscaled ? ` (upscaled by ${scale.upscaled.by}${scale.upscaled.s < 1 ? ` from scene scale ${scale.upscaled.s}` : ''}${scale.upscaled.why ? `: ${scale.upscaled.why}` : ''}, softer than the screen)` : ''}${scale.autoLowered ? ` (auto-lowered by adaptive resolution, floor ${scale.floor}; adaptiveResolution: false turns it off)` : ''}${scale.hostSizesPicture ? ' (this host sizes its own picture, e.g. the native upscaler render preset: adaptive quality lowers that preset and the other steps, never the pixel ratio)' : ''}`;
  // light maps: the mounted directory (render/lightmap.js: pages, what is still loading, what no longer matches the bake) and every material.lightMap, the game's own included.
  // receivers: visible meshes with a lightMap (their diffuse indirect light is the map alone, the indirect-owner patch); content: 'indirect' for an engine bake (its manifest
  // says it holds no direct light), 'unknown' for a map the game brought (litTwice notes it beside realtime lights); onRayPath: the rays give the indirect light, the maps are not read
  const file = e._lightmap?.info() ?? null;
  const lightmap = file || receivers ? { ...file, receivers, content: file?.content ?? 'unknown', onRayPath: raysOwnIndirect(e.renderer) } : null;
  if (lightmap) text += `
lightmap: ${receivers} lightmapped mesh(es), content ${lightmap.content}${lightmap.onRayPath ? ', not read on the ray path (the rays give the indirect light)' : ''}`
    + (file ? `; ${file.dir} ${file.loaded}/${file.pages} page(s) in, ${file.meshes} mesh(es)${file.fallback ? `, ${file.fallback} still on the probes` : ''}` + ['skipped', 'missing', 'failed', 'shared'].map(k => (file[k].length ? `, ${k}: ${file[k].slice(0, 3).map((/** @type {any} */ x) => x.name ?? x).join(', ')}` : '')).join('') : '');
  // occlusion culling (render/occlusion.js): what it skipped this frame, so a game can see whether it pays
  const occlusion = e.gfx.occlusion?.enabled ? e.gfx.occlusion.stats : null;
  if (occlusion) text += `\nocclusion: ${occlusion.hidden} of ${occlusion.watched} big things hidden, ${occlusion.trianglesSkipped} triangles skipped`;
  // three's BundleGroup in the game's scene: it replays what was recorded, so an AI reading the state must know a child's visible is not what draws. A walk: describe is not per frame
  let bundles = null;
  for (const o of bundleGroups) { bundles ??= { groups: 0, meshes: 0, replayed: !!r.backend?.beginBundle }; bundles.groups++; o.traverse(c => { if (c.isMesh) bundles.meshes++; }); }
  if (bundles) text += `\nrender bundles: ${bundles.groups} BundleGroup(s), ${bundles.meshes} mesh(es), ${bundles.replayed ? 'replayed as recorded: after changing what is inside, set group.needsUpdate = true' : 'plain groups on this backend, no gain (only WebGPU has bundles)'}`;
  // settings wrong together whatever the game wants (core/inspect/pictureChecks.js): one line each, last, so the fix is the last thing read
  const checks = pictureChecks(e);
  for (const c of checks) text += `\npicture ${c.kind === 'mistake' ? 'check' : 'note'} ${c.id}: ${c.text}`;
  return { picture, frame, profile, debugView: dv, scale, toneMapping: tone, exposure, shadows, post, antialias, lights, defaults, gi, probes, reflectionProbes, lightmap, occlusion, bundles, checks, text };
}

/**
 * describe().perf.compiles: shader programs and the light sets three built them for (render/backend.js lightKeyChanges). three builds every lit material again
 * for each light set, so a key that changes around the startup compile builds them twice. A measurement, not state: the rows carry page-clock seconds and
 * program counts that depend on when async compiles land, so it sits under perf (left out where describe() is compared between runs).
 * compileAt / readyAt: seconds since the page opened, the clock of each lightKeys row; main: the row is the game scene's light set.
 * Null in a production build. line: one text line when the startup compile missed something (programs grew after ready, or the scene had more than one light set before it), which
 * inspect perf prints; null when it did not, or before any program was built.
 * @param {any} e the engine
 */
export function describeCompiles(e) {
  if (PROD) return null;   // the light-set recorder runs in dev builds and tests only (render/backend.js): nothing to read in a production build
  const r = e.renderer, su = e.dev?.startup, now = programCount(r);
  const lightKeys = lightKeyChanges(r).map(k => ({ ...k, main: k.sceneId === e.scene.uuid }));
  const programs = su?.programs ? { ...su.programs, now } : { now };
  const compileAt = su ? (su.totalMs - su.compileMs) / 1000 : null, readyAt = su ? su.totalMs / 1000 : null;
  let line = null;
  const main = lightKeys.filter(k => k.main), before = su ? main.filter(k => k.at < readyAt).length : null;
  const grew = programs.ready != null && now != null ? now - programs.ready : null;
  if (grew > 0 || before > 1) {
    // the newest light set of the scene, when it came after ready: the light that made it (the rest are in lightKeys)
    const late = main.at(-1)?.at >= (readyAt ?? Infinity) ? main.at(-1) : null;
    line = `programs ${programs.beforeCompile ?? '?'} -> ${programs.compiled ?? '?'} compile -> ${programs.ready ?? '?'} ready -> ${now ?? '?'} now${grew ? ` (+${grew} after ready)` : ''}, `
      + `${main.length} light set(s) of the scene${before != null ? ` (${before} before ready)` : ''}`
      + (late ? `, last ${late.added.length ? `+ ${late.added.map(l => `${l.name} (${l.owner})`).join(', ')}` : late.removed.length ? `- ${late.removed.map(l => l.name).join(', ')}` : late.changed.length ? `castShadow ${late.changed.map(l => l.name).join(', ')}` : 'a shadow node rebuilt'}` : '');
  }
  return { lightKeys, programs, compileAt, readyAt, line };
}

/**
 * Which renderer was asked for and which backend draws; reason = why not WebGPU (core/engine/startup.js _startRenderer); the rest is what that backend can run.
 * All null before start(): the facts need the started backend.
 * @param {any} e
 */
export function describeBackend(e) {
  if (e._backend) return { ...e._backend, ...backendFacts(e.renderer) };
  return { requested: e._backendWant.requested, backend: null, reason: null, gpu: null, tsl: null, compute: null };
}
