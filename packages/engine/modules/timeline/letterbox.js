// Browser side: timeline letterbox bars and skip button UI part.
// Built once when the module installs; Timeline._refreshUI() updates it per run.
import { injectUICSS } from '../../ui/browserUI.js';

export function buildLetterbox(t, ctx) {
  ctx.ui.define('timeline.letterbox', e => {
    injectUICSS(`
.threedog-letterbox{position:fixed;left:0;right:0;height:0;background:var(--threedog-letterbox-bg,var(--threedog-loading-bg));z-index:var(--threedog-z-letterbox);pointer-events:none;transition:height var(--threedog-letterbox-speed,.5s) ease}
.threedog-letterbox-top{top:0}.threedog-letterbox-bottom{bottom:0}
.threedog-letterbox.is-on{height:var(--threedog-letterbox-size,11%)}
.threedog-letterbox-skip{position:absolute;right:calc(16px + env(safe-area-inset-right,0px));bottom:12px;font:12px var(--threedog-font);color:var(--threedog-muted);
background:none;border:0;cursor:pointer;pointer-events:auto;opacity:0;transition:opacity .4s}
.threedog-letterbox.is-on .threedog-letterbox-skip.is-on{opacity:.8}
.threedog-letterbox-skip:hover,.threedog-letterbox-skip:focus-visible{color:var(--threedog-fg);outline:none}
@media (prefers-reduced-motion:reduce){.threedog-letterbox{transition:none}}
`);
    const bar = cls => { const b = document.createElement('div'); b.className = `threedog-ui threedog-letterbox ${cls}`; e.ui.root.appendChild(b); return b; };
    const top = bar('threedog-letterbox-top');
    const bottom = bar('threedog-letterbox-bottom');
    const skipBtn = document.createElement('button');
    skipBtn.type = 'button'; skipBtn.className = 'threedog-letterbox-skip';
    let skipFn = null;
    skipBtn.addEventListener('click', () => skipFn?.());
    bottom.appendChild(skipBtn);
    return {
      update({ on, canSkip, skipText, skip }) {
        skipFn = skip ?? null;
        top.classList.toggle('is-on', on); bottom.classList.toggle('is-on', on);
        skipBtn.textContent = skipText;
        skipBtn.classList.toggle('is-on', canSkip);
        skipBtn.hidden = !canSkip;
      },
      dispose() { top.remove(); bottom.remove(); },
    };
  });
  /** @internal */ t._letterbox = t.engine.ui.get('timeline.letterbox');
  t._track(t.engine.events.on('i18n:change', () => t._refreshUI()));
  t._track(t.engine.events.on('input:rebind', () => t._refreshUI()));
}
