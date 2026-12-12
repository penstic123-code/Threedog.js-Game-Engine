// Browser side: default 'prompt' UI part: the "E · Talk" label that follows the nearest interaction. Interactions picks the target and projects it to the screen;
// this only draws { x, y, text } and turns a click into view.use() (the op interaction.use). Picture: CSS class .threedog-prompt (ui.css).
import { injectUICSS, placeAt } from '../../ui/browserUI.js';
/** @import { Engine, UIPart } from '../../types/core' */
/** @import { PromptView } from '../../types/gameplay' */

/**
 * @param {Engine} engine
 * @returns {UIPart}
 * @internal
 */
export function promptPart(engine) {
  injectUICSS();
  let el = null;
  /** @type {PromptView | null} */ let cur = null;
  return {
    /** @param {PromptView} d */
    update(d) {
      if (!el) { el = document.createElement('div'); el.className = 'threedog-prompt'; el.addEventListener('click', () => cur?.use()); engine.ui.root.appendChild(el); }
      cur = d;
      el.hidden = d.onScreen === false;
      if (el.textContent !== d.text) el.textContent = d.text;
      // a hold interaction: the fill is a background gradient on the same element (no extra node), look via CSS var --progress
      if (d.progress != null) el.style.setProperty('--progress', String(d.progress)); else el.style.removeProperty('--progress');
      el.classList.toggle('threedog-prompt-hold', d.progress != null);
      placeAt(el, d.x, d.y);
    },
    hide() { if (el) el.hidden = true; cur = null; },
    dispose() { el?.remove(); el = null; },
  };
}
