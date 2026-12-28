// Adaptive quality by frame cost: one controller, one ladder of steps.
// When frames cost more than the target allows it lowers one step, when they are cheap it raises the last lowered step back, slowly.
// It judges frame COST (main-thread cpuMs, plus GPU time from GpuTimer / WebGpuTimer when available), not fps, because a low fps
// alone is ambiguous: a display or power mode that refreshes at 30 Hz (laptop battery saver, phone low-power mode) gives 33.3 ms frames with
// almost no work, and lowering the picture there only blurs it for nothing. The fps path stays only as the fallback without GPU time
// (a GPU-bound game shows a low cpuMs), and even then a frame interval locked to the display's own refresh does not count as overload.
// Frames that compiled shaders (ApplyCost.rendered reports them) and the first GRACE seconds after ready are not judged: startup hitches are
// one-off costs that lowering cannot fix, and a step that rebuilds the post chain must not judge its own compile.
//
// The ladder (engine.view.adaptive.steps; docs/plans/done/2026-11-09-quality-ladder.md): the game says what may be lowered and in which order. Auto quality never
// writes a precision point 'gfx.<name>' (those are the player's and the presets'): the module that owns an effect registers a step that moves only its cheap
// parameters (a redraw interval, a bake budget, a draw count, a post effect's uniforms; render/graphics.js autoStep), so taking a step back costs nothing and
// never rebuilds a map, re-bakes GI or recompiles. A step is named '<module>.<name>' (gi.bake) and sits in a group (register's at); the default order is
// the groups' (Unity's Adaptive Performance lowers low-visual-impact scalers first): 'post' (post effects' uniform levels), 'effects' (weather, particles),
// 'lighting' (fog rate, GI bake, AO, light shafts), then the resolution, then 'shadows' (redraw interval and map size: most seen, last). Within a group:
// registration order. Auto runs only in the 'auto' quality mode (the settings module turns render.adaptive off on a fixed preset).
// The module's handle.remove() puts back what the step holds and takes it out of the ladder.
import { GPUTimer } from 'three/webgpu';
import { DEV, warnOnce } from '../base/validate.js';
import { coded, codedError } from '../base/errorHints.js';
import { writeRatio, renderRatio } from './pixelRatio.js';

const GRACE = 1.5;        // s after ready that are not judged (warm-up compiles, first uploads, stream fill)
const WINDOW = 1;         // s of samples per decision
const HEAVY = 0.85;       // cost above this share of the frame budget = overload
const LIGHT = 0.6;        // cost under this share = headroom (raise after RAISE_AFTER windows in a row)
const RAISE_AFTER = 4;
const LOCK_TOL = 0.08;    // intervals within 8 % of the window median count as "clustered"
const MAX_REFRESH_GAP = 36; // ms (~27.8 fps): slower intervals are GPU overload, never a display refresh lock
// a step other than the resolution that comes down again within FLAP s of going up was not affordable: its next raise waits WAIT s, doubled each time.
// Why: the cost with an effect off says nothing about its cost on, so "cheap now" can raise it into the same overload; without this it toggles, and each toggle compiles
const FLAP = 20, WAIT = 15;
const HELD = coded('pixel-conflict', 'engine.view.adaptive.on = true does nothing while pixelSize is on; it comes back with engine.view.setPixelSize(null)');
const STEP_FORMS = "'resolution', a module's registered step by its name ('gi.bake') or { name, down(), up() } (down returns false when it cannot go lower)";
/** The groups a registered step sits in, in the default ladder's order; the resolution comes between 'lighting' and 'shadows' */
const STEP_GROUPS = ['post', 'effects', 'lighting', 'shadows'];

/** Adaptive resolution lowered the render scale and it has not climbed back to its top: describe().render.scale's answer
 * @param {any} e @returns {boolean} */
