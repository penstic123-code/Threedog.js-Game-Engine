// Browser side: this file is the browser's device layer (host.devices.bind, core/engine/browserHost.js); it may read document / window / navigator.
// The mouse / touch pointer part of input: drag to look, wheel to zoom, pointer state; mouse buttons act as keys (Mouse0 left / Mouse1 middle / Mouse2 right) passed to Input's _keyDown / _keyUp,
// the same path as the keyboard, so they can be defined as actions and enter the fixed-step snapshot. Touch taps are not mouse buttons (pointerType only accepts 'mouse').

import { pointerGesture } from './pointerGesture.js';

/** e.button -> its bit in e.buttons (middle and right are the other way round) */
const BUTTON_BITS = [1, 4, 2, 8, 16];

/**
 * A wheel event as notches of a mouse wheel (one click = 1, signed; a trackpad's many small events add up to the same total for the same scroll distance, so the zoom does not
 * depend on the device or on how many events a frame brings). deltaMode picks the unit: pixels (Chromium and Safari report 100 px for one click), lines (Firefox: 3 lines per click),
 * pages (taken as 10 clicks, a page being about 30 lines) @internal @param {{ deltaY: number, deltaMode?: number }} e
 */
export function wheelNotches(e) {
  const mode = e.deltaMode | 0;   // 0 pixel, 1 line, 2 page
  return e.deltaY / (mode === 1 ? 3 : mode === 2 ? 0.1 : 100);
}

/** Wire pointer events on the canvas to input (called once when Input is constructed). signal: engine.dispose() cancels all listeners at once */
export function bindPointer(input, canvas, signal) {
  const gesture = pointerGesture(input);   // the drag / click / wheel rules: the same copy native's SDL layer runs
  // A second button pressed or released while another is held fires no pointerdown / pointerup, only a pointermove with e.button set (chorded
  // buttons), and pointerup comes for the last button alone: e.buttons is the one true list. A shooter's aim + fire needs it, and a Mouse0 stuck down is the other half
  const chord = e => {
    if (e.pointerType !== 'mouse') return;
    const buttons = gesture.drag?.swallowed ? e.buttons & ~1 : e.buttons;
    if (!input.pointer.down && buttons) input.pointer.button = e.button;
    input.pointer.down = !!buttons;
    BUTTON_BITS.forEach((bit, b) => {
      if (buttons & bit) input._keyDown('Mouse' + b, 'keyboard');
      else if (!input._scriptOwners?.has('Mouse' + b)) input._keyUp('Mouse' + b);
    });
  };
  // pointer x / y are pixels from the canvas content box's top-left, ndc is -1..1 across that box: a canvas in a page section or editor
  // panel picks the thing under the mouse, not the thing under the same window position. Read on every event (the canvas may have moved)
  const place = e => {
    // clientWidth counts padding, and pixelSize leaves up to k real pixels of it at the right and bottom, where the picture does not reach (core/scene/pixelRatio.js)
    const st = canvas.style, p = input.pointer, b = canvas.getBoundingClientRect();
    const w = (canvas.clientWidth || b.width || 1) - (parseFloat(st.paddingRight) || 0), h = (canvas.clientHeight || b.height || 1) - (parseFloat(st.paddingBottom) || 0);
    p.x = e.clientX - b.left - canvas.clientLeft; p.y = e.clientY - b.top - canvas.clientTop;
    p.ndcX = p.x / w * 2 - 1; p.ndcY = -(p.y / h) * 2 + 1;
  };
  canvas.addEventListener('pointerdown', e => {
    place(e);   // a touch tap has no pointermove before it: without this, ndc would still point at the last drag
    // The press that only locks the mouse (camera pointerLock) is not an action: no Mouse0, no click, no pointer.down
    const swallowed = e.pointerType === 'mouse' && e.button === 0 && !!input.swallowLockClick?.();
    if (!swallowed) {
      input.pointer.down = true; input.pointer.button = e.button;
      if (e.pointerType === 'mouse') input._keyDown('Mouse' + e.button, 'keyboard');
    }
    gesture.down(e.pointerId, e.clientX, e.clientY, swallowed);
    if (e.pointerType === 'mouse' && e.button === 0) gesture.primary(true, swallowed);
    canvas.focus();
    // Pointer capture needs an active-buttons pointer and no pointer lock anywhere in the document (W3C Pointer Events §10.1); window pointerup (below) ends uncaptured drags
    if (!document.pointerLockElement && e.buttons) {
      try { canvas.setPointerCapture(e.pointerId); } catch { /* silent-ok: OS focus transition or pending pointer lock refused capture; window pointerup ends drag */ }
    }
  }, { signal });
  canvas.addEventListener('pointermove', e => {
    place(e);
    gesture.move(e.pointerId, e.clientX, e.clientY, document.pointerLockElement === canvas);
    if (e.button >= 0 && e.pointerType === 'mouse' && gesture.drag?.id === e.pointerId) {
      if (e.button === 0) {
        const down = !!(e.buttons & 1);
        gesture.primary(down, down && !!input.swallowLockClick?.());
      }
      chord(e);
    }
  }, { signal });
  // When the mouse is locked (first person), use relative movement
  addEventListener('mousemove', e => { if (document.pointerLockElement === canvas) gesture.lockedMotion(e.movementX, e.movementY); }, { signal });
  const end = e => {
    if (gesture.drag && gesture.drag.id !== e.pointerId) return;   // another finger lifting is not this gesture's end
    if (e.type === 'pointerup' && e.pointerType === 'mouse' && e.button === 0) gesture.primary(false);
    gesture.up(e.pointerId, e.type === 'pointerup');   // a cancelled pointer (the browser took the gesture) is no click
    input.pointer.down = false;
    chord(e);
  };
  canvas.addEventListener('pointerup', end, { signal }); canvas.addEventListener('pointercancel', end, { signal });
  const resetPointer = () => {
    gesture.reset();
    input.pointer.down = false;
    for (let b = 0; b < BUTTON_BITS.length; b++) input._keyUp('Mouse' + b);
  };
  input._resetPointer = resetPointer;
  document.addEventListener('pointerlockchange', () => { if (document.pointerLockElement !== canvas) resetPointer(); }, { signal });
  addEventListener('pointerup', e => { if (gesture.drag && !canvas.hasPointerCapture?.(e.pointerId)) end(e); }, { signal });
  // if the right button is bound to an action, do not show the browser menu
  canvas.addEventListener('contextmenu', e => { if ([...input.actions.keys()].some(n => input.keysOf(n).includes('Mouse2'))) e.preventDefault(); }, { signal });
  canvas.addEventListener('wheel', e => { e.preventDefault(); gesture.wheel(wheelNotches(e)); }, { passive: false, signal });
}
