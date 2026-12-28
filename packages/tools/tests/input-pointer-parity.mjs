// The browser's pointer events and native's SDL mouse reach the same input.look / pointer.clicked for the same player gestures: the wheel's sign, a plain mouse
// move that must not turn the view, a drag that does, a short press that is a click, a locked mouse in CSS px (core/input/pointerGesture.js is the one copy).
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ENGINE } from '../paths.mjs';

const imp = f => import(pathToFileURL(join(ENGINE, f)).href);
const root = pathToFileURL(join(ENGINE, '..', 'native', 'src', 'input.js')).href;
const { sdlDevices } = await import(root);
const { bindPointer } = await imp('core/input/inputPointer.js');

export const name = 'input parity: browser pointer events and native SDL mouse give the same look, zoom and click for the same gestures';

const mkInput = () => ({ look: { dx: 0, dy: 0, zoom: 0 }, pointer: { x: 0, y: 0, ndcX: 0, ndcY: 0, down: false, clicked: false, button: 0 }, keys: new Set(),
  actions: new Map(), keysOf: () => [], _keyDown(k) { this.keys.add(k); }, _keyUp(k) { this.keys.delete(k); }, swallowLockClick: () => false });
const snap = i => JSON.stringify([i.look.dx, i.look.dy, i.look.zoom, i.pointer.clicked, i.pointer.down]);

const BIT = [1, 4, 2];   // e.button -> e.buttons bit

/** The browser: bindPointer on a stub canvas, events dispatched the way the DOM does */
function browser() {
  const input = mkInput(), handlers = {}, win = {};
  const canvas = { addEventListener: (t, f) => { handlers[t] = f; }, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }), clientLeft: 0, clientTop: 0, clientWidth: 100, clientHeight: 100,
    style: {}, setPointerCapture() {}, focus() {}, hasPointerCapture: () => true };
  globalThis.document = { pointerLockElement: null, addEventListener() {} };
  globalThis.addEventListener = (t, f) => { win[t] = f; };
  bindPointer(input, canvas, new AbortController().signal);
  const ptr = (x, y, extra = {}) => ({ type: extra.button >= 0 && !extra.buttons ? 'pointerup' : 'pointermove', clientX: x, clientY: y, pointerId: 1, pointerType: 'mouse', button: -1, buttons: 0, ...extra });
  let held = 0;
  return { input, lock(on) { document.pointerLockElement = on ? canvas : null; },
    // a notch the way Chromium reports it: deltaY 100 towards the player; `natural` is already folded in by the browser
    wheel: notches => handlers.wheel({ deltaY: notches * 100, deltaMode: 0, preventDefault() {} }),
    move: (x, y) => handlers.pointermove(ptr(x, y)),
    down: (x, y) => handlers.pointerdown(ptr(x, y, { button: 0, buttons: 1 })),
    up: (x, y) => handlers.pointerup(ptr(x, y, { button: 0 })),
    // chorded buttons: the first press is a pointerdown, a later one or a non-last release only a pointermove with e.button set, the last release a pointerup (e.buttons is the held set)
    press(b, x, y) { held |= BIT[b]; handlers[held === BIT[b] ? 'pointerdown' : 'pointermove'](ptr(x, y, { button: b, buttons: held })); },
    release(b, x, y) { held &= ~BIT[b]; handlers[held ? 'pointermove' : 'pointerup'](ptr(x, y, { button: b, buttons: held })); },
    lockedMove: (dx, dy) => win.mousemove({ movementX: dx, movementY: dy }) };
}

/** Native: SDL events through sdlDevices. `scale` is the addon's CSS px per window unit (density / display scale): 1 on a plain display, 1/1.5 on Windows at 150%, 1 on a macOS retina
 *  (density 2, display scale 2). The window units are what SDL reports; the browser, for the same hand movement, reports CSS px */
