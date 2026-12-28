// Browser side: performance panel + time/weather debugging. Collapsed by default; the action 'debugPanel' shows/hides it (presets.bindings.debug binds F3; debug({ open: true }) shows it at start). Quality, view distance and density are in the settings menu. Do not install this module in a release.
import { Vector2 } from 'three/webgpu';
import { readParams, keysSchema } from '../../core/base/params.js';
import GUI from 'three/addons/libs/lil-gui.module.min.js';
import { stats } from '../../render/backend.js';
/** @import { ModuleDef } from '../../types/core' */

// Note: the debug panel is a dev tool; its UI text is plain English, not in the string table; do not install this module in a release.
// The panel sits next to the core diagnostics as engine.dev.panel (composition): engine.dev (override / clear / view) is core and works without it.
/** engine.dev.panel (the debug panel) */
export class DebugPanel {
  /** @internal */
  constructor(engine, { open = false } = {}, mod = null) {
    /** @internal */ this.engine = engine;
    /** Panel root element @type {HTMLElement} */
    this.el = document.createElement('div');
    const el = this.el;
    el.className = 'threedog-debug'; el.hidden = !open;   // collapsed by default so it does not cover the game HUD
    el.innerHTML = `<style>
      .threedog-debug{position:fixed;top:calc(12px + env(safe-area-inset-top,0px));left:max(12px,env(safe-area-inset-left,0px));width:min(290px,calc(100% - 24px));max-height:calc(100% - 24px);overflow:auto;
        background:rgba(17,23,20,.82);color:#e9ece0;border:1px solid rgba(226,232,214,.14);border-radius:10px;font:12px/1.5 system-ui,"PingFang SC","Microsoft YaHei",sans-serif;z-index:var(--threedog-z-debug,10);backdrop-filter:blur(8px)}
      .threedog-debug .g{display:grid;grid-template-columns:repeat(3,1fr);gap:6px 10px;padding:10px 12px}
      .threedog-debug .s b{display:block;font:600 15px ui-monospace,Menlo,Consolas,monospace;font-variant-numeric:tabular-nums}
      .threedog-debug .s span{color:#a2ad9b;font-size:11px}
      .threedog-debug .res{font-family:ui-monospace,Menlo,monospace;white-space:pre-line;padding:0 12px 8px}
      .threedog-debug .k{display:flex;flex-wrap:wrap;gap:4px 12px;color:#a2ad9b}
      .threedog-debug [hidden]{display:none!important}
      .threedog-debug .ok{color:#8fd17a}.threedog-debug .mid{color:#f0b450}.threedog-debug .bad{color:#ef7d62}
      .threedog-debug .lil-gui{--width:100%;--background-color:transparent}
    </style>
    <div class="g">
      <div class="s"><b data-k="fps">--</b><span>FPS</span></div>
      <div class="s"><b data-k="ms">--</b><span>CPU ms/frame</span></div>
      <div class="s"><b data-k="calls">--</b><span>Draw calls</span></div>
      <div class="s"><b data-k="tris">--</b><span>Triangles</span></div>
      <div class="s"><b data-k="chunks">--</b><span>Visible/loaded</span></div>
      <div class="s"><b data-k="inst">--</b><span>Instances</span></div>
      <div class="s"><b data-k="apply">--</b><span>Upload ms</span></div>
      <div class="s"><b data-k="queue">--</b><span>Queued</span></div>
      <div class="s"><b data-k="clock">--</b><span>Time</span></div>
    </div>
    <div class="res k" data-k="budget" hidden></div>
    <div class="res k" data-k="startup" hidden></div>`;
    this.engine.ui.root.appendChild(el);
    /** @internal */ this.out = {}; el.querySelectorAll('[data-k]').forEach(n => this.out[n.dataset.k] = n);
    const e = engine;
    // three's lil-gui draws the controls; a control for a module that is not installed is not added
    /** The time and weather controls (lil-gui) */ this.gui = new GUI({ container: el, title: 'Debug' });
    if (engine.renderer.getSize(new Vector2()).x <= 600) this.gui.close();
    // time rows follow the calendar, not the sky: an indoor game without a sky still scrubs its clock
    if (e.calendar) {
      const t = { rate: e.time.rate, tod: e.calendar.timeOfDay };
      // ctx.mod: the module's own tracked entry, so the game's rate comes back when the panel leaves
      this.gui.add(t, 'rate', 0, 60, 1).name('Time scale').onChange(v => mod('time.rate', { set: v, layer: 'debug' }));
      /** @internal */ this.tod = this.gui.add(t, 'tod', 0, 1, 0.005).name('Time of day').onChange(v => e.calendar.timeOfDay = v);
    }
    if (e.weather) {   // options come from the game's weather table (its own types show up here automatically); names from the weather module's string table (weather.<name>)
      const names = Object.fromEntries([...Object.keys(e.weather.types), 'auto'].map(k => [e.weather.label(k), k])), w = { weather: e.weather.name };
      this.gui.add(w, 'weather', names).name('Weather').onChange(v => { if (v === 'auto') e.weather.auto = true; else { e.weather.auto = false; e.weather.set(v, { seconds: 8 }); } });
    }
    engine.i18n.set({ 'zh-CN': { 'debug.toggle': '调试面板' }, en: { 'debug.toggle': 'Debug panel' } });   // the settings menu's rebind page shows this name
  }

  /** Budget limits (empty object if budget is off: numbers are not colored) @internal */
  limits() { const b = this.engine.dev.budget; return b.enabled ? { ...Object.fromEntries([...b.metrics].map(([k, m]) => [k, m.limit])), ...b.limits } : {}; }

