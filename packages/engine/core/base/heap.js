// Binary min-heap of objects: the one priority queue of core (engine.jobs orders its work with it, engine.time its timers).
// `before(a, b)` says a comes out first. Each item remembers its slot in `item.hi`, so remove(item) is O(log n) instead of a scan: a
// timer removed by name or by its handle must not cost a walk over every timer of the game. An item sits in one heap at a time.
export class Heap {
  /** @param {(a: any, b: any) => boolean} before */
  constructor(before) { this.a = []; this.before = before; }
  get size() { return this.a.length; }
  /** The item that comes out first (undefined when empty) */
  top() { return this.a[0]; }
  push(x) { x.hi = this.a.length; this.a.push(x); this._up(x.hi); }
  /** Take the first item out */
  pop() { const x = this.a[0]; if (x) this.remove(x); return x; }
  /** Take x out wherever it is (no-op when it is not in this heap) */
  remove(x) {
    const a = this.a, i = x.hi;
    if (a[i] !== x) return;
    const last = a.pop(); x.hi = -1;
    if (i === a.length) return;
    a[i] = last; last.hi = i;
    this._down(i); this._up(last.hi);
  }
  clear() { for (const x of this.a) x.hi = -1; this.a.length = 0; }
  _up(i) {
    const a = this.a, b = this.before;
    while (i > 0) { const p = (i - 1) >> 1; if (!b(a[i], a[p])) break; this._swap(i, p); i = p; }
  }
  _down(i) {
    const a = this.a, b = this.before, n = a.length;
    for (;;) {
      const l = 2 * i + 1, r = l + 1;
      let m = i;
      if (l < n && b(a[l], a[m])) m = l;
      if (r < n && b(a[r], a[m])) m = r;
      if (m === i) return;
      this._swap(i, m); i = m;
    }
  }
  _swap(i, j) { const a = this.a, x = a[i]; a[i] = a[j]; a[j] = x; a[i].hi = i; a[j].hi = j; }
}
