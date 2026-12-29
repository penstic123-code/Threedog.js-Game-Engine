// Game state description: engine.describe() returns a plain object (JSON.stringify-able); engine.describe.text() returns multi-line text.
// For AI and test scripts: learn "what time it is, what the weather is, where the player is, what is nearby, which windows are open" without a screenshot.
//
// The core fills in only what it knows (time in seconds, player position, camera, windows, performance); the rest comes from modules' optional hooks:
//   describe(e, ctx) {
//     ctx.out.time.clock = '18:30';                       // you may add info to the standard fields
//     ctx.near(obj3D or {x,z}, { name, kind: 'npc' });   // report a "nearby thing"; the core computes distance, bearing and ordering
//     return { ... };                                     // the return value goes into the result under the module name as key (omitted if nothing is returned)
//   }
//
// A small game that does not want a full module: engine.describe.add(name, fn) registers the game's own state in one line; the return value goes into describe().<name> (fn gets the same arguments as a module hook).
//   const h = engine.describe.add('range', () => ({ score, targets: targets.length }));   h.remove() to cancel
// A big game writes its systems as modules and uses the module's describe hook.
// ctx.near(at, info, weak): reports for the same `at` (same object) are merged; with weak = true only missing fields are filled (used by the interaction module).
// Display names (ground type, weather name) are not hard-coded here: they come from the string table, ground.<type> and weather.<name> (registered by the terrain and weather modules), and go into groundName / label.
// describeText, which turns this into text, lives in describeText.js.
import { Vector3 } from 'three/webgpu';
import { viewForward } from '../scene/cameras.js';
import { describeText } from './describeText.js';
import { moduleRow } from '../engine/moduleTypes.js';
import { explain } from './Inspect.js';
import { codedError, coded } from '../base/errorHints.js';
import { r1 } from '../base/math.js';
import { describeRender, describePicture, describeBackend, describeCompiles } from './describeRender.js';
import { describeOwned, checkWrittenOnce } from '../ops/owned.js';
import { describeScene } from '../scene/thingOps.js';
import { describeHolds } from '../ops/holds.js';
import { warnOnce, warningsSaid } from '../base/validate.js';
import { stats, gpuMemoryMB, GPU_MEMORY } from '../../render/backend.js';
import { threePatches } from '../scene/threePatches.js';
import { describeSlots } from './describeSlots.js';
import { renderRatio } from '../scene/pixelRatio.js';
/** describe().perf's draw counters (render/backend.js reads them per renderer) @param {any} r */
const drawStats = r => { const s = stats(r); return { drawCalls: s.drawCalls, triangles: s.triangles }; };

const NEAR_RADIUS = 30, NEAR_MAX = 15;
const COMPASS = ['N', 'NE', 'E', 'SE', 'S', 'SW', 'W', 'NW'];           // north = -Z, east = +X
const RELATIVE = ['front', 'front-right', 'right', 'back-right', 'back', 'back-left', 'left', 'front-left'];   // relative to the camera heading
// the core's own fields
const ACTIONS_MAX = 8;   // what the player can do now, with why not: saves the AI a guess for a few dozen characters
const sector = a => Math.round(((a % (Math.PI * 2)) + Math.PI * 2) / (Math.PI / 4)) % 8;

/** Display name from the string table (prefix + key); null if missing (the text then uses the raw name) */
const nameOf = (e, prefix, key) => (key != null && e.i18n.has(prefix + key) ? e.i18n.t(prefix + key) : null);

/**
 * The engine's state questions, assigned onto the engine: describe (call it for the state object; .add registers the game's own state, .text
 * is the same as text) and explain (Inspect.js). engine.dev.inspect is made in core/inspect/dev.js
 * @param {any} e
 */
