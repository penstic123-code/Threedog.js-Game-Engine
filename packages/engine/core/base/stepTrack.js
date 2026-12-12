// Where a tracked thing was one fixed step ago, so zones and pickups judge "was touched" on the segment it travelled, not on the point it ended at.
// A fast mover (120 m/s is 2 m a step) jumps over a thin zone; the segment does not. What does NOT count as travelling, and gives no segment:
//   - a placement (character:placed, which placeAt, world.move and a load all end in): the game said where it is, it did not move through the space between;
//   - a time skip (time:skip): the world moved on without fixed steps, so the thing is judged once, at where it ended;
//   - a step it was not sampled in: its last known spot is stale.
// One tracker per reader (the module that owns the zones / pickups) calls begin() once per fixed step, then segment(key, p) for each thing; asking again in the same step answers the same.
// key: a string id, or an object for a thing without one (a bare position); ids are what character:placed names.

export class StepTrack {
  /** @param {any} engine @param {(h: { remove(): void }) => void} track the owner's disposer registry (ctx.track) */
  constructor(engine, track) {
    this._ids = new Map(); this._objs = new WeakMap();
    this._placed = new Set();   // ids placed since they were last sampled
    this._tick = 0; this._epoch = 0;
    track(engine.events.on('character:placed', ({ character }) => { this._placed.add(character.id); }));
    track(engine.events.on('time:skip', () => { this._epoch++; this._placed.clear(); }));
  }
  /** One fixed step begins (call even when nothing is sampled: a thing not sampled this step has no segment next step) */
  begin() { this._tick++; }
  /**
   * The record of key at p: has = true means it travelled prev -> last this step (prev, last: { x, y, z }); false = a first sighting, placement, skip or missed step, judge the end point only.
   * The record is the tracker's own and is overwritten by the next step: do not keep it.
   * @param {string | object} key @param {{ x: number, y?: number, z: number }} p
   */
  segment(key, p) {
    const map = typeof key === 'string' ? this._ids : this._objs;
    let r = map.get(key);
    if (!r) map.set(key, r = { has: false, prev: { x: 0, y: 0, z: 0 }, last: { x: 0, y: 0, z: 0 }, tick: -1, epoch: this._epoch });
    if (r.tick !== this._tick) {
      const placed = typeof key === 'string' && this._placed.delete(key);
      r.has = r.tick === this._tick - 1 && r.epoch === this._epoch && !placed;
      const a = r.prev, b = r.last; a.x = b.x; a.y = b.y; a.z = b.z;
      b.x = p.x; b.y = p.y ?? 0; b.z = p.z;
      r.tick = this._tick; r.epoch = this._epoch;
    }
    return r;
  }
}
