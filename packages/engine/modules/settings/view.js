// Browser side: DOM event delegation and styles for the settings window.
// Layer: browser side (uses the DOM).
import { CSS, formatValue } from './strings.js';
import { injectUICSS } from '../../ui/browserUI.js';

const CSS_ESC = s => (globalThis.CSS?.escape ? globalThis.CSS.escape(s) : String(s).replace(/["\\]/g, '\\$&'));

/** Render the settings tabs + body shell */
export function renderSettingsShell({ sections, body }, { esc }) {
  const tabs = sections.map(s => `<button type="button" role="tab" class="threedog-btn threedog-tab${s.active ? ' is-active' : ''}" aria-selected="${s.active}" data-tab="${esc(s.id)}">${esc(s.title)}</button>`).join('');
  return `<div class="threedog-tabs" role="tablist">${tabs}</div><div class="threedog-set-body" role="tabpanel">${body}</div>`;
}

/**
 * Bind delegated settings DOM events on the window element and forward actions to dispatch(msg).
 * Used identically on browser and inside WebView2.
 */
export function bindSettingsDOM(el, dispatch) {
  injectUICSS(CSS);
  el.addEventListener('click', ev => {
    const b = /** @type {HTMLElement} */ (ev.target).closest?.('[data-tab],[data-set],[data-rebind],[data-reset],[data-locale],[data-save-export],[data-save-import],[data-fullscreen],[data-game]');
    if (!b || !el.contains(b)) return;
    const d = b.dataset;
    if (d.tab) dispatch({ type: 'tab', tab: d.tab });
    else if (d.set) { let v = d.value; try { v = JSON.parse(v); } catch { /* a string */ } dispatch({ type: 'set', key: d.set, value: v }); }
    else if (d.rebind) dispatch({ type: 'rebind', action: d.rebind });
    else if (d.reset === 'controls') dispatch({ type: 'resetControls' });
    else if (d.locale) dispatch({ type: 'locale', locale: d.locale });
    else if (d.saveExport) dispatch({ type: 'saveExport', slot: d.saveExport });
    else if ('saveImport' in d) dispatch({ type: 'saveImport' });
    else if ('fullscreen' in d) dispatch({ type: 'fullscreen' });
    else if (d.game) dispatch({ type: 'game', act: d.game, slot: d.slot ?? null });
  });
  // Slider: updates the value label locally while dragging, saves on release
  el.addEventListener('input', ev => {
    const r = /** @type {HTMLInputElement} */ (ev.target).closest?.('[data-range]'); if (!r) return;
    const key = r.dataset.range, v = +r.value;
    const lab = el.querySelector(`[data-val="${CSS_ESC(key)}"]`); if (lab) lab.textContent = formatValue(key, v);
    dispatch({ type: 'rangeInput', key, value: v });
  });
  el.addEventListener('change', ev => {
    const r = /** @type {HTMLInputElement} */ (ev.target).closest?.('[data-range]'); if (!r) return;
    dispatch({ type: 'rangeChange', key: r.dataset.range, value: +r.value });
  });
}