export function autoLowered(e) {
  const a = e.view.adaptive, cur = renderRatio(e);
  return !!a?.lowered && e._oPixelRatio.on && cur < (a.max ?? cur) - 0.01;
}

/** What the ladder holds lowered now, in one clause, or null: the one report, read by engine.dev.budget.notice() (shot, verify, describe text print it)
 * @param {any} e @returns {string | null} */
export function loweredText(e) {
  const a = e.view.adaptive;
  if (!a) return null;
  // a host that sizes its picture itself (native: the upscaler's preset) gives its own resolution step: it is lowered when that says so
  const hostRes = e.host.canAdaptResolution() ? null : stepOf(e, 'resolution');
  const parts = [...(autoLowered(e) ? [`resolution ${a.max} -> ${Math.round(renderRatio(e) * 100) / 100}`] : []), ...(hostRes?.lowered() ? [hostRes.text?.() ?? 'resolution'] : []), ...[...a.held.values()].map(s => s.text())];
  return parts.length ? `lowered automatically: ${parts.join(', ')} (${a.reason})` : null;
}

/** @param {any} v */
function checkSteps(v) {
  if (v === null) return v;
  const bad = !Array.isArray(v) ? [v] : v.filter(s => !(s === 'resolution' || (typeof s === 'string' && /^[a-zA-Z]\w*\.[\w.]+$/.test(s))
    || (s && typeof s === 'object' && typeof s.name === 'string' && typeof s.down === 'function' && typeof s.up === 'function')));
  if (bad.length) throw codedError('engine-misuse', `engine.view.adaptive.steps: a list (first lowered first) of ${STEP_FORMS}; null = the default ladder; got ${JSON.stringify(bad[0]) ?? String(bad[0])}`);
  const keys = v.map(keyOf), twice = keys.find((k, i) => keys.indexOf(k) !== i);
  if (twice) throw codedError('engine-misuse', `engine.view.adaptive.steps: '${twice}' is listed twice; each step once, in the order it is lowered`);
  return v.slice();
}
const keyOf = s => (typeof s === 'string' ? s : `game.${s.name}`);

/** The game's knob or a module's registered step under key: each notch down is undone by one up() @param {Map<string, any>} held @param {string} key @param {any} s */
function knobStep(held, key, s) {
  return { key, lowered: () => held.has(key), up: () => held.get(key)?.undo(),
    down() {
      if (s.down() === false) return false;
      // step: which object holds these notches, so a new step of the same name never raises with this one's up() (ladder)
      const st = held.get(key) ?? { n: 0, step: s, text: () => (st.n > 1 ? `${s.name} x${st.n}` : s.name), undo: () => { s.up(); if (--st.n <= 0) held.delete(key); } };
      st.n++; held.set(key, st);
      return true;
    } };
}

/**
 * The engine.view.adaptive state object: the public fields (on, target, min, max, base, lowered, from, steps; max follows the shared value render.pixelRatio and base mirrors its base,
 * the device default the settings presets take shares of) plus the
 * controller's own counters. on is an accessor because every reader (the loop's GPU timer, describe, settings) must see false under pixelSize; what was asked for stays and returns with setPixelSize(null).
 * held: what the ladder lowers now besides the resolution, key -> { text, undo }; the resolution needs no entry (renderer ratio against max says it).
 * @param {{ point: any, target: number, max: number, held: () => boolean }} o point: the shared value render.pixelRatio's neighbour render.adaptive (the game's `on` write is its game-layer entry, the player's switch a settings-layer one); held: pixelSize decides the ratio now
 */