  /** @internal */
  stats(s) {
    const o = this.out, fmt = n => n >= 1e6 ? (n / 1e6).toFixed(2) + 'M' : n >= 1e3 ? (n / 1e3).toFixed(1) + 'k' : String(n), L = this.limits();
    // colors: green = within limit, yellow = slightly off (within 1.5x of an upper limit / above 0.6x of a lower limit), red = worse; no limit = no color
    const atMost = (v, lim) => lim == null ? '' : v <= lim ? 'ok' : v <= lim * 1.5 ? 'mid' : 'bad';
    const atLeast = (v, lim) => lim == null ? '' : v >= lim ? 'ok' : v >= lim * 0.6 ? 'mid' : 'bad';
    o.fps.textContent = s.fps.toFixed(0); o.fps.className = atLeast(s.fps, L.fps);
    o.ms.textContent = s.cpu.toFixed(1); o.ms.className = atMost(s.cpu, L.cpuMs);
    o.calls.textContent = s.calls; o.calls.className = atMost(s.calls, L.drawCalls);
    o.tris.textContent = fmt(s.tris); o.tris.className = atMost(s.tris, L.triangles);
    o.apply.className = atMost(s.apply, L.chunkApplyMs);
    const r = this.engine.dev.budget.report();
    o.budget.hidden = !r;
    const escH = x => String(x ?? '').replace(/[&<>"']/g, ch => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));
    if (r) o.budget.innerHTML = r.ok ? '<span class="ok">Budget OK</span>' : r.over.map(x => `<span class="bad">${escH(x.category)} ${x.value}/${x.limit}</span>`).join(' ') + (r.over[0].top.length ? '<br>' + r.over[0].top.map(t => `${escH(t.tag)} ${t.drawCalls}`).join(' · ') : '');
    const st = this.engine.dev.startup;
    o.startup.hidden = !st;
    if (st) {
      const slow = Object.entries(st.modules).map(([k, v]) => [k, (v.init ?? 0) + (v.ready ?? 0)]).sort((a, b) => b[1] - a[1])[0];
      o.startup.textContent = `Startup ${st.totalMs} ms` + (st.firstFrameMs != null ? ` · first frame ${st.firstFrameMs} ms` : '') + (slow ? ` · slowest ${slow[0]} ${slow[1]} ms` : '');
    }
    o.chunks.textContent = s.visible + '/' + s.loaded;
    o.inst.textContent = fmt(s.instances);
    o.apply.textContent = s.apply.toFixed(1);
    o.queue.textContent = s.queued;
    o.clock.textContent = this.engine.calendar?.clock ?? '--';
    if (this.tod && !this.tod.domElement.contains(document.activeElement)) { this.tod.object.tod = this.engine.calendar.timeOfDay; this.tod.updateDisplay(); }   // not while it is being typed or dragged
  }
}

const DEBUG_PANEL_PARAMS = keysSchema(['open']);

/**
 * Debug panel -> engine.dev.panel: performance panel, time and weather debugging. Collapsed by default; the action 'debugPanel' shows/hides it (presets.bindings.debug: F3); open: true shows it at start. Just do not install it in a release
 * @param {{ open?: boolean }} [opts]
 *   open: show the debug panel expanded at startup instead of collapsed (default false).
 * @returns {ModuleDef<DebugPanel>}
 */
export function debug(opts = {}) {
  readParams('debugPanel', DEBUG_PANEL_PARAMS, opts);
  let d = null; const prof = { n: 0, t: 0 };
  return {
    name: 'debugPanel', requires: ['@tools'], mount: 'dev.panel', skipKind: 'none', type: 'ui', params: DEBUG_PANEL_PARAMS, options: opts, label: 'Debug panel', optional: ['calendar', 'weather', 'terrain', 'settings'],
    install(e, ctx) { e.i18n.set({ 'zh-CN': { 'module.debugPanel': '调试面板' }, en: { 'module.debugPanel': 'debug panel' } });
      // Node/native has no DOM, so install a light stub when document is absent instead of constructing lil-gui.
      d = typeof document === 'undefined'
        ? { el: { hidden: !opts.open, remove() {} }, gui: { destroy() {} }, limits: () => ({}), stats() {} }
        : new DebugPanel(e, opts, ctx.mod);
      // the toggle action has no key of its own (presets.bindings.debug binds F3); optional: the panel works by code (panel.el.hidden) too
      ctx.input.define('debugPanel', { label: 'debug.toggle', optional: true });
      return d;
    },
    dispose() { d?.gui.destroy(); d?.el.remove?.(); },
    frame(dt, e) { if (!e.settings?.capturing && e.input.pressedRaw('debugPanel')) d.el.hidden = !d.el.hidden; },
    // open matters to a screenshot (the panel covers a corner)
    describe() { return { open: !d.el.hidden }; },
    afterRender(dt, e) {
      prof.n++; prof.t += dt;
      if (prof.t < 0.5) return;   // the text refreshes twice a second; the ms it shows and judges is the budget's median, the one reading describe and inspect.perf give
      const s = e.terrain?.stats || {}, info = stats(e.renderer);
      d.stats({ fps: prof.n / prof.t, cpu: e.dev.budget.values().cpuMs ?? 0, calls: info.drawCalls, tris: info.triangles, visible: s.visible ?? 0, loaded: s.loaded ?? 0, instances: s.instances ?? 0, apply: s.applyMs ?? 0, queued: s.queued ?? 0 });
      prof.n = prof.t = 0;
    },
  };
}

export const handRolled = 'none: a dev overlay is ordinary DOM with no shape of its own';