export function describeApi(e) {
  const extras = new Map();
  /**
   * Current game state (plain object, JSON.stringify-able). radius: how far counts as "nearby" (meters), default 30
   * @param {string | string[] | { radius?: number, center?: { x: number, z: number }, only?: string[] }} [opts] center: measure "nearby" from here instead
   *   of the player (inspect uses it); only: just these top-level sections (a name or an array is short for { only }), e.g. describe('picture')
   *   or describe({ only: ['picture', 'shared'] }). Why: the whole object is ~40 KB on a mid-size world, most of it engine tables (shared, slots)
   *   that a question about one part does not need, and only the asked sections are built. An unknown section name is reported in the result as unknownSections, never a silent {}
   * @example engine.describe('player').player.x
  */
  const api = opts => {
    const o = typeof opts === 'string' || Array.isArray(opts) ? { only: [opts].flat() } : opts ?? {};
    const part = describe(e, o, extras);
    if (part) return part;
    // a name that is not a section this time: build everything once to say which sections exist
    const all = describe(e, { ...o, only: undefined }, extras);
    const out = Object.fromEntries(o.only.filter(k => Object.hasOwn(all, k)).map(k => [k, all[k]])), unknown = o.only.filter(k => !Object.hasOwn(all, k));
    return { ...out, unknownSections: unknown, sections: Object.keys(all) };
  };
  /** @internal engine.dev.catalog() reads which names were added (and by which module) */ api._extras = extras;
  /**
   * Register the game's own state: the return value of fn(engine, ctx) (must be JSON-able) goes into describe().<name>; undefined is omitted
   * @param {string} name key in the result; must not match an existing field or module name
   * @param {(e: any, ctx: any) => any} fn
   * @returns {{ remove(): void }}
   * @example engine.describe.add('range', () => ({ score: vars.get('score'), targets: targets.length }));
  */
  api.add = (name, fn) => {
    if (extras.has(name) || STANDARD.has(name) || e._modules.has(name)) throw codedError('describe-name', `describe.add('${name}'): this name is already taken; pick another (existing fields, module names and previously registered names cannot be reused)`);
    // Registration identity is independent of a reused callback, also for catalog claims.
    const read = (engine, ctx) => fn(engine, ctx);
    extras.set(name, read);
    return { remove: () => { if (extras.get(name) === read) extras.delete(name); } };
  };
  /** Text of describe(): a summary by default; { path: 'world' } one part as JSON; { full: true } everything (see describeText.js). Called as engine.describe.text(opts) */
  // game: the describe.add names, so the summary lists the game's own state before engine tables (it is what the game author asked to see)
  const text = ({ full, path, ...opts } = {}) => describeText(api(opts), { full, path, game: [...extras.keys()] });
  api.text = text;
  // Normalize the Native (kind, id) signature at the same boundary as object queries.
  return { describe: api, explain: (q, id = undefined) => explain(e, typeof q === 'string' ? { [q]: id } : q) };
}

/** describe('gfx'): the core wheels there are, and each mounted module by its place -> module name (engine.gfx.sky -> 'sky') */
function gfxView(e) {
  const mounted = {};
  for (const m of e._modules.values()) if (m.mount) mounted[m.mount] = m.name;
  const wheels = ['post', 'shadows', 'occlusion', 'uniforms', 'terms', 'lights', 'probes'].filter(k => e.gfx[k] != null);
  return { wheels, mounted };
}

/** Only the modules that are not running normally (initializing / failed / blocked) appear in describe, so the common case adds nothing (null); engine.explain({ module }) has all of them */
function pendingModules(e) {
  const out = {};
  for (const [name, st] of e._modState) if (st === 'initializing' || st === 'failed') out[name] = st;
  for (const [name, by] of e._modBlocked) if (e._modState.get(name) !== 'failed') out[name] = `blocked by ${by.map(b => `${b.module} (${b.state})`).join(', ')}`;
  return Object.keys(out).length ? out : null;
}

// Engine tables no module hook writes into (hooks add to time / player / camera / ui / perf / cutscene / nearby): a describe({ only }) that asks
// for nothing else skips the hooks, describe.add and the action list
const TABLES = new Set(['gfx', 'ready', 'error', 'softErrors', 'warnings', 'disabledModules', 'loading', 'audio', 'holds', 'input', 'control', 'shared', 'modules', 'slots', 'scene', 'threads', 'threePatches', 'owned', 'render', 'picture', 'renderer', 'spatial', 'page', 'saves']);
const STANDARD = new Set([...TABLES, 'unhandled', 'wraps', 'vars', 'moduleStates', 'time', 'player', 'camera', 'nearbyRadius', 'nearby', 'actions', 'ui', 'cutscene', 'perf', 'changed', 'cameras']);
const NONE = Symbol('none');   // a conditional section that is absent this time