function native(scale = 1) {
  const input = mkInput(); let locked = false;
  const clicks = [];   // the DOM clicks native dispatches on the canvas
  const engine = { width: 100, height: 100, host: { page: { lockElement: () => locked } }, renderer: { domElement: { dispatchEvent: e => clicks.push(e.type) } } };
  const sdl = sdlDevices(engine), ac = new AbortController(); sdl.attach(input, ac.signal);   // attach joins the page's keyboard owners: dispose it, other tests read pads as the owner
  let last = [0, 0];
  const mv = (x, y, dx, dy) => { sdl.handle({ type: 'mousemove', x, y, dx, dy, scale }); last = [x, y]; };
  return { input, clicks, dispose: () => ac.abort(), lock(on) { locked = on; },
    // SDL: wheel.y positive away from the player; `flipped` when the OS already inverted it
    wheel: (notches, flipped = false) => sdl.handle({ type: 'wheel', dx: 0, dy: -notches * (flipped ? -1 : 1), flipped }),
    // the test speaks CSS px (the browser's units); the display turns them into window units
    move: (x, y) => mv(x / scale, y / scale, (x - last[0] * scale) / scale, (y - last[1] * scale) / scale),
    down: (x, y) => { mv(x / scale, y / scale, 0, 0); sdl.handle({ type: 'mousedown', code: 'Mouse0', button: 0, x: x / scale, y: y / scale, scale }); },
    up: (x, y) => sdl.handle({ type: 'mouseup', code: 'Mouse0', button: 0, x: x / scale, y: y / scale, scale }),
    press: (b, x, y) => { mv(x / scale, y / scale, 0, 0); sdl.handle({ type: 'mousedown', code: 'Mouse' + b, button: b, x: x / scale, y: y / scale, scale }); },
    release: (b, x, y) => sdl.handle({ type: 'mouseup', code: 'Mouse' + b, button: b, x: x / scale, y: y / scale, scale }),
    lockedMove: (dx, dy) => sdl.handle({ type: 'mousemove', x: 50, y: 50, dx: dx / scale, dy: dy / scale, scale }) };
}

// Tools tests share one node process: the DOM stand-ins browser() puts on globalThis must leave with this test, or a later test sees a `document`
export async function run(ctx) {
  try { await gestures(ctx); } finally { delete globalThis.document; delete globalThis.addEventListener; }
}

