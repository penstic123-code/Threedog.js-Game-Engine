// The native device layer of engine.input: SDL events (native.pollEvents()) fed into 3.x's Input, the one input implementation
// (actions, contexts, gates, seats, fixed-step snapshots: packages/engine/core/input/Input.js). This file only translates devices,
// as the browser's keyboard / pointer listeners do there; nothing here reads actions.

import { warnOnce } from '../../engine/core/base/validate.js';
import { PAD_BUTTONS } from '../../engine/core/input/inputPad.js';
import { register } from '../../engine/core/input/inputKeyboard.js';
import { pointerGesture } from '../../engine/core/input/pointerGesture.js';

/**
 * The keyboard layout table from the native addon: { KeyW: 'Z', ... }. An addon built before `keyLayout` existed has no such function: the table stays empty (the hints read QWERTY)
 * and dev says once how to fix it, instead of a TypeError that stops native from starting
 * @param {{ keyLayout?: () => Record<string, string> }} native
 */
export function addonKeyLayout(native) {
  if (typeof native.keyLayout === 'function') return () => native.keyLayout();
  return () => { warnOnce('native addon has no keyLayout: key hints show the QWERTY letters. Fix: rebuild the addon (node packages/native/tools/build.mjs)', 'native-no-keylayout'); return {}; };
}

/** The one pointer SDL has (a gesture is keyed by pointer id) */
const MOUSE = 'mouse';

/**
 * @param {{ width: number, height: number, events: { emit(name: string, data?: any): void } }} engine pointer coordinates are relative to engine.width / height
 * @returns {{ attach(input: any, signal: AbortSignal): void, pads(): any, handle(ev: any): void }} attach is Input's `devices` option, pads the host's gamepads; the run loop calls handle(ev) for every SDL event
 */