// Share the lazy section mechanism for core tables and project projections.
// A consumed getter must be gone before its callback can read the same key.
function lazySection(out, key, read) {
  const put = value => {
    if (value === NONE) delete out[key];
    else Object.defineProperty(out, key, { value, writable: true, enumerable: true, configurable: true });
  };
  Object.defineProperty(out, key, {
    get() { delete out[key]; put(read()); return out[key]; },
    set: put, enumerable: true, configurable: true,
  });
}

/**
 * Build the state object. radius: how far counts as "nearby"; extras: those registered by describe.add; only: build just these top-level
 * sections (the other core sections are built on first touch, so a hook that writes ctx.out.time still works). Returns null when a requested
 * name is not a section this time: api() then builds everything to name the sections that exist
 */
function describe(e, { radius = NEAR_RADIUS, center: at, only } = {}, extras) {
  checkWrittenOnce(e);
  const me = e.players?.local?.character, p = me?.position, center = at || p || e.view.focus, cam = e.camera;
  let snap = null;   // one snapshot of the shared points' rows for both `changed` and `shared`
  const rows = () => (snap ??= e.mod._rows());
  /** @type {Record<string, () => any>} the core's sections in output order; NONE = left out */
  const core = {
    ready: () => e.ready,
    error: () => e._runtime.error,                                    // gameplay error in dev / tests (gameplay is frozen)
    softErrors: () => e._softErrors?.length ? e._softErrors : NONE,   // dev: core steps that threw and the engine carried on (render, stream, dispose...), first 20 { where, message, code, fix, docs } (errors.js)
    unhandled: () => e._unhandled || NONE,                   // dev: first promise rejection nobody caught, and how many followed (errors.js)
    warnings: () => warningsSaid() ?? NONE,                  // dev: what warnOnce said on this page (a fallback, a clamp, a misspelled name), { count, repeats, overflow?, list: first 20 { code, text, fix, count }, recent?: last 5 { code, text, fix } }
    disabledModules: () => Object.entries(e.moduleStates).filter(([, s]) => s === 'disabled').map(([n]) => n),   // picture / ui modules switched off after an error
    moduleStates: () => pendingModules(e) ?? NONE,           // while a module is initializing or failed
    loading: () => e.loading.view(),                         // what is pending / failed and whether it blocks the start (Loading.js)
    time: () => ({ tick: e.time.tick, real: r1(e.time.now('real')), ambient: r1(e.time.now('ambient')), calendar: r1(e.time.now('calendar')), halted: e._runtime.halted, frozen: e.time.frozen, ...(e.time.frozen ? { frozenBy: e.mod.get('freeze').names() } : {}), headless: e._runtime.headless, run: e.dev?.runState,
      channels: e.time.describe(), rate: e.time.rate }),
    audio: () => { const i = e.audio?.info; return i && (Object.values(i.ducks).some(v => v !== 1) || Object.keys(i.voices).length) ? { ducks: i.ducks, voices: i.voices, state: i.state } : NONE; },   // only while a duck or a voice is active; ducks = target level per bus (Audio.info)
    gfx: () => gfxView(e),                                // the picture wheels and which picture modules are mounted on engine.gfx / engine.audio (render/gfx.js)
    holds: () => describeHolds(e),                        // who holds halt / freeze / camera / input (holds.js)
    input: () => e.input.describe(),                      // context stack, declared actions nobody bound, the player's rebindings (Input.js)
    control: () => e.control.describe(),                  // who decides where each held character goes: { id: { owner, layer, waiting } } (control.js)
    changed: () => { const c = e.mod.changed(5, rows()); return c.length ? c : NONE; },   // the few shared values off their base now (stacks.changed), the summary's own line
    shared: () => e.mod.describe(rows()),                    // every shared value / slot with entries: value, writer, how it combined, who else wants it (stacks.js)
    wraps: () => { const w = e._wraps?.describe(); return w && Object.keys(w).length ? w : NONE; },   // engine.wrap: { 'Container.change': [owners, outermost first] }
    vars: () => ({ ...e.vars.values }),   // story state: without it a snapshot said "same" after a flag was set
    player: () => p ? {
      x: r1(p.x), y: r1(p.y), z: r1(p.z),
      ground: e.ground.type(p.x, p.z),
      groundName: nameOf(e, 'ground.', e.ground.type(p.x, p.z)),
      inWater: e.ground.water(p.x, p.z, p.y) > p.y,
      state: me.state ?? null,   // the character module's own state name ('walk', 'jump'...): core passes it on and never interprets it
    } : null,
    // who answers ground queries and what the world's water is, so "why is there no ground / water here" is one read (ground.js, compositeGround.js)
    spatial: () => ({ groundHolder: e.mod.has('ground') ? e.mod.get('ground').value() : null, voidY: e.ground.voidY(), waterLevel: e.ground.waterLevel,
      waterBodies: e.ground.waterBodies.length, ownWater: e.ground.waterBodies.filter(b => b.query).length,
      ...(p ? { under: { ground: r1(e.ground.height(p.x, p.z, p.y)), water: r1(e.ground.water(p.x, p.z, p.y)) } } : {}) }),
    camera: (at = cam.getWorldPosition(new Vector3())) => ({ type: null, ...e.cameras?.liveState(), projection: cam.isOrthographicCamera ? 'orthographic' : 'perspective', ...(cam.isOrthographicCamera ? { orthoSize: r1(cam.top - cam.bottom) } : {}), x: r1(at.x), y: r1(at.y), z: r1(at.z),
      focus: { x: r1(e.view.focus.x), z: r1(e.view.focus.z) } }),
    cameras: () => e.cameras.describe(),                     // the virtual cameras: stack, priority, which is live (cameras.js)
    nearbyRadius: () => radius,
    nearby: () => [],
    page: () => e.page.describe(),                           // window focus, mouse lock, fullscreen (and why the last request failed), graphics context (page.js)
    ui: () => ({ windows: [...e._openWindows], inputLocked: !e.input.enabled, dialogue: null, parts: e.ui.describe() }),   // windows include full-screen UI parts (title); parts: default / custom / off
    cutscene: () => null,
    modules: () => [...e._modules.values()].map(moduleRow),   // { name, type, provides?, requires? } in install order (moduleTypes.js)
    saves: () => Object.fromEntries([...e.saves.providers].map(([k, p]) => [k, p.scope])),   // each save part and its scope: 'world' is sent over net(), 'local' stays on this machine
    slots: () => describeSlots(e),                           // what is plugged in where, from which file, what it affects (describeSlots.js)
    scene: () => describeScene(e),                           // engine.add / world things: counts by save tier and what will not survive a load (thingOps.js)
    threads: () => e.threads.describe(),                     // the one worker budget, who holds it, each lane: workers / main-thread fallback / restarts (Threads.js)
    threePatches: () => threePatches.list(),                 // page-wide changes to three.js classes still on (core/scene/threePatches.js)
    owned: () => describeOwned(e),                           // every property the engine writes on its own and who writes it now (owned.js)
    render: () => describeRender(e),                         // renderer / post / lights and who set each (describeRender.js)
    picture: () => describePicture(e),                       // tone, fog, environment, background, lights, shadows as three.js holds them now (describeRender.js)
    renderer: () => describeBackend(e),                      // asked for, drawing, why not WebGPU and what that backend can run (describeRender.js)
    // cpuMs: the median of the last cpuFrames real-time frames, the reading the perf notice, inspect.perf() and the F3 panel use (0 before the first, as in 1.1);
    // cpu: the last frame by phase (the 1.1 key)
    perf: (budget = e.dev.budget.report(), fm = e._runtime.halted ? null : e.dev.budget._frameMs()) => ({
      fps: e._runtime.halted ? null : Math.round(e.dev.fps), gameSpeed: Math.round(e.dev.budget.gameSpeed() * 100) / 100, cpuMs: e._runtime.halted ? null : fm?.ms ?? 0, cpuFrames: fm?.n ?? 0,
      cpu: e._runtime.halted ? null : Object.fromEntries(Object.entries(e._cpuPhases).map(([k, v]) => [k, r1(v)])),
      apply: e.dev.budget.cost.report(),
      ...drawStats(e.renderer), pixelRatio: renderRatio(e),
      // GPU ms per compute pass (core/scene/adaptive.js WebGpuTimer); null when the renderer keeps no timestamps
      compute: e._gpu?.supported ? { ...e.dev.computeMs } : null,
      ...(gpuMemoryMB(e.renderer) != null && { gpuMemory: { mb: gpuMemoryMB(e.renderer), is: GPU_MEMORY } }),   // WebGPU only: WebGL keeps no byte counts
      budget, notice: e.dev.budget._notice(budget), startup: e.dev.startup, compiles: describeCompiles(e), stream: e.stream?.stats, batching: e.gfx.batching.stats, jobs: e.jobs?.pending, commits: { pending: e._commits.pending, ...e._commits.stats },
    }),
  };
  for (const [field, section] of [['control','control'],['vars','vars'],['cameras','cameras'],['saves','saves'],['saves','slots'],['_things','scene'],['threads','threads'],['dev','perf']]) {
    if (!e[field]) delete core[section];
  }
  const out = {};
  if (!only) for (const k in core) { const v = core[k](); if (v !== NONE) out[k] = v; }
  else for (const k in core) lazySection(out, k, core[k]);
  if (!only || !only.every(k => TABLES.has(k) && !e._modules.has(k) && !extras.has(k))) hooks(e, out, radius, center, extras, only);
  if (!only) return out;
  const picked = {};
  for (const k of only) {
    const v = out[k];
    if (Object.hasOwn(out, k)) picked[k] = v;
    else if (Object.hasOwn(core, k) || STANDARD.has(k)) picked[k] = null;
    else return null;
  }
  return picked;
}

