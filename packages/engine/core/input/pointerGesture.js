// The pointer gesture rules of engine.input, one copy for every device layer (the browser's pointer events in inputPointer.js, native's SDL mouse in packages/native/src/input.js):
// a press starts a drag, motion during a drag turns the view (input.look), motion with no button held and no pointer lock does not, a lock turns the view with its relative motion
// alone, a press that barely moved is a click, a wheel is notches (one click = 1, positive = zoom out). A device layer only translates its events into these calls.
// No document / window here: both backends run it as is.

/** Pointer travel (pixels) up to which a press-release is still a click, not a drag */
const CLICK_SLOP = 6;

function pointerClick(input, moved, swallowed) {
  if (moved >= CLICK_SLOP) return false;
  if (!swallowed) input.pointer.clicked = true;
  return true;
}

/** @param {{ look: { dx: number, dy: number, zoom: number }, pointer: { clicked: boolean } }} input */
export function pointerGesture(input) {
  /** @type {{ x: number, y: number, id: any, moved: number, swallowed: boolean, primary?: number | null, click?: boolean } | null} */
  let drag = null;
  return {
    /** The drag in progress (null when none): its `swallowed` says the press only took the pointer lock */
    get drag() { return drag; },
    /** A press: `swallowed` = it only locked the mouse (no click, no drag turn) @param {any} id @param {number} x @param {number} y @param {boolean} swallowed */
    down(id, x, y, swallowed) { drag = { x, y, id, moved: 0, swallowed }; },
    // A drag spans the whole chord. A left press only counts travel until its own release.
    primary(down, swallowed = false) {
      if (!drag) return false;
      if (down) {
        drag.primary = drag.moved;
        drag.swallowed = swallowed;
        return false;
      }
      if (drag.primary == null) return false;
      const click = pointerClick(input, drag.moved - drag.primary, drag.swallowed);
      drag.primary = null;
      drag.swallowed = false;
      return click;
    },
    /** Motion at (x, y) of pointer id: turns the view only while it is the dragging pointer and the mouse is not locked (a lock turns it through lockedMotion) @param {any} id @param {number} x @param {number} y @param {boolean} locked */
    move(id, x, y, locked) {
      if (!drag || drag.id !== id || locked) return;
      const dx = x - drag.x, dy = y - drag.y;
      input.look.dx += dx; input.look.dy += dy; drag.moved += Math.abs(dx) + Math.abs(dy); drag.x = x; drag.y = y;
    },
    /** Relative motion of a locked mouse: always turns the view @param {number} dx @param {number} dy */
    lockedMotion(dx, dy) { input.look.dx += dx; input.look.dy += dy; },
    /** A release (or a cancel, `click` false): ends the drag of that pointer and makes a click of a short one. Returns the ended drag (its `click`: a short, uncancelled press, the moment the DOM fires its own click, a lock-only press included), null when it was another pointer's or none @param {any} id @param {boolean} click */
    up(id, click) {
      if (!drag || drag.id !== id) return null;
      const ended = drag;
      ended.click = click && ended.primary === undefined && pointerClick(input, ended.moved, ended.swallowed);
      drag = null;
      return ended;
    },
    /** Drop the drag (focus lost, lock changed) */
    reset() { drag = null; },
    /** The wheel: notches, positive zooms out @param {number} notches */
    wheel(notches) { input.look.zoom += notches; },
  };
}
