// Module installation and lifecycle (mixed into Engine.prototype): engine.use(...) / engine.has(name) (engine.dev.moduleOrder lists the run order).
// - Ordering: hooks (fixed / frame / afterRender / skip) and session reset steps run by stage (control -> ground -> environment -> gameplay -> effects -> late -> audio), then before/after within a stage, then install order. Cross-stage conflicts and cycles throw at use().
// - Atomic changes: use / unuse / replaces validate the post-change graph via _planChange (moduleSlots.js) before mutating state; a failed install rolls back all modules in the batch and restores any replaced modules (_putBack + module:fresh).
// - Lifecycle & readiness: states are registered -> initializing -> running | failed | disabled | disposed; modules with unavailable required providers are blocked. has(name) checks presence; usable(name) checks running and unblocked.
// - Scoped ownership: install(e, ctx) and init(e, ctx) receive an instance-scoped ctx whose tracked handles, mods, borrows, inputs, control holds, and registrations are removed on unload, rollback, failed init, or dispose; stale async callbacks from an unloaded install are ignored.
// - Dependencies: requires must be satisfied before install; optional may be an array or { module: reason } (warns once in dev at start() if missing); critical modules fail start() on init/block failure.
import { warnOnce, DEV, fmt, closest, syncOnly } from '../base/validate.js';
import { codedError, coded } from '../base/errorHints.js';
import { reportError, removeEach } from '../base/errors.js';
import { catalogSnap, catalogClaim } from '../inspect/catalogClaims.js';
import { readParams } from '../base/params.js';
import { slotMethods, isUseOpts, checkProvides, slotTaken, giversOf, CORE_SLOTS } from './moduleSlots.js';
import { checkType, asModule, mountPoint, mountedValue, hasMounted, unmount } from './moduleTypes.js';
import { builtInSounds } from '../assets/assetManifest.js';

/** Stage -> sort position */
const STAGES = { control: 100, ground: 200, environment: 300, gameplay: 400, effects: 450, late: 500, audio: 510 };
const HOOKS = ['fixed', 'frame', 'afterRender', 'skip'];
const STRINGS = {
  cycle: 'module order forms a cycle: {path} (check before / after on these modules)',
  stage: 'module {name} has stage "{stage}", which is not a stage; available stages: {list}',
  order: 'module {name} sets order, which is not supported; modules do not sort by number. Set stage ({list}) and use before / after within a stage',
  optional: 'optional dependency {dep} of module {name} is not installed: {what} (ignore if not needed; otherwise call engine.use({dep}()))',
  called: 'engine.use received the module function {name} itself; call it: {name}()',
  twice: 'module {name} is already installed; the second engine.use({name}()) is ignored',
  readyHook: 'module {name}: the load-complete hook is named isReady(e) (ready is always a boolean property in the engine); ready(e) will not be called',
  // both ways out: the engine's part of that name, or the game's own provider (requires names a capability, never a particular module)
  needs: "module {name} requires '{dep}', which no installed module provides. Fix: install the engine's part first, engine.use({dep}(), {name}(...)), "
    + "or your own module with provides: ['{dep}'] (then engine.{dep} is your module's API){typo}",
  typo: " (did you mean '{hint}'? installed: {list})",
  clash: 'module name {name} clashes with an existing engine property; pick another name',
  twoGivers: "module {named} is named '{cap}' and module {giver} provides '{cap}', so requires, engine.has and engine.{cap} could each reach a different one. "
    + 'Rule: one name answers to one module. Fix: give one of them another name, or unload {named} first when {giver} takes its place',
  slotClash: "module {name} provides '{slot}', but engine.{slot} is already an engine property, so dependents could not reach it there. Fix: pick another slot name",
  lateInit: 'init of module {name} (installed after start)',
  groundClaim: "module {name} called ctx.ground.provide, but ground is an exclusive capability it did not claim. Fix: add 'ground' to its provides",
  blocked: "module {name} cannot run: it requires '{dep}', and {by} is {state}. It stays off until {by} runs again (engine.explain({ module: '{name}' }) says more)",
  critical: "critical module {name} cannot run: it requires '{dep}', and {by} is {state}. Fix what stopped {by}, or drop critical from {name}",
  conflict: 'module {a} (stage "{sa}") sets {kind}: ["{said}"], but module {b} is in stage "{sb}", which always runs {kind} stage "{sa}" (stage order: {list}); '
    + 'before / after only order modules inside one stage. Fix: give both modules the same stage, or remove {kind}: ["{said}"] from {a}',
  capStage: 'module {a} (stage "{sa}") sets {kind}: ["{said}"], but the provider of \'{said}\' is module {b} in stage "{sb}", so this order cannot hold. Fix: give {b} stage: \'{sa}\', or drop the order from {a}',
};
const LOST = "engine.use(..., { replaces }): this unloads {gone}, and module {name} requires '{dep}', which nothing would provide afterwards. Fix: add provides: ['{dep}'] to the module that takes over, or unload {name} first";
const CTX_OWNER = "ctx.mod('{point}', { owner }) in module {name}: ctx.mod names the module as the owner itself; drop owner (use engine.mod for another owner name)";
const BORROW_HELD = "ctx.borrow in module {name}: '{key}' is already borrowed by module {holder}. A borrow is one holder's temporary use: end that one first, or, when several parties want this value, put it on a shared point (engine.mod)";
const BAD_BORROW = 'ctx.borrow(obj, values) in module {name}: obj is the object to write on and values the properties to write, like ctx.borrow(e.renderer, { toneMapping: THREE.AgXToneMapping }); got {got}';
const BAD_HANDLE = 'ctx.track(handle) in module {name}: handle must have remove(), like the result of engine.events.on / onFixed / time.after; got {got}';
const STALE = 'module {name} registered something after it was unloaded (its async init or a callback resumed after replaces / unload); nothing of it stays. '
  + 'The module installed under that name now is not affected';
