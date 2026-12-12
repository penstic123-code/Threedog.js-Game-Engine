// Minimal DOM + Browser API shim for running three.js webgpu_*.html examples in Node.
// Only provides enough surface for examples and addons (OrbitControls, lil-gui, Stats, loaders) to reach rendering.
import { readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { resolve, extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker as NodeWorker } from 'node:worker_threads';
import { decodeImage } from '../../tools/lib/image.mjs';
import { mulberry32 } from '../../engine/core/base/mulberry32.js';   // the one PRNG; scoreboard-ref.mjs injects the same source into Chrome
import { installNodePolyfills } from '../src/nodePolyfills.js';

const MIME = {
  '.js': 'text/javascript', '.mjs': 'text/javascript', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.hdr': 'application/octet-stream', '.exr': 'application/octet-stream', '.ktx2': 'application/octet-stream',
  '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.bin': 'application/octet-stream',
  '.wasm': 'application/wasm', '.svg': 'image/svg+xml', '.css': 'text/css', '.txt': 'text/plain',
};

function makeStyle() {
  return new Proxy({ cssText: '' }, {
    get(t, k) {
      if (k === 'setProperty') return (p, v) => { t[p] = v; };
      if (k === 'removeProperty') return p => { delete t[p]; };
      if (k === 'getPropertyValue') return p => t[p] ?? '';
      return t[k] ?? '';
    },
    set(t, k, v) { t[k] = v; return true; },
  });
}

const NAMED_COLORS = {
  black: [0, 0, 0, 255], white: [255, 255, 255, 255], red: [255, 0, 0, 255], green: [0, 128, 0, 255],
  lime: [0, 255, 0, 255], blue: [0, 0, 255, 255], yellow: [255, 255, 0, 255], cyan: [0, 255, 255, 255],
  magenta: [255, 0, 255, 255], orange: [255, 165, 0, 255], purple: [128, 0, 128, 255], gray: [128, 128, 128, 255],
  grey: [128, 128, 128, 255], transparent: [0, 0, 0, 0],
};

function parseCssColor(s) {
  if (typeof s !== 'string') return [0, 0, 0, 255];
  const str = s.trim().toLowerCase();
  if (NAMED_COLORS[str]) return NAMED_COLORS[str];
  if (str.startsWith('#')) {
    const h = str.slice(1);
    if (h.length === 3) return [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16), 255];
    if (h.length === 6) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), 255];
    if (h.length === 8) return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16), parseInt(h.slice(6, 8), 16)];
  }
  const m = str.match(/^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/);
  if (m) return [Math.min(255, +m[1]) | 0, Math.min(255, +m[2]) | 0, Math.min(255, +m[3]) | 0, m[4] !== undefined ? Math.round(Math.min(1, Math.max(0, +m[4])) * 255) : 255];
  const hm = str.match(/^hsla?\(\s*([\d.]+)(?:deg)?\s*[,\s]\s*([\d.]+)%\s*[,\s]\s*([\d.]+)%(?:\s*[,/]\s*([\d.]+))?\s*\)$/);
  if (hm) {
    const h = (((+hm[1]) % 360) + 360) % 360 / 60, s = Math.min(1, Math.max(0, +hm[2] / 100)), l = Math.min(1, Math.max(0, +hm[3] / 100));
    const c = (1 - Math.abs(2 * l - 1)) * s, x = c * (1 - Math.abs(h % 2 - 1)), m0 = l - c / 2;
    let r = 0, g = 0, b = 0;
    if (h < 1) { r = c; g = x; } else if (h < 2) { r = x; g = c; } else if (h < 3) { g = c; b = x; }
    else if (h < 4) { g = x; b = c; } else if (h < 5) { r = x; b = c; } else { r = c; b = x; }
    return [Math.round((r + m0) * 255), Math.round((g + m0) * 255), Math.round((b + m0) * 255), hm[4] !== undefined ? Math.round(Math.min(1, Math.max(0, +hm[4])) * 255) : 255];
  }
  return [0, 0, 0, 255];
}

function sampleGradient(grad, x, y) {
  let t = 0;
  if (grad.kind === 'linear') {
    const dx = grad.x1 - grad.x0, dy = grad.y1 - grad.y0, len2 = dx * dx + dy * dy;
    t = len2 > 0 ? ((x - grad.x0) * dx + (y - grad.y0) * dy) / len2 : 0;
  } else {
    const dist = Math.hypot(x - grad.x1, y - grad.y1);
    const span = Math.max(1e-6, grad.r1 - grad.r0);
    t = (dist - grad.r0) / span;
  }
  t = Math.min(1, Math.max(0, t));
  const stops = grad.stops;
  if (!stops.length) return [0, 0, 0, 255];
  if (t <= stops[0].t) return stops[0].c;
  for (let i = 1; i < stops.length; i++) {
    if (t <= stops[i].t) {
      const a = stops[i - 1], b = stops[i];
      const f = b.t > a.t ? (t - a.t) / (b.t - a.t) : 0;
      return [
        Math.round(a.c[0] + (b.c[0] - a.c[0]) * f),
        Math.round(a.c[1] + (b.c[1] - a.c[1]) * f),
        Math.round(a.c[2] + (b.c[2] - a.c[2]) * f),
        Math.round(a.c[3] + (b.c[3] - a.c[3]) * f),
      ];
    }
  }
  return stops[stops.length - 1].c;
}

