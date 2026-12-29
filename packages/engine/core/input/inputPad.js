// Gamepad buttons. Standard layout names; like keyboard key names they can go into action bindings
import { owns, padSeated } from './inputKeyboard.js';
import { coded } from '../base/errorHints.js';
import { warnOnce, DEV } from '../base/validate.js';

/** The standard layout's button names in gamepad index order (a device layer without the Gamepad API maps its buttons to these indexes) @internal */
export const PAD_BUTTONS = ['PadA', 'PadB', 'PadX', 'PadY', 'PadLB', 'PadRB', 'PadLT', 'PadRT', 'PadSelect', 'PadStart', 'PadL3', 'PadR3', 'PadUp', 'PadDown', 'PadLeft', 'PadRight'];

/**
 * A stick's two axes through a radial dead zone: inside the circle of radius z both read 0, outside it the length maps from [z, 1] to [0, 1] with the direction kept
 * (a per-axis cut would make a diagonal push read like keys, and a light push jump from 0 to z). The corners of the square gate clamp to 1 @internal
 * @param {number} x @param {number} y @param {number} z @param {{ x: number, y: number }} out
 */
export function radialStick(x, y, z, out) {
  const m = Math.hypot(x, y);
  if (!(m > z)) { out.x = out.y = 0; return out; }
  const k = (Math.min(m, 1) - z) / ((1 - z) * m);
  out.x = x * k; out.y = y * k;
  return out;
}
const _s = { x: 0, y: 0 };

/** The two triggers' indexes in the standard layout (the only analog buttons) */
const TRIGGERS = [PAD_BUTTONS.indexOf('PadLT'), PAD_BUTTONS.indexOf('PadRT')];
/** How far a trigger must be pulled (0..1 of its travel) to count as a held key, the same on every pad, browser and backend: the browser's `pressed` threshold differs per pad and driver */
const TRIGGER_PRESS = 0.5;

/**
 * One gamepad's buttons into input's keys ('PadA', or 'PadA@1' for a seat: suffix) and the triggers' analog values into input.analog. A trigger is a held key from TRIGGER_PRESS on
 * (so a digital action bound to it behaves the same everywhere); its value() runs from the trigger dead zone (shared value pad.triggerDeadzone) to full pull, as 0..1
 * @param {any} input @param {any} gp a Gamepad-API-shaped pad @param {string} suffix
 */
function feedButtons(input, gp, suffix) {
  const btns = gp.buttons, tz = input.engine.mod.get('pad.triggerDeadzone').value();
  // A replacement can have fewer buttons with no intervening disconnected poll.
  for (let i = 0; i < PAD_BUTTONS.length; i++) {
    const k = PAD_BUTTONS[i] + suffix, b = btns[i];
    let down = b?.pressed;
    if (TRIGGERS.includes(i)) {
      const raw = b?.value ?? (down ? 1 : 0), v = raw > tz ? Math.min(1, (raw - tz) / (1 - tz)) : 0;
      if (v > 0) { input.analog.set(k, v); input.lastDevice = 'pad'; } else input.analog.delete(k);
      down = raw >= TRIGGER_PRESS;
    }
    if (down) input._keyDown(k, 'pad');
    else if (!input._scriptOwners?.has(k)) input._keyUp(k);   // idle polls are not physical releases
  }
}

/**
 * A pad whose `mapping` is not 'standard' (cheap USB pads, some browsers on Linux report ''): its buttons come in another order, so PadA may be a shoulder button.
 * Its buttons are still read by index, which a player's rebinding fixes (the key name is whatever the index is), so the engine keeps reading and tells once: the event 'input:padMapping'
 * ({ id, mapping }) for a settings screen, describe().input.nonStandardPads, a dev warning with the fix. A device layer that gives no `mapping` is standard
 * @param {any} input @param {any} gp
 */
function noteMapping(input, gp) {
  if (gp.mapping === undefined || gp.mapping === 'standard') return;
  const id = gp.id ?? 'unknown pad';
  if (input._oddPads.has(id)) return;
  input._oddPads.set(id, { id, mapping: gp.mapping });
  input.engine.events.emit('input:padMapping', { id, mapping: gp.mapping });
  if (DEV) warnOnce(coded('input-pad-mapping', `input: the gamepad '${id}' reports mapping '${gp.mapping}', not 'standard': its buttons may not be where PadA / PadB / ... expect them. Fix: let the player rebind its buttons in the settings menu (engine.input.bind(action, keys, { layer: 'settings' }))`), 'input-pad-mapping:' + id);
}

