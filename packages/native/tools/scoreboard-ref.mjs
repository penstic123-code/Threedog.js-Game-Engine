// Chrome WebGPU reference renderer for three.js official webgpu_*.html examples.
// Serves examples/ + three/build/ locally, injects deterministic RNG/clock + overlay hiding,
// and caches screenshots to out/scoreboard/ref/<name>.png (or <name>.skip.json on failure).
import { createServer } from 'node:http';
import { existsSync, mkdirSync, readFileSync, writeFileSync, renameSync, rmSync } from 'node:fs';
import { join, extname, resolve, dirname } from 'node:path';
import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { mulberry32 } from '../../engine/core/base/mulberry32.js';
import { lookNumbers } from '../../tools/picture/look.mjs';

// 仓库根的 node_modules（本文件在 packages/native/tools/）；放在别处的工作树可用环境变量 TD_NODE_MODULES 指过去
const FALLBACK_NODE_MODULES = process.env.TD_NODE_MODULES || fileURLToPath(new URL('../../../node_modules', import.meta.url));

function loadPlaywright() {
  const req = createRequire(import.meta.url);
  for (const id of ['playwright', join(FALLBACK_NODE_MODULES, 'playwright')]) {
    try { return req(id); } catch {}
  }
  throw new Error(`playwright not found (tried node_modules and ${FALLBACK_NODE_MODULES})`);
}

export function loadSharp() {
  const req = createRequire(import.meta.url);
  for (const id of ['sharp', join(FALLBACK_NODE_MODULES, 'sharp')]) {
    try { return req(id); } catch {}
  }
  throw new Error(`sharp not found (tried node_modules and ${FALLBACK_NODE_MODULES})`);
}

/** 截图是不是单色平面（look.mjs 的空白判定，与 shot 同一把尺）：偶发截到空场景的参考图不能落盘，否则之后每次都被当成渲染回退 */
async function isBlankShot(buf) {
  const { data, info } = await loadSharp()(buf).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  return lookNumbers(data, { channels: info.channels }).blank;
}

const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.json': 'application/json', '.wasm': 'application/wasm',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.webp': 'image/webp', '.gif': 'image/gif',
  '.svg': 'image/svg+xml', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json',
  '.bin': 'application/octet-stream', '.hdr': 'application/octet-stream', '.exr': 'application/octet-stream',
  '.ktx2': 'application/octet-stream', '.mp3': 'audio/mpeg', '.ogg': 'audio/ogg', '.wav': 'audio/wav',
  '.ttf': 'font/ttf', '.woff2': 'font/woff2',
};

function fetchRemoteAsset(tag, relPath, destPath) {
  mkdirSync(dirname(destPath), { recursive: true });
  const encoded = relPath.split('/').map(encodeURIComponent).join('/');
  const rawUrl = `https://raw.githubusercontent.com/mrdoob/three.js/${tag}/examples/${encoded}`;
  const tmpPath = `${destPath}.tmp.${process.pid}`;
  return new Promise((res, rej) => {
    execFile('curl.exe', ['-sfL', '--max-time', '60', '-o', tmpPath, rawUrl], { env: process.env }, err => {
      if (err) {
        try { rmSync(tmpPath, { force: true }); } catch {}
        rej(err);
      } else {
        try { renameSync(tmpPath, destPath); res(); } catch (e) { rej(e); }
      }
    });
  });
}

const remoteCacheDir = fileURLToPath(new URL('../out/scoreboard/remote', import.meta.url));
const INSPECTOR_STUB = fileURLToPath(new URL('./scoreboard-inspector-stub.mjs', import.meta.url));