async function gestures({ check }) {
  const steps = [
    ['wheel forward (zoom in)', d => d.wheel(-1)],
    ['wheel back (zoom out)', d => d.wheel(2)],
    ['plain move: the view must not turn', d => { d.move(20, 20); d.move(40, 35); }],
    ['drag', d => { d.down(40, 35); d.move(50, 40); d.move(60, 40); }],
    ['release after a drag: no click', d => d.up(60, 40)],
    ['short press', d => { d.down(10, 10); d.up(10, 10); }],
    ['move after release: no turn', d => d.move(30, 30)],
    // aim (right) then fire (left), fire released while aim is still held: the drag goes on (look turns), pointer.down stays, and the aim's release ends it
    ['chord: aim + fire, fire released: still dragging', d => { d.press(2, 40, 40); d.press(0, 40, 40); d.release(0, 40, 40); d.move(50, 40); }],
    ['chord: the aim released last ends the drag', d => { d.release(2, 50, 40); d.move(60, 40); }],
    ['locked mouse: relative motion in CSS px', d => { d.lock(true); d.lockedMove(4, -3); d.lock(false); }],
  ];
  // the same gestures on a plain display, Windows at 150% and a macOS retina (window unit = CSS px there): the hand moves the same CSS px, so every pointer value must agree
  for (const [display, scale] of [['plain', 1], ['Windows 150%', 1 / 1.5], ['macOS retina', 1]]) {
    const b = browser(), n = native(scale);
    for (const [label, f] of steps) {
      b.input.look.dx = b.input.look.dy = b.input.look.zoom = 0; b.input.pointer.clicked = false;
      n.input.look.dx = n.input.look.dy = n.input.look.zoom = 0; n.input.pointer.clicked = false;
      f(b); f(n);
      check(`${display}, ${label}: native = browser`, snap(b.input) === snap(n.input), `browser ${snap(b.input)} native ${snap(n.input)} [dx, dy, zoom, clicked, down]`);
    }
    n.dispose();
  }
  // a 5 CSS px nudge is a click, an 8 px one a drag, at any display scale: the 6 px click slop is in CSS px, not window units
  for (const scale of [1, 1 / 1.5, 1 / 2]) {
    const n = native(scale); n.down(10, 10); n.move(15, 10); n.up(15, 10);
    const nudge = n.input.pointer.clicked; n.dispose();
    const m = native(scale); m.down(10, 10); m.move(18, 10); m.up(18, 10);
    check(`click slop at scale ${scale.toFixed(2)}: 5 CSS px clicks, 8 CSS px does not`, nudge === true && m.input.pointer.clicked === false, `5px ${nudge} 8px ${m.input.pointer.clicked}`); m.dispose();
  }
  // spot values, so "both the same wrong thing" cannot pass
  const w = n => { n.wheel(-1); n.dispose(); return n.input.look.zoom; };   // forward scroll: SDL dy +1
  check('one notch away from the player zooms by -1 on native (browser: deltaY -100 = -1)', w(native()) === -1);
  const f = native(); f.wheel(-1, true); f.dispose();
  check('a natural-scroll OS (flipped) reads the same notch', f.input.look.zoom === -1, String(f.input.look.zoom));
  const p = native(); p.move(5, 5); p.move(50, 50); p.dispose();
  check('plain mouse motion leaves look at 0', p.input.look.dx === 0 && p.input.look.dy === 0);
  // the synthetic DOM click (it carries the pointer lock request): on release, only for a short press, a press that only locked the mouse included
  const c1 = native(); c1.down(10, 10); const atPress = c1.clicks.length; c1.up(10, 10);
  check('DOM click: none at the press, one at the release of a short press', atPress === 0 && c1.clicks.join() === 'click', `${atPress} ${c1.clicks}`); c1.dispose();
  const c2 = native(); c2.down(10, 10); c2.move(40, 10); c2.up(40, 10);
  check('DOM click: a drag released far away is no click', c2.clicks.length === 0, String(c2.clicks)); c2.dispose();
  const c3 = native(); c3.input.swallowLockClick = () => true; c3.down(10, 10); c3.up(10, 10);
  check('DOM click: the press that only locks the mouse still gets one on release, and is no pointer click', c3.clicks.join() === 'click' && !c3.input.pointer.clicked && !c3.input.pointer.down, `${c3.clicks} ${c3.input.pointer.clicked}`); c3.dispose();
  for (const mouse of [browser(), native()]) {
    const { input } = mouse;
    input.swallowLockClick = () => true;
    mouse.press(2, 10, 10);
    check('a left-click lock request does not consume Mouse2', input.keys.has('Mouse2'));
    mouse.release(2, 10, 10);
    input.pointer.clicked = false;
    mouse.press(0, 10, 10);
    mouse.press(2, 10, 10);
    mouse.release(0, 10, 10);
    check('only the active secondary button survives a lock chord', input.pointer.down && input.pointer.button === 2
      && input.keys.has('Mouse2') && !input.keys.has('Mouse0') && !input.pointer.clicked);
    mouse.release(2, 10, 10);
    check('the final release cannot replay the swallowed click', !input.pointer.down && !input.pointer.clicked && !input.keys.size);
    mouse.dispose?.();
  }
  const c4 = native(); c4.press(2, 10, 10); c4.release(2, 10, 10);
  check('DOM click: the right button makes none', c4.clicks.length === 0); c4.dispose();
}