// A disconnected device releases held keys. A removed seat has no remaining reader:
// discard its queued edges too, so a new seat on that pad cannot inherit a tap.
export function releasePad(input, suffix, forget = false) {
  for (const button of PAD_BUTTONS) {
    const key = button + suffix;
    input.analog.delete(key);
    if (forget || !input._scriptOwners?.has(key)) input._keyUp(key);
    if (forget) {
      input.justPressed.delete(key); input.justReleased.delete(key);
      input._accP.delete(key); input._accR.delete(key);
      const snap = input._fx;
      if (snap) { snap.keys.delete(key); snap.pressed.delete(key); snap.released.delete(key); snap.analog.delete(key); }
    }
  }
}

/** The pads seats own, each into its seat's keys ('PadA@1') and stick. No look: a shared screen has one camera */
function pollSeats(input, pads) {
  const z = input.engine.mod.get('pad.deadzone').value();
  for (const s of input.seats) {
    if (s.pad === undefined) continue;
    const gp = pads?.[s.pad];
    if (!gp?.connected) {
      s.padStick.x = s.padStick.y = 0;
      if (s._padOn) { s._padOn = false; releasePad(input, `@${s.pad}`); }
      continue;
    }
    s._padOn = true; noteMapping(input, gp);
    feedButtons(input, gp, `@${s.pad}`);
    radialStick(gp.axes[0] || 0, gp.axes[1] || 0, z, _s); s.padStick.x = _s.x; s.padStick.y = -_s.y;
  }
}

/** Read the first connected gamepad no seat owns into the input's keys, stick and look (every frame; without seats it allocates nothing). An engine that does not own the input reads no unbound pad, which releases what it held @internal */
export function pollPad(input, dt) {
  const pads = input._pads();
  if (input.seats.length) pollSeats(input, pads);
  let gp = null;
  if (pads && owns(input)) for (let i = 0; i < pads.length && !gp; i++) if (pads[i]?.connected && !padSeated(i)) gp = pads[i];
  if (!gp) {
    input.padStick.x = input.padStick.y = 0;
    if (input._padOn) { input._padOn = false; releasePad(input, ''); }   // disconnected (battery died): release what it held, once
    return;
  }
  input._padOn = true; noteMapping(input, gp);
  feedButtons(input, gp, '');
  const z = input.engine.mod.get('pad.deadzone').value();
  radialStick(gp.axes[0] || 0, gp.axes[1] || 0, z, _s); input.padStick.x = _s.x; input.padStick.y = -_s.y;
  radialStick(gp.axes[2] || 0, gp.axes[3] || 0, z, _s);
  const lx = _s.x, ly = _s.y;
  if (lx || ly || input.padStick.x || input.padStick.y) input.lastDevice = 'pad';
  input.look.dx += lx * input.padLookSpeed * 60 * dt; input.look.dy += ly * input.padLookSpeed * 60 * dt;
}

const KEY_NAMES = { Space: 'Space', Enter: 'Enter', Escape: 'Esc', ShiftLeft: 'Shift', ShiftRight: 'Shift', ControlLeft: 'Ctrl', AltLeft: 'Alt', ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→', Tab: 'Tab', Backquote: '`' };
/** The label of one key: the character on the player's layout, a fixed name (Space, Esc, arrows), else the code without its prefix */
const keyName = (input, code) => input.layout.name(code) ?? KEY_NAMES[code] ?? code.replace(/^Key|^Digit|^Pad/, '');

/** Key name shown in the UI, e.g. "E" (follows the last used device: gamepad keys after a pad press) @internal */
export function keyLabel(input, action) {
  const keys = input.keysOf(action).filter(k => !k.startsWith('Touch:'));
  const pad = keys.filter(k => k.startsWith('Pad')), kb = keys.filter(k => !k.startsWith('Pad'));
  const use = input.lastDevice === 'pad' && pad.length ? pad : kb.length ? kb : pad;
  // Key names go through the string table too (key.Space -> its localized name); fall back to the generic form if missing
  const name = k => input.engine.i18n.has('key.' + k) ? input.engine.i18n.t('key.' + k) : keyName(input, k);
  return use.map(name).filter((v, i, arr) => arr.indexOf(v) === i).join('/');
}
/** The key an on-screen hint shows: its label; the 'input.noKey' text when it needs a key and has none (never an empty name); '' for none on purpose (touch, click only) or an action removed since @internal */
export function hintKey(input, action) { return keyLabel(input, action) || (input.actions.has(action) && input.isUnbound(action) ? input.engine.i18n.t('input.noKey') : ''); }
/** "E · Talk": the one way an on-screen key and its text read (the interaction prompt, HUD hints and markers) @internal */
export const keyed = (key, text) => key ? (text ? `${key} · ${text}` : key) : text;
