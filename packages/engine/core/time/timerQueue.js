// The timer queue of engine.time: one min-heap (core/base/heap.js) per view and kind, ordered by due time, then by the order timers were made.
// Why heaps: a step asks "is anything due" for every view and skip asks "what is due next"; both read the top of a heap instead of scanning
// every timer of the game, and a timer that is removed or re-timed costs O(log n).
// Why per view: due is in that view's own seconds (a slowed channel's clock is not the calendar's), so only timers of one view compare.
// Why two kinds per view: a timer that only counts (a function every) does not decide where time.skip cuts its segments; the rest (after, event timers) do.
// A timer here is { ch, due, fn?, event?, data?, every, dead, name?, seq?, hi? }: seq and hi (the slot in its heap) belong to the queue.
import { Heap } from '../base/heap.js';

const earlier = (a, b) => a.due < b.due || (a.due === b.due && a.seq < b.seq);
/** A function every only counts: time.skip catches it up by arithmetic instead of cutting a segment at each of its turns */
const counts = t => t.every > 0 && !t.event;

export class TimerQueue {
  constructor() { this._h = new Map(); this._seq = 0; this._n = 0; }
  get size() { return this._n; }
  _heap(t, make) {
    const key = counts(t) ? t.ch + '\0count' : t.ch;
    let h = this._h.get(key);
    if (!h && make) this._h.set(key, h = new Heap(earlier));
    return h;
  }
  /** Queue t (a timer that is queued already is left alone) */
  add(t) {
    if (t.hi >= 0 && this._heap(t)?.a[t.hi] === t) return;
    t.seq ??= this._seq++;
    this._heap(t, true).push(t); this._n++;
  }
  /** Take t out (no-op when it is not queued) */
  remove(t) { const h = this._heap(t); if (h?.a[t.hi] === t) { h.remove(t); this._n--; } }
  /** t.due changed: put it back in order */
  retime(t) { const h = this._heap(t); if (h?.a[t.hi] === t) { h.remove(t); h.push(t); } }
  /** Every queued timer, in the order they were made (what a save and a new game's snapshot read) */
  all() { const out = []; for (const h of this._h.values()) out.push(...h.a); return out.sort((a, b) => a.seq - b.seq); }
  clear() { for (const h of this._h.values()) h.clear(); this._h.clear(); this._n = 0; }
  /** Is a timer of view ch due at `at` (in that view's seconds)? */
  anyDue(ch, at) {
    const a = this._h.get(ch)?.top(), b = this._h.get(ch + '\0count')?.top();
    return (a !== undefined && a.due <= at) || (b !== undefined && b.due <= at);
  }
  /** Take out every timer of view ch due at `at`, in due order, into out (a function every is taken out too: the caller puts it back with its next due) */
  takeDue(ch, at, out, includeCounts = true) {
    const mark = out.length;
    for (const key of includeCounts ? [ch, ch + '\0count'] : [ch]) {
      const h = this._h.get(key);
      while (h?.size && h.top().due <= at) { out.push(h.pop()); this._n--; }
    }
    if (out.length - mark > 1) out.sort((a, b) => (earlier(a, b) ? -1 : earlier(b, a) ? 1 : 0));   // Array.sort wants a number: a boolean (earlier alone) never says "before"
  }
  /** The function every of view ch that is due first (undefined when none) */
  topCount(ch) { return this._h.get(ch + '\0count')?.top(); }
  /** Smallest `due` among the timers of view ch that decide a skip segment's end (Infinity when none) */
  nextCut(ch) { return this._h.get(ch)?.top()?.due ?? Infinity; }
  /** Views that have timers (their names) */
  views() { const out = new Set(); for (const k of this._h.keys()) out.add(k.split('\0')[0]); return out; }
}
