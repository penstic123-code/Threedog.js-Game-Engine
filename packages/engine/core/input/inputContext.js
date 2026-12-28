import { codedError } from '../base/errorHints.js';
// Input contexts. Like Unity Action Maps: a stack of named groups of actions. The top context shadows lower ones that bind the same key;
// an opaque context (the default) blocks everything below it, a `pass` context lets unrelated actions through. Menus, dialogue, cutscenes and
// full-screen UI push an opaque context instead of "locking input", so there is one mechanism, not two.
// Changes take effect at the start of the next fixed step (before the input snapshot), so a key pressed in step N never acts in both the old and the new context.

/** The base context: walking around (the common names: walk, vehicle, dialog, menu, cutscene; a game may add its own) */
export const BASE_CONTEXT = 'walk';

/** @internal */
export function initContexts(input) {
  input._stack = [{ name: BASE_CONTEXT, pass: true }];
  input._pendingCtx = [];
  input._readable = null;   // reader (null = engine.input, or a seat) -> action -> readable? Rebuilt lazily after a switch / define / rebind
  input._muted = new Set(); // keys cleared by a switch: ignored until physically released (keyboard auto-repeat must not revive them)
}

/** @internal */
export function pushContext(input, name, { pass = false, owner = name } = {}) {
  // owner: who pushed it (describe().holds.input, runState.blockedBy), so "why can't I move" names a system, not only a context
  if (typeof owner !== 'string' || !owner) throw codedError('input-owner', `input.push('${name}', { owner }): owner must be a non-empty string, e.g. input.push('${name}', { owner: 'shop-menu' })`, TypeError);
  const entry = { name, pass, owner };
  let gone = false;
  input._pendingCtx.push({ add: entry });
  return {
    name,
    /** Pop this context (safe to call twice) */
    remove() { if (!gone) { gone = true; input.engine._runtime?.release(this); input._pendingCtx.push({ del: entry }); } },
  };
}

/** The keys an action counts on for this reader: a seat's own (seat._keysOf), the game's bindings for engine.input itself (the default seat) */
const keysFor = (input, seat) => seat ? n => seat._keysOf(n) : n => input.keysOf(n);

/** context name -> the keys its actions bind, as one reader (engine.input or a seat) sees them: a seat's keys shadow only its own */
function keyIndex(input, keysOf) {
  const idx = new Map();
  for (const [n, a] of input.actions) { const c = a.context || BASE_CONTEXT; let s = idx.get(c); if (!s) idx.set(c, s = new Set()); for (const k of keysOf(n)) s.add(k); }
  return idx;
}
/**
 * Every reason an action cannot be read on this stack, walked from the top down to the action's own context: an opaque context above it (its name),
 * a pass-through context above it that binds one of its keys ('shadowed-by:<context>'); or, alone, its own context not on the stack ('context-off:<context>').
 * [] = readable. The one walk behind readableMap, input.blockedBy and describe().holds, so "can it be read" and "why not" never disagree @internal
 */
export function blockers(input, name, stack = input._stack, seat = null, shadows = keyIndex(input, keysFor(input, seat))) {
  const ctx = input.actions.get(name)?.context || BASE_CONTEXT, keys = keysFor(input, seat)(name), out = [];
  let at = stack.length - 1;
  while (at >= 0 && stack[at].name !== ctx) at--;
  // its context is off: nothing is "above" it, and pushing it would put it on top, so that is the one cause (a closed menu's action under a walk key)
  if (at < 0) return [`context-off:${ctx}`];
  for (let i = stack.length - 1; i > at; i--) {
    const c = stack[i], shadow = shadows.get(c.name);
    if (!c.pass) out.push(c.name);
    else if (shadow && keys.some(k => shadow.has(k))) out.push(`shadowed-by:${c.name}`);
  }
  return out;
}

/** Which actions this reader (engine.input, or a seat with its own keys) can currently read (no blocker on the applied stack); cached per reader until a switch / define / rebind @internal */
export function readableMap(input, seat = null) {
  const cache = input._readable ??= new Map();
  let m = cache.get(seat);
  if (m) return m;
  m = new Map();
  const shadows = keyIndex(input, keysFor(input, seat));
  for (const name of input.actions.keys()) m.set(name, !blockers(input, name, input._stack, seat, shadows).length);
  cache.set(seat, m);
  return m;
}

/** Queued pushes and removes played onto a stack @internal */
function playQueue(q, stack) {
  for (const op of q) {
    if (op.add) stack.push(op.add);
    else { const i = stack.indexOf(op.del); if (i > 0) stack.splice(i, 1); }
  }
  return stack;
}

/** The stack as the next fixed step will leave it: what reports read, because a halted page may wait long for that step @internal */
export function settledStack(input) { return playQueue(input._pendingCtx, input._stack.slice()); }

/** Apply queued push/remove at the start of a fixed step; held keys of newly blocked actions are cleared (a key stays dead until released) @internal */
export function applyContexts(input) {
  const q = input._pendingCtx;
  if (!q.length) return;
  const readers = [null, ...input.seats].map(seat => ({ seat, before: readableMap(input, seat) }));
  playQueue(q, input._stack);
  q.length = 0;
  input._readable = null;
  for (const { seat, before } of readers) {
    const after = readableMap(input, seat), keysOf = keysFor(input, seat);
    for (const [name, was] of before) {
      if (!was || after.get(name)) continue;
      for (const k of keysOf(name)) {
        input._accP.delete(k); input._accR.delete(k);   // same-frame tap (down + up) must not carry into the new context either
        if (!input.keys.has(k)) continue;   // even if another action on this key becomes readable: it needs a fresh press (F that boards must not also exit); only a held key is muted until keyup
        input.keys.delete(k); input._muted.add(k);
      }
    }
  }
  input.engine.events.emit('input:context', { stack: input._stack.map(c => c.name) });
}