function startStaticServer(examplesDir, threeDir) {
  const tag = exampleTag(examplesDir, threeDir);
  const inflight = new Map();
  const missing = new Set();

  const server = createServer(async (req, res) => {
    const urlPath = decodeURIComponent((req.url || '/').split('?')[0]);
    let file = null;
    let relForRemote = null;
    if (urlPath.startsWith('/build/')) {
      file = join(threeDir, urlPath.slice(1));
    } else if (urlPath.startsWith('/examples/jsm/')) {
      const sub = urlPath.slice('/examples/jsm/'.length);
      const p1 = join(threeDir, 'examples/jsm', sub);
      const p2 = join(examplesDir, 'jsm', sub);
      file = existsSync(p1) ? p1 : p2;
      if (!existsSync(file)) relForRemote = `jsm/${sub}`;
    } else if (urlPath.startsWith('/examples/')) {
      const sub = urlPath.slice('/examples/'.length);
      file = join(examplesDir, sub);
      if (!existsSync(file) && sub !== 'favicon.ico') relForRemote = sub;
    } else {
      const sub = urlPath.replace(/^\//, '');
      file = join(examplesDir, sub);
      if (!existsSync(file) && sub !== 'favicon.ico') relForRemote = sub;
    }

    if (file && !existsSync(file) && relForRemote && !missing.has(relForRemote)) {
      try {
        let p = inflight.get(relForRemote);
        if (!p) {
          p = fetchRemoteAsset(tag, relForRemote, file).finally(() => inflight.delete(relForRemote));
          inflight.set(relForRemote, p);
        }
        await p;
      } catch {
        missing.add(relForRemote);
      }
    }

    if (file && existsSync(file)) {
      try {
        let body = readFileSync(file);
        // Inspector 用和原生同一份桩：真 Inspector 的 UI 会调 Math.random，让 Chrome 比原生多耗随机数，
        // 依赖随机序列的例子（随机几何/颜色）两边就对不上。
        if (/\/jsm\/inspector\/Inspector\.js$/.test(urlPath)) {
          body = Buffer.from(readFileSync(INSPECTOR_STUB, 'utf8').replace(
            /import InspectorBase from '[^']+';/, "import { InspectorBase } from '/build/three.webgpu.js';"), 'utf8');
        }
        if (urlPath === '/build/three.core.js') {
          const text = 'let __sbUuid = 0x9E3779B9;\n' + body.toString('utf8').replace(
            /const d0 = Math\.random\(\) \* 0xffffffff \| 0;\s*const d1 = Math\.random\(\) \* 0xffffffff \| 0;\s*const d2 = Math\.random\(\) \* 0xffffffff \| 0;\s*const d3 = Math\.random\(\) \* 0xffffffff \| 0;/,
            'const d0 = (__sbUuid = (__sbUuid + 0x6D2B79F5) | 0), d1 = Math.imul(d0 ^ (d0 >>> 15), 1 | d0), d2 = (d1 + Math.imul(d1 ^ (d1 >>> 7), 61 | d1)) ^ d1, d3 = d2 ^ (d2 >>> 14);'
          );
          body = Buffer.from(text, 'utf8');
        }
        res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream' });
        res.end(body);
        return;
      } catch {}
    }
    res.writeHead(404).end('not found');
  });
  return new Promise(r => server.listen(0, '127.0.0.1', () => r(server)));
}

function makeInitScript(maxFrames) {
  return `(() => {
  // Deterministic PRNG (mulberry32, same seed as native shim)
  const mulberry32 = ${mulberry32};   // same function as the native shim (import-free, so its source can be injected into the page)
  const rng = { state: 12345 };
  Math.random = () => mulberry32(rng);
  let simTime = 0;
  // 记录首次往画布出图：大场景的动画循环要等 compileAsync 之后才开始，之前的 rAF 只是编译轮询，不能算"帧"
  window.__sbPresented = 0;
  if (window.GPUCanvasContext) {
    const origGet = GPUCanvasContext.prototype.getCurrentTexture;
    GPUCanvasContext.prototype.getCurrentTexture = function () { window.__sbPresented++; return origGet.call(this); };
  }
  window.__sbRafCount = 0;
  window.__sbPending = 0;
  const origFetch = window.fetch.bind(window);
  window.fetch = (...args) => {
    window.__sbPending++;
    return origFetch(...args).finally(() => { window.__sbPending--; });
  };
  if (typeof window.createImageBitmap === 'function') {
    const origCib = window.createImageBitmap.bind(window);
    window.createImageBitmap = (...args) => {
      window.__sbPending++;
      return origCib(...args).finally(() => { window.__sbPending--; });
    };
  }
  // Track HTMLImageElement loads (TextureLoader) so frames don't advance before textures arrive
  const imgSrcDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'src');
  if (imgSrcDesc && imgSrcDesc.set) {
    Object.defineProperty(HTMLImageElement.prototype, 'src', {
      configurable: true,
      get: imgSrcDesc.get,
      set(val) {
        if (val && !this.__sbTracked) {
          this.__sbTracked = true;
          window.__sbPending++;
          const done = () => { if (this.__sbTracked) { this.__sbTracked = false; window.__sbPending--; } };
          this.addEventListener('load', done, { once: true });
          this.addEventListener('error', done, { once: true });
        }
        return imgSrcDesc.set.call(this, val);
      },
    });
  }
  // Track WebGPU adapter/device init so frames don't advance before WebGPURenderer.init() resolves
  if (navigator.gpu && typeof navigator.gpu.requestAdapter === 'function') {
    const origReqAdapter = navigator.gpu.requestAdapter.bind(navigator.gpu);
    navigator.gpu.requestAdapter = (...args) => {
      window.__sbPending++;
      return origReqAdapter(...args).then(adapter => {
        if (adapter && typeof adapter.requestDevice === 'function') {
          const origReqDev = adapter.requestDevice.bind(adapter);
          adapter.requestDevice = (...dargs) => {
            window.__sbPending++;
            return origReqDev(...dargs).finally(() => { window.__sbPending--; });
          };
        }
        return adapter;
      }).finally(() => { window.__sbPending--; });
    };
  }
  // Track async pipeline creation (renderer.compileAsync) so frames don't advance (and the cap is not hit) before it resolves
  if (typeof window.GPUDevice === 'function') {
    for (const fn of ['createRenderPipelineAsync', 'createComputePipelineAsync']) {
      const orig = GPUDevice.prototype[fn];
      GPUDevice.prototype[fn] = function(...a) {
        window.__sbPending++;
        return orig.apply(this, a).finally(() => { window.__sbPending--; });
      };
    }
  }
  // Track Worker messages (DRACOLoader / KTX2Loader / Meshlet) and XHR so frames don't advance before async decoding finishes
  if (typeof window.Worker === 'function') {
    const OrigWorker = window.Worker;
    window.Worker = class TrackedWorker extends OrigWorker {
      constructor(...args) {
        super(...args);
        this.__sbInflight = [];
        const settleOne = () => { const fn = this.__sbInflight.shift(); if (fn) fn(); };
        this.addEventListener('message', settleOne);
        this.addEventListener('error', settleOne);
      }
      postMessage(msg, transfer) {
        window.__sbPending++;
        let done = false;
        const finish = () => { if (!done) { done = true; realClearTimeout(t); window.__sbPending--; } };
        const t = realSetTimeout(finish, 5000);
        this.__sbInflight.push(finish);
        return super.postMessage(msg, transfer);
      }
      terminate() {
        while (this.__sbInflight.length) this.__sbInflight.shift()();
        return super.terminate();
      }
    };
  }
  if (typeof window.XMLHttpRequest === 'function') {
    const origSend = XMLHttpRequest.prototype.send;
    XMLHttpRequest.prototype.send = function(...args) {
      window.__sbPending++;
      const done = () => { window.__sbPending--; };
      this.addEventListener('loadend', done, { once: true });
      return origSend.apply(this, args);
    };
  }
  performance.now = () => simTime;
  Date.now = () => 1700000000000 + Math.floor(simTime);
  const origRaf = window.requestAnimationFrame.bind(window);
  window.__sbOrigRaf = origRaf;
  let nextId = 1;
  const rafQueue = new Map();
  let scheduled = false;
  function flushRaf() {
    scheduled = false;
    if (rafQueue.size === 0) return;
    const c = document.querySelector('canvas');
    if (window.__sbPending > 0 || !c || c.width === 0 || c.height === 0) {
      scheduled = true;
      origRaf(flushRaf);
      return;
    }
    if (window.__sbRafCount >= ${maxFrames} && window.__sbPresented > 0) return;
    simTime += 16.6666667;
    window.__sbRafCount++;
    window.__sbFireTimers();
    const batch = [...rafQueue.entries()];
    rafQueue.clear();
    for (const [, cb] of batch) {
      try { cb(simTime); } catch (e) { realSetTimeout(() => { throw e; }, 0); }
    }
    if (rafQueue.size > 0 && (window.__sbRafCount < ${maxFrames} || window.__sbPresented === 0) && !scheduled) {
      scheduled = true;
      origRaf(flushRaf);
    }
  }
  window.requestAnimationFrame = cb => {
    if (typeof cb === 'function' && String(cb).includes('_resolveTimestampPromise')) {
      return origRaf(cb);
    }
    const id = nextId++;
    rafQueue.set(id, cb);
    if (!scheduled && (window.__sbRafCount < ${maxFrames} || window.__sbPresented === 0)) {
      scheduled = true;
      origRaf(flushRaf);
    }
    return id;
  };
  window.cancelAnimationFrame = id => { rafQueue.delete(id); };
  // 虚拟定时器：与原生 dom-shim 同一套规则（delay>0 只随 simTime 走，delay<=0 保持真实）
  const realSetTimeout = window.setTimeout.bind(window);
  const realClearTimeout = window.clearTimeout.bind(window);
  const timers = new Map();
  let timerSeq = 1;
  const addTimer = (fn, delay, args, repeat) => {
    const id = timerSeq++;
    timers.set(id, { id, fn, args, due: simTime + delay, period: repeat ? delay : 0 });
    return id;
  };
  window.setTimeout = (fn, delay = 0, ...args) =>
    typeof fn === 'function' && delay > 0 ? addTimer(fn, delay, args, false) : realSetTimeout(fn, delay, ...args);
  window.setInterval = (fn, delay = 0, ...args) => addTimer(fn, Math.max(delay, 1), args, true);
  window.clearTimeout = window.clearInterval = id => { if (timers.delete(id)) return; realClearTimeout(id); };
  const nextTimer = () => { let n = null; for (const t of timers.values()) if (!n || t.due < n.due || (t.due === n.due && t.id < n.id)) n = t; return n; };
  window.__sbFireTimers = () => {
    for (let t; (t = nextTimer()) && t.due <= simTime;) {
      if (t.period) t.due += t.period; else timers.delete(t.id);
      try { t.fn(...t.args); } catch (e) { realSetTimeout(() => { throw e; }, 0); }
    }
  };
  // 没有 rAF 排队且无加载时把时间推到下一个定时器（对应原生的 __scoreboardAdvanceTimers）
  (function idle() {
    if (rafQueue.size === 0 && window.__sbPending === 0 && window.__sbRafCount === 0) {
      const t = nextTimer();
      if (t) { simTime = Math.max(simTime, t.due); window.__sbFireTimers(); }
    }
    realSetTimeout(idle, 50);
  })();
})();`;
}

function exampleTag(examplesDir, threeDir) {
  const file = join(examplesDir, '.tag');
  return existsSync(file) ? readFileSync(file, 'utf8').trim() : 'r' + JSON.parse(readFileSync(join(threeDir, 'package.json'), 'utf8')).version.split('.')[1];
}

export async function ensureChromeReferences(names, { examplesDir, threeDir, refDir, frames = 5, width = 640, height = 360, timeoutMs = 15000, concurrency = 3, refresh = false }) {
  mkdirSync(refDir, { recursive: true });
  const results = new Map(); // name -> { ok: true, png } | { ok: false, reason }
  const todo = [];

  const source = createHash('sha256').update(readFileSync(import.meta.filename))
    .update(readFileSync(join(threeDir, 'package.json'))).update(exampleTag(examplesDir, threeDir))
    .update(JSON.stringify({ frames, width, height, timeoutMs })).digest('hex');
  for (const name of new Set(names)) {
    const png = join(refDir, `${name}.png`), meta = join(refDir, `${name}.ref.json`), skipFile = join(refDir, `${name}.skip.json`);
    const html = join(examplesDir, `${name}.html`);
    const key = createHash('sha256').update(source).update(existsSync(html) ? readFileSync(html) : 'missing').digest('hex');
    if (!refresh) {
      try {
        const info = JSON.parse(readFileSync(meta, 'utf8'));
        if (info.key === key && existsSync(png)) {
          results.set(name, { ok: true, png, cached: true });
          continue;
        }
      } catch { /* no completed reference for this input */ }
    }
    // A failed refresh must not certify an older image. Retain it for inspection.
    rmSync(meta, { force: true });
    rmSync(skipFile, { force: true });
    todo.push({ name, png, meta, skipFile, key });
  }

  if (todo.length === 0) return results;

  const { chromium } = loadPlaywright();
  const server = await startStaticServer(examplesDir, threeDir);
  let browser;
  try {
    const port = server.address().port;
    browser = await chromium.launch({
      channel: 'chrome',
      headless: true,
      args: ['--enable-unsafe-webgpu', '--force_high_performance_gpu', '--ignore-gpu-blocklist'],
    });
    let cursor = 0;
    let done = 0;
    async function refWorker() {
      while (cursor < todo.length) {
        const { name, png, meta, skipFile, key } = todo[cursor++];
        const skip = reason => {
          writeFileSync(skipFile, JSON.stringify({ key, reason }, null, 2));
        };
        const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
        const errors = [];
        page.on('pageerror', e => errors.push(String(e?.message || e)));
        page.on('console', m => {
          if (m.type() === 'error') {
            const t = m.text();
            if (!/favicon\.ico|Failed to load resource: the server responded with a status of 404/.test(t)) {
              errors.push(t);
            }
          }
        });

        try {
          // 外网资源（Sponza 等大模型）走落盘缓存：与原生侧同一份缓存目录，参考图不再取决于网速
          await page.route(/^https?:\/\/(?!127\.0\.0\.1)/, async route => {
            try {
            const url = route.request().url();
            const cacheFile = join(remoteCacheDir, createHash('sha1').update(url).digest('hex'));
            const metaFile = cacheFile + '.type';
            if (existsSync(cacheFile)) {
              return route.fulfill({ status: 200, body: readFileSync(cacheFile), headers: { 'access-control-allow-origin': '*', 'content-type': existsSync(metaFile) ? readFileSync(metaFile, 'utf8') : 'application/octet-stream' } });
            }
            const r = await route.fetch();
            if (r.status() === 200) {
              mkdirSync(remoteCacheDir, { recursive: true });
              writeFileSync(cacheFile, await r.body());
              writeFileSync(metaFile, r.headers()['content-type'] || 'application/octet-stream');
            }
            return route.fulfill({ response: r });
            } catch { /* 页面已关闭，请求作废 */ }
          });
          await page.addInitScript(makeInitScript(frames));
          await page.goto(`http://127.0.0.1:${port}/examples/${name}.html`, { waitUntil: 'domcontentloaded', timeout: timeoutMs });

          // Wait until a canvas exists and either N frames rendered or static render settled
          const deadline = Date.now() + timeoutMs;
          let ready = false;
          let canvasSeenAt = 0;
          let rafDoneAt = 0;
          let quietSince = 0;
          while (Date.now() < deadline) {
            const st = await page.evaluate(() => {
              const c = document.querySelector('canvas');
              return {
                hasCanvas: !!(c && c.width > 0 && c.height > 0),
                rafCount: window.__sbRafCount || 0,
                pending: window.__sbPending || 0,
                presented: window.__sbPresented || 0,
              };
            });
            if (st.hasCanvas) {
              if (!canvasSeenAt) canvasSeenAt = Date.now();
              if (st.rafCount >= frames && !rafDoneAt) rafDoneAt = Date.now();
              // 帧数够了还要等到真的出过图；10 s 仍没出图就按现状截图（例如从不往画布画的页面）
              // 加载挂起数归零后还要安静 1 s：解压/解码/大模型加载之间有空隙，立刻截会截到半空场景（gaussian_splat、upscaling_taau 曾因此截成空图）
              if (st.pending > 0) quietSince = 0; else if (!quietSince) quietSince = Date.now();
              if (st.rafCount >= frames && st.pending === 0 && Date.now() - quietSince >= 1000 && (st.presented > 0 || Date.now() - rafDoneAt > 10000)) { ready = true; break; }
              if (Date.now() - canvasSeenAt > 2500 && st.rafCount === 0 && st.pending === 0) { ready = true; break; }
            }
            if (errors.length > 0 && Date.now() - (canvasSeenAt || deadline - timeoutMs) > 1500 && !st.hasCanvas) break;
            await new Promise(r => setTimeout(r, 100));
          }

          if (!ready) {
            const reason = errors[0] ? `chrome: ${errors[0].split('\n')[0]}` : 'chrome: timed out waiting for canvas/frames';
            skip(reason);
            results.set(name, { ok: false, reason });
            done++;
            process.stderr.write(`[ref ${done}/${todo.length}] ${name}: SKIP (${reason.slice(0, 70)})\n`);
          } else {
            // Hide UI overlays (#info, lil-gui, stats, three-inspector) so only WebGPU/WebGL canvases are compared
            await page.evaluate(() => new Promise(resolve => {
              const isUiCanvas = c => {
                if (c.closest('#stats, .stats, .lil-gui, [class*="inspector"], [id*="inspector"]')) return true;
                if (c.width <= 120 && c.height <= 80) return true;
                return false;
              };
              const canvases = [...document.querySelectorAll('canvas')].filter(c => !isUiCanvas(c));
              const keep = new Set();
              for (const c of canvases) {
                for (let el = c; el; el = el.parentElement) keep.add(el);
              }
              for (const el of document.querySelectorAll('body *, html > *')) {
                if (el.tagName === 'HEAD' || el.tagName === 'BODY' || el.tagName === 'STYLE' || el.tagName === 'LINK' || el.tagName === 'SCRIPT') continue;
                if (!keep.has(el)) el.style.setProperty('display', 'none', 'important');
              }
              const r = window.__sbOrigRaf || window.requestAnimationFrame;
              r(() => r(resolve));
            }));
            // 空白就隔 1 s 再截（最多 3 次）；仍空白则不落盘也不写 skip：下次运行重新取，不会把空参考缓存成「确定」
            let shot = await page.screenshot(), tries = 1;
            while (await isBlankShot(shot) && tries < 3) { await new Promise(r => setTimeout(r, 1000)); shot = await page.screenshot(); tries++; }
            if (await isBlankShot(shot)) {
              const reason = 'chrome: reference is one flat colour (not cached; rerun)';
              results.set(name, { ok: false, reason });
              done++;
              process.stderr.write(`[ref ${done}/${todo.length}] ${name}: SKIP (${reason})\n`);
            } else {
              writeFileSync(resolve(png), shot);
              writeFileSync(meta, JSON.stringify({ key }));
              results.set(name, { ok: true, png });
              done++;
              process.stderr.write(`[ref ${done}/${todo.length}] ${name}: ok\n`);
            }
          }
        } catch (err) {
          const reason = `chrome: ${String(err?.message || err).split('\n')[0]}`;
          skip(reason);
          results.set(name, { ok: false, reason });
          done++;
          process.stderr.write(`[ref ${done}/${todo.length}] ${name}: SKIP (${reason.slice(0, 70)})\n`);
        } finally {
          await page.close().catch(() => {});
        }
      }
    }
    await Promise.all(Array.from({ length: Math.min(concurrency, todo.length) }, () => refWorker()));
  } finally {
    await browser?.close().catch(() => {});
    server.close();
  }

  return results;
}
