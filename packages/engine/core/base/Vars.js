// Story state, engine.vars: one table of named values (flags are true / false / text, counters are numbers), saved automatically under the save key vars:
//   engine.vars.set('metBaker');       engine.vars.get('metBaker')       // true
//   engine.vars.change('fish', 2);     engine.vars.get('fish')           // 2   (change: add to a number, from 0)
// Dialogue state.flags and quest conditions all point at this one table. Writes go through the ops guard (dev): outside loading, fixed steps and ops they are reported.
// Loading replaces the contents in place; the values object itself stays the same.

import { DEV } from './validate.js';
import { codedError } from './errorHints.js';

export class Vars {
  constructor(engine) {
    this.engine = engine;
    /** every named value; no prototype: a value named 'constructor' is unset like any other name */
    this.values = Object.create(null);
    engine.saves?.define('vars', {
      atomic: true,
      save: () => ({ values: { ...this.values } }),   // copy: save data must not share objects with the live state
      // a save without `values` (the earlier flags / counters form) is not read: its story state comes back as a new game's, which is empty
      load: d => this.replace(d?.values ?? {}),
    });
  }
  /**
   * Read a value (undefined when never set; a counter that was never changed is undefined too, so `get('fish') ?? 0`)
   * @param {string} key
   */
  get(key) { return this.values[key]; }
  /**
   * Write a value (true when none is given: a flag)
   * @param {string} key @param {any} [value]
   */
  set(key, value = true) {
    DEV && this.engine.ops.guard('vars.set');
    this.values[key] = value;
    if (this.engine.events?.traceSize > 0) this.engine.events.note('var:' + String(key), { code: 'set' });
  }
  /**
   * Add `by` (default 1) to a number value, from 0 when it was never set, and return the new value
   * @param {string} key @param {number} [by] @returns {number}
   */
  change(key, by = 1) {
    DEV && this.engine.ops.guard('vars.change');
    if (!Number.isFinite(by)) throw codedError('engine-misuse', `vars.change('${key}', by): by must be a finite number, got ${String(by)}`);
    const was = this.values[key] ?? 0;
    if (typeof was !== 'number') throw codedError('engine-misuse', `vars.change('${key}', ${by}): '${key}' holds ${JSON.stringify(was)}, not a number. Use vars.set to write it first`);
    const value = (this.values[key] = was + by);
    if (this.engine.events?.traceSize > 0) this.engine.events.note('var:' + String(key), { code: 'change' });
    return value;
  }
  /** @internal Replace wholesale (for loading and net sync) */
  replace(values) {
    DEV && this.engine.ops.guard('vars.replace');
    // same object: already it, skip (clearing first would lose the data). Own keys only, never "__proto__": a save must not swap the prototype
    const o = this.values;
    if (o === values) return;
    for (const k of Object.keys(o)) delete o[k];
    for (const k of Object.keys(values || {})) if (k !== '__proto__') o[k] = values[k];
    if (this.engine.events?.traceSize > 0) this.engine.events.note('vars:replace', { code: 'replace' });
  }
}
