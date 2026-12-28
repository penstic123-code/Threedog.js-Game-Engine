// World record mutations (add / rest / orphans / set / remove): the bodies behind the World methods of the same names. World.js keeps the public
// JSDoc and signatures; these functions take the world as `w` and reach its internals the same way sim.js / views.js / persist.js do.
import { DEV, fmt } from '../../core/base/validate.js';
import { readParams, keysSchema } from '../../core/base/params.js';
import { checkPlain, diff } from './persist.js';
import { putPos, centerOf } from './pos.js';
import { claimId } from '../../core/scene/things.js';
import { codedError } from '../../core/base/errorHints.js';

export const STRINGS = {
  noKind: 'world.add() needs a kind (what sort of thing this is), e.g. world.add({ kind: "crate", position: [0, 0, 0] })',
  dupId: 'world.add(): id "{id}" already exists. Omit id to auto-number; to change an existing record use world.set("{id}", { … })',
  initialId: 'world.add(def, { initial: true }) needs a stable id (saves match content by id), e.g. world.add({ id: "chest_1", kind: "{kind}", … }, { initial: true })',
  noId: 'world.{fn}(): no record with id "{id}" (world.query({ kind }) lists what exists)',
  setKey: 'world.set("{id}", patch): patch must not contain id / kind (they are the identity of the record). To change the kind, remove then add',
};

// { save: false } records never reach a save and are cleared on load, so a mesh on one is harmless. The exception: a kind simulated with worker: true is copied to a thread
const mustBePlain = (w, kind, saved) => saved || !!w._s.sims.get(kind)?.worker;

export function addRecord(w, def, opts) {
  DEV && w.engine.ops?.guard('world.add');
  if (!def?.kind) throw codedError('world-add', STRINGS.noKind);
  if (DEV) { readParams('world.add(def, opts)', keysSchema(['initial', 'save']), opts); if (mustBePlain(w, def.kind, opts?.save !== false)) checkPlain({ ...def, position: undefined }, def.kind); }
  const { id: given, kind } = def, initial = !!opts?.initial;
  if (initial && given == null) throw codedError('world-add', fmt(STRINGS.initialId, { kind }));
  const id = given ?? `${kind}#${++w._seq}`, have = w.records.get(id), rec = recordOf(w, id, def, 'world.add()');
  if (initial) {
    if (!w._base.has(id)) w._base.set(id, structuredClone(rec));
    else if (!have || have.kind === kind) repose(w, have, w._base.get(id), rec);
    if (have) return have;
    claimId(w.engine, id);
    if (w._removed.has(id)) return null;
    return w._insert(w._fromBase(id, w._base.get(id)), true);
  }
  if (have) throw codedError('world-id', fmt(STRINGS.dupId, { id }));
  claimId(w.engine, id);
  if (opts?.save === false) w._unsaved.add(id);
  if (DEV) w._origin.set(id, { spawned: { op: w.engine.ops?.running, tick: w.engine.time.tick } });   // who made it (inspect / pick)
  return w._insert(rec, true);
}

/** The record a def describes: its place copied into { x, y, z } (checked), the rest as written, and the parts that read it satisfied */
function recordOf(w, id, def, where) {
  const { id: _id, kind, position, ...rest } = def, p = { x: 0, y: 0, z: 0 };
  if (position) putPos(where, position, p);
  const rec = { id, kind, position: p, ...rest };
  w._parts.check(rec);
  return rec;
}

/**
 * Content loaded again with another pose for an authored entry (its place moved or turned): the baseline takes the new pose, and so does the live record
 * unless play moved or turned it, because a change the player made stays on top of the content. The presenter sees the new fit and moves model and collision.
 * Only position and rot: they are what a place decides, and a same-id clash on any other field must still reach the caller's check.
 * x and z decide "unmoved": y is settled from the ground when the model is built, so it may differ from the baseline without anyone having moved it.
 * shortcut: a physics body keeps its own place (positionFrom 'view') until the page reloads; teach restBody to teleport if an editor moves such a place live.
 */
function repose(w, have, base, rec) {
  const pose = r => `${r.position.x},${r.position.z},${r.rot}`, sameRot = (a, b) => JSON.stringify(a) === JSON.stringify(b);   // rot may be [x, y, z], and the baseline holds its own copy
  if (pose(base) === pose(rec)) return;
  if (have?.position.x === base.position.x && have.position.z === base.position.z) { Object.assign(have.position, rec.position); w._index(have); }
  if (have && sameRot(have.rot, base.rot)) { if (rec.rot === undefined) delete have.rot; else have.rot = structuredClone(rec.rot); w._touch(have.id); }
  Object.assign(base.position, rec.position);
  if (rec.rot === undefined) delete base.rot; else base.rot = structuredClone(rec.rot);
}