export function sdlDevices(engine) {
  let input = null, gesture = null, held = 0;   // held: bit per mouse button down, as the browser's e.buttons (a drag lasts from the first press to the last release)
  const point = ev => {
    const p = input.pointer;
    p.x = ev.x; p.y = ev.y;
    p.ndcX = (ev.x / (engine.width || 1)) * 2 - 1;
    p.ndcY = -(ev.y / (engine.height || 1)) * 2 + 1;
  };
  // The first gamepad as the Gamepad API shapes it ({ connected, buttons[i].pressed, axes }, standard layout): 3.x's pollPad (core/input/inputPad.js, via host.devices.pads) reads it
  // each frame, the one gamepad path: dead zone (pad.deadzone, radialStick), buttons, sticks, look, seats. SDL tells which button / axis, SDL does not say which pad (one pad)
  const pad = { connected: false, id: 'SDL gamepad', mapping: 'standard', buttons: PAD_BUTTONS.map(() => ({ pressed: false, value: 0 })), axes: [0, 0, 0, 0] };
  // The layout's names for the keys (SDL's keymap: AZERTY gives Z for KeyW), the one table the hints read; read again when SDL says the layout changed
  const loadLayout = () => { if (engine.keyLayout) input.layout.set(Object.entries(engine.keyLayout())); };
  /** Window units -> CSS px, the addon's `scale` on every mouse event (pixel density over display scale; 1 where the addon did not say) */
  const css = ev => ev.scale || 1;
  const press = (i, down) => { if (i >= 0) { pad.connected = true; pad.buttons[i].pressed = down; pad.buttons[i].value = down ? 1 : 0; } };
  const reset = connected => { pad.connected = connected; for (const b of pad.buttons) { b.pressed = false; b.value = 0; } pad.axes.fill(0); };
  return {
    attach(inp, signal) { input = inp; gesture = pointerGesture(inp); register(inp, signal); loadLayout(); },   // one engine per window: it owns the pads (the owner is the one pollPad reads for)
    /** host.devices.pads: the gamepad, once SDL has told of one */
    pads: () => (pad.connected ? [pad] : undefined),
    handle(ev) {
      switch (ev.type) {
        case 'keydown':
          // Consuming Escape on pointer unlock matches browser behavior so Focus does not open and immediately close Settings.
          if (ev.code === 'Escape' && engine.host?.page?.lockElement?.()) {
            engine.host.page.exitLock(true);
            break;
          }
          engine.host?._emitWin?.('keydown', { code: ev.code, repeat: false, target: engine.renderer?.domElement });
          input._keyDown(ev.code, 'keyboard');
          break;
        case 'keyup': input._keyUp(ev.code); break;
        case 'mousedown': {
          point(ev);
          engine.host?._emitWin?.('pointerdown', { pointerType: 'mouse', target: engine.renderer?.domElement });
          const swallowed = ev.button === 0 && !!input.swallowLockClick?.();
          if (swallowed) gesture.down(MOUSE, ev.x * css(ev), ev.y * css(ev), true);   // the press that only locks the mouse: no key, no drag turn, but its release is a DOM click (the lock asks for it)
          else {
            // Chorded buttons (aim, then fire): the first press starts the drag, the last release ends it; a press in between neither restarts it nor loses the click's travel
            if (!held) { input.pointer.down = true; input.pointer.button = ev.button; gesture.down(MOUSE, ev.x * css(ev), ev.y * css(ev), false); }
            held |= 1 << ev.button;
            input._keyDown(ev.code, 'keyboard');   // 'Mouse0' ...: mouse buttons are keys too
          }
          break;
        }
        case 'mouseup':
          // A click is a short press that ends where it began (the shared gesture); the drag ends with the last held button
          {
            let ended = null;
            if (held & (1 << ev.button)) { held &= ~(1 << ev.button); if (!held) { ended = gesture.up(MOUSE, true); input.pointer.down = false; } }
            else if (ev.button === 0 && gesture.drag?.swallowed) ended = gesture.up(MOUSE, true);
            // The DOM's click comes on release, only for a short primary press (as the browser's does): this is what pointer lock and the HUD's buttons listen to
            if (ev.button === 0 && ended?.click) engine.renderer?.domElement?.dispatchEvent?.({ type: 'click', button: 0 });
          }
          input._keyUp(ev.code);
          break;
        case 'mousemove':
          point(ev);
          // Same rules as the browser: a drag turns the view, plain motion does not, a locked mouse turns it with its relative motion (SDL reports it in window units, the browser's movementX in CSS px: the gesture, with its click slop, runs in CSS px)
          if (engine.host?.page?.lockElement?.()) gesture.lockedMotion(ev.dx * css(ev), ev.dy * css(ev));
          else gesture.move(MOUSE, ev.x * css(ev), ev.y * css(ev), false);
          break;
        // SDL's wheel.y is positive away from the player, the browser's deltaY positive towards: notches are the browser's sign. `flipped`: the OS's natural-scroll setting inverted the values already
        case 'wheel': gesture.wheel(-ev.dy * (ev.flipped ? -1 : 1)); break;
        case 'keymap': loadLayout(); break;
        case 'padadded': reset(true); break;
        case 'padremoved': reset(false); break;
        case 'paddown': case 'padup': press(PAD_BUTTONS.indexOf(ev.code), ev.type === 'paddown'); break;
        case 'padaxis':
          // SDL: axes 0-3 are the two sticks, 4 / 5 the triggers: PadLT / PadRT with their pull as `value` (0..1), as the Gamepad API gives a trigger; pollPad decides when it counts as held (inputPad.js TRIGGER_PRESS, the one threshold: `pressed` is not set here)
          if (ev.axis < 4) { pad.connected = true; pad.axes[ev.axis] = ev.value; }
          else { const b = pad.buttons[PAD_BUTTONS.indexOf(ev.axis === 4 ? 'PadLT' : 'PadRT')]; pad.connected = true; b.value = Math.max(0, ev.value); }
          break;
        // Page owns page:blur/page:focus/pauseOnBlur via host.page.listen('blur'/'focus').
        case 'blur':
          input.pointer.down = false; gesture.reset(); held = 0;
          engine.host?._onWindowBlur?.();
          engine.host?._emitWin?.('blur');
          break;
        case 'focus':
          engine.host?._emitWin?.('focus');
          break;
      }
    },
  };
}