export function createAdaptive({ point, target, max, held }) {
  let steps = null;
  /** name -> { step, at }: the modules' own steps (register) */
  const registered = new Map();
  return { get on() { return !!point.value() && !held(); },
    registered,
    /**
     * A module's own step on the ladder until the handle is removed: { name: '<module>.<name>', down(), up() } in group at (STEP_GROUPS: 'post' | 'effects' |
     * 'lighting' come before the resolution, 'shadows' after it). One step per name: a second register of a name replaces the first (its holds are put back by the ladder).
     * @param {{ name: string, down(): boolean | void, up(): void }} step @param {{ at: 'post' | 'effects' | 'lighting' | 'shadows' }} o @returns {{ remove(): void }}
     */
    register(step, { at } = /** @type {any} */ ({})) {
      if (!step || !/^[a-zA-Z]\w*\.[\w.]+$/.test(step.name ?? '') || /^(post|gfx)\./.test(step.name) || typeof step.down !== 'function' || typeof step.up !== 'function')
        throw codedError('engine-misuse', `engine.view.adaptive.register: a step { name: '<module>.<name>', down(), up() } (down returns false at its floor); got ${step?.name ?? String(step)}`);
      if (!STEP_GROUPS.includes(at)) throw codedError('engine-misuse', `engine.view.adaptive.register('${step.name}', { at }): at is the step's group, ${STEP_GROUPS.map(g => `'${g}'`).join(' | ')} (the resolution comes before 'shadows'); got ${String(at)}`);
      const entry = { step, at };
      registered.set(step.name, entry);
      return { remove: () => { if (registered.get(step.name) !== entry) return; registered.delete(step.name); drop(this.held, step.name); } };
    },
    set on(v) { point.take({ owner: 'game', layer: 'game', set: !!v }); if (DEV && v && held()) warnOnce(HELD); },
    get steps() { return steps; }, set steps(v) { steps = checkSteps(v); },
    target, min: 0.6, max, base: max, t: 0, good: 0, cooldown: 0, lowered: false, from: null,
    age: 0, costs: [], gpuCosts: [], gaps: [], refresh: Infinity, reason: null, held: new Map(), raisedAt: {}, wait: {}, notBefore: {}, warned: false };
}

const median = a => { const s = a.slice().sort((x, y) => x - y); return s.length ? s[s.length >> 1] : 0; };

/** The default ladder: the registered steps group by group (STEP_GROUPS), the resolution before 'shadows' @param {any} e */
function defaultSteps(e) {
  const reg = at => [...e.view.adaptive.registered].filter(([, r]) => r.at === at).map(([k]) => k);
  return [...reg('post'), ...reg('effects'), ...reg('lighting'), 'resolution', ...reg('shadows')];
}

/**
 * One step as { key, down(), lowered(), up() }. down() lowers one notch and says whether it did; up() raises one notch. Every lowered step but the
 * resolution keeps an entry in a.held with its undo, so turning the controller off, a step leaving the list or its effect going away puts it back.
 * @param {any} e @param {any} s
 */
function stepOf(e, s) {
  const a = e.view.adaptive, held = a.held, key = keyOf(s), pr = () => renderRatio(e);
  // a host that sizes its picture itself (native: the upscaler's render preset) gives its own resolution step, or none
  if (s === 'resolution' && !e.host.canAdaptResolution()) return { key, ...(e.host.resolutionStep?.() ?? { lowered: () => false, up() {}, down: () => false }) };
  if (s === 'resolution') return { key,
    // a ratio the game wrote with renderer.setPixelRatio is the game's (core/ops/owned.js): this step stands aside, the others still run
    down() {
      const p = pr();
      if (!e._oPixelRatio.on || p <= a.min + 0.01) return false;
      if (!a.lowered) { a.lowered = true; a.from = p; }
      writeRatio(e, Math.max(a.min, +(p - 0.1).toFixed(2)));
      return true;
    },
    lowered: () => e._oPixelRatio.on && pr() < a.max - 0.01,
    up() { writeRatio(e, Math.min(a.max, +(pr() + 0.05).toFixed(2))); } };
  // the game's own knob (view distance, density): it says when it is at its floor
  if (typeof s === 'object') return knobStep(held, key, s);
  // a module's registered step; a name nothing registered (the module is not installed, or a typo) is no step: said once in dev
  const r = a.registered.get(s);
  if (r) return knobStep(held, key, r.step);
  if (DEV) warnOnce(`engine.view.adaptive.steps: '${s}' is not a registered step (installed modules register theirs: ${[...a.registered.keys()].join(', ') || 'none'}); it is skipped`, `adaptive-unknown-${s}`);
  return { key, lowered: () => false, up() {}, down: () => false };
}