const STALE_INIT = 'init of module {name}, which was unloaded before it finished';
const hookCache = new WeakMap();   // module definition -> { fixed, frame, afterRender, skip } hook entries (reused when re-sorting)

/** Every before / after declaration as an ordered pair: first runs before then. said is the name as written, by the module that wrote it. Its own capability orders nothing */
function orderPairs(list) {
  const out = [];
  for (const m of list) for (const kind of ['before', 'after']) for (const said of m[kind] ?? []) for (const o of giversOf(list, said)) {
    if (o !== m || said === m.name) out.push({ m, o, kind, said, first: kind === 'before' ? m : o, then: kind === 'before' ? o : m });
  }
  return out;
}
const rankOf = m => STAGES[m.stage] ?? STAGES.late;

/** Sort modules by stage, before / after and install order (Kahn topological sort; among the ready ones take the earliest stage,
 *  then earliest installed); throws on a cycle. */
function sortModules(list) {
  const idx = new Map(list.map((m, i) => [m.name, i])), byName = new Map(list.map(m => [m.name, m]));
  const succ = new Map(list.map(m => [m.name, new Set()])), indeg = new Map(list.map(m => [m.name, 0]));
  const edge = (a, b) => { if (!idx.has(a) || !idx.has(b) || succ.get(a).has(b)) return; succ.get(a).add(b); indeg.set(b, indeg.get(b) + 1); };
  for (const { first, then } of orderPairs(list)) edge(first.name, then.name);
  const cmp = (a, b) => rankOf(a) - rankOf(b) || idx.get(a.name) - idx.get(b.name);
  const ready = list.filter(m => !indeg.get(m.name)), out = [];
  while (ready.length) {
    ready.sort(cmp);
    const m = ready.shift(); out.push(m);
    for (const n of succ.get(m.name)) { indeg.set(n, indeg.get(n) - 1); if (!indeg.get(n)) ready.push(byName.get(n)); }
  }
  if (out.length === list.length) return out;
  // What is left is on a cycle or behind one: walk edges from any node; revisiting a node closes the cycle
  // First drop, repeatedly, the nodes with no successor still left: those are only blocked behind a cycle (a walk starting there would dead-end
  // on a node without a next step); every node that remains has a successor in the set, so the walk always ends in a real cycle
  const left = new Set(list.filter(m => !out.includes(m)).map(m => m.name)), path = [];
  for (let drop = true; drop;) { drop = false; for (const n of left) if (![...succ.get(n)].some(x => left.has(x))) { left.delete(n); drop = true; } }
  for (let n = left.values().next().value; !path.includes(n); n = [...succ.get(n)].find(x => left.has(x))) path.push(n);
  const cyc = path.slice(path.indexOf([...succ.get(path.at(-1))].find(x => path.includes(x))));
  throw codedError('module-cycle', fmt(STRINGS.cycle, { path: [...cyc, cyc[0]].join(' -> ') }));
}

/** before / after across stages must agree with the stage order (the stage always wins), else the declaration would be silently ignored: throw naming both modules */
function checkStages(list) {
  const stage = m => m.stage ?? 'late', order = Object.keys(STAGES).join(' -> ');
  for (const { m, o, kind, said, first, then } of orderPairs(list)) {
    if (rankOf(first) <= rankOf(then)) continue;
    const v = { a: m.name, sa: stage(m), kind, said, b: o.name, sb: stage(o), list: order };
    throw codedError('module-order', fmt(o.name === said ? STRINGS.conflict : STRINGS.capStage, v));
  }
}

export function acceptInit(e, m, inst, task, ...failure) {
  if (e._isLive(m.name, inst)) return true;
  e.loading._drop?.(task);
  if (failure.length) reportError(e, failure[0], fmt(STALE_INIT, { name: m.name }), { soft: true });
  return false;
}