function make2DContext(canvas) {
  const noop = () => {};
  let bufW = 0, bufH = 0, buf = new Uint8ClampedArray(0);
  const ensureBuf = () => {
    const w = Math.max(0, canvas.width | 0), h = Math.max(0, canvas.height | 0);
    if (w !== bufW || h !== bufH) {
      bufW = w; bufH = h;
      buf = new Uint8ClampedArray(w * h * 4);
    }
    return buf;
  };
  const ctx = {
    canvas,
    fillStyle: '#000', strokeStyle: '#000', lineWidth: 1, font: '10px sans-serif',
    textAlign: 'start', textBaseline: 'alphabetic', globalAlpha: 1, globalCompositeOperation: 'source-over',
    fillRect(x, y, w, h) {
      const d = ensureBuf();
      if (!bufW || !bufH) return;
      const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
      const x1 = Math.min(bufW, Math.ceil(x + w)), y1 = Math.min(bufH, Math.ceil(y + h));
      const isGrad = ctx.fillStyle && typeof ctx.fillStyle === 'object' && ctx.fillStyle._isGrad;
      const solid = isGrad ? null : parseCssColor(ctx.fillStyle);
      const ga = Math.min(1, Math.max(0, ctx.globalAlpha ?? 1));
      for (let py = y0; py < y1; py++) {
        for (let px = x0; px < x1; px++) {
          const c = isGrad ? sampleGradient(ctx.fillStyle, px + 0.5, py + 0.5) : solid;
          const off = (py * bufW + px) * 4;
          const sa = (c[3] / 255) * ga;
          if (sa >= 0.999) {
            d[off] = c[0]; d[off + 1] = c[1]; d[off + 2] = c[2]; d[off + 3] = 255;
          } else if (sa > 0) {
            const da = d[off + 3] / 255;
            const oa = sa + da * (1 - sa);
            if (oa > 0) {
              d[off] = Math.round((c[0] * sa + d[off] * da * (1 - sa)) / oa);
              d[off + 1] = Math.round((c[1] * sa + d[off + 1] * da * (1 - sa)) / oa);
              d[off + 2] = Math.round((c[2] * sa + d[off + 2] * da * (1 - sa)) / oa);
              d[off + 3] = Math.round(oa * 255);
            }
          }
        }
      }
    },
    clearRect(x, y, w, h) {
      const d = ensureBuf();
      if (!bufW || !bufH) return;
      const x0 = Math.max(0, Math.floor(x)), y0 = Math.max(0, Math.floor(y));
      const x1 = Math.min(bufW, Math.ceil(x + w)), y1 = Math.min(bufH, Math.ceil(y + h));
      for (let py = y0; py < y1; py++) {
        const row = py * bufW * 4;
        d.fill(0, row + x0 * 4, row + x1 * 4);
      }
    },
    strokeRect: noop, fillText: noop, strokeText: noop,
    measureText: t => ({ width: String(t ?? '').length * 6 }),
    beginPath: noop, closePath: noop, moveTo: noop, lineTo: noop, arc: noop, arcTo: noop,
    bezierCurveTo: noop, quadraticCurveTo: noop, rect: noop, ellipse: noop,
    fill: noop, stroke: noop, clip: noop, save: noop, restore: noop,
    translate: noop, scale: noop, rotate: noop, setTransform: noop, resetTransform: noop, transform: noop,
    drawImage(img, ...args) {
      const d = ensureBuf();
      if (!bufW || !bufH || !img) return;
      const srcData = img.data, sw0 = img.width | 0, sh0 = img.height | 0;
      if (!srcData || !sw0 || !sh0) return;
      let sx = 0, sy = 0, sw = sw0, sh = sh0, dx = 0, dy = 0, dw = sw0, dh = sh0;
      if (args.length === 2) { [dx, dy] = args; }
      else if (args.length === 4) { [dx, dy, dw, dh] = args; }
      else if (args.length >= 8) { [sx, sy, sw, sh, dx, dy, dw, dh] = args; }
      const x0 = Math.max(0, Math.floor(dx)), y0 = Math.max(0, Math.floor(dy));
      const x1 = Math.min(bufW, Math.ceil(dx + dw)), y1 = Math.min(bufH, Math.ceil(dy + dh));
      if (dw <= 0 || dh <= 0) return;
      for (let py = y0; py < y1; py++) {
        const v = Math.min(sh0 - 1, Math.max(0, Math.floor(sy + ((py - dy) / dh) * sh)));
        for (let px = x0; px < x1; px++) {
          const u = Math.min(sw0 - 1, Math.max(0, Math.floor(sx + ((px - dx) / dw) * sw)));
          const si = (v * sw0 + u) * 4, di = (py * bufW + px) * 4;
          d[di] = srcData[si]; d[di + 1] = srcData[si + 1]; d[di + 2] = srcData[si + 2]; d[di + 3] = srcData[si + 3];
        }
      }
    },
    putImageData(imgData, dx = 0, dy = 0) {
      const d = ensureBuf();
      if (!bufW || !bufH || !imgData?.data) return;
      const sw = imgData.width | 0, sh = imgData.height | 0;
      for (let y = 0; y < sh; y++) {
        const ty = y + (dy | 0);
        if (ty < 0 || ty >= bufH) continue;
        for (let x = 0; x < sw; x++) {
          const tx = x + (dx | 0);
          if (tx < 0 || tx >= bufW) continue;
          const si = (y * sw + x) * 4, di = (ty * bufW + tx) * 4;
          d[di] = imgData.data[si]; d[di + 1] = imgData.data[si + 1]; d[di + 2] = imgData.data[si + 2]; d[di + 3] = imgData.data[si + 3];
        }
      }
    },
    createLinearGradient(x0, y0, x1, y1) {
      const g = { _isGrad: true, kind: 'linear', x0, y0, x1, y1, stops: [], addColorStop(t, c) { this.stops.push({ t, c: parseCssColor(c) }); this.stops.sort((a, b) => a.t - b.t); } };
      return g;
    },
    createRadialGradient(x0, y0, r0, x1, y1, r1) {
      const g = { _isGrad: true, kind: 'radial', x0, y0, r0, x1, y1, r1, stops: [], addColorStop(t, c) { this.stops.push({ t, c: parseCssColor(c) }); this.stops.sort((a, b) => a.t - b.t); } };
      return g;
    },
    createPattern: () => null,
    getImageData(sx = 0, sy = 0, sw, sh) {
      const d = ensureBuf();
      const w = (sw ?? bufW) | 0, h = (sh ?? bufH) | 0;
      const out = new Uint8ClampedArray(Math.max(0, w * h * 4));
      if (sx === 0 && sy === 0 && w === bufW && h === bufH) {
        out.set(d);
        return { width: w, height: h, data: out };
      }
      for (let y = 0; y < h; y++) {
        const syi = (sy | 0) + y;
        if (syi < 0 || syi >= bufH) continue;
        for (let x = 0; x < w; x++) {
          const sxi = (sx | 0) + x;
          if (sxi < 0 || sxi >= bufW) continue;
          const si = (syi * bufW + sxi) * 4, di = (y * w + x) * 4;
          out[di] = d[si]; out[di + 1] = d[si + 1]; out[di + 2] = d[si + 2]; out[di + 3] = d[si + 3];
        }
      }
      return { width: w, height: h, data: out };
    },
    createImageData: (w, h) => ({ width: w, height: h, data: new Uint8ClampedArray(w * h * 4) }),
    _getPixels: ensureBuf,
  };
  return ctx;
}

