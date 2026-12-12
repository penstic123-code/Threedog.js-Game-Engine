// Candidates and scoring for Interactions (mixed into Interactions.prototype): the item a record makes, and the
// pick (spatial query through the part's own grid, LOS / angle / aim scoring).
import * as THREE from 'three/webgpu';

export const PICKS = ['nearest', 'facing', 'aim'];
// 'facing': within 60° either side of where the actor faces (wide enough for a gamepad stick, narrow enough that doors behind you stay dark)
const FACING_COS = 0.5;
// 'aim': meters the object may sit off the screen-center ray (an object is a vertical segment from its base up to its prompt height)
const AIM_WIDTH = 0.75;

const W = new THREE.Vector3();
const O = new THREE.Vector3();
const D = new THREE.Vector3();
const Q = new THREE.Vector3();
const NONE = Object.freeze({});

// a plain-value part setting of the kind may be a function of the record (a door's reach by its size)
const fromDef = (def, k, rec) => { const x = def?.[k]; return typeof x === 'function' ? x(rec) : x; };

/**
 * One usable record, read fresh from the record and its kind's part definition (nothing is cached: a state change on the record is the only way to change one).
 * @internal
 */
class Item {
  constructor(i, rec, o, def) {
    this.i = i;
    this.rec = rec;
    this.id = rec.id;
    this.o = o;
    this.def = def;
    const set = k => o[k] ?? fromDef(def, k, rec);
    const radius = set('radius') ?? i.radius;
    this.radius = radius === 'any' ? Infinity : radius;
    this.action = set('action') ?? i.action;
    this.height = set('height');
    this.hold = set('hold') ?? 0;
    this.approach = !!set('approach');
    this.once = !!set('once');
  }
  /** The prompt text: the record's own label, else the kind's (text or rec => text), else the record's name */
  label(actor) {
    const l = this.o.label ?? this.def?.label;
    return (typeof l === 'function' ? l(this.rec, { actor }) : l) ?? this.rec.name ?? '';
  }
  /** A used once record is simply not enabled: pick, the hold, describe and the op's can all ask, so none of them needs a rule of its own */
  enabled(actor) {
    if (this.once && (this.o.spent || this.i._waiting.has(this.id))) return false;
    return this.def?.enabled ? !!this.def.enabled(this.rec, { actor }) : true;
  }
  onUse(actor) { return this.def?.onUse?.(this.rec, { actor }); }
}

