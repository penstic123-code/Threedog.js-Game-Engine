// Browser side: default 'touch' UI part. An on-screen stick (bottom left) and round action buttons (bottom right). It only turns fingers into
// Layer: browser side (uses the DOM).
// view.move(x, y) / view.press(action) / view.release(action); Input does the rest. Picture: CSS classes .threedog-stick*, .threedog-touch-* (ui.css).
import { injectUICSS } from './browserUI.js';
/** @import { Engine, UIPart, TouchView } from '../types/core' */

/**
 * @param {Engine} engine
 * @returns {UIPart}
 * @internal
 */
export function touchPart(engine) {
  injectUICSS();
  let pad = null, knob = null, bar = null, labels = '', stickId = null, lastBlur = 0;
  /** @type {TouchView} */ let cur;
  const held = new Set(), btnEls = new Map();
  const letGo = () => { for (const a of held) cur?.release(a); held.clear(); };
  const resetStick = () => { stickId = null; cur?.move(0, 0); if (knob) knob.style.transform = ''; };
  // release held touch state on local window blur as well as host blur counter
  const onWinBlur = () => { resetStick(); letGo(); };
  window.addEventListener('blur', onWinBlur);
  const makeStick = () => {
    pad = document.createElement('div'); knob = document.createElement('div');
    pad.className = 'threedog-stick'; knob.className = 'threedog-stick-knob';
    pad.appendChild(knob); engine.ui.root.appendChild(pad);
    const move = ev => {
      const r = pad.getBoundingClientRect(), R = r.width / 2, m = R * 0.72;
      if (m <= 0) return;
      let dx = ev.clientX - r.left - R, dy = ev.clientY - r.top - R;
      const l = Math.hypot(dx, dy); if (l > m) { dx *= m / l; dy *= m / l; }
      knob.style.transform = `translate(${dx}px,${dy}px)`; cur.move(dx / m, -dy / m);   // x right, y forward, length <= 1
    };
    pad.addEventListener('pointerdown', ev => { if (stickId !== null) return; stickId = ev.pointerId; pad.setPointerCapture(stickId); move(ev); });
    pad.addEventListener('pointermove', ev => { if (ev.pointerId === stickId) move(ev); });
    const end = ev => { if (ev.pointerId === stickId) resetStick(); };
    pad.addEventListener('pointerup', end); pad.addEventListener('pointercancel', end);
  };
  const button = b => {
    const el = document.createElement('button'); el.type = 'button'; el.className = 'threedog-touch-btn'; el.textContent = b.label;
    el.addEventListener('pointerdown', ev => { ev.preventDefault(); held.add(b.action); cur.press(b.action); });
    const up = () => { if (held.delete(b.action)) cur.release(b.action); };
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up); el.addEventListener('pointerleave', up);
    return el;
  };
  /** @param {TouchView} v */
  const draw = v => {
    cur = v;
    if (v.blur != null && v.blur !== lastBlur) { lastBlur = v.blur; resetStick(); letGo(); }
    if (v.stick && !pad) makeStick();
    if (pad) { pad.hidden = !v.stick; if (!v.stick && stickId !== null) resetStick(); }
    const key = v.buttons.map(b => b.action + ':' + b.label).join('|');
    if (key === labels) return;   // diff buttons by action so held buttons are not dropped when another button appears
    labels = key;
    if (!bar) { bar = document.createElement('div'); bar.className = 'threedog-touch-bar'; engine.ui.root.appendChild(bar); }
    const want = new Set(v.buttons.map(b => b.action));
    for (const [act, el] of btnEls) if (!want.has(act)) { if (held.delete(act)) cur.release(act); el.remove(); btnEls.delete(act); }
    for (const b of v.buttons) {
      let el = btnEls.get(b.action);
      if (!el) { el = button(b); btnEls.set(b.action, el); }
      else if (el.textContent !== b.label) el.textContent = b.label;
      bar.appendChild(el);
    }
  };
  return { show: draw, update: draw, dispose() { window.removeEventListener('blur', onWinBlur); if (cur) { letGo(); cur.move(0, 0); } btnEls.clear(); pad?.remove(); bar?.remove(); pad = knob = bar = null; } };
}