/** Module describe hooks and describe.add, then the nearby list and the player's actions, into out */
function hooks(e, out, radius, center, extras, only) {
  const dir = viewForward(e.camera), camYaw = Math.atan2(dir.x, -dir.z);
  // Nearby things: collect first, then sort and truncate once at the end
  const found = new Map(), v = new Vector3();
  const ctx = {
    out, radius, center,
    near(at, info, weak = false) {
      const pos = at.isObject3D ? at.getWorldPosition(v) : at;
      const dx = pos.x - center.x, dz = pos.z - center.z, dist = Math.hypot(dx, dz);
      if (dist > radius) return;
      const old = found.get(at);
      if (old) { for (const k in info) if (!weak || old[k] == null) old[k] = info[k]; return; }
      const bearing = Math.atan2(dx, -dz);
      found.set(at, { ...info, dist: r1(dist), dir: COMPASS[sector(bearing)], rel: RELATIVE[sector(bearing - camYaw)], x: r1(pos.x), z: r1(pos.z) });
    },
  };
  // A module's hook that throws fills only its own entry: describe() runs at the end of every engine.dev.step(), so letting one broken hook throw
  // would make step() throw after time has already advanced and lose every other module's state with it.
  for (const m of e._modules.values()) {
    if (!m.describe) continue;
    try { const part = m.describe(e, ctx); if (part !== undefined) out[m.name] = part; }
    catch (err) {
      const msg = String(err?.message || err);
      out[m.name] = { error: msg, code: 'describe-threw' };
      warnOnce(coded('describe-threw', `describe(): module '${m.name}' describe hook threw: ${msg}`), 'describe-threw:' + m.name);
    }
  }
  // A standard section (time, nearby...) can be enriched by any hook. Only
  // defer unrelated extras when the request is for project sections alone.
  const projectOnly = only?.every(key => extras.has(key));
  for (const [name, fn] of extras) {
    const read = () => {
      try { const value = fn(e, ctx); return value === undefined ? NONE : value; }
      catch (err) { return { error: String(err?.message || err) }; }
    };
    if (projectOnly && !only.includes(name)) lazySection(out, name, read);
    else { const value = read(); if (value !== NONE) out[name] = value; }
  }
  out.nearby = [...found.values()].sort((a, b) => a.dist - b.dist).slice(0, NEAR_MAX);
  // ops on offer for the player (engine.ops.list({ available: true })): possible ones first; omitted when the game has none
  const acts = e.ops?.list({ available: true }).sort((a, b) => b.ok - a.ok).slice(0, ACTIONS_MAX);
  if (acts?.length) out.actions = acts.map(a => ({ op: a.name, args: a.args, ok: a.ok, ...(a.ok ? {} : { code: a.code, facts: a.facts, nextActions: a.nextActions }) }));
}
