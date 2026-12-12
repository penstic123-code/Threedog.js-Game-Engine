// World parts: a record carries a part as a plain-data field named after it (`interact`, `trigger`, `marker`, `pickup`); what the part DOES lives in code, in two places:
// the kind's definition (world.define(kind, { parts: { interact: { onUse } } }): functions cannot be saved) and the part's implementation, which the module that owns
// the part registers once (world.definePart). The field is saved with the record like any other, so a part needs no save format of its own.
// Parts owns who carries a part, so no module keeps its own index or listens to the world's events for it:
//   attach(rec, old)  a record starts to carry the part, its field changed, or a load replaced the records: read it (old = what attach returned before, if any); the return value is
//                     that record's state, kept here (world.partState / partItems), so a module keeps no id map of its own
//   detach(id, state) the record was removed, lost the field (set to undefined / null), or a load or the module's removal took the part off it
//   check(rec, data)  refuses a bad field before anything is written (add / set)
// Each part also has an xz grid of just its carriers (world.partNear): "the pickups near me" does not walk every prop in the world.
// implies: { [other part]: rec => definition | undefined }: a record carrying this part gets that definition for the other part when its kind defines none (pickups: a non-auto
// pickup of any kind has the take prompt, so a kind of the game's own needs no interact part to be taken with the key).
// A record carries the part when its field is set (not null / undefined); with byKind: true a kind that defines the part also makes its records carry it
// without the field, and `field: null` opts one record out. A load replaces every record: all parts detach first, then attach again from the new records.
import { DEV } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { codedError } from '../../core/base/errorHints.js';
import { reportError } from '../../core/base/errors.js';
import { Cells } from '../../core/stream/cells.js';

const IMPL_PARAMS = keysSchema(['check', 'attach', 'detach', 'byKind', 'implies']);

/** @internal */
export class Parts {
  /** @param {import('./World.js').World} w @param {number} cellSize */
  constructor(w, cellSize) {
    this.w = w;
    this.cellSize = cellSize;
    this.impls = new Map();   // part name -> { check?, attach?, detach?, byKind, items: Map<id, { rec, state }>, grid: Cells }
    this.kinds = new Map();   // kind -> { [part name]: def } from world.define
    this.loading = false;     // loadWorld is replacing the records: they are attached together afterwards (reload), not one by one
  }
  define(name, impl) {
    if (typeof impl?.check !== 'function' && typeof impl?.attach !== 'function') throw codedError('world-part', `world.definePart('${name}', { check, attach, detach }): a part needs check(rec, data) or attach(rec) or both`);
    if (DEV) readParams(`world.definePart('${name}')`, IMPL_PARAMS, impl);
    if (this.impls.has(name)) throw codedError('world-part', `world.definePart('${name}'): that part already has an owner. One module implements a part; remove its handle first`);
    const p = { byKind: false, ...impl, items: new Map(), grid: new Cells(this.cellSize) };
    this.impls.set(name, p);
    for (const rec of this.w.records.values()) if (this.carries(name, p, rec)) this._attach(name, p, rec);   // the module came after the records
    if (p.implies) for (const rec of this.w.records.values()) this.changed(rec, [name]);   // the parts it implies may now be carried
    return { remove: () => { if (this.impls.get(name) === p) { this._detachAll(name, p); this.impls.delete(name); } } };
  }
  defineKind(kind, parts) {
    const mine = { ...parts };
    this.kinds.set(kind, mine);
    return { remove: () => { if (this.kinds.get(kind) === mine) this.kinds.delete(kind); } };
  }
  /** Does rec carry the part: the field is set, or (byKind) its kind defines the part and the record did not opt out with null */
  carries(name, p, rec) {
    const d = rec[name];
    return d != null || (p.byKind && d === undefined && this.of(rec.kind, name, rec) != null);
  }
  /** Let the part's owner refuse a record at add / set: throws what its check throws. names = the fields that were just written (all part fields of rec when omitted) */
  check(rec, names) {
    for (const [name, impl] of this.impls) if (impl.check && rec[name] != null && (!names || names.includes(name))) impl.check(rec, rec[name]);
  }
  /** The definition of a part for a kind (functions), or for rec's kind with what another part it carries implies; undefined when there is none */
  of(kind, name, rec) {
    const def = this.kinds.get(kind)?.[name];
    if (def !== undefined || !rec) return def;
    for (const [other, q] of this.impls) if (q.implies?.[name] && rec[other] != null) { const d = q.implies[name](rec); if (d !== undefined) return d; }
    return undefined;
  }

  _attach(name, p, rec) {
    const old = p.items.get(rec.id)?.state, state = p.attach ? p.attach(rec, old) : undefined;
    p.items.set(rec.id, { rec, state: state ?? old });
    p.grid.put(rec);
  }
  _detach(name, p, id) {
    const it = p.items.get(id); if (!it) return;
    p.items.delete(id); p.grid.delete(it.rec);
    // a part's detach that throws (a trigger's onExit) is reported and does not stop the record's removal or the other parts' detach, as in _detachAll
    try { p.detach?.(id, it.state); } catch (err) { reportError(this.w.engine, err, `world part '${name}' detach`); }
  }
  _detachAll(name, p) {
    const all = [...p.items];
    p.items.clear(); p.grid.clear();
    for (const [id, it] of all) try { p.detach?.(id, it.state); } catch (err) { reportError(this.w.engine, err, `world part '${name}' detach`); }
  }

  /** A record entered the table (world.add, a restored removal, a load's insert): attach every part it carries */
  added(rec) {
    if (this.loading) return;
    for (const [name, p] of this.impls) if (this.carries(name, p, rec)) this._attach(name, p, rec);
  }
  /** Fields were written (world.set): read again the parts among them that the record carries, detach the ones it no longer carries */
  changed(rec, keys) {
    for (const [name, p] of this.impls) {
      if (!keys.includes(name) && !this._impliedBy(name, keys)) continue;
      if (this.carries(name, p, rec)) this._attach(name, p, rec);
      else this._detach(name, p, rec.id);
    }
  }
  _impliedBy(name, keys) {
    for (const [other, q] of this.impls) if (q.implies?.[name] && keys.includes(other)) return true;
    return false;
  }
  /** The record moved: its place in each part's grid follows */
  moved(rec) {
    if (this.loading) return;
    for (const p of this.impls.values()) if (p.items.has(rec.id)) p.grid.put(rec);
  }
  /** The record is gone */
  removed(id) {
    for (const [name, p] of this.impls) this._detach(name, p, id);
  }
  /** loadWorld replaced every record: take every part off its old carriers (an occupied trigger zone exits first), then attach from the new records */
  reload() {
    for (const [name, p] of this.impls) this._detachAll(name, p);
    for (const rec of this.w.records.values()) for (const [name, p] of this.impls) if (this.carries(name, p, rec)) this._attach(name, p, rec);
  }
}
