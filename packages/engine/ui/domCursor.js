// Browser side: DOM choice cursor.
// Layer: browser side (uses the DOM).
// It knows which visible control inside a window element is selected, how a direction moves it (nearest control
// on screen that way), how left / right change a slider or dropdown, and the is-cursor class on the selected control. The rules (which entry
// is on top, the keys, the stick, confirm) live in cursor.js and know nothing of elements; they reach this through engine.ui.cursor.
// Picture: the class is-cursor on the selected control (style it in ui.css).
const SEL = 'button:not([disabled]), input:not([disabled]):not([type=hidden]), select:not([disabled]), [data-nav]';

/** Visible controls inside root, in DOM order (hidden ones have no client rects) */
function navItems(root) {
  if (!root || root.hidden) return [];
  return [...root.querySelectorAll(SEL)].filter(el => el.getClientRects().length > 0);
}

/** Nearest control from cur in direction d (screen layout); cur itself when there is none that way */
function spatial(items, cur, [dx, dy]) {
  const r0 = items[cur].getBoundingClientRect(), cx = r0.left + r0.width / 2, cy = r0.top + r0.height / 2;
  let best = cur, bestScore = Infinity;
  items.forEach((el, i) => {
    if (i === cur) return;
    const r = el.getBoundingClientRect(), x = r.left + r.width / 2 - cx, y = r.top + r.height / 2 - cy;
    const along = x * dx + y * dy, across = Math.abs(x * dy - y * dx);
    if (along <= 0.5) return;
    const score = along + across * 2;   // prefer straight ahead: a slot right below beats a closer one off to the side
    if (score < bestScore) { bestScore = score; best = i; }
  });
  return best;
}

/** Left / right on a slider or a dropdown changes its value (settings rows) instead of leaving it */
function adjust(el, dx) {
  if (el.tagName === 'INPUT' && el.type === 'range') { if (dx > 0) el.stepUp(); else el.stepDown(); }
  else if (el.tagName === 'SELECT') el.selectedIndex = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + dx));
  else return false;
  el.dispatchEvent(new Event('input', { bubbles: true })); el.dispatchEvent(new Event('change', { bubbles: true }));
  return true;
}

/**
 * The DOM controls of a nav root, cached on the handle. Re-read (getClientRects = a forced layout) only when asked (a move / confirm), when the root
 * element changed, when a cached control left the page, or when the subtree changed (a MutationObserver flags it: rows added, a control disabled
 * or hidden). An idle open menu is then free per frame.
 */
function domItems(h, root, force) {
  let c = h.navCache;
  if (!c || c.root !== root) {
    forget(h);
    c = h.navCache = { root, items: null, dirty: true, obs: null, marked: null };
    if (root && typeof MutationObserver === 'function') {
      c.obs = new MutationObserver(() => { c.dirty = true; });
      c.obs.observe(root, { childList: true, subtree: true, attributes: true, attributeFilter: ['disabled', 'hidden', 'type', 'style', 'data-nav'] });
    }
  }
  if (force || c.dirty || !c.items || c.items.some(el => !el.isConnected)) { c.items = navItems(root); c.dirty = false; }
  return c.items;
}

/** Drop a handle's cached nav list (setNav / remove), so its observer stops */
function forget(h) {
  h.navCache?.marked?.classList.remove('is-cursor');
  h.navCache?.obs?.disconnect();
  h.navCache = null;
}

/**
 * The cursor driver engine.ui.cursor: what cursor.js asks of a nav that returns an element.
 * @internal
 */
export const domCursor = {
  /** Controls of the nav element, cached on the entry h */
  items: domItems,
  /** Index to start on: content, not the Close button */
  start: items => Math.max(0, items.findIndex(el => !el.classList.contains('threedog-close'))),
  /** New index after pressing direction d at index i: left / right on a slider or dropdown change it and stay */
  move(items, i, d) { return d[0] && adjust(items[i], d[0]) ? i : spatial(items, i, d); },
  /** Move the is-cursor class only when the selected control changes (a class write every frame dirties style for nothing) */
  mark(h, el) {
    const c = h.navCache;
    if (c.marked === el && el.classList.contains('is-cursor')) return;
    c.marked?.classList.remove('is-cursor');
    for (const x of c.items) if (x !== el) x.classList.remove('is-cursor');
    el.classList.add('is-cursor');
    c.marked = el;
  },
  press: el => el.click(),
  /** Step one frame on a DOM nav root: find items, move by direction d, mark is-cursor, and click on confirm */
  step(h, root, d, press) {
    const items = domItems(h, root, !!d || press);
    if (!items.length) { h.index = 0; return false; }
    if (h.index == null || h.index >= items.length) h.index = domCursor.start(items);
    if (d) h.index = domCursor.move(items, h.index, d);
    domCursor.mark(h, items[h.index]);
    if (!press) return false;
    domCursor.press(items[h.index]);
    return true;
  },
  forget,
};