/**
 * The steps now, and anything held by a step that left the list, whose effect was removed, or that was replaced by another of that name (an effect or a
 * game step: same key, other object) put back, with the old one's own undo, before the new one lowers anything @param {any} e
 */
function ladder(e) {
  const a = e.view.adaptive, given = a.steps ?? defaultSteps(e), list = given.map(s => stepOf(e, s)), now = new Map(given.map(s => [keyOf(s), s]));
  const stepAt = k => { const s = now.get(k); return typeof s === 'string' ? a.registered.get(s)?.step : s; };
  for (const [k, st] of [...a.held]) if (!now.has(k) || stepAt(k) !== st.step) drop(a.held, k);
  return list;
}

/** Every notch of one held step undone (a game step lowered three times is raised three times) @param {Map<string, any>} held @param {string} k */
function drop(held, k) { while (held.has(k)) held.get(k).undo(); }

/** Put back everything the ladder holds (the controller turned off, pixelSize on). The resolution stays where it is: the settings' renderScale row and setPixelRatio own that write @param {any} e */
function releaseAll(e) { for (const k of [...e.view.adaptive.held.keys()]) drop(e.view.adaptive.held, k); }

/**
 * One frame's sample. dt in s (the requestAnimationFrame interval), cost in ms (max of cpu and gpu), compiled: this frame compiled shaders.
 * gpuMs is the measured time used by this sample, or null when unavailable. An interval alone never justifies lowering resolution.
 */
