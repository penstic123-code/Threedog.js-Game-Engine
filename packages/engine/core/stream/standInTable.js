// Member table of far stand-ins, engine.stream.standIns (@internal): everything that has a cheap far version of itself (a stream entry written with `standIn`, a
// world record whose presenter has a model-form `standIn`) registers one member; whoever draws far versions (a merging module, or the world's own single stand-in
// layer when nobody has claimed the table) reads the members and the cells they sit in. The table draws nothing and names no drawer: core/ stays free of them.
// What it owns:
//   members  { model | geometry + material, matrix, near, resident } in grid cells of stream.cellSize (the grid every stream loader shares)
//   cells    each cell holding members is marked 'view' (inside the stream's view range: stand-ins are wanted there) or 'out' (past 1.25 R of every full source:
//            a drawer frees its far geometry), every Stream._update pass that saw the sources move (the same changed() memo as every other loader)
//   claim    one drawer says "I draw the members of this table"; the world layer then stops drawing its own single stand-ins for model-form members (no two drawers)
// A cell far from every source is not loaded by Stream.add / world, so the table is not part of stream.ready: the loading screen and teleports do not wait for it.
import * as THREE from 'three/webgpu';
import { occupiedCells } from './cells.js';
import { codedError } from '../base/errorHints.js';

/**
 * Share of a switch distance by which a stand-in level goes away past where it came: a camera resting on the edge does not flip it every frame. One value for
 * every stand-in switch (the table's cells, the stream's load distance, the world layer's single stand-in), so they agree where "far" starts.
 */
export const NEAR_HYSTERESIS = 0.1;
/** Default distance in meters from the render camera past which a far version replaces the full model (viewDistance metres: the lens counts), unless a member says its own */
const DEFAULT_NEAR = 160;
const KEYS = ['model', 'geometry', 'material', 'made', 'matrix', 'near', 'resident', 'object', 'place'];
const _p = new THREE.Vector3();

/** @internal */
export class StandInTable {
  /** @param {import('./Stream.js').Stream} stream */
  constructor(stream) {
    this.stream = stream;
    /** Where far versions take over, in viewDistance meters; one number for the whole table (members may say their own) */
    this.near = DEFAULT_NEAR;
    this.members = new Set();
    this.cells = new Map();       // 'cx,cz' → { members: Set, state: 'view' | 'out', cx, cz, version }: version rises (table-wide counter) whenever the set or a member's place changes, so a drawer knows its merge is stale
    this.stamp = 0;
    this.owners = new Set();      // claim() holders
    this.fns = new Set();         // onChange listeners
  }
  get size() { return this.members.size; }
  /** Someone draws the members of this table (see the header) */
  get claimed() { return this.owners.size > 0; }

  /**
   * Register one far version.
   * def: { model: name of the model, or geometry + material, or made: () => Mesh[] (meshes its owner has already merged, e.g. gen's cell stand-ins: the drawer takes them as they are, owns and disposes them, and asks again when changed() was called): what is drawn; matrix: Matrix4 of the full thing's place; near: number | () => number, the switch
   * distance (default: the table's); resident: () => 'built' | 'pending' | 'absent' (is the full thing there: built; should be but not yet: pending; deliberately none: absent);
   * place: (out: Matrix4) => Matrix4, optional: the matrix as it is now (a ground that arrived after the member was written), asked by a drawer right before it draws or merges;
   * object: () => the built full thing (an Object3D) or null, what a drawer holds away while it draws the far version instead (only asked of 'built' members) }
   * @returns {{ move(matrix: THREE.Matrix4): void, changed(): void, remove(): void, member: object }}
   */
  add(def) {
    for (const k in def) if (!KEYS.includes(k)) throw codedError('stream-option', `stream.standIns.add(): unknown key '${k}' (known: ${KEYS.join(', ')})`);
    if (typeof def.model !== 'string' && !(def.geometry && def.material) && typeof def.made !== 'function') throw codedError('stream-option', 'stream.standIns.add() needs model (a model name), geometry + material, or made (a function giving meshes)');
    if (!def.matrix?.isMatrix4) throw codedError('stream-option', 'stream.standIns.add() needs matrix: a THREE.Matrix4 (where the full thing stands)');
    if (typeof def.resident !== 'function') throw codedError('stream-option', "stream.standIns.add() needs resident: () => 'built' | 'pending' | 'absent'");
    const m = { ...def, matrix: def.matrix.clone(), cell: null };
    this.members.add(m);
    this._insert(m);
    this._notify();
    return {
      member: m,
      move: matrix => { if (!this.members.has(m)) return; m.matrix.copy(matrix); this._remove(m); this._insert(m); this._notify(); },
      changed: () => { if (!this.members.has(m)) return; if (m.cell) m.cell.version = ++this.stamp; this._notify(); },   // resident() would answer differently in a way a drawer's merge must follow (a member went absent, came back)
      remove: () => { if (!this.members.delete(m)) return; this._remove(m); this._notify(); },
    };
  }
  /** Where the full thing stands now: the member's matrix, brought up to date by its place() when it has one */
  placeOf(m) { return m.place ? m.place(m.matrix) : m.matrix; }
  /**
   * The ground under the box {x0, z0, x1, z1} (metres) changed: every cell with a member that reads the ground in place() is stale, so a drawer merges it again.
   * A member without place() stands where its matrix says and is left alone.
   */
  groundChanged(box) {
    const cs = this.stream.cellSize;
    occupiedCells(this.cells, Math.floor(box.x0 / cs), Math.floor(box.x1 / cs), Math.floor(box.z0 / cs), Math.floor(box.z1 / cs), c => {
      for (const m of c.members) if (m.place) { c.version = ++this.stamp; break; }
    });
    this._notify();
  }
  /** The switch distance of a member */
  nearOf(m) { const n = m.near; return (typeof n === 'function' ? n() : n) ?? this.near; }

