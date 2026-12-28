// The history of engine.ops: preallocated ring entries, with a shallow snapshot of flat op arguments.
// Entry: { seq, tick, phase, name, args, source, actor, ok, code, depth, count }. Ops keeps the ring fields (_ring, _head, _len, _seq); these functions work on them.

/** A fresh ring of n empty entries @param {number} n */
export const newRing = n => Array.from({ length: Math.max(1, n | 0) }, () => ({ seq: 0, tick: 0, phase: 'between', name: '', args: null, source: '', actor: '', ok: false, code: null, depth: 0, count: 1 }));

const snapshot = args => args && typeof args === 'object' ? (Array.isArray(args) ? args.slice() : { ...args }) : args;
// Compare flat argument data. Nested values are deliberately not traversed or serialized.
function sameArgs(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object' || Array.isArray(a) || Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && Object.is(a[k], b[k]));
}

/** Write an entry in place. Only consecutive equivalent failures share a count. */
export function logEntry(ops, name, args, ctx, ok, code, depth) {
  const n = ops._ring.length, last = ops._len ? ops._ring[(ops._head - 1 + n) % n] : null;
  const phase = ops.engine._inFixed ? 'fixed' : 'between';
  if (!ok && last && !last.ok && last.name === name && last.code === code && last.actor === ctx.actor &&
      last.phase === phase && last.depth === depth && last.source === ctx.source && sameArgs(last.args, args)) {
    last.count++; last.tick = ctx.tick; return last;
  }
  const h = ops._ring[ops._head];
  h.seq = ++ops._seq; h.tick = ctx.tick; h.phase = phase; h.name = name; h.args = snapshot(args);
  h.source = ctx.source; h.actor = ctx.actor; h.ok = ok; h.code = code; h.depth = depth; h.count = 1;
  ops._head = (ops._head + 1) % n;
  if (ops._len < n) ops._len++;
  return h;
}

/** Copies of the kept entries, old to new, optionally of one op */
export function recentEntries(ops, name) {
  const out = [], n = ops._ring.length;
  for (let i = 0; i < ops._len; i++) {
    const h = ops._ring[(ops._head - ops._len + i + n) % n];
    if (!name || h.name === name) out.push({ ...h, args: snapshot(h.args) });
  }
  return out;
}