export function adapt(e, dt, cost, compiled, gpuMs = null) {
  const a = e.view.adaptive, gpuKnown = Number.isFinite(gpuMs) && gpuMs >= 0;
  if (!a.on && a.held.size) releaseAll(e);
  // No quality changes to a parked frame. Never mix samples across owners or a lock.
  if (!a.on || !e.ready || e.draw || e.quality?.pending) {
    a.t = a.good = a.costs.length = a.gpuCosts.length = a.gaps.length = 0;
    return;
  }
  a.age += dt; a.t += dt; a.cooldown -= dt;
  if (!compiled) { a.costs.push(cost); if (gpuKnown) a.gpuCosts.push(gpuMs); a.gaps.push(dt * 1000); }
  if (a.t < WINDOW) return;
  const costs = a.costs, gpu = a.gpuCosts, gaps = a.gaps; a.gpuCosts = []; a.t = 0; a.costs = []; a.gaps = [];
  // the game set renderer.setPixelRatio itself: the resolution step stands aside (core/ops/owned.js); engine.view.manual('pixelRatio', false) resumes it
  e._oPixelRatio.check();
  if (!gaps.length) return;
  const gap = median(gaps), clustered = gaps.filter(g => Math.abs(g - gap) <= gap * LOCK_TOL).length >= gaps.length * 0.7;
  // the fastest steady interval ever seen is the display's refresh (learned during grace too: loading frames are slower, never faster)
  if (clustered) a.refresh = Math.min(a.refresh, gap);
  if (a.age < GRACE) return;
  const c = median(costs), budget = 1000 / a.target;
  const heavy = c > budget * HEAVY;
  const slow = gap > 1000 / Math.max(a.target - 5, a.target * 0.8);   // 5 fps of slack, but never more than a fifth of the target (target 3 would otherwise divide by a negative)
  // locked: the frames wait on the display (steady at its refresh, at least ~30 Hz, work clearly shorter than the interval), not on us
  const locked = clustered && gap <= MAX_REFRESH_GAP && Math.abs(gap - a.refresh) <= a.refresh * LOCK_TOL && c < gap * 0.8;
  const measured = gpu.length > costs.length / 2;
  const gpuBound = measured && median(gpu) >= Math.max(budget * HEAVY, c * .95);
  const overload = heavy || (!measured && !gpuKnown && slow && !locked);
  const steps = ladder(e);
  if (overload) {
    a.good = 0;
    // A long submission or a missing timestamp gives no evidence that fewer pixels will help.
    const s = steps.find(x => (x.key !== 'resolution' || gpuBound) && x.down());
    if (!s) return;
    a.reason = heavy ? `frames cost ${c.toFixed(1)} ms of a ${budget.toFixed(1)} ms budget (target ${a.target} fps)` : `fps ${(1000 / gap).toFixed(0)} is under ${a.target}`;
    a.cooldown = 5;
    // a step that stayed up for 4 x FLAP was affordable after all: its wait starts over
    if (s.key !== 'resolution') { const up = a.age - (a.raisedAt[s.key] ?? -Infinity); if (up < FLAP) { a.wait[s.key] = (a.wait[s.key] ?? WAIT / 2) * 2; a.notBefore[s.key] = a.age + a.wait[s.key]; } else if (up > FLAP * 4) delete a.wait[s.key]; }
    // never silent: the picture changes, and the game or an AI should know why (dev warning once; engine.dev.budget.notice() keeps what is lowered now)
    if (DEV && !a.warned) { a.warned = true; warnOnce(`${loweredText(e)}; adaptive quality lowers engine.view.adaptive.steps in order (resolution down to ${a.min}). Turn off with createEngine({ adaptiveResolution: false }) or engine.view.adaptive.on = false; engine.dev.budget.notice() says what is lowered`); }
  } else if (c < budget * LIGHT && a.cooldown <= 0) {
    // last lowered goes up first; a step that flapped waits its turn, and the ones before it with it
    const s = steps.findLast(x => x.lowered());
    if (!s || a.age < (a.notBefore[s.key] ?? 0)) { a.good = 0; return; }
    if (++a.good >= RAISE_AFTER) { s.up(); a.good = 0; if (s.key !== 'resolution') a.raisedAt[s.key] = a.age; }
  } else a.good = 0;
}

// One scoped query per four calls. An outstanding readback never stalls drawing.
// Removing a handle or losing the context invalidates late results.
function sample(owner, publish) {
  let timer = null, busy = false, n = 0, generation;
  return {
    begin() {
      if (busy || timer || !owner.supported || ++n < 4) return;
      n = 0; generation = owner.generation;
      timer = new GPUTimer(owner.r);
      timer.begin();
    },
    end() {
      if (!timer) return;
      const current = timer, epoch = generation;
      timer = null; busy = true;
      current.end().then(result => {
        if (owner.r && epoch === owner.generation && Number.isFinite(result?.delta)) publish(result.delta);
      }, () => { /* device lost or disposed */ }).finally(() => { busy = false; });
    },
  };
}

export class WebGpuTimer {
  constructor(renderer) {
    this.r = renderer; this.ms = null; this.compute = {}; this.generation = 0;
    this.frame = sample(this, ms => { if (ms > 0) this.ms = ms; });
  }
  get supported() { return !!(this.r?.initialized && this.r.backend?.hasTimestamp); }
  begin() { this.frame.begin(); }
  end() { this.frame.end(); }
  track(node, name = node.name || `compute#${node.id}`) {
    let live = true;
    const timer = sample(this, ms => { if (live) this.compute[name] = Math.round(ms * 1000) / 1000; });
    return {
      ...timer,
      remove: () => { live = false; delete this.compute[name]; },
    };
  }
  reset() { this.generation++; this.ms = null; this.compute = {}; }
  dispose() { this.r = null; this.reset(); }
}