class MockEventTarget {
  constructor() { this._listeners = new Map(); }
  addEventListener(type, fn) {
    if (!fn) return;
    let s = this._listeners.get(type);
    if (!s) { s = new Set(); this._listeners.set(type, s); }
    s.add(fn);
  }
  removeEventListener(type, fn) { this._listeners.get(type)?.delete(fn); }
  dispatchEvent(ev) {
    const s = this._listeners.get(ev?.type);
    if (s) for (const fn of [...s]) { try { fn.call(this, ev); } catch {} }
    return true;
  }
}

class MockElement extends MockEventTarget {
  constructor(tag = 'div', width = 640, height = 360) {
    super();
    this.tagName = tag.toUpperCase();
    this.nodeName = this.tagName;
    this.nodeType = 1;
    this.id = '';
    this.className = '';
    this.style = makeStyle();
    this.dataset = {};
    this._attrs = new Map();
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.parentElement = null;
    this.innerHTML = '';
    this.textContent = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.type = '';
    this.width = width;
    this.height = height;
    this.clientWidth = width;
    this.clientHeight = height;
    this.offsetWidth = width;
    this.offsetHeight = height;
    this.scrollWidth = width;
    this.scrollHeight = height;
    this.classList = {
      _set: new Set(),
      add(...xs) { xs.forEach(x => this._set.add(x)); },
      remove(...xs) { xs.forEach(x => this._set.delete(x)); },
      toggle(x, f) { const on = f !== undefined ? !!f : !this._set.has(x); on ? this._set.add(x) : this._set.delete(x); return on; },
      contains(x) { return this._set.has(x); },
    };
  }
  get firstChild() { return this.children[0] ?? null; }
  get lastChild() { return this.children[this.children.length - 1] ?? null; }
  get nextSibling() { return null; }
  get ownerDocument() { return globalThis.document; }
  getRootNode() { return globalThis.document; }
  appendChild(c) { if (c) { c.parentNode = this; c.parentElement = this; this.children.push(c); } return c; }
  append(...cs) { cs.forEach(c => { if (c && typeof c === 'object') this.appendChild(c); }); }
  prepend(...cs) { cs.forEach(c => { if (c && typeof c === 'object') this.appendChild(c); }); }
  removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); if (c) { c.parentNode = null; c.parentElement = null; } return c; }
  insertBefore(c, ref) { const i = this.children.indexOf(ref); if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); if (c) { c.parentNode = this; c.parentElement = this; } return c; }
  replaceChild(n, o) { const i = this.children.indexOf(o); if (i >= 0) this.children[i] = n; return o; }
  remove() { this.parentNode?.removeChild(this); }
  contains(c) { return c === this || this.children.includes(c); }
  cloneNode() { return new MockElement(this.tagName, this.width, this.height); }
  setAttribute(k, v) { this._attrs.set(k, String(v)); if (k === 'id') this.id = String(v); }
  getAttribute(k) { return this._attrs.get(k) ?? null; }
  removeAttribute(k) { this._attrs.delete(k); }
  hasAttribute(k) { return this._attrs.has(k); }
  toggleAttribute(k, force) {
    const on = force !== undefined ? !!force : !this._attrs.has(k);
    if (on) this._attrs.set(k, ''); else this._attrs.delete(k);
    return on;
  }
  getBoundingClientRect() { return { left: 0, top: 0, width: this.width, height: this.height, right: this.width, bottom: this.height, x: 0, y: 0 }; }
  querySelector(sel) {
    if (!sel) return null;
    if (sel.startsWith('#')) return globalThis.document?.getElementById(sel.slice(1)) ?? null;
    const m = sel.match(/#([A-Za-z0-9_-]+)/);
    if (m) return globalThis.document?.getElementById(m[1]) ?? null;
    return null;
  }
  querySelectorAll() { return []; }
  getElementsByTagName() { return []; }
  getElementsByClassName() { return []; }
  closest() { return null; }
  focus() {}
  blur() {}
  click() {}
  select() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  getContext(type) {
    if (type === '2d') return this._ctx2d ?? (this._ctx2d = make2DContext(this));
    return null;
  }
  get data() {
    if (this._data !== undefined) return this._data;
    return this._ctx2d ? this._ctx2d._getPixels() : undefined;
  }
  set data(v) { this._data = v; }
  toDataURL() { return 'data:image/png;base64,'; }
}