export const moduleMethods = {
  ...slotMethods,   // provides / replaces (moduleSlots.js)
  /**
   * Install one or more modules in order; dependencies must be installed first; hook order is described at the top of this file.
   * All-or-nothing: the batch is validated first, and if an install() throws, the modules this call installed are removed again.
   * A module installed after start() has its init(e) run at once (a task in engine.loading; an error goes through the error tiers) and gets no hooks
   * until it succeeded:
   * `await engine.loading.wait()` waits for it; engine.explain({ module }) shows where each module is.
   */
  use(...mods) {
    const opts = isUseOpts(mods.at(-1)) ? mods.pop() : null;
    const list = mods.flat(Infinity), gone = this._replaced(list, opts?.replaces);
    this._applyChange(this._planChange(list, gone, { code: 'module-replaces', text: LOST }), gone);
    return this;
  },
  /** @internal A change is finished when queries can trust it: everyone feeding a name these modules answer to (ctx.feeds) has fed the newcomer, so the line after use() reads it whole */
  _feed(plan) {
    const names = new Set(plan.flatMap(m => [m.name, ...(m.provides ?? [])]));
    for (const f of [...(this._feeders ?? [])]) if (names.has(f.name)) f.fn();
  },
  /** @internal carry out a change _planChange accepted: the modules in gone leave, then the plan installs (all or nothing) */
  _applyChange(plan, gone, swapping = plan.length > 0) {
    const done = [], order = [...this._modules.keys()], base = this.session?._checkpointBaseline();
    // replaces: the holder goes first (its tracked handles, its slot, its drawing parts, its dispose), so the newcomer's install sees a free slot. It cannot wait for the
    // newcomer to prove itself: both would claim the slot, the save key, the ops and engine.<name>, so a failure is undone instead (_putBack).
    // Newest first like dispose; removed ends in install order, so each module comes back after what it requires
    const removed = order.filter(n => gone.has(n)).reverse().map(n => this._unuse(n, swapping)).reverse();
    try {
      for (const m of plan) {
        const [host, key] = mountPoint(this, m), prev = mountedValue(host, key), had = hasMounted(host, key), snap = catalogSnap(this);
        done.push({ m, had, prev });   // before install(): what it tracked before throwing is removed too
        this._modInst.set(m.name, { ac: new AbortController(), pendingParts: this.ready && m.init ? [] : null });   // this install's identity: install and init ctx check it, so a stale async init cannot act on a later install
        const ctx = this._modCtx(m);
        this._picture?.installing(m);
        for (const slot of m.provides ?? []) ctx.track(this._slot(slot, m.name).take({ owner: m.name }));   // shared-taken when another module holds it
        const api = asModule(this, m, () => { const r = m.install?.(this, ctx); syncOnly(r, `install() of module ${m.name}`, true); return r; }) ?? m;   // asModule: the type checks know who is installing (moduleTypes.js)
        catalogClaim(this, m.name, snap);   // ops / save parts / describe names it registered show under it in engine.dev.catalog()
        this._modules.set(m.name, m);
        if (m.name) host[key] = api;   // engine.<name>, or engine.gfx.<x> / engine.audio.<x> when the definition says mount (moduleTypes.js)
        // engine.<slot> is the provider's API too, so a module that requires 'inventory' reaches the game's own bag at engine.inventory after
        // a replaces: dependents name the capability, never the module that gives it
        for (const slot of m.provides ?? []) if (slot !== m.name && !CORE_SLOTS.has(slot)) { this[slot] = api; ctx.track(this._aliasSlot(slot, api)); }
        this._modState.set(m.name, m.init ? 'registered' : 'running');
      }
      this._feed(plan);   // inside the try: a provider that cannot take what feeds it fails its install
    } catch (err) {
      for (const { m, had, prev } of done.reverse()) {   // undo in reverse install order, like dispose
        this._teardownModule(m, {
          dispose: this._modules.get(m.name) === m,
          where: `dispose() of module ${m.name} after its install failed`,
          had, prev,
        });
      }
      this._sortHooks();
      if (removed.length) this._putBack(removed, order, base);
      else base?.();
      throw err;
    }
    this._sortHooks();
    if (removed.length && plan.length) this._tellRestored(plan);
  },
  /** @internal Shared teardown for unloading or rolling back a module install */
  _teardownModule(m, { keepSave = false, dispose = true, where, had = false, prev, partGone = false, swapping = false } = {}) {
    const name = m.name;
    if (!keepSave) {
      this._modInst.get(name)?.ac.abort();   // before the token goes: ctx.signal of a rolled-back install
      this._modules.delete(name); this._modState.delete(name); this._modInst.delete(name);
      const [host, key] = mountPoint(this, m);
      unmount(host, key, had, prev);   // put back what was there (an undefined slot stays undefined), never blank it
    }
    this._dropTracked(name);
    if (dispose) try { syncOnly(m.dispose?.(this), `dispose() of module ${name}`, true); } catch (err) { reportError(this, err, where, { soft: true }); }
    if (partGone) this._picture?.partGone(m, swapping);
    if (keepSave) {
      this._modules.delete(name); this._modState.delete(name); this._modInst.delete(name); { const [host, key] = mountPoint(this, m); unmount(host, key, false); }
    }
  },
  /**
   * @internal 'module:fresh' for these fresh modules, after their init: what is fed then lands as it does on a running game, where content.load comes after init
   * (a level's own url would otherwise overtake the pack's level). Nothing in flight tells at once. One replaced again meanwhile is not told about
   */
  _tellRestored(modules) {
    const tell = () => {
      const live = modules.filter(m => this._modules.get(m.name) === m);
      if (live.length && this.phase !== 'disposed') this.events.emit('module:fresh', { modules: live });
    };
    if (this.loading._inits.size) this.loading.wait().then(tell); else tell();
  },
  /**
   * @internal a failed swap leaves the game as it was: the replaced modules install fresh (their old handles already went), their save parts take back their data as a part registered
   * late does (Saves.define), and 'module:fresh' tells whoever fed them, because a fresh install has no definitions, as after a swap that worked: content sections load again (modules/content).
   * What game code defined by hand it defines again on that event. Colliders of the level and of props need no event: they check the holder themselves.
   * @param {any[]} removed  in install order @param {string[]} order  the module names to go back to @param {Function | undefined} base  the new-game state to go back to
   */
  _putBack(removed, order, base) {
    base?.();   // a newcomer's save part may have written over a part of the same key (session._late)
    try { this.use(...removed); } catch (e2) { return reportError(this, e2, 'putting back the module a failed replaces removed', { soft: true }); }
    for (const n of order) { const m = this._modules.get(n); if (!m) continue; this._modules.delete(n); this._modules.set(n, m); }   // hooks of one stage run in install order: same places
    this._sortHooks();
    this._tellRestored(removed);
  },
  // @option dependencies refer to the selected construction services. No synthetic modules.
  _installedService(dep) {
    return typeof dep === 'string' && dep.startsWith('@') && Object.hasOwn(this._services ?? {}, dep.slice(1)) && !!this._services[dep.slice(1)];
  },
  /** @internal validate a batch without touching the engine (so a failure leaves nothing half-installed);
   *  returns the modules to install */
  _planUse(list, gone = new Set()) {
    const names = new Set([...this._modules.keys()].filter(n => !gone.has(n))), plan = [];
    // Plan writes against the actual host. Replacing a name frees its old mount, not every key on that host.
    const mounts = new Map();
    const reserve = (host, key, name) => {
      let keys = mounts.get(host);
      if (!keys) mounts.set(host, keys = new Map());
      if (name && (keys.has(key) ? keys.get(key) : mountedValue(host, key) != null))
        throw codedError('module-name', fmt(STRINGS.clash, { name }));
      keys.set(key, name);
    };
    for (const name of gone) {
      const old = this._modules.get(name);
      if (!old) continue;
      const [host, key] = mountPoint(this, old);
      reserve(host, key, null);
      for (const slot of old.provides ?? []) if (slot !== name && !CORE_SLOTS.has(slot)) reserve(this, slot, null);
    }
    // who holds each exclusive slot after this change: read from the graph, so a clash is refused here, before a replaced module is disposed
    const holders = new Map();
    for (const n of names) for (const s of this._modules.get(n).provides ?? []) holders.set(s, n);
    // requires names a module or a capability: another module's provides (depend on 'inventory', not on whichever module gives it)
    const caps = new Set(names);
    for (const n of names) for (const s of this._modules.get(n).provides ?? []) caps.add(s);
    for (const m of list) {
      if (!m) continue;
      if (typeof m === 'function') throw codedError('module-called', fmt(STRINGS.called, { name: m.name }));
      if (typeof m !== 'object' || typeof m.name !== 'string' || !m.name) {   // a string, a number, {} or an options bag with a misspelt key would otherwise install a module named undefined
        const typo = typeof m === 'object' && Object.keys(m).find(k => closest(k, ['replaces']));
        throw codedError('engine-misuse', `engine.use takes module objects ({ name, ... }) and an options bag { replaces } last; got ${typeof m === 'object' ? `an object with keys { ${Object.keys(m).join(', ')} }` : `${typeof m} ${String(m)}`}${typo ? ` (did you mean replaces instead of ${typo}?)` : ''}`);
      }
      if (names.has(m.name)) { warnOnce(coded('module-name', fmt(STRINGS.twice, { name: m.name }))); continue; }
      // one name, one module: requires, has and engine.<name> read a module name and a provides alike (giversOf), so two modules answering to one name
      // would bind each of them to a different one (and unloading the provider would clear engine.<name> under the other). Both orders, also inside one call
      if (holders.has(m.name)) throw codedError('module-name', fmt(STRINGS.twoGivers, { named: m.name, giver: holders.get(m.name), cap: m.name }));
      if (typeof m.ready === 'function') warnOnce(coded('engine-misuse', fmt(STRINGS.readyHook, { name: m.name })));
      if (m.order != null) throw codedError('module-stage', fmt(STRINGS.order, { name: m.name, list: Object.keys(STAGES).join(', ') }));
      if (m.stage != null && (typeof m.stage !== 'string' || !Object.hasOwn(STAGES, m.stage)))
        throw codedError('module-stage', fmt(STRINGS.stage, { name: m.name, stage: m.stage, list: Object.keys(STAGES).join(', ') }));
      checkType(m);
      for (const dep of m.requires || []) if (!caps.has(dep) && !this._installedService(dep)) {
        if (typeof dep === 'string' && dep.startsWith('@')) {
          const option = dep.slice(1);
          const value = option === 'state' ? '{ files: false, restart: false }' : 'true';
          throw codedError('module-requires', `module ${m.name} requires '${dep}'. Enable the service at startup with { ${option}: ${value} } before engine.use().`);
        }
        const hint = closest(dep, [...caps]);
        throw codedError('module-requires', fmt(STRINGS.needs, { name: m.name, dep, typo: hint ? fmt(STRINGS.typo, { hint, list: [...caps].join(', ') }) : '' }));
      }
      checkProvides(m);
      for (const slot of m.provides ?? []) {
        if (holders.has(slot)) throw slotTaken(slot, holders.get(slot), m.name);
        holders.set(slot, m.name);
        if (slot !== m.name && names.has(slot)) throw codedError('module-name', fmt(STRINGS.twoGivers, { named: slot, giver: m.name, cap: slot }));
        if (slot !== m.name && !gone.has(slot) && !CORE_SLOTS.has(slot) && slot in this && this[slot] !== undefined && !this._slotAlias?.has(slot))
          throw codedError('module-provides', fmt(STRINGS.slotClash, { name: m.name, slot }));
      }
      if (DEV && m.params && m.options) readParams(m.name, m.params, m.options);   // a definition built by hand still gets its options checked
      const [host, key] = mountPoint(this, m);
      if (!host) throw codedError('module-type', `module ${m.name} cannot mount at '${m.mount}': enable the ${m.mount.split('.')[0]} service at startup or omit mount`);
      reserve(host, key, m.name);
      for (const slot of m.provides ?? []) if (slot !== m.name && !CORE_SLOTS.has(slot)) reserve(this, slot, m.name);
      names.add(m.name); caps.add(m.name); for (const s of m.provides ?? []) caps.add(s);
      plan.push(m);
    }
    if (plan.length) {
      const all = [...[...this._modules.values()].filter(m => !gone.has(m.name)), ...plan];
      checkStages(all);
      sortModules(all);   // detect hook cycles before mutation; installation follows the validated dependency order above
    }
    return plan;
  },
  /** @internal after start(): every module whose init has not run and whose providers are up gets it now, in install order */
  _initWaiting() {
    if (!this._initsDone) return;
    const start = [...this._modules.values()].filter(m => m.init && this._modState.get(m.name) === 'registered' && !this._modBlocked.has(m.name));
    for (const m of start) this._lateInit(m);
    if (start.length) this._refreshBlocks();   // what waits on them now reads 'initializing', not 'registered'
  },
  /** @internal init of a module installed after start(): run now, tracked in engine.loading, errors through the error tiers;
   *  its hooks join only after it succeeded */
  _lateInit(m) {
    this._modState.set(m.name, 'initializing');
    const L = this.loading, task = L._begin(m.name, 'module');
    task.phase('build');
    const snap = catalogSnap(this);
    // the instance and its ctx are taken now, not when the microtask runs: by then a same-named module may be installed in its place
    const inst = this._modInst.get(m.name), ctx = this._modCtx(m, inst), live = () => this._isLive(m.name, inst);
    ctx.signal.addEventListener('abort', () => L._drop?.(task), { once: true });
    // live() again when the microtask runs: an unuse in the same turn already disposed it, and an init after dispose would leak what it makes
    const initRun = Promise.resolve()
      .then(() => (live() ? asModule(this, m, () => m.init(this, ctx)) : undefined))
      .then(
        () => {
          if (!acceptInit(this, m, inst, task)) return;
          const undo = this.session?._checkpointBaseline();
          try { for (const publish of inst.pendingParts ?? []) publish(); }
          catch (error) { undo?.(); throw error; }
          inst.pendingParts = null;
          L._done(task);
          catalogClaim(this, m.name, snap);
          this._setModState(m, 'running');
        }).catch(e => {
          // unloaded meanwhile: its handles already went with it, and the state / handles under this name belong to the newcomer now
          if (!acceptInit(this, m, inst, task, e)) return;
          L._fail(task, e);
          this._setModState(m, 'failed');
          this._dropTracked(m.name);
          reportError(this, e, fmt(STRINGS.lateInit, { name: m.name }), { module: m });
        },
      );
    L._track(L._whileInstalled(initRun, ctx.signal));
  },
  /** @internal the one gate for module hooks, the loop's and afterLoad (saveApply.js): registered (init not run yet), initializing, failed, disabled, blocked run none */
  _runsHooks(name) { return this._modState.get(name) === 'running' && !this._modBlocked.has(name); },
  /**
   * @internal One step of the session reset (session.js declares the sequence): every installed module's hook of that name, in moduleOrder, each run like
   * an event listener (Events._call: inside a load an error fails the load, outside it is reported). The gate is the one the listeners these hooks
   * replaced had: a module whose init failed lost its listeners (_dropTracked), so it gets no reset either; one still initializing gets it (it guards itself)
   */
  _resetStep(step, ...args) {
    if (this.events.muted > 0) return;   // an atomic op's rollback puts plain data back and announces nothing (opsAtomic.js): it is no reset either
    for (const name of this._moduleOrder ?? []) {
      const m = this._modules.get(name), st = this._modState.get(name);
      if (typeof m?.[step] !== 'function' || st === 'failed' || st === 'disabled' || st === 'disposed') continue;   // disabled: a picture / ui module switched off after a throw lost its listeners too (errors.js disableModule)
      this.events._call(`${name}.${step}`, () => m[step](this, ...args), []);
    }
  },
  /**
   * @internal may this install (token from engine._modInst) still register? It is the one under its name and not closed. Closed = its signal aborted (_dropTracked:
   * unload, rollback, failed init), set before the cleanup runs, so a late callback and a remove() that calls ctx.track during that cleanup are both refused (design 6.1)
   */
  _isLive(name, inst) { return this._wasRunning(name, inst, false) && !inst.ac.signal.aborted; },
  /** @internal is this the install under its name (and, with running, did it run)? The question a save part asks while its install closes: a module that ran keeps its data on unload */
  _wasRunning(name, inst, running = true) {
    return this.phase !== 'disposed' && inst !== undefined && this._modInst.get(name) === inst && (!running || this._modState.get(name) === 'running');
  },
  /** @internal the ctx install / init receive: track(handle) ties a handle to the module's life (see the top of this file) */
  _modCtx(m, inst = this._modInst.get(m.name)) {
    const name = m.name;
    const stale = () => { if (this._isLive(name, inst)) return false; if (DEV && this.phase !== 'disposed') warnOnce(coded('module-handle', fmt(STALE, { name }))); return true; };
    const spent = () => ({ owner: name, active: false, remove() {}, change: () => false, move: () => false });   // fresh no-op handle per stale call so callers cannot mutate a shared object
    const ifLive = fn => (...a) => (stale() ? spent() : fn(...a));
    const track = h => {
      if (typeof h?.remove !== 'function') throw codedError('module-handle', fmt(BAD_HANDLE, { name, got: String(h) }));
      // a registration from an install that is gone (replaced / unloaded while its async init awaited, or a dispose): filing it under the name would hand it
      // to the newcomer, which would then own a listener it never made; remove it now instead
      if (stale()) { h.remove(); return h; }
      let set = this._modTracked.get(name);
      if (!set) this._modTracked.set(name, set = new Set());
      set.add(h);
      const end = h.remove;
      h.remove = () => { this._modTracked.get(name)?.delete(h); end.call(h); };   // a handle the module removes itself leaves the set, so a module that replaces listeners or definitions often does not pile up dead ones
      this._runtime.release(h);   // the handle is the module's now, not the playthrough's: a module installed in play made it, a quick load must not take it
      if (h._timer && this._modState.get(name) !== 'running') this.session?._keepTimer(h._timer);
      if (this._curModule === m) this._picture?.learn(m);   // the module's own code called this: its file is the part's (core/inspect/pictureWriters.js)
      return h;
    };
    // mod: engine.mod with the module as owner, tracked. Why a ctx verb and not "guess the running module": in an async callback the guess is wrong;
    // and a handle that is not tracked is a weather multiplier still on after the module went
    const mod = ifLive((point, o) => {
      if (o?.owner !== undefined) throw codedError('mod-owner', fmt(CTX_OWNER, { point, name }));
      return track(this.mod(point, { ...o, owner: name }));
    });
    // borrow: write values on an object the module does not own (a renderer setting, scene.fog, the engine dome's visible) and give them back when it goes.
    // Why compare on the way back: a later legal takeover (the game set its own fog meanwhile) must win, so a value goes back only if it is still what this borrow left there.
    // Why read back after writing: a setter may keep something else than it was handed, and that is what "still mine" has to compare with.
    // Why one holder: a borrow is one party's temporary use. Two overlapping ones ended oldest first brought an ended value back, and a value with two parties is what
    // shared points own (engine.mod). A holder whose value the game replaced has lost it, so that property is free again.
    // Why the holder is asked on the way back too, not only the value: a later borrow may write the same value the lost one wrote, and then the value alone cannot tell them apart.
    // Why a batch is undone when a setter throws: no handle exists yet to give the first properties back, so they would stay written with nobody holding them.
    const borrow = ifLive((obj, values) => {
      if (!obj || typeof obj !== 'object' || !values || typeof values !== 'object') throw codedError('module-handle', fmt(BAD_BORROW, { name, got: `${String(obj)}, ${String(values)}` }));
      let lent = this._borrowed.get(obj);
      if (!lent) this._borrowed.set(obj, lent = new Map());
      for (const key of Object.keys(values)) {
        const t = lent.get(key);
        if (t && Object.is(obj[key], t.wrote)) throw codedError('module-handle', fmt(BORROW_HELD, { name, key, holder: t.name }));
      }
      const taken = [];
      // each property on its own: a setter that throws while giving back must not keep the others written, and its holder record goes either way (the list is
      // already emptied, so nothing could clean it later). Returns the first such error, which the caller throws after the rest went back
      const giveBack = () => {
        let failed = null;
        for (const t of taken.splice(0)) {
          try { if (lent.get(t.key) === t && Object.is(obj[t.key], t.wrote)) obj[t.key] = t.was; }
          catch (err) { failed ??= { err }; }
          finally { if (lent.get(t.key) === t) lent.delete(t.key); }
        }
        return failed;
      };
      try { for (const key of Object.keys(values)) { const was = obj[key]; obj[key] = values[key]; const t = { key, was, wrote: obj[key], name }; lent.set(key, t); taken.push(t); } }
      catch (err) {   // the write error stays the primary one; a failure undoing it is reported on its own (soft), not lost
        const undo = giveBack();
        if (undo) reportError(this, undo.err, `giving back a failed borrow of module ${name}`, { soft: true });
        throw err;
      }
      const h = { borrow: true, remove: () => {
        const failed = giveBack();
        if (failed) throw failed.err;
      } };
      return track(h);
    });
    // input: declare actions / bind the keys the game handed the module, owned by the module (removed with it); never a key of its own
    const input = {
      define: ifLive((n, o) => track(this.input.define(n, { ...o, owner: name }))),
      bind: ifLive((n, keys, opts) => track(this.input.bind(n, keys, { owner: name, ...opts }))),
      addTouchButton: ifLive((action, labelKey) => track(this.input.addTouchButton(action, labelKey))),
    };
    // control: engine.control.take with the module as default owner, tracked, so a module that goes (unload, rollback, replaces) hands back every
    // character it was steering. Unlike mod an owner may be given: one module can hold several characters on its own names (one per cutscene run).
    // A hold that ends by itself leaves the tracked set too, so a module taking control often (a cutscene a minute) does not pile up dead handles.
    // Taking the same character again under the same owner replaces the hold, so the stale handle leaves the tracked set as well.
    const held = new Map();   // `${id} ${owner}` -> the live handle
    const control = {
      take: ifLive((who, o = {}) => {
        const h = this.control.take(who, { ...o, owner: o.owner ?? name }), end = h.remove, key = `${h.id} ${h.owner}`;
        const old = held.get(key);
        if (old) this._modTracked.get(name)?.delete(old);
        held.set(key, h);
        h.remove = () => { end(); if (held.get(key) === h) held.delete(key); };
        return track(h);
      }),
      has: (who, owner = name) => this.control.has(who, owner),
    };
    // whileCompiling: a one-time warm-up (a WASM library's first call) run while start() waits for the GPU to compile shaders, when the page's
    // thread is idle anyway (startup.js); after start() it runs at once
    // It checks the install like track does: a warm-up queued by an install that was unloaded before start() ran the queue must not run
    // (it would touch state of an install that is gone), and one asked for by an install that is already stale is not queued at all
    const whileCompiling = fn => {
      if (!this._isLive(name, inst)) return;
      const run = () => { if (this._isLive(name, inst)) fn(); };
      if (this.ready) run(); else this._whileCompiling.push(run);
    };
    // one scope for everything a module registers, so unload, rollback and a failed init all clean up through _dropTracked and none of them needs its own list.
    // Why ctx verbs and not "the module installing now": the callback that registers may run long after install; inst says which install it belongs to
    const own = (kind, id, h) => track(Object.assign(h, { kind, id, owner: name, inst }));
    const owned = (kind, add) => ifLive((id, ...rest) => own(kind, id, add(id, ...rest)));
    // a part keeps its data only when the module ran: a rolled-back or failed install has only half-built state to offer (Saves.define)
    const defineSave = ifLive((key, part) => {
      let h, live = true;
      const publish = () => { if (live) h = this.saves.define(key, part); };
      if (inst.pendingParts) inst.pendingParts.push(publish);
      else publish();
      return own('save', key, { remove: () => { live = false; h?.remove({ keep: this._wasRunning(name, inst) }); } });
    });
    // declared, not just called: _planUse finds a ground conflict from provides before anything installs, which a call inside install() could not give
    const provideGround = ifLive(g => {
      if (!m.provides?.includes('ground')) throw codedError('module-provides', fmt(STRINGS.groundClaim, { name }));
      return own('ground', 'ground', this._provideGround(g));
    });
    // feeds: this module puts data into whoever holds that capability. fn runs when a new holder arrives, before its use() returns, and leaves with this module
    const feeds = ifLive((capability, fn) => {
      const f = { name: capability, fn };
      (this._feeders ??= []).push(f);
      return track({ remove: () => { const i = this._feeders.indexOf(f); if (i >= 0) this._feeders.splice(i, 1); } });   // a handle removed twice must not take the next feeder
    });
    // signal: aborts when this install ends (_dropTracked), the one lifecycle; an async init checks it after each await instead of keeping its own flag
    // commits: a module reaches the commit queue through its ctx; a game outside a module uses engine.nextFixed (engine._commits is internal)
    return { name, signal: inst?.ac.signal, track, mod, borrow, feeds, input, control, whileCompiling, commits: this._commits,
      // rule: a replaceable rule of this module, set by anyone with engine.mod(name, { owner, id?, set }). Not tracked: the point outlives a module that shares it, its entries go with their owners
      // a closed install defines no rule: Stacks.rule would define a point for good under a name a later module may need. It still answers like a rule, with its default
      rule: (n, def, names) => (stale() ? { name: n, value: () => def, decide: (_id, facts) => (typeof def === 'function' ? def(facts, this) : def) } : this.mod.rule(n, def, names)),
      ops: this.ops && { define: owned('op', (n, def) => this.ops.define(n, def)) },
      saves: this.saves && { define: defineSave },
      cameras: {
        add: ifLive((rig, o) => track(this.cameras.add(rig, o))),   // session-scope: track() releases the handle from session scope so the module owns it
        addOwn: ifLive((rig, o) => track(this.cameras.addOwn(rig, o))),
      },
      assets: {
        builtInSounds: ifLive((sounds, opts) => track(builtInSounds(this.assets, sounds, opts))),
      },
      events: {
        on: ifLive((ev, fn) => track(this.events.on(ev, fn))),
      },
      ui: this.ui && {
        define: owned('ui', (n, factory, def) => this.ui.define(n, factory, def)),
        addTitleItem: ifLive((id, def) => track(this.ui.addTitleItem(id, def))),
      },
      stream: this.stream && { addReadyCheck: owned('ready', (n, fn) => this.stream.addReadyCheck(n, fn)) },
      budget: this.dev && { metric: owned('metric', (n, read, o) => this.dev.budget.metric(n, read, o)) },
      things: { addSource: ifLive(src => own('source', name, this._things.addSource(src))), explainWith: ifLive(fn => own('explainer', name, this.explainWith(fn))),
        // the records source replaced its records wholesale (a load): core runs the worldLoad reset step, then tells the game (session.js step 2)
        recordsLoaded: info => { if (stale()) return; this._resetStep('worldLoad', info); this.events.emit('world:load', info); } },
      ground: { provide: provideGround, addColliders: ifLive(fn => own('colliders', name, this.addGroundColliders(fn))) },
    };
  },
  /** @internal remove every handle a module tracked, newest first like dispose; one that throws is reported and the rest still go */
  _dropTracked(name) {
    this._modInst.get(name)?.ac.abort();   // ctx.signal: the install is over (unload, rollback, failed init), async work it started stops
    const set = this._modTracked.get(name);
    if (!set) return;
    this._modTracked.delete(name);
    removeEach(this, [...set].reverse(), `remove() of a handle module ${name} tracked`);
  },
  /** @internal move a module to a new state and refresh the hooks (initializing / failed modules run none) */
  _setModState(m, state) {
    if (this.phase === 'disposed' || this._modState.get(m.name) === state) return;
    this._modState.set(m.name, state);
    this._sortHooks();
  },
  /**
   * Where each module is: 'registered' (init not started yet), 'initializing', 'running', 'failed' (init threw: no hooks), 'disabled' (a picture or ui module that threw while
   * running: switched off, the game goes on), 'blocked' (a provider it requires is not running: no init, no hooks; engine.dev.catalog(name).blockedBy says which) or 'disposed'.
   * @returns {Record<string, string>}
   * @example engine.use(shop()); await engine.loading.wait(); engine.explain({ module: 'shop' }).ok   // true
   */
  /** @internal */
  get moduleStates() {
    return Object.fromEntries([...this._modState].map(([n, s]) => [n, s !== 'failed' && s !== 'disposed' && this._modBlocked.has(n) ? 'blocked' : s]));
  },
  /**
   * Is a module of this name, or a provider of this capability, installed? Installed only: engine.explain({ module: name }) says whether it is running.
   * @param {string} name
   * @example if (!engine.has('inventory')) engine.use(inventory());
   */
  has(name) { return this._installedService(name) || this._modules.has(name) || this._provided(name); },
  /** @internal Can this module or capability be called now? True once it is running: init finished, nothing it requires is down, not disabled after an error. Game code asks engine.explain({ module }) */
  usable(name) {
    if (this._installedService(name)) return true;
    return giversOf([...this._modules.values()], name).some(m => this._modState.get(m.name) === 'running' && !this._modBlocked.has(m.name));
  },
  /** Re-sort the module hooks in the main loop (disabled picture / ui modules are not put back). */
  _sortHooks() {
    const order = sortModules([...this._modules.values()]);
    this._moduleOrder = order.map(m => m.name);
    this._refreshBlocks();
    for (const k of HOOKS) this._hooks[k] = [];
    for (const m of order) {
      if (!this._runsHooks(m.name)) continue;
      let c = hookCache.get(m);
      if (!c) hookCache.set(m, c = {});
      for (const k of HOOKS) if (m[k]) this._hooks[k].push(c[k] ??= { fn: m[k].bind(m), name: m.name, mod: m });
    }
    this._initWaiting();
    this._warnContractGaps();
  },
  /** @internal who is blocked now: derived from the states on every change, so install, unload, replace and a failed init need no rule of their own */
  _refreshBlocks() {
    const mods = [...this._modules.values()], seen = new Map(), blocks = new Map(), dead = new Set();
    const up = m => {
      if (seen.has(m)) return seen.get(m);
      seen.set(m, true);   // a requires cycle does not block itself
      const by = [];
      for (const dep of m.requires ?? []) {
        if (this._installedService(dep)) continue;
        const givers = giversOf(mods, dep);
        if (givers.some(up)) continue;
        const p = givers[0], state = !p ? 'missing' : blocks.has(p.name) ? 'blocked' : this._modState.get(p.name);
        by.push({ requires: dep, module: p?.name ?? null, state });
        if (state === 'failed' || state === 'disabled' || dead.has(p?.name)) { dead.add(m.name); warnOnce(fmt(STRINGS.blocked, { name: m.name, dep, by: p.name, state })); }   // waiting ends by itself; a failure does not, so it is said once
      }
      if (by.length) blocks.set(m.name, by);
      const ok = !by.length && this._modState.get(m.name) === 'running';
      seen.set(m, ok);
      return ok;
    };
    mods.forEach(up);
    this._modBlocked = blocks;
    for (const name of dead) {
      const m = this._modules.get(name), inst = this._modInst.get(name);
      if (!m.critical || this._modFatal.has(inst)) continue;
      this._modFatal.add(inst);
      const b = blocks.get(name)[0], err = codedError('module-critical', fmt(STRINGS.critical, { name, dep: b.requires, by: b.module, state: b.state }));
      if (this._initsDone) reportError(this, err, fmt(STRINGS.lateInit, { name }), { module: m });
      else this.loading._fail(this.loading._begin(name, 'module', { critical: true }), err);   // start() stops on it, like a critical init that threw
    }
  },
  /** Called by start(): warn once in dev when an optional dependency written as { module: 'what is lost' } is not installed. */
  _checkOptional() {
    if (!DEV) return;
    for (const m of this._modules.values()) {
      const opt = m.optional;
      if (!opt || Array.isArray(opt)) continue;
      for (const [dep, what] of Object.entries(opt)) if (!this.has(dep))
        warnOnce(coded('module-requires', fmt(STRINGS.optional, { name: m.name, dep, what })));
    }
  },
};
