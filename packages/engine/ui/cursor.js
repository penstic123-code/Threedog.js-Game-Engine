// UI choice cursor. Split out of Focus.js: which control of the top focus entry is selected, moved by the menu keys (uiUp / uiDown / uiLeft /
// Layer: core (no DOM).
// uiRight, the gamepad d-pad, the left stick) and pressed by confirm. Why one cursor in the focus stack and not one per window: only the top entry
// takes keys (the same rule as the back key), so a dialogue over an open inventory moves its choices, never the slots underneath, and a game's own window
// gets gamepad navigation by pushing with nav instead of writing its own key loop.
// Two kinds of nav (the entry's nav option):
//   a function () => element | null   the controls inside that element, in screen layout: up / down / left / right go to the nearest control
//                                      that way, so lists, grids and settings rows all work without declaring columns. Reading elements is the
//                                      browser side's job (ui/domCursor.js, reached as engine.ui.cursor); this file only decides which key does what
//   { count(), confirm(i), moved?(i) } a list the owner draws itself (dialogue choices handed to a replaceable UI part): any direction steps by one
// Picture: the DOM kind adds the class is-cursor to the selected control (style it in ui.css); a list owner draws its own (dialogue: view.selected).
const DIRS = { uiUp: [0, -1], uiDown: [0, 1], uiLeft: [-1, 0], uiRight: [1, 0] };
const STICK = 0.5, REPEAT_FIRST = 0.4, REPEAT = 0.15;   // stick: half tilt counts, held it repeats like a key (first after 0.4 s, then every 0.15 s)

/** The direction pressed this frame ([dx, dy], screen y down) from the menu keys or the stick (edge + repeat), or null @internal */
function readDir(input, st, dt) {
  for (const [a, d] of Object.entries(DIRS)) if (input.actions.has(a) && input.pressedRaw(a)) return d;
  const s = input.padStick, x = Math.abs(s.x) >= STICK ? Math.sign(s.x) : 0, y = Math.abs(s.y) >= STICK ? -Math.sign(s.y) : 0;   // padStick.y is up-positive
  const d = Math.abs(s.x) > Math.abs(s.y) ? (x ? [x, 0] : null) : (y ? [0, y] : null);
  const key = d ? d.join() : '';
  if (key !== st.key) { st.key = key; st.t = REPEAT_FIRST; return d; }
  if (!d) return null;
  if ((st.t -= dt) > 0) return null;
  st.t = REPEAT;
  return d;
}

/**
 * One frame of cursor work for the top focus entry h (not on the frame it was pushed: the key that opened it is not its first move).
 * Returns true when it used confirm (the owner then skips its own confirm handling this frame).
 * @internal
 */
export function stepCursor(engine, h, st, dt) {
  const input = engine.input, nav = h.nav, cur = engine.ui.cursor;
  const d = h.fresh ? null : readDir(input, st, dt), press = !h.fresh && input.pressedRaw('confirm');
  if (typeof nav === 'function') return cur.step(h, nav(), d, press);
  const n = nav.count();
  if (!n) { h.index = 0; return false; }
  if (h.index == null || h.index >= n) h.index = 0;
  const was = h.index;
  if (d) h.index = (h.index + d[0] + d[1] + n) % n;
  if (h.index !== was) nav.moved?.(h.index);
  if (!press) return false;
  nav.confirm(h.index);
  return true;
}