export function restRecord(w, id, position, tolerance) {
  const rec = w.records.get(id), base = w._base.get(id); if (!rec) return false;
  const a = rec.position, b = base?.position;
  const same = !!b && Math.abs(a.x - b.x) <= tolerance && Math.abs(a.y - b.y) <= tolerance && Math.abs(a.z - b.z) <= tolerance;
  if (!same) return false;
  putPos(`world.rest("${id}")`, position, rec.position); w._index(rec);
  base.position = { ...rec.position };
  return true;
}

const GEN_ID = /^([^:/]+):(-?\d+,-?\d+|\*):/;
/** `kind:cx,cz` of a generated id (its cell), or null when the id is not one of a kind gen announced */
function genCellOf(w, id) { const m = GEN_ID.exec(id); return m && w._gen.kinds.has(m[1]) ? `${m[1]}:${m[2]}` : null; }

export function orphanIds(w) {
  const out = [], known = id => w._base.has(id) || w.records.has(id);
  // a generated id (`kind:cx,cz:anchor`, a kind gen announced) counts once its cell ran; a `<level>/<node>` id once that level was shown
  const due = id => {
    const cell = genCellOf(w, id); if (cell) return w._gen.ran.has(cell);
    const i = id.indexOf('/'); return i < 0 || w._levels.has(id.slice(0, i));
  };
  for (const id of w._pending.keys()) if (!known(id) && due(id)) out.push(id);
  for (const id of w._removed) if (!known(id) && due(id)) out.push(id);
  return out;
}

// move writes straight into rec.position when possible. set stages it until the other fields pass validation.
export function commitMove(w, rec, live, to) {
  if (live) {   // A character owns its place. A write that agrees with it is just its record following.
    const p = live.root.position;
    if (p.x !== to.x || p.y !== to.y || p.z !== to.z) live.placeRecord(to);
    to = p;
  }
  if (to !== rec.position) { rec.position.x = to.x; rec.position.y = to.y; rec.position.z = to.z; }
  w._v.placed(rec);
  w._index(rec);
}

export function setRecord(w, id, patch) {
  DEV && w.engine.ops?.guard('world.set');
  const rec = w._need(id, 'set');
  if ('id' in patch || 'kind' in patch) throw codedError('world-add', fmt(STRINGS.setKey, { id }));
  if (DEV && mustBePlain(w, rec.kind, !w._unsaved.has(id))) checkPlain({ ...patch, position: undefined }, id);
  const { position, ...rest } = patch, live = w.engine.control?.characterOf(id);
  w._parts.check({ ...rec, ...rest }, Object.keys(rest));   // before anything is written: a refused part leaves the record as it was
  const owner = position && w._character(rec), to = position && { y: (owner ? owner.root.position : rec.position).y };
  if (position) {
    DEV && w.engine.ops?.guardClientAllowed('world.move');
    putPos(`world.set("${id}")`, position, to);
  }
  // a character owns its rot and scale like its position: told before any field lands, so a refusal writes nothing. Its facing is in its motion: a rot kept here would go stale.
  // Any standing model counts, far too: there is no later build to hand the write to
  if (live) { live.takePose(rest); delete rest.rot; }
  Object.assign(rec, rest);
  if (position) commitMove(w, rec, owner, to);
  w._parts.changed(rec, Object.keys(rest));
  w._touch(id);
  if (w._v.presenters.get(rec.kind)?.show) w._v.dirty = true;
  w._v.stand.sync(rec, true);   // a far version's model name, turn, size or show may have changed
  w.engine.events.emit('world:change', { id, kind: rec.kind, keys: Object.keys(patch) });
  return rec;
}

/** Take a record out of the live tables (model, stand-in, cell, simulation, parts): what remove and release have in common */
function takeOut(w, rec) {
  const id = rec.id;
  w._v.unview(id);
  w._v.stand.unmember(id);
  w._v.stand.unstand(id);   // now, not at the next stand-in scan: a gone record's far version must not stay drawn, nor keep its level's lease
  w._cells.delete(rec);
  w.records.delete(id);
  w._s.removed(id);
  w._unsaved.delete(id);
  w._touch(id);
  w._parts.removed(id);
}

