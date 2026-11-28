// Spatial candidate indexing, world-position caching, and LOS / angle / aim scoring helpers mixed into Interactions.prototype.
import * as THREE from 'three';
import { Cells } from '../../core/stream/cells.js';

export const PICKS = ['nearest', 'facing', 'aim'];
// 'facing': within 60° either side of where the actor faces (wide enough for a gamepad stick, narrow enough that doors behind you stay dark)
const FACING_COS = 0.5;
// 'aim': meters the object may sit off the screen-center ray (an object is a vertical segment from its base up to its prompt height)
const AIM_WIDTH = 0.75;
// index cell edge (m): a few times the usual reach, so a query circle touches one to four cells; a far larger reach still works
const CELL = 8;

const V = new THREE.Vector3();
const W = new THREE.Vector3();
const O = new THREE.Vector3();
const D = new THREE.Vector3();

/** Create the spatial cell index for finite-reach interactions. @internal */
export function createInteractionCells() {
  return new Cells(CELL);
}

export const interactionScan = {
  /** @internal File a new item: unbounded reach in the plain list, else in the cells (a followed one is placed for real on the next refresh) */
  _index(it) {
    this._actions.set(it.action, (this._actions.get(it.action) ?? 0) + 1);
    this._keysDue = true;
    if (it.radius === Infinity) {
      this._wide.add(it);
      return;
    }
    // a fixed one is filed at its position; a followed one at its own xz (_ix), apart from _p, the exact per-pass measurement
    it._en = { id: '#' + it._n, position: it._at === Infinity ? it._p : (it._ix = { x: NaN, z: NaN }), it };
    if (it._at === Infinity) {
      this._cells.put(it._en);
    } else {
      it._mi = this._moving.push(it) - 1;
      this._fresh = 0;
    }
    this._radii.set(it.radius, (this._radii.get(it.radius) ?? 0) + 1);
    if (it.radius > this._maxR) this._maxR = it.radius;
  },

  /** @internal */
  _unindex(it) {
    const a = this._actions.get(it.action) - 1;
    if (a) this._actions.set(it.action, a);
    else this._actions.delete(it.action);
    if (!it._en) {
      this._wide.delete(it);
      return;
    }
    this._cells.delete(it._en);
    it._en = null;
    if (it._at !== Infinity) {
      const m = this._moving;
      const last = m.pop();
      if (last !== it) {
        m[it._mi] = last;
        last._mi = it._mi;   // swap-remove by stored slot
      }
    }
    const n = this._radii.get(it.radius) - 1;
    if (n) {
      this._radii.set(it.radius, n);
    } else {
      this._radii.delete(it.radius);
      if (it.radius === this._maxR) {
        this._maxR = 0;
        for (const r of this._radii.keys()) if (r > this._maxR) this._maxR = r;
      }
    }
  },

  /**
   * @internal Bring followed items' index positions up to date, once per pass. An object straight under the scene root (or loose) whose local x / z are
   * what they were last time has not moved in the index: skipped after two compares (a pickup bobbing up and down costs nothing). Otherwise its world
   * xz is taken (through the parent's matrix when that parent is the root; measured for a nested one, whose ancestors may have moved, every pass) and it
   * is re-filed when its cell changed. Assumes the scene root itself is not moved or tilted (moving the whole scene moves nothing relative to the player).
   */
  _refresh() {
    if (this._fresh === this._pass) return;
    this._fresh = this._pass;
    const m = this._moving;
    for (let i = 0; i < m.length; i++) {
      const it = m[i];
      const o = it.object;
      const par = o.parent;
      const l = o.position;
      const ix = it._ix;
      const flat = o.matrixAutoUpdate && (!par || !par.parent);
      if (flat && par === it._par && l.x === it._lx && l.z === it._lz) continue;
      if (!flat) {
        o.getWorldPosition(V);
        ix.x = V.x;
        ix.z = V.z;
      } else if (!par) {
        ix.x = l.x;
        ix.z = l.z;
      } else {
        const e = par.matrixWorld.elements;
        ix.x = e[0] * l.x + e[4] * l.y + e[8] * l.z + e[12];
        ix.z = e[2] * l.x + e[6] * l.y + e[10] * l.z + e[14];
      }
      it._lx = l.x;
      it._lz = l.z;
      it._par = flat ? par : undefined;   // a nested one is measured again next pass
      this._cells.put(it._en);
    }
  },

  /** @internal Fill _cand with every item that may be within reach of pos (a superset; callers measure each exactly) */
  _gather(pos, action) {
    const C = this._cand;
    const w = this._wide;
    C.length = 0;
    this._refresh();
    if (this._maxR) this._cells.forEach(pos, this._maxR, this._onCell);
    for (const it of w) C.push(it);
    if (action !== undefined) {
      let k = 0;
      for (let i = 0; i < C.length; i++) if (C[i].action === action) C[k++] = C[i];
      C.length = k;
    }
    return C;
  },

  /** The interaction actor would use now for action (any action when omitted), by the pick mode; null if none in range. @internal */
  pick(actor = this.engine.actor, action) {
    // outside a fixed / frame pass (an op from a test or the dev bridge): a pass of its own, so the index is brought up to date for this pick too
    if (!this._pass) {
      this._pass = ++this._passes;
      try {
        return this.pick(actor, action);
      } finally {
        this._pass = 0;
      }
    }
    const e = this.engine;
    const p = e.actorPosition(actor);
    if (!p) return null;
    const pos = W.set(p.x, p.y ?? 0, p.z);
    const mode = this.pickMode;
    if (typeof mode === 'function') return this._custom(mode, actor, pos, action);
    // 'aim' follows the camera, which only the local user looks through; anyone else aims where they face
    const aim = mode === 'aim' && actor === e.actor;
    // the actor's body, for its facing
    const obj = mode === 'nearest' || aim
      ? null
      : actor === 'player' && e.player
        ? e.player.root
        : e.control.characterOf(actor)?.root ?? e.world?.view(actor) ?? null;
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
      if (d >= it.radius || !it.enabled(it.object, { actor })) continue;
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
      if (s < bestS || (best && s === bestS && it._n < best._n)) {
        best = it;
        bestS = s;   // a tie goes to the earlier added (the order a full scan had)
      }
    }
    return best;
  },

  /** @internal An item's world position: cached for the current pass, live outside one (ops run from a test or the dev bridge) */
  _where(it) {
    if (it._at === Infinity) return it._p;
    if (this._pass && it._at === this._pass) return it._p;
    it._at = this._pass;
    return it.object.getWorldPosition(it._p);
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
      if (distance < it.radius && it.enabled(it.object, { actor })) {
        list.push({ id: it.id, object: it.object, action: it.action, label: it.label, distance, _n: it._n });
      }
    }
    if (!list.length) return null;
    list.sort((a, b) => a.distance - b.distance || a._n - b._n);
    for (const c of list) delete c._n;
    const c = fn(list, { engine: this.engine, actor, position: pos, action });
    return c ? this.get(c.id) : null;
  },
};
