// Browser side: default DOM HUD parts (hud.marker, hud.counter, hud.bar, hud.button, hud.hint).
// hud/index.js keeps the logic (targets, projection, edge arrows, quest sync) and hands each part plain data;
// a game replaces any of them with engine.ui.set('hud.counter', ...) or turns it off with false.
// Picture: CSS classes .threedog-hud .threedog-hud-stats .threedog-hud-marker .threedog-hud-arrow .threedog-hud-counter .threedog-hud-bar;
//   colors follow ui.theme bg / fg / accent unless ui.theme hudBg / hudFg / hudAccent say otherwise; layout is plain CSS, so ui.css moves the stats column, sizes, fonts.
//   Inner HTML: ui.templates.hudMarker / hudCounter / hudBar (data, { esc, t }) => HTML.
import { esc, injectUICSS, placeAt } from '../../ui/browserUI.js';
import { keyed } from '../../core/input/inputPad.js';   // "E · Talk", the same as the interaction prompt
/** @import { Engine } from '../../types/core' */

const CSS = `
.threedog-hud{position:fixed;inset:0;pointer-events:none;z-index:var(--threedog-z-hud);font:13px/1.4 var(--threedog-font);color:var(--threedog-hud-fg)}
.threedog-hud-stats{position:absolute;display:flex;flex-direction:column;gap:6px;--hx:calc(12px + env(safe-area-inset-left,0px));--hy:calc(12px + env(safe-area-inset-top,0px))}
.threedog-hud-top-left,.threedog-hud-left,.threedog-hud-bottom-left{left:var(--hx)}
.threedog-hud-top-right,.threedog-hud-right,.threedog-hud-bottom-right{right:calc(12px + env(safe-area-inset-right,0px));align-items:flex-end}
.threedog-hud-top,.threedog-hud-bottom{left:50%;transform:translateX(-50%);align-items:center}
.threedog-hud-top-left,.threedog-hud-top,.threedog-hud-top-right{top:var(--hy)}
.threedog-hud-bottom-left,.threedog-hud-bottom,.threedog-hud-bottom-right{bottom:calc(12px + env(safe-area-inset-bottom,0px))}
.threedog-hud-left,.threedog-hud-right{top:50%;transform:translateY(-50%)}
.threedog-hud-counter,.threedog-hud-bar,.threedog-hud-hint{background:var(--threedog-hud-bg);border-radius:var(--threedog-radius-small);padding:4px 10px;min-width:120px}
.threedog-hud-bar-track{height:6px;border-radius:3px;background:var(--threedog-line);overflow:hidden;margin-top:3px}
.threedog-hud-bar-fill{height:100%;width:calc(var(--threedog-hud-fill,0) * 100%);background:var(--threedog-hud-accent)}
.threedog-hud-marker{position:absolute;left:0;top:0;transform:translate(-50%,-100%);display:flex;flex-direction:column;align-items:center;white-space:nowrap;text-shadow:var(--threedog-shadow-small)}
/* display:flex above beats the browser [hidden] rule: a hidden marker stayed drawn with its last label */
.threedog-hud-marker[hidden]{display:none}
.threedog-hud-marker::after{content:'';width:10px;height:10px;margin-top:2px;border-radius:50%;background:var(--threedog-hud-accent)}
.threedog-hud-marker.threedog-hud-arrow{transform:translate(-50%,-50%)}
.threedog-hud-marker.threedog-hud-arrow::after{width:0;height:0;border-radius:0;border:7px solid transparent;border-left:12px solid var(--threedog-hud-accent);order:-1;transform:rotate(var(--threedog-hud-angle,0rad))}
.threedog-hud-stats .threedog-hud-button{pointer-events:auto}
.threedog-hud-dist{color:var(--threedog-hud-accent);font-size:12px}
`;

/**
 * Declare the default HUD parts. Containers are created on first use (a game that replaces every part gets no empty HUD layer).
 * @param {Engine} e
 * @param {any} ctx
 * @returns {{ beginFrame(): void, endFrame(): void, dispose(): void }}
 */