export function removeRecord(w, id) {
  DEV && w.engine.ops?.guard('world.remove');
  const rec = w.records.get(id); if (!rec) return;
  takeOut(w, rec);
  if (w._base.has(id)) w._removed.add(id); else w._origin.delete(id);
  w.engine.events.emit('world:remove', { id, kind: rec.kind });
}

/**
 * Let go of an initial record whose place is not loaded now (a generated cell was unloaded), without recording a removal. What play changed is never lost:
 * a changed record stays (its baseline with it) and so does a tombstone's baseline, unless opts.toPending, which moves the changes to the saved-changes-waiting
 * table (_pending) so the record can go too and the next add picks them up. A record with simulation rules stays as well: far simulation keeps time for it.
 * @returns {boolean} whether the record is gone from the world's tables
 */
export function releaseRecord(w, id, opts) {
  DEV && w.engine.ops?.guard('world.release');
  const base = w._base.get(id); if (!base) return false;
  const rec = w.records.get(id);
  if (!rec) { if (w._removed.has(id)) return false; w._base.delete(id); w._origin.delete(id); return true; }
  const d = diff(rec, base);
  if (!opts?.toPending && (d || w._s.sims.has(rec.kind))) return false;
  if (d) w._pending.set(id, d);
  takeOut(w, rec);
  w._base.delete(id); w._origin.delete(id);
  w.engine.events.emit('world:remove', { id, kind: rec.kind, released: true });   // gone from the world as a removal is, so the modules keyed by id drop their state; the save sees no removal
  return true;
}

/**
 * An initial record's content was made again (a generator changed): the baseline is the new def, the live record takes the new content for every field play did not
 * change, and what play changed stays on top. A changed kind makes the record again under the same id. An id with no baseline is added as a new initial record.
 * @returns {any} the live record, or null when the id is removed (its tombstone stays) or nothing is live
 */
export function rebaseRecord(w, id, def) {
  DEV && w.engine.ops?.guard('world.rebase');
  const old = w._base.get(id);
  if (!old) return addRecord(w, { ...def, id }, { initial: true });
  const next = recordOf(w, id, def, 'world.rebase()'), have = w.records.get(id);
  // y is settled from the ground once the model is built (world.rest moves the baseline with it): only x and z decide whether the generator moved a thing, as repose does
  const same = k => JSON.stringify(old[k]) === JSON.stringify(next[k]);
  const keys = [...new Set([...Object.keys(old), ...Object.keys(next)])].filter(k => k !== 'id' && !same(k));
  if (!keys.length) return have ?? null;
  w._base.set(id, next);
  if (!have) return null;
  const d = diff(have, old), mine = new Set([...Object.keys(d?.set ?? {}), ...(d?.del ?? [])]);
  if (have.kind !== next.kind) {   // another sort of thing: the same id, made again from the new content with play's changes on top
    const rec = structuredClone(next);
    if (d) { Object.assign(rec, d.set); for (const k of d.del ?? []) delete rec[k]; }
    rec.kind = next.kind;
    takeOut(w, have);
    w.engine.events.emit('world:remove', { id, kind: have.kind, released: true });   // id-keyed listeners drop the old kind's state
    return w._insert(rec, true);
  }
  const patch = {}, gone = [];
  for (const k of keys) if (!mine.has(k)) { if (k in next) patch[k] = structuredClone(next[k]); else { patch[k] = undefined; gone.push(k); } }
  if (!Object.keys(patch).length) return have;
  setRecord(w, id, patch);
  for (const k of gone) delete have[k];
  return have;
}

export function queryRecords(w, opts) {
  const { kind, near, radius = 30, where, zone } = opts, out = [];
  const ok = r => (!kind || r.kind === kind) && (zone === undefined || (r.zone ?? null) === zone) && (!where || where(r));
  if (near) {
    w._cells.forEach(centerOf(near), radius, (r, d2) => { if (ok(r)) out.push([d2, r]); });
    return out.sort((a, b) => a[0] - b[0]).map(a => a[1]);
  }
  if (!kind) return [...w.records.values()].filter(ok);
  for (const e of w._s.kinds.get(kind)?.set ?? []) if (ok(e.rec)) out.push(e.rec);   // table grouped by kind: no full scan
  return out;
}