export const interactionScan = {
  /** @internal The item a record makes, or null when it does not carry the part: its `interact` field, or its kind defining the part (interact: null opts out) */
  _item(rec) {
    if (!rec || rec.interact === null) return null;
    const def = this.engine.world.partOf(rec.kind, 'interact', rec);
    return rec.interact === undefined && !def ? null : new Item(this, rec, rec.interact ?? NONE, def);
  },

  /** @internal What the set implies, read again when it changed: the actions in use, the unbounded records, the largest finite reach (the query radius) */
  _derive() {
    if (!this._dirty) return;
    this._dirty = false;
    const w = this.engine.world;
    this._actions.clear();
    this._wide.clear();
    this._maxR = 0;
    for (const { rec } of w.partItems('interact').values()) {
      const it = this._item(rec);
      if (!it) continue;
      this._actions.set(it.action, (this._actions.get(it.action) ?? 0) + 1);
      if (it.radius === Infinity) this._wide.add(it.id);
      else if (it.radius > this._maxR) this._maxR = it.radius;
    }
    this._keysDue = true;
  },

  /** @internal Fill _cand with every item that may be within reach of pos (a superset; callers measure each exactly) */
  _gather(pos, action) {
    const C = this._cand;
    const w = this.engine.world;
    C.length = 0;
    if (this._maxR) w.partNear('interact', pos, this._maxR, this._onRec);
    for (const id of this._wide) {
      const it = this._item(w.get(id));
      if (it) C.push(it);
    }
    let k = 0;
    for (let i = 0; i < C.length; i++) if (w.inZone(C[i].rec) && (action === undefined || C[i].action === action)) C[k++] = C[i];
    C.length = k;
    return C;
  },

  /** The interaction actor would use now for action (any action when omitted), by the pick mode; null if none in range. @internal */
  pick(actor = this.engine.players.localId, action) {
    this._derive();   // the set may have changed since the last step (an op from a test or the dev bridge picks outside a pass)
    const e = this.engine;
    const p = e.control.position(actor);
    if (!p) return null;
    const pos = W.set(p.x, p.y ?? 0, p.z);
    const mode = this.pickMode;
    if (typeof mode === 'function') return this._custom(mode, actor, pos, action);
    // 'aim' follows the camera, which only the local user looks through; anyone else aims where they face
    const aim = mode === 'aim' && actor === e.players.localId;
    // the actor's body, for its facing
    const at = e.players.get(actor)?.body ?? actor;
    const obj = mode === 'nearest' || aim ? null : e.control.characterOf(at)?.root ?? e.world?.view(at) ?? null;
    if (obj) {
      obj.getWorldDirection(D);
      D.y = 0;
      D.normalize();
    }
    if (aim) {
      e.camera.getWorldPosition(O);
      e.camera.getWorldDirection(D);
    }
    let best = null;
    let bestS = Infinity;
    const C = this._gather(pos, action);
    for (let i = 0; i < C.length; i++) {
      const it = C[i];
      const q = this._where(it);
      const d = q.distanceTo(pos);
      if (d >= it.radius || !it.enabled(actor)) continue;
      let s = d;
      if (aim) {
        s = this._offRay(q, it.height ?? this.promptHeight);
      } else if (obj && d > 0.5 && Math.hypot(q.x - pos.x, q.z - pos.z) > 1e-6) {
        // standing on top of it (also straight above or below: no horizontal direction to compare) counts as facing it
        const horiz = Math.hypot(q.x - pos.x, q.z - pos.z);
        const c = ((q.x - pos.x) * D.x + (q.z - pos.z) * D.z) / horiz;
        if (c < FACING_COS) continue;
        s = d / it.radius + (1 - c);   // mostly "straight ahead", then "closer"
      }
      if (s < bestS || (best && s === bestS && it.id < best.id)) {
        best = it;
        bestS = s;   // a tie goes to the smaller id
      }
    }
    return best;
  },

  /** @internal Where an item stands: its record's position (the record is the authority for where a thing is). Valid until the next call */
  _where(it) {
    return Q.copy(it.rec.position);
  },

  /** @internal 'aim': meters from the camera ray (O, D) to the object's vertical segment; Infinity when behind the camera or too far off */
  _offRay(q, h) {
    const t = (q.x - O.x) * D.x + (q.y - O.y) * D.y + (q.z - O.z) * D.z;
    if (t <= 0) return Infinity;
    const rx = O.x + D.x * t;
    const ry = O.y + D.y * t;
    const rz = O.z + D.z * t;
    const off = Math.hypot(rx - q.x, ry - Math.min(Math.max(ry, q.y), q.y + h), rz - q.z);
    return off <= AIM_WIDTH ? off : Infinity;
  },

  /** @internal A game's pick function gets the enabled ones in range, nearest first */
  _custom(fn, actor, pos, action) {
    const list = [];
    const C = this._gather(pos, action);
    for (let i = 0; i < C.length; i++) {
      const it = C[i];
      const distance = this._where(it).distanceTo(pos);
      if (distance < it.radius && it.enabled(actor)) list.push({ id: it.id, record: it.rec, action: it.action, label: it.label(actor), distance });
    }
    if (!list.length) return null;
    list.sort((a, b) => a.distance - b.distance || (a.id < b.id ? -1 : 1));
    const c = fn(list, { engine: this.engine, actor, position: pos, action });
    return c ? this._item(this.engine.world.get(c.id)) : null;
  },
};