export function defineHudParts(e, ctx) {
  let root = null, layerW = -1;
  const containers = () => {
    if (!root) {
      injectUICSS(CSS);
      const layer = document.createElement('div'); layer.className = 'threedog-ui threedog-hud';
      e.ui.root.appendChild(layer);
      // one stats column per screen anchor, made when a counter / bar first asks for it
      const cols = new Map();
      const column = (anchor = 'top-left') => {
        let c = cols.get(anchor);
        if (!c) { c = document.createElement('div'); c.className = `threedog-hud-stats threedog-hud-${anchor}`; layer.appendChild(c); cols.set(anchor, c); }
        return c;
      };
      root = { layer, column, width: () => (layerW >= 0 ? layerW : layer.clientWidth) };
    }
    return root;
  };
  const tools = { esc, t: (k, p) => e.i18n.t(k, p) };
  const tpl = name => e.ui.templates[name];

  // One marker: update({ x, y, arrow, angle, label, icon, distance }) moves and redraws it; hide() hides it
  ctx.ui.define('hud.marker', () => {
    const el = document.createElement('div');
    el.className = 'threedog-hud-marker'; el.hidden = true; containers().layer.appendChild(el);
    let html = null, icon, label, distance, tplFn, arrow = false, angle = '', hidden = true, half = 0, dirtyHalf = true;
    return {
      el,
      update(d) {
        const t = tpl('hudMarker');
        let contentChanged = false;
        if (t || t !== tplFn || d.icon !== icon || d.label !== label || d.distance !== distance) {
          tplFn = t; icon = d.icon; label = d.label; distance = d.distance;
          const h = t ? t(d, tools) : `${d.icon || d.label ? `<span class="threedog-hud-label">${esc(d.icon)} ${esc(d.label)}</span>` : ''}${d.distance ? `<span class="threedog-hud-dist">${esc(d.distance)}</span>` : ''}`;
          if (h !== html) { html = h; el.innerHTML = h; contentChanged = true; }   // rebuild only when the text changed (called every frame)
        }
        const arrowChanged = d.arrow !== arrow;
        if (hidden) { el.hidden = false; hidden = false; }
        if (arrowChanged) { arrow = d.arrow; el.classList.toggle('threedog-hud-arrow', arrow); }
        if (arrow) {
          const a = d.angle.toFixed(3) + 'rad';
          if (a !== angle) { angle = a; el.style.setProperty('--threedog-hud-angle', a); }
        }
        // An edge arrow is centered on its spot, so a long label would run off the screen: keep the whole marker inside
        if (contentChanged || arrowChanged) dirtyHalf = true;
        if (arrow && dirtyHalf) { half = el.offsetWidth / 2; dirtyHalf = false; }
        const h = arrow ? half : 0, w = containers().width();
        placeAt(el, h && w ? Math.min(Math.max(d.x, h), w - h) : d.x, d.y);
      },
      hide() { if (!hidden) { el.hidden = true; hidden = true; } },
      dispose() { el.remove(); },
    };
  }, { multi: true });

  // a counter / bar lives in the column of its anchor; a changed anchor moves the element there
  const place = (el, d) => { const col = containers().column(d.anchor ?? 'top-left'); if (el.parentNode !== col) col.appendChild(el); };
  const setAlpha = (el, opacity) => { if (opacity !== undefined) el.style.opacity = opacity === 1 ? '' : String(opacity); };

  // a text box placed at its anchor (counter, key hint): the part is one div, write(el, d) fills it
  const box = (cls, write) => () => {
    const el = document.createElement('div'); el.className = cls;
    return { el, update(d) { place(el, d); setAlpha(el, d.opacity); write(el, d); }, dispose() { el.remove(); } };
  };

  ctx.ui.define('hud.counter', box('threedog-hud-counter', (el, d) => {
    const t = tpl('hudCounter');
    if (t) el.innerHTML = t(d, tools);
    // value is a number (a count, with max: 2 / 5) or text (a time '08:30', a quest step): one counter for both, no second widget.
    // No value = the label alone: a status line that has no number yet must not read "0". No label = the value alone: the id is the game's handle, not text for the player
    else el.textContent = [d.icon, d.label, d.value == null ? null : d.max != null ? `${d.value} / ${d.max}` : d.value].filter(x => x != null && x !== '').join(' ');
  }), { multi: true });

  // A button is plain DOM over the canvas, so a press on it never reaches the canvas input (no shot, no look-drag, no pointer lock). A click gives keyboard focus back to the
  // game (a button left focused would answer the next Enter), and the label goes through engine.i18n.t like every other text.
  ctx.ui.define('hud.button', () => {
    const el = document.createElement('button'); el.type = 'button'; el.className = 'threedog-btn threedog-hud-button';
    let run = null;
    el.addEventListener('click', () => { el.blur(); run?.(); });
    return {
      el,
      update(d) {
        place(el, d); setAlpha(el, d.opacity); run = d.run;
        el.textContent = [d.icon, keyed(d.key, d.label == null ? '' : e.i18n.t(d.label))].filter(x => x).join(' ');
      },
      dispose() { el.remove(); },
    };
  }, { multi: true });

  // "E · Talk": d.key is already the input label of the action (hud keeps it current); not clickable, so it never takes the mouse
  ctx.ui.define('hud.hint', box('threedog-hud-hint', (el, d) => { el.textContent = keyed(d.key, d.label == null ? '' : e.i18n.t(d.label)); }), { multi: true });

  ctx.ui.define('hud.bar', () => {
    const el = document.createElement('div'); el.className = 'threedog-hud-bar';
    let label;
    return {
      el,
      update(d) {
        place(el, d); setAlpha(el, d.opacity);
        const t = tpl('hudBar');
        if (t) { el.innerHTML = t(d, tools); return; }
        if (label !== d.label || !el.firstChild) { label = d.label; el.innerHTML = `${d.label ? `<span>${esc(d.label)}</span>` : ''}<div class="threedog-hud-bar-track"><div class="threedog-hud-bar-fill"></div></div>`; }
        el.style.setProperty('--threedog-hud-fill', Math.max(0, Math.min(1, (d.value ?? 0) / (d.max ?? 1))));
      },
      dispose() { el.remove(); },
    };
  }, { multi: true });

  return {
    beginFrame() { layerW = root ? root.layer.clientWidth : -1; },
    endFrame() { layerW = -1; },
    dispose() { root?.layer.remove(); root = null; },
  };
}
