// engine.wrap: the one entry for changing what a module's public method does without copying the module (docs/plans/done/2026-11-02-gameplay-architecture.md
// §1.1 "set" level, between options and replacing the module):
//   engine.wrap(engine.inventory.Container.prototype, 'change', function (next, id, by, o) { return by > 0 && weight(id) * by > room() ? { ok: false, code: 'full', count: this.count(id) } : next(id, by, o); });   // around: may skip next
//   engine.wrap(engine.flow, 'go', (next, name) => { log(name); return next(name); });                          // before
//   engine.wrap(engine.colliders, 'addBox', (next, ...a) => { const h = next(...a); mark(h); return h; });     // after
// Why one wrapper form (next, ...args) and not separate before / after hooks: before and after are just "call next first or last", and around
// (refuse, change the args, change the result) needs next anyway; one shape is one thing to learn and to show in describe.
// Several wrappers compose: the last one wrapped runs first (outermost) and its next goes to the one wrapped before it, the innermost next is the
// module's own method. Removing any one wrapper (handle.remove()) keeps the others in their order, no matter which was added first.
// The wrapper is installed on the object itself, so every caller of that method goes through it: the game, the module's ops (the op
// inventory.transfer calls engine.inventory.transfer) and other modules alike. It wraps one method, not a behaviour: a rule that must hold for
// every way items enter the bag wraps each api method that can do it (add and transfer), or uses the module's own option (maxWeight).
// Wrap what the contract lists (modules/<m>/contract.js). A name starting with '_' is the module's inside: it works, and dev warns once that it may change.
import { DEV, fmt, warnOnce } from '../base/validate.js';
import { coded, codedError } from '../base/errorHints.js';
import { mountPoint } from '../engine/moduleTypes.js';

const STRINGS = {
  target: 'engine.wrap(target, method, fn): target is an object with the method, such as engine.inventory or engine.flow; got {got}',
  fn: "engine.wrap(target, '{method}', fn): fn must be a function (next, ...args) => ..., e.g. (next, ...a) => next(...a)",
  name: "engine.wrap(target, method, fn): method is a method name, got {method}; public methods: {list}",
  priv: "engine.wrap({name}, '{method}'): '{method}' is the object's inside (leading _), so an engine update may change it without notice. Public methods: {list}",
  missing: "engine.wrap({name}, '{method}'): {name} has no method '{method}'; public methods: {list}",
};

/** Public method names on an object and its prototype chain (for error messages) */
function methodsOf(obj) {
  const out = new Set();
  for (let o = obj; o && o !== Object.prototype; o = Object.getPrototypeOf(o)) {
    for (const k of Object.getOwnPropertyNames(o)) {
      if (k === 'constructor' || k.startsWith('_')) continue;
      const d = Object.getOwnPropertyDescriptor(o, k);
      if (typeof d.value === 'function') out.add(k);
    }
  }
  return [...out].sort();
}

function restore(target, method, slot) {
  slot.list.length = 0;
  if (target[method] !== slot.installed) return;
  if (slot.own) target[method] = slot.base; else delete target[method];
}

export class Wraps {
  /** @internal */
  constructor(engine) { this.engine = engine; /** @internal target -> Map(method -> { own, base, list }) */ this._map = new Map(); }

  /** Name of a target for describe and errors: the engine property that holds it (engine.inventory -> 'inventory') */
  _name(target) {
    const e = this.engine;
    for (const [n, m] of e._modules ?? []) { const [host, key] = mountPoint(e, m); if (host[key] === target) return n; }
    for (const n of ['npcs', 'player']) if (e[n] === target) return n;
    return target.constructor?.name && target.constructor !== Object ? target.constructor.name : 'object';
  }

  /**
   * Wrap a public method: fn(next, ...args) runs instead of it; call next(...args) to run the method (or the wrapper wrapped before this one).
   * Returns a handle { remove() }. owner names who wrapped it in describe().wraps (default 'game').
   * @example engine.wrap(engine.inventory.Container.prototype, 'change', function (next, id, by, o) { if (this !== engine.inventory.of()) return next(id, by, o); return by > 0 && carried() + weightOf(id) * by > 30 ? { ok: false, code: 'full' } : next(id, by, o); }, { owner: 'weight' })
   */
  wrap(target, method, fn, { owner = 'game' } = {}) {
    if (!target || (typeof target !== 'object' && typeof target !== 'function')) throw codedError('wrap-misuse', fmt(STRINGS.target, { got: target === null ? 'null' : typeof target }), TypeError);
    if (typeof fn !== 'function') throw codedError('wrap-misuse', fmt(STRINGS.fn, { method }), TypeError);
    const name = this._name(target);
    if (typeof method !== 'string') throw codedError('wrap-misuse', fmt(STRINGS.name, { method: String(method), list: methodsOf(target).join(', ') }));
    if (DEV && method.startsWith('_')) warnOnce(coded('wrap-misuse', fmt(STRINGS.priv, { name, method, list: methodsOf(target).join(', ') })));
    const slots = this._map.get(target) ?? new Map();
    let slot = slots.get(method);
    // A later assignment supersedes this chain. Its handles must never remove the new one.
    if (slot && target[method] !== slot.installed) {
      slot.list.length = 0;
      slots.delete(method);
      if (!slots.size) this._map.delete(target);
      slot = null;
    }
    if (!slot) {
      if (typeof target[method] !== 'function') throw codedError('wrap-misuse', fmt(STRINGS.missing, { name, method, list: methodsOf(target).join(', ') }));
      // own: did the object itself hold the method (a plain api object) or did it come from the class (put it back by deleting ours)
      slot = { own: Object.prototype.hasOwnProperty.call(target, method), base: target[method], list: [] };
      // one installed function for the whole chain: it reads slot.list each call, so add / remove never re-wraps and order stays the list order
      slot.installed = function wrapped(...args) {
        // snapshot at call start: when a wrapper in the chain remove()s itself or another during the call, splice shifts indexes, and reading slot.list directly would skip or repeat a layer
        const list = slot.list.slice();
        const call = (i, a) => i < 0 ? slot.base.apply(this, a) : list[i].fn.call(this, (...b) => call(i - 1, b), ...a);
        return call(list.length - 1, args);
      };
      target[method] = slot.installed;
      slots.set(method, slot);
      this._map.set(target, slots);
    }
    const entry = { fn, owner };
    slot.list.push(entry);
    return {
      remove: () => {
        const i = slot.list.indexOf(entry);
        if (i < 0) return;
        slot.list.splice(i, 1);
        if (slot.list.length) return;
        // last wrapper gone: put the method back where it lives (own property or the class), no pass-through function left
        restore(target, method, slot);
        slots.delete(method); if (!slots.size) this._map.delete(target);
      },
    };
  }

  /** describe().wraps: { 'Container.change': ['weight', ...] } outermost first; empty object when nothing is wrapped */
  describe() {
    const out = {};
    for (const [target, slots] of this._map) for (const [m, s] of slots) out[`${this._name(target)}.${m}`] = s.list.map(x => x.owner).reverse();
    return out;
  }

  /**
   * @internal Put every wrapped method back (own property restored, a class method un-shadowed), then forget them. Why not just clear the map:
   * the installed pass-through stays on the object and keeps calling the wrappers, so a target that outlives the engine (a game's own object,
   * a module api reused after dispose) would still run them.
   */
  dispose() {
    for (const [target, slots] of this._map) for (const [m, s] of slots) restore(target, m, s);
    this._map.clear();
  }
}