  /** One drawer claims the table (returns a handle: release() lets go). Several claims are allowed (a second drawer of another kind of member), the layer yields while any holds */
  claim(owner) {
    const o = { owner };
    this.owners.add(o);
    this._notify();
    return { release: () => { if (this.owners.delete(o)) this._notify(); } };
  }
  /** Listen for changes of members, claims and cell states; returns { remove() } */
  onChange(fn) { this.fns.add(fn); return { remove: () => this.fns.delete(fn) }; }
  /** A member or claim changed: the stream's next pass marks the cells again (stream._dirty), and listeners hear of it */
  _notify() { this.stream._dirty = true; for (const fn of [...this.fns]) fn(); }

  /**
   * Mark the cells by distance to the full sources (called by Stream._update after its change check). A cell is 'view' once any part of it is inside R of a source,
   * and 'out' only past (1 + unload margin) R: in between it keeps its state, so walking along the edge does not flip it (the stream's own unloadFactor, same idea
   * as an entry's unload). `src` are the stream's full sources
   */
  mark(src, R) {
    const cs = this.stream.cellSize, half = cs * Math.SQRT1_2;
    let changed = false;
    for (const c of this.cells.values()) {
      let state = 'out';
      const cx = (c.cx + 0.5) * cs, cz = (c.cz + 0.5) * cs;
      for (const s of src) {
        const d = Math.hypot(cx - s.x, cz - s.z) - half;
        const reach = s.reach(R);
        if (d <= reach) { state = 'view'; break; }
        if (d <= reach * this.stream.unloadFactor) state = c.state;
      }
      if (state !== c.state) { c.state = state; changed = true; }
    }
    if (changed) for (const fn of [...this.fns]) fn();
  }
  /** cellSize changed: put every member into the new grid */
  regrid() { this.cells.clear(); for (const m of this.members) this._insert(m); this.stream._dirty = true; }

  /** Counts for describe() */
  get stats() {
    let view = 0;
    for (const c of this.cells.values()) if (c.state === 'view') view++;
    return { members: this.members.size, cells: this.cells.size, viewCells: view, claimed: this.claimed };
  }
  /** Drop everything (stream disposed) */
  dispose() { this.members.clear(); this.cells.clear(); this.owners.clear(); this.fns.clear(); }

  _insert(m) {
    _p.setFromMatrixPosition(m.matrix);
    const cs = this.stream.cellSize, cx = Math.floor(_p.x / cs), cz = Math.floor(_p.z / cs), key = cx + ',' + cz;
    let c = this.cells.get(key); if (!c) this.cells.set(key, c = { members: new Set(), state: 'out', cx, cz, version: 0 });
    c.members.add(m); m.cell = c; c.version = ++this.stamp;
  }
  _remove(m) {
    const c = m.cell; if (!c) return;
    c.members.delete(m); m.cell = null; c.version = ++this.stamp;
    if (!c.members.size) this.cells.delete(c.cx + ',' + c.cz);
  }
}