const remoteCacheDir = fileURLToPath(new URL('../out/scoreboard/remote', import.meta.url));

export function installDomShim({ examplesDir, threeDir, htmlIds = [], htmlTextById = {}, width = 640, height = 360 }) {
  installNodePolyfills();
  // Deterministic PRNG (mulberry32)
  const rng = { state: 12345 };
  Math.random = () => mulberry32(rng);

  // Deterministic clock & rAF queue
  let simTime = 0;
  let nextRafId = 1;
  const rafQueue = new Map();
  globalThis.__scoreboardPendingLoads = new Set();

  // wasm 实例化（meshoptimizer 等）是真实耗时的异步加载：浏览器里动画循环跑得慢所以总能等到，这里虚拟帧很快，必须显式等
  for (const fn of ['instantiate', 'compile']) {
    const orig = WebAssembly[fn].bind(WebAssembly);
    WebAssembly[fn] = (...a) => {
      const p = orig(...a);
      globalThis.__scoreboardPendingLoads.add(p);
      p.finally(() => globalThis.__scoreboardPendingLoads.delete(p)).catch(() => {});
      return p;
    };
  }

  const perf = globalThis.performance ?? {};
  try {
    Object.defineProperty(perf, 'now', { value: () => simTime, configurable: true, writable: true });
  } catch {
    globalThis.performance = { now: () => simTime };
  }
  Date.now = () => 1700000000000 + Math.floor(simTime);

  const requestAnimationFrame = cb => {
    const id = nextRafId++;
    rafQueue.set(id, cb);
    return id;
  };
  const cancelAnimationFrame = id => { rafQueue.delete(id); };
  globalThis.requestAnimationFrame = requestAnimationFrame;
  globalThis.cancelAnimationFrame = cancelAnimationFrame;
  globalThis.__scoreboardFrameClock = { requestAnimationFrame, cancelAnimationFrame };
  // 虚拟定时器：delay>0 的 setTimeout/setInterval 只随 simTime 走（与 Chrome 参考页同一套规则），
  // 否则"每 100 ms 走一步"类例子的步数取决于两边各自的真实耗时。delay<=0 是让出事件循环，保持真实。
  const realSetTimeout = globalThis.setTimeout.bind(globalThis);
  const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
  globalThis.__realSetTimeout = realSetTimeout;
  const timers = new Map();
  let timerSeq = 1;
  const addTimer = (fn, delay, args, repeat) => {
    const id = timerSeq++;
    // 返回 Node 风格的句柄（库会对它调 unref()/ref()）
    const handle = { ref() { return this; }, unref() { return this; }, hasRef: () => true, refresh() { return this; }, [Symbol.toPrimitive]: () => id };
    timers.set(handle, { id, fn, args, due: simTime + delay, period: repeat ? delay : 0, handle });
    return handle;
  };
  globalThis.setTimeout = (fn, delay = 0, ...args) =>
    typeof fn === 'function' && delay > 0 ? addTimer(fn, delay, args, false) : realSetTimeout(fn, delay, ...args);
  globalThis.setInterval = (fn, delay = 0, ...args) => addTimer(fn, Math.max(delay, 1), args, true);
  globalThis.clearTimeout = globalThis.clearInterval = id => { if (timers.delete(id)) return; realClearTimeout(id); };
  const nextTimer = () => { let n = null; for (const t of timers.values()) if (!n || t.due < n.due || (t.due === n.due && t.id < n.id)) n = t; return n; };
  const fireTimers = () => {
    for (let t; (t = nextTimer()) && t.due <= simTime;) {
      if (t.period) t.due += t.period; else timers.delete(t.handle);
      try { t.fn(...t.args); } catch (e) { realSetTimeout(() => { throw e; }, 0); }
    }
  };
  // 没有 rAF 在排队时（例如 init 里 await 了一个定时器）把时间直接推到下一个定时器
  globalThis.__scoreboardAdvanceTimers = () => {
    const t = nextTimer();
    if (!t) return false;
    simTime = Math.max(simTime, t.due);
    fireTimers();
    return true;
  };
  globalThis.__scoreboardStepFrame = async (dtMs = 16.6666667) => {
    simTime += dtMs;
    fireTimers();
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of batch) {
      await cb(simTime);
    }
    return batch.length;
  };
  globalThis.__scoreboardHasRaf = () => rafQueue.size > 0;

  // Blob URL registry (for GLTFLoader embedded images, etc.)
  const blobUrls = new Map();
  let blobSeq = 1;
  if (globalThis.URL) {
    globalThis.URL.createObjectURL = blob => {
      const u = `blob:scoreboard/${blobSeq++}`;
      blobUrls.set(u, blob);
      return u;
    };
    globalThis.URL.revokeObjectURL = u => { blobUrls.delete(u); };
  }

  function resolveLocalFile(rawUrl) {
    let u = String(rawUrl || '');
    if (u.startsWith('file://')) {
      try {
        const fp = fileURLToPath(u.split('?')[0].split('#')[0]);
        if (existsSync(fp)) return fp;
      } catch {}
    }
    if (u.startsWith('http://localhost/') || u.startsWith('http://127.0.0.1/')) {
      u = u.replace(/^https?:\/\/[^/]+\//, '');
    }
    u = decodeURIComponent(u.split('?')[0].split('#')[0]);
    if (u.startsWith('/')) u = u.slice(1);
    const p1 = resolve(examplesDir, u);
    if (existsSync(p1)) return p1;
    if (u.startsWith('build/') || u.startsWith('../build/')) {
      const p2 = resolve(threeDir, u.replace(/^\.\.\//, ''));
      if (existsSync(p2)) return p2;
    }
    if (u.startsWith('jsm/') || u.startsWith('examples/jsm/')) {
      const p3 = resolve(threeDir, 'examples/jsm', u.replace(/^(examples\/)?jsm\//, ''));
      if (existsSync(p3)) return p3;
    }
    return null;
  }

  async function readUrlBytes(rawUrl) {
    const u = String(rawUrl || '');
    if (u.startsWith('blob:scoreboard/')) {
      const b = blobUrls.get(u);
      if (!b) throw new Error(`Unknown blob URL: ${u}`);
      return Buffer.from(await b.arrayBuffer());
    }
    if (u.startsWith('data:')) {
      const idx = u.indexOf(',');
      const meta = u.slice(5, idx);
      const data = u.slice(idx + 1);
      return meta.includes(';base64') ? Buffer.from(data, 'base64') : Buffer.from(decodeURIComponent(data));
    }
    const file = resolveLocalFile(u);
    if (!file) throw new Error(`scoreboard fetch 404: ${u}`);
    return readFileSync(file);
  }

  async function decodeImageBuffer(buf) {
    return decodeImage(buf);
  }

  // Wrap Request so relative URLs (e.g. three FileLoader `new Request('models/...')`) resolve against http://localhost/
  const OrigRequest = globalThis.Request;
  if (OrigRequest) {
    globalThis.Request = class ScoreboardRequest extends OrigRequest {
      constructor(input, init) {
        const resolved = typeof input === 'string' && !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(input)
          ? new URL(input, 'http://localhost/').href
          : input;
        super(resolved, init);
      }
    };
  }

  // Tracked local & remote fetch
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input?.url ?? String(input);
    const p = (/^https?:\/\//.test(url) && !/^https?:\/\/(localhost|127\.0\.0\.1)\//.test(url))
      // 远程资源落盘缓存：大模型（Sponza GLB）每次下载要 1–2 分钟，既拖慢记分板又让结果取决于网速；
      // 正文读完再返回，否则只跟踪到响应头时记分板会以为没有加载在进行
      ? (async () => {
        const cacheFile = join(remoteCacheDir, createHash('sha1').update(url).digest('hex'));
        if (existsSync(cacheFile)) return new Response(readFileSync(cacheFile), { status: 200 });
        const r = await origFetch(input, init);
        const body = Buffer.from(await r.arrayBuffer());
        if (r.status === 200) { mkdirSync(remoteCacheDir, { recursive: true }); writeFileSync(cacheFile, body); }
        return new Response(body, { status: r.status, statusText: r.statusText, headers: r.headers });
      })()
      : (async () => {
        let buf;
        try {
          buf = await readUrlBytes(url);
        } catch (err) {
          if (/404/.test(err?.message)) return new Response(null, { status: 404, statusText: 'Not Found' });
          throw err;
        }
        const ext = extname(url.split('?')[0]).toLowerCase();
        return new Response(buf, { status: 200, headers: { 'content-type': MIME[ext] ?? 'application/octet-stream' } });
      })();
    globalThis.__scoreboardPendingLoads.add(p);
    p.finally(() => globalThis.__scoreboardPendingLoads.delete(p)).catch(() => {});
    return p;
  };

  // Image & createImageBitmap
  class MockImage extends MockElement {
    constructor(w = 0, h = 0) {
      super('img', w, h);
      this.complete = false;
      this.naturalWidth = w;
      this.naturalHeight = h;
      this._src = '';
      this.crossOrigin = '';
    }
    get src() { return this._src; }
    set src(val) {
      this._src = String(val || '');
      if (!this._src) return;
      const p = (async () => {
        try {
          const buf = await readUrlBytes(this._src);
          const decoded = await decodeImageBuffer(buf);
          this.width = this.naturalWidth = decoded.width;
          this.height = this.naturalHeight = decoded.height;
          this.data = decoded.data;
          this.complete = true;
          this.onload?.({ type: 'load', target: this });
          this.dispatchEvent({ type: 'load', target: this });
        } catch (err) {
          this.onerror?.(err);
          this.dispatchEvent({ type: 'error', error: err, target: this });
        }
      })();
      globalThis.__scoreboardPendingLoads.add(p);
      p.finally(() => globalThis.__scoreboardPendingLoads.delete(p));
    }
  }

  globalThis.Image = MockImage;
  globalThis.HTMLImageElement = MockImage;
  globalThis.createImageBitmap = src => {
    if (src?.data && src?.width && src?.height) return Promise.resolve({ width: src.width, height: src.height, data: src.data, close() {} });
    const p = (async () => {
      const buf = src instanceof Blob ? Buffer.from(await src.arrayBuffer()) : Buffer.from(src);
      const d = await decodeImageBuffer(buf);
      return { ...d, close() {} };
    })();
    globalThis.__scoreboardPendingLoads.add(p);
    p.finally(() => globalThis.__scoreboardPendingLoads.delete(p));
    return p;
  };

  // Window / Document globals
  const body = new MockElement('body', width, height);
  const head = new MockElement('head', 0, 0);
  const documentElement = new MockElement('html', width, height);
  documentElement.appendChild(head);
  documentElement.appendChild(body);

  const byId = new Map();
  for (const id of htmlIds) {
    const el = new MockElement('div', width, height);
    el.id = id;
    if (htmlTextById[id] !== undefined) el.textContent = htmlTextById[id];
    byId.set(id, el);
  }
  for (const [id, text] of Object.entries(htmlTextById)) {
    if (!byId.has(id)) {
      const el = new MockElement('script', 0, 0);
      el.id = id;
      el.textContent = text;
      byId.set(id, el);
    }
  }

  const winTarget = new MockEventTarget();
  globalThis.window = globalThis;
  // WebGPU.isAvailable() / compute examples check `navigator.gpu.requestAdapter`
  try {
    if (globalThis.navigator) {
      Object.defineProperty(globalThis.navigator, 'gpu', {
        value: { requestAdapter: async () => ({ features: new Set(), limits: {}, requestDevice: async () => ({}) }) },
        configurable: true,
        writable: true,
      });
    }
  } catch {}
  globalThis.innerWidth = width;
  globalThis.innerHeight = height;
  globalThis.devicePixelRatio = 1;
  globalThis.addEventListener = winTarget.addEventListener.bind(winTarget);
  globalThis.removeEventListener = winTarget.removeEventListener.bind(winTarget);
  globalThis.dispatchEvent = winTarget.dispatchEvent.bind(winTarget);
  globalThis.getComputedStyle = () => makeStyle();
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {} });
  globalThis.location = { href: 'http://localhost/index.html', origin: 'http://localhost', pathname: '/index.html', search: '', hash: '', protocol: 'http:', host: 'localhost' };

  const docTarget = new MockEventTarget();
  globalThis.document = {
    body, head, documentElement,
    hidden: false, visibilityState: 'visible', pointerLockElement: null,
    styleSheets: [],
    createElement: tag => tag.toLowerCase() === 'img' ? new MockImage() : new MockElement(tag, width, height),
    createElementNS: (_ns, tag) => tag.toLowerCase() === 'img' ? new MockImage() : new MockElement(tag, width, height),
    createTextNode: text => ({ nodeType: 3, textContent: String(text ?? '') }),
    createDocumentFragment: () => new MockElement('#fragment', 0, 0),
    getElementById: id => byId.get(id) ?? null,
    querySelector: sel => {
      if (!sel) return null;
      const m = sel.match(/#([A-Za-z0-9_-]+)/);
      if (m && byId.has(m[1])) return byId.get(m[1]);
      return null;
    },
    querySelectorAll: () => [],
    getElementsByTagName: tag => tag === 'head' ? [head] : tag === 'body' ? [body] : [],
    getElementsByClassName: () => [],
    addEventListener: docTarget.addEventListener.bind(docTarget),
    removeEventListener: docTarget.removeEventListener.bind(docTarget),
    dispatchEvent: docTarget.dispatchEvent.bind(docTarget),
  };

  globalThis.HTMLElement = MockElement;
  globalThis.HTMLCanvasElement = MockElement;
  globalThis.Element = MockElement;
  globalThis.Node = MockElement;
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
  if (!globalThis.MutationObserver) {
    globalThis.MutationObserver = class { observe() {} disconnect() {} takeRecords() { return []; } };
  }
  if (!globalThis.IntersectionObserver) {
    globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} };
  }
  if (!globalThis.AudioContext) {
    const noop = () => ({ connect() {}, disconnect() {}, start() {}, stop() {}, gain: { value: 1, setValueAtTime() {} }, frequency: { value: 440 } });
    globalThis.AudioContext = class {
      constructor() { this.destination = {}; this.listener = {}; this.state = 'running'; }
      createGain() { return noop(); }
      createPanner() { return noop(); }
      createBufferSource() { return noop(); }
      createAnalyser() { return { ...noop(), fftSize: 2048, frequencyBinCount: 1024, getByteFrequencyData() {} }; }
      decodeAudioData() { return Promise.resolve({ duration: 1, length: 44100, sampleRate: 44100, numberOfChannels: 1, getChannelData: () => new Float32Array(44100) }); }
      resume() { return Promise.resolve(); }
    };
  }

  // Minimal XML DOMParser (for UltraHDRLoader XMP, MaterialXParser, SVGLoader, etc.)
  // shortcut: regex-based XML parser without DTD/CDATA/namespace resolution, upgrade to a full XML parser if complex SVG/Collada fails
  if (!globalThis.DOMParser) {
    const decodeXml = s => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');
    class XmlNode {
      constructor(tag, attrs = []) {
        this.tagName = tag;
        this.nodeName = tag;
        this.localName = tag.includes(':') ? tag.split(':')[1] : tag;
        this.nodeType = tag === '#document' ? 9 : 1;
        this.attributes = attrs;
        this._attrMap = new Map(attrs.map(a => [a.name, a.value]));
        this.childNodes = [];
        this.children = [];
        this.parentNode = null;
        this._text = '';
      }
      get firstElementChild() { return this.children[0] ?? null; }
      get documentElement() { return this.children[0] ?? null; }
      get textContent() {
        if (this.childNodes.length === 0) return this._text;
        return this.childNodes.map(c => c.nodeType === 3 ? c.textContent : c.textContent).join('');
      }
      getAttribute(k) { return this._attrMap.has(k) ? this._attrMap.get(k) : null; }
      hasAttribute(k) { return this._attrMap.has(k); }
      getElementsByTagName(tag) {
        const out = [];
        const walk = n => {
          for (const c of n.children) {
            if (tag === '*' || c.tagName === tag || c.localName === tag) out.push(c);
            walk(c);
          }
        };
        walk(this);
        return out;
      }
      querySelector(sel) { return this.getElementsByTagName(sel)[0] ?? null; }
      querySelectorAll(sel) { return this.getElementsByTagName(sel); }
    }
    globalThis.DOMParser = class DOMParser {
      parseFromString(str) {
        const src = String(str || '').replace(/<!--[\s\S]*?-->/g, '').replace(/<\?[\s\S]*?\?>/g, '');
        const root = new XmlNode('#document');
        const stack = [root];
        const re = /<(\/?)([^\s/>]+)([^>]*?)(\/?)>|([^<]+)/g;
        let m;
        while ((m = re.exec(src)) !== null) {
          const cur = stack[stack.length - 1];
          if (m[5] !== undefined) {
            const text = decodeXml(m[5]);
            if (text) cur.childNodes.push({ nodeType: 3, nodeName: '#text', textContent: text, nodeValue: text, parentNode: cur });
          } else if (m[1]) {
            if (stack.length > 1) stack.pop();
          } else {
            const attrs = [];
            for (const am of m[3].matchAll(/([^\s=]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
              attrs.push({ name: am[1], value: decodeXml(am[2] ?? am[3] ?? '') });
            }
            const el = new XmlNode(m[2], attrs);
            el.parentNode = cur;
            cur.childNodes.push(el);
            cur.children.push(el);
            if (!m[4]) stack.push(el);
          }
        }
        return root;
      }
    };
  }

  // Web Worker shim backed by node:worker_threads (for DRACOLoader / KTX2Loader blob workers)
  // shortcut: supports classic blob:/local-file workers only (no module workers or importScripts), upgrade if needed
  if (!globalThis.Worker) {
    const WORKER_BOOTSTRAP = `
const { parentPort } = require('node:worker_threads');
globalThis.self = globalThis;
const _ls = new Set();
globalThis.addEventListener = (t, fn) => { if (t === 'message' && fn) _ls.add(fn); };
globalThis.removeEventListener = (t, fn) => { if (t === 'message') _ls.delete(fn); };
globalThis.postMessage = (data, transfer) => parentPort.postMessage(data, transfer);
parentPort.on('message', data => {
  const ev = { data };
  if (typeof globalThis.onmessage === 'function') globalThis.onmessage(ev);
  for (const fn of [..._ls]) fn(ev);
});
`;
    globalThis.Worker = class ScoreboardWorker extends MockEventTarget {
      constructor(url) {
        super();
        this.onmessage = null;
        this.onerror = null;
        this._wt = null;
        this._queue = [];
        this._terminated = false;
        this._inflight = [];
        const initP = (async () => {
          const bytes = await readUrlBytes(String(url));
          if (this._terminated) return;
          const code = WORKER_BOOTSTRAP + '\n' + bytes.toString('utf8');
          const wt = new NodeWorker(code, { eval: true });
          wt.unref();
          wt.on('message', data => {
            const done = this._inflight.shift();
            if (done) done();
            const ev = { data };
            try { this.onmessage?.(ev); } catch (e) { this.onerror?.(e); }
            this.dispatchEvent({ type: 'message', data });
          });
          wt.on('error', err => {
            while (this._inflight.length) this._inflight.shift()();
            this.onerror?.(err);
            this.dispatchEvent({ type: 'error', error: err });
          });
          this._wt = wt;
          for (const [msg, transfer] of this._queue) wt.postMessage(msg, transfer);
          this._queue.length = 0;
        })();
        globalThis.__scoreboardPendingLoads.add(initP);
        initP.finally(() => globalThis.__scoreboardPendingLoads.delete(initP));
      }
      postMessage(msg, transfer) {
        if (this._terminated) return;
        let resolveDone;
        const p = new Promise(r => { resolveDone = r; });
        const timer = realSetTimeout(resolveDone, 5000);
        timer.unref?.();
        const finish = () => { clearTimeout(timer); resolveDone(); };
        this._inflight.push(finish);
        globalThis.__scoreboardPendingLoads.add(p);
        p.finally(() => globalThis.__scoreboardPendingLoads.delete(p));
        if (this._wt) this._wt.postMessage(msg, transfer);
        else this._queue.push([msg, transfer]);
      }
      terminate() {
        this._terminated = true;
        while (this._inflight.length) this._inflight.shift()();
        this._wt?.terminate();
        this._wt = null;
      }
    };
  }
}
