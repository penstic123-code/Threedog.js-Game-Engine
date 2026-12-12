// UI base, the part every host shares: toast() through the 'toast' UI part, the window toggle key and world -> screen projection.
// Layer: core (no DOM).
// The DOM half (root element, default toast, windows, fades) is in browserUI.js; the part table, open / close and the focus stack are Parts.js / Focus.js.
import * as THREE from 'three/webgpu';
import { vec3 } from '../core/base/math.js';
import { uiFocus } from './Focus.js';
import { codedError } from '../core/base/errorHints.js';
/** @import { Engine } from '../types/core' */
/** @import { PositionLike, Object3D } from '../types/common' */
/** @import { ScreenPoint } from '../types/gameplay' */
export { uiFocus };

/**
 * Show a short message through the 'toast' UI part (default: top of the screen, gone after ms). A game restyles it, filters it by kind
 * or turns it off with createEngine({ ui: { toast: false } }). kind says where it came from: 'info' (default), 'quest', 'item', 'save', 'error'.
 * @param {Engine} engine
 * @param {string} text
 * @param {{ kind?: string, ms?: number }} [opts]  ms default 2600
 * @returns {void}
 * @example toast(engine, 'Saved', { kind: 'save' })
 */
export function toast(engine, text, { kind = 'info', ms = 2600 } = {}) {
  if (!engine?.ui) throw codedError('ui-misuse', `toast(engine, text): the engine comes first, e.g. toast(engine, ${JSON.stringify(String(engine ?? ''))}).`);
  engine.ui.get('toast')?.show({ text, kind, ms });
}

// e.g. inventory I, quests J. While closed the action opens it (ignored when input is locked by someone else); while open pressing again closes it (the window locks input itself, hence pressedRaw). The back key is handled by the UI focus stack.
/**
 * Window toggle key: call once per frame in a frame hook; opens on the action when closed, closes on another press when open
 * @param {Engine} engine
 * @param {{ open: boolean, toggle(on?: boolean): void }} win  a createWindow window or any handle with open / toggle
 * @param {string} action
 * @returns {void}
 * @experimental
 */
export function toggleOnKey(engine, win, action) {
  const inp = engine.input;
  if (win.open) {
    const top = uiFocus(engine).top;
    if (inp.pressedRaw(action) && (!win.focusId || top === win.focusId)) win.toggle(false);
  } else if (inp.pressed(action)) win.toggle(true);
}

// ---------- screen projection ----------
const _v = new THREE.Vector3(), _s = new THREE.Vector2();
/**
 * @internal The one projection the HUD marker, the interaction prompt and the dialogue bubble share (a game calls three's Vector3.project(camera) itself; THREE.md).
 * World coordinates (position or object) -> pixels from the canvas's top-left corner { x, y, onScreen, behind } (the UI root covers the canvas, so these place UI elements directly)
 * @param {Engine} engine
 * @param {PositionLike} pos
 * @returns {ScreenPoint}
 */
export function worldToScreen(engine, pos) {
  const obj = /** @type {Object3D} */ (pos);   // isObject3D is three's own duck-type flag; the cast only lets the check read it
  const cam = engine.camera, m = cam.projectionMatrix.elements;
  (obj.isObject3D ? obj.getWorldPosition(_v) : vec3(pos, _v)).applyMatrix4(cam.matrixWorldInverse);
  // behind = the clip w is not positive (the point lies behind the eye): read before the divide, because NDC z says nothing reliable once the depth is reversed (near 1, far 0)
  // An orthographic camera's w is always 1, so it has no "behind the eye": there, outside the near..far slab (view-space depth -z) counts as behind
  const behind = cam.isOrthographicCamera ? -_v.z < cam.near || -_v.z > cam.far : m[3] * _v.x + m[7] * _v.y + m[11] * _v.z + m[15] <= 0;
  _v.applyMatrix4(cam.projectionMatrix);   // what Vector3.project does after the view matrix; behind, x and y come out mirrored, which the marker flips
  const { x: W, y: H } = engine.renderer.getSize(_s);   // pixels inside the canvas box (the UI root covers exactly that box)
  return { x: (_v.x + 1) / 2 * W, y: (1 - _v.y) / 2 * H, behind, onScreen: !behind && Math.abs(_v.x) <= 1 && Math.abs(_v.y) <= 1 };
}
