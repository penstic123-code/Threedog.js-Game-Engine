// Browser side: default 'prompt' UI part: the "E · Talk" label that follows the nearest interaction. Interactions picks the target and projects it to the screen;
// this only draws { x, y, text } and turns a click into view.use() (the op interaction.use). Picture: CSS class .threedog-prompt (ui.css).
import { injectUICSS, placeAt } from '../../ui/browserUI.js';
/** @import { Engine, UIPart } from '../../types/core' */
/** @import { PromptView } from '../../types/gameplay' */

/**
 * @param {Engine} engine
 * @param {(down: () => boolean) => void} hold
 * @returns {UIPart}
 * @internal
 */
export function promptPart(engine, hold) {
  injectUICSS();
  let el = null;
  /** @type {PromptView | null} */ let cur = null;
  let press = null;
  let heldClick = false;
  function release(event) {
    if (press?.pointerId === event.pointerId) press = null;
  }
  return {
    /** @param {PromptView} d */
    update(d) {
      if (!el) {
        el = document.createElement('div');
        el.className = 'threedog-prompt';
        el.addEventListener('pointerdown', event => {
          if (event.button !== 0 || !event.isPrimary || press) return;
          heldClick = cur?.progress != null;
          if (!heldClick) return;
          el.setPointerCapture(event.pointerId);
          press = event;
          hold(() => press === event);
        });
        for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) el.addEventListener(type, release);
        el.addEventListener('click', () => {
          if (!heldClick && cur?.progress == null) cur?.use();
          heldClick = false;
        });
        engine.ui.root.appendChild(el);
      }
      if (cur?.id !== d.id || d.onScreen === false) press = null;
      cur = d;
      el.hidden = d.onScreen === false;
      if (el.textContent !== d.text) el.textContent = d.text;
      // a hold interaction: the fill is a background gradient on the same element (no extra node), look via CSS var --progress
      if (d.progress != null) el.style.setProperty('--progress', String(d.progress)); else el.style.removeProperty('--progress');
      el.classList.toggle('threedog-prompt-hold', d.progress != null);
      placeAt(el, d.x, d.y);
    },
    hide() { if (el) el.hidden = true; cur = press = null; },
    dispose() { cur = press = null; el?.remove(); el = null; },
  };
}
