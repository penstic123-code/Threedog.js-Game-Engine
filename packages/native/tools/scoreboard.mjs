#!/usr/bin/env node
// Scoreboard for three.js official WebGPU examples (webgpu_*.html):
// Renders each example in Chrome (reference, cached) and in threedog-native (isolated child process),
// compares pixels with the same threshold as bin/compare.mjs, classifies results, and writes
// out/scoreboard/report.json and out/scoreboard/report.md.
//   npm run scoreboard -- [--filter <substr>] [--jobs N] [--frames N] [--timeout ms] [--warp] [--refresh-ref] [--strict]
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';
import { ensureChromeReferences, loadSharp } from './scoreboard-ref.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..');
const examplesDir = join(root, 'thirdparty/three-examples');
const threeDir = dirname(dirname(createRequire(import.meta.url).resolve('three')));
const outBase = join(root, 'out/scoreboard');
const refDir = join(outBase, 'ref');
const nativeDir = join(outBase, 'native');

// CLI args (also check npm_config_* so PowerShell's `--` stripping does not eat --filter/--jobs)
const argv = process.argv.slice(2);
const strict = argv.includes('--strict');
const binary = join(root, 'build/threedog_native.node');
const addonSha256 = existsSync(binary) ? createHash('sha256').update(readFileSync(binary)).digest('hex') : null;
let filter = (process.env.npm_config_filter || '').toLowerCase();
let jobs = Math.max(1, Number(process.env.npm_config_jobs || 4));
let frames = Math.max(1, Number(process.env.npm_config_frames || 5));
let timeoutMs = Math.max(1000, Number(process.env.npm_config_timeout || 30000));
let warp = process.env.npm_config_warp === 'true';
let refreshRef = process.env.npm_config_refresh_ref === 'true';
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--filter') filter = (argv[++i] || '').toLowerCase();
  else if (a.startsWith('--filter=')) filter = a.slice(9).toLowerCase();
  else if (a === '--jobs') jobs = Math.max(1, Number(argv[++i] || 4));
  else if (a.startsWith('--jobs=')) jobs = Math.max(1, Number(a.slice(7) || 4));
  else if (a === '--frames') frames = Math.max(1, Number(argv[++i] || 5));
  else if (a.startsWith('--frames=')) frames = Math.max(1, Number(a.slice(9) || 5));
  else if (a === '--timeout') timeoutMs = Math.max(1000, Number(argv[++i] || 30000));
  else if (a.startsWith('--timeout=')) timeoutMs = Math.max(1000, Number(a.slice(10) || 30000));
  else if (a === '--warp') warp = true;
  else if (a === '--refresh-ref') refreshRef = true;
}

if (!existsSync(examplesDir)) {
  console.error(`three-examples not found at ${examplesDir}. Run: node tools/fetch-three-examples.mjs`);
  process.exit(1);
}

mkdirSync(refDir, { recursive: true });
mkdirSync(nativeDir, { recursive: true });

// Discover webgpu_*.html
let allNames = readdirSync(examplesDir)
  .filter(f => /^webgpu_.*\.html$/i.test(f))
  .map(f => f.replace(/\.html$/i, ''))
  .sort();

if (filter) {
  allNames = allNames.filter(n => n.toLowerCase().includes(filter));
}
if (allNames.length === 0) {
  console.error(`No webgpu_*.html examples matched filter "${filter}"`);
  process.exit(1);
}

// Static skip check for things native does not plan to support (XR, video, webcam, browser-only CDN editors / HTML-in-Canvas)
function staticSkipReason(name, htmlPath) {
  if (/^webgpu_xr_|_xr_|_webxr/i.test(name)) return 'static: XR / WebXR';
  if (/video|webcam/i.test(name)) return 'static: video / webcam';
  // harness 做不到的页面（不是原生缺功能）：如实标 skip 并写明原因
  const HARNESS_LIMIT = {
    webgpu_multiple_elements: 'harness: page layout comes from CSS (40 list items, getBoundingClientRect); shim has no layout engine',
    webgpu_multiple_canvas: 'harness: page layout comes from CSS (40 list items with own canvases); shim has no layout engine',
    webgpu_unwrap: 'harness: atlas is drawn with Canvas2D Path2D stroke/fill; shim has no 2D path rasterizer',
    webgpu_upscaling_taau: 'example race: GLB load callback adds to the scene variable that init() later reassigns; picture depends on load vs init timing',
    webgpu_upscaling_fsr1: 'example race: same code as upscaling_taau (GLB callback adds to a scene that init() later replaces); the Chrome reference is an empty background',
  };
  if (HARNESS_LIMIT[name]) return HARNESS_LIMIT[name];
  const html = readFileSync(htmlPath, 'utf8');
  if (/\bXRButton\b|\bARButton\b|\bVRButton\b|navigator\.xr|renderer\.xr\b/.test(html)) return 'static: XR / WebXR';
  if (/\bVideoTexture\b|<video\b|getUserMedia/.test(html)) return 'static: video / webcam';
  if (/monaco-editor/i.test(html)) return 'static: browser DOM editor (Monaco CDN)';
  if (/three-html-render|html-in-canvas/i.test(html)) return 'static: browser HTML-in-Canvas API';
  return null;
}

// Extract native "unimplemented" named item from stderr/error message
function parseUnimplemented(text) {
  const lines = String(text || '').split(/\r?\n/);
  for (const line of lines) {
    let m;
    if ((m = line.match(/NativeBackend:\s*(.+?)\s+(?:is\s+)?not implemented(?:\s+in\s+\w+|\s+yet)?/i))) {
      return `NativeBackend: ${m[1].trim()}`;
    }
    if ((m = line.match(/HLSLNodeBuilder:\s*(.+?)\s+not implemented/i))) {
      return `HLSLNodeBuilder: ${m[1].trim()}`;
    }
    if ((m = line.match(/raytracing-unsupported/i))) {
      return 'raytracing-unsupported';
    }
  }
  return null;
}

function firstErrorLine(text) {
  const lines = String(text || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  for (const l of lines) {
    if (/^(Error|TypeError|ReferenceError|RangeError|SyntaxError|AggregateError|WebAssembly\.\w+Error)(\s*\[[^\]]+\])?:/.test(l)) {
      return l.slice(0, 160);
    }
  }
  return (lines[0] || 'unknown error').slice(0, 160);
}

// Extract page body CSS background-color (default #000 from example.css) to match Chrome's premultiplied canvas compositing
function parseBodyBg(htmlPath) {
  try {
    const html = readFileSync(htmlPath, 'utf8');
    const styleBlocks = [...html.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)].map(m => m[1]).join('\n');
    const bodyMatch = styleBlocks.match(/\bbody\s*\{([^}]*)\}/i);
    if (bodyMatch) {
      const bgMatch = bodyMatch[1].match(/background(?:-color)?\s*:\s*([^;}\n]+)/i);
      if (bgMatch) {
        const v = bgMatch[1].trim().toLowerCase();
        if (v === 'white') return [255, 255, 255];
        if (v === 'black') return [0, 0, 0];
        const hex = v.match(/^#([0-9a-f]{3}|[0-9a-f]{6})\b/);
        if (hex) {
          const h = hex[1];
          return h.length === 3
            ? [parseInt(h[0] + h[0], 16), parseInt(h[1] + h[1], 16), parseInt(h[2] + h[2], 16)]
            : [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
        }
      }
    }
  } catch {}
  return [0, 0, 0];
}

// Compare two 640x360 PNGs using the exact same metric and threshold as bin/compare.mjs
const sharp = loadSharp();
async function comparePngs(refPng, natPng, htmlPath = null) {
  const [a, b] = await Promise.all([
    sharp(refPng).removeAlpha().raw().toBuffer({ resolveWithObject: true }),
    sharp(natPng).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
  ]);
  if (a.info.width !== b.info.width || a.info.height !== b.info.height) {
    return { pass: false, reason: `sizes differ (${a.info.width}x${a.info.height} vs ${b.info.width}x${b.info.height})` };
  }
  const bg = htmlPath ? parseBodyBg(htmlPath) : [0, 0, 0];
  const n = a.info.width * a.info.height;
  const sum = [0, 0, 0];
  let far = 0;
  for (let i = 0; i < n; i++) {
    const ba = b.data[i * 4 + 3] / 255;
    let worst = 0;
    for (let c = 0; c < 3; c++) {
      // Chrome WebGPU canvas uses premultiplied alpha compositing over CSS body background
      const natC = ba >= 0.999 ? b.data[i * 4 + c] : Math.min(255, Math.round(b.data[i * 4 + c] + bg[c] * (1 - ba)));
      const d = Math.abs(a.data[i * 3 + c] - natC);
      sum[c] += d;
      if (d > worst) worst = d;
    }
    if (worst > 8) far++;
  }
  const mad = sum.map(s => s / n / 255);
  const maxMad = Math.max(...mad);
  const pixelsOver8 = far / n;
  return {
    pass: maxMad <= 0.01 && pixelsOver8 <= 0.01,
    meanAbsDiff: { r: +mad[0].toFixed(4), g: +mad[1].toFixed(4), b: +mad[2].toFixed(4) },
    maxMad: +maxMad.toFixed(4),
    pixelsOver8of255: +pixelsOver8.toFixed(4),
  };
}

function runNativeOne(name) {
  const htmlPath = join(examplesDir, `${name}.html`);
  const outPng = join(nativeDir, `${name}.png`);
  rmSync(outPng, { force: true });
  const args = [join(here, 'scoreboard-native.mjs'), htmlPath, outPng, '--frames', String(frames)];
  if (warp) args.push('--warp');
  // 超时按"停滞"算：子进程每完成一个阶段（模块加载、加载等待、每一帧）往 stderr 写一行 SB_PROGRESS，
  // timeoutMs 内没有新进展才杀；冷编译着色器、多进程并行抢 CPU 导致整体变慢不算崩溃，真死锁照杀（总上限 6 倍）
  const hardCapMs = timeoutMs * 6;
  return new Promise(resolvePromise => {
    const t0 = Date.now();
    const child = spawn(process.execPath, args, { cwd: root, windowsHide: true });
    let out = '', timedOut = false;
    const kill = () => { timedOut = true; child.kill(); };
    let timer = setTimeout(kill, timeoutMs);
    const hard = setTimeout(kill, hardCapMs);
    const feed = d => {
      out += d;
      if (out.length > 4 * 1024 * 1024) out = out.slice(-2 * 1024 * 1024);
      if (String(d).includes('SB_PROGRESS')) { clearTimeout(timer); timer = setTimeout(kill, timeoutMs); }
    };
    child.stdout.on('data', feed);
    child.stderr.on('data', feed);
    child.on('close', (code, signal) => {
      clearTimeout(timer); clearTimeout(hard);
      const ms = Date.now() - t0;
      if (!timedOut && code === 0 && existsSync(outPng)) resolvePromise({ ok: true, outPng, ms });
      else resolvePromise({ ok: false, timedOut, output: out.replace(/^.*SB_PROGRESS.*$/gm, '').trim(), err: { code, signal }, ms });
    });
  });
}

console.log(`Scoreboard: ${allNames.length} examples (jobs=${jobs}, frames=${frames}, timeout=${timeoutMs}ms${warp ? ', warp' : ''})`);

// Step 1: Static skips
const entries = new Map();
const needChrome = [];
for (const name of allNames) {
  const reason = staticSkipReason(name, join(examplesDir, `${name}.html`));
  if (reason) {
    entries.set(name, { name, status: 'skip', reason });
  } else {
    needChrome.push(name);
  }
}

// Step 2: Chrome reference screenshots (cached)
const refResults = await ensureChromeReferences(needChrome, {
  examplesDir, threeDir, refDir, frames, width: 640, height: 360, timeoutMs: 20000, refresh: refreshRef,
});

const needNative = [];
for (const name of needChrome) {
  const r = refResults.get(name);
  if (!r || !r.ok) {
    entries.set(name, { name, status: 'referenceFailure', reason: r?.reason || 'chrome: unknown failure' });
  } else {
    needNative.push(name);
  }
}

// Step 3: Native runs in parallel worker pool
let doneCount = 0;
let cursor = 0;
async function worker() {
  while (cursor < needNative.length) {
    const name = needNative[cursor++];
    const refPng = refResults.get(name).png;
    const res = await runNativeOne(name);
    let rec;
    if (res.ok) {
      const cmp = await comparePngs(refPng, res.outPng, join(examplesDir, `${name}.html`));
      rec = cmp.pass
        ? { name, status: 'pass', ms: res.ms, compare: cmp }
        : { name, status: 'wrong', ms: res.ms, compare: cmp };
    } else if (res.timedOut) {
      rec = { name, status: 'crash', ms: res.ms, error: `timeout (${timeoutMs}ms)` };
    } else {
      const item = parseUnimplemented(res.output);
      if (item) {
        rec = { name, status: 'unimplemented', ms: res.ms, item, error: firstErrorLine(res.output) };
      } else {
        const rawErr = res.output || (res.err?.code !== undefined ? `native process exited with code ${res.err.code}${res.err.signal ? ` (${res.err.signal})` : ''}` : res.err?.message);
        rec = { name, status: 'crash', ms: res.ms, error: firstErrorLine(rawErr) };
      }
    }
    rec.cached = !!refResults.get(name).cached;
    entries.set(name, rec);
    doneCount++;
    const tag = rec.status === 'pass' ? 'PASS' : rec.status === 'wrong' ? `WRONG(mad=${rec.compare?.maxMad},far=${rec.compare?.pixelsOver8of255})` : rec.status === 'unimplemented' ? `UNIMPL(${rec.item})` : `CRASH(${rec.error.slice(0, 60)})`;
    process.stderr.write(`[native ${doneCount}/${needNative.length}] ${name}: ${tag}\n`);
  }
}
await Promise.all(Array.from({ length: Math.min(jobs, Math.max(1, needNative.length)) }, () => worker()));

// Step 4: Aggregate & rank
const list = allNames.map(n => entries.get(n));
const counts = { total: list.length, pass: 0, wrong: 0, unimplemented: 0, crash: 0, referenceFailure: 0, skip: 0 };
const unimplMap = new Map();
const crashMap = new Map();

for (const r of list) {
  counts[r.status]++;
  if (r.status === 'unimplemented') {
    if (!unimplMap.has(r.item)) unimplMap.set(r.item, []);
    unimplMap.get(r.item).push(r.name);
  } else if (r.status === 'crash') {
    if (!crashMap.has(r.error)) crashMap.set(r.error, []);
    crashMap.get(r.error).push(r.name);
  }
}

const denom = counts.total - counts.skip;
const coverage = denom > 0 ? +(counts.pass / denom * 100).toFixed(2) : 0;

const unimplRank = [...unimplMap.entries()]
  .map(([item, examples]) => ({ item, count: examples.length, examples }))
  .sort((a, b) => b.count - a.count || a.item.localeCompare(b.item));

const crashRank = [...crashMap.entries()]
  .map(([error, examples]) => ({ error, count: examples.length, examples }))
  .sort((a, b) => b.count - a.count || a.error.localeCompare(b.error));

const report = {
  generatedAt: new Date().toISOString(),
  threeVersion: JSON.parse(readFileSync(join(threeDir, 'package.json'), 'utf8')).version,
  filter: filter || null, warp, refreshRef, addonSha256, strict,
  frames,
  size: { width: 640, height: 360 },
  summary: { ...counts, effectiveTotal: denom, coveragePercent: coverage },
  unimplementedTop30: unimplRank.slice(0, 30),
  crashTop30: crashRank.slice(0, 30),
  results: list,
};

const stem = filter ? 'report-filtered' : 'report';
if (strict && (!denom || counts.pass !== denom)) process.exitCode = 1;
writeFileSync(join(outBase, stem + '.json'), JSON.stringify(report, null, 2));

const md = [];
md.push(`# three.js WebGPU 示例覆盖率记分板（three ${report.threeVersion}）`);
md.push('');
md.push(`- 生成时间：${report.generatedAt}`);
md.push(`- 尺寸：640×360，帧数：${frames}${filter ? `，过滤：\`${filter}\`` : ''}`);
md.push('');
md.push('## 汇总');
md.push('');
md.push('| 指标 | 数量 |');
md.push('|---|---:|');
md.push(`| 总数 | ${counts.total} |`);
md.push(`| pass | ${counts.pass} |`);
md.push(`| wrong | ${counts.wrong} |`);
md.push(`| unimplemented | ${counts.unimplemented} |`);
md.push(`| crash | ${counts.crash} |`);
md.push(`| referenceFailure | ${counts.referenceFailure} |`);
md.push(`| skip | ${counts.skip} |`);
md.push(`| **覆盖率（pass / (总数 − skip)）** | **${coverage}% (${counts.pass} / ${denom})** |`);
md.push('');

md.push('## 未实现项卡住示例排行（前 30）');
md.push('');
if (unimplRank.length === 0) {
  md.push('_无_');
} else {
  md.push('| 排名 | 未实现项 | 卡住示例数 | 示例（前 5） |');
  md.push('|---:|---|---:|---|');
  unimplRank.slice(0, 30).forEach((u, idx) => {
    md.push(`| ${idx + 1} | \`${u.item.replace(/\|/g, '\\|')}\` | ${u.count} | ${u.examples.slice(0, 5).join(', ')} |`);
  });
}
md.push('');

md.push('## crash 错误第一行聚类排行（前 30）');
md.push('');
if (crashRank.length === 0) {
  md.push('_无_');
} else {
  md.push('| 排名 | 错误第一行 | 示例数 | 示例（前 5） |');
  md.push('|---:|---|---:|---|');
  crashRank.slice(0, 30).forEach((c, idx) => {
    md.push(`| ${idx + 1} | \`${c.error.replace(/\|/g, '\\|').replace(/`/g, "'")}\` | ${c.count} | ${c.examples.slice(0, 5).join(', ')} |`);
  });
}
md.push('');

const wrongList = list.filter(r => r.status === 'wrong').sort((a, b) => (b.compare?.pixelsOver8of255 ?? 0) - (a.compare?.pixelsOver8of255 ?? 0));
md.push(`## wrong（${wrongList.length}）`);
md.push('');
if (wrongList.length === 0) {
  md.push('_无_');
} else {
  md.push('| 示例 | maxMad | pixelsOver8 |');
  md.push('|---|---:|---:|');
  for (const w of wrongList) {
    md.push(`| ${w.name} | ${w.compare?.maxMad ?? '-'} | ${w.compare?.pixelsOver8of255 ?? '-'} |`);
  }
}
md.push('');

const passList = list.filter(r => r.status === 'pass');
md.push(`## pass（${passList.length}）`);
md.push('');
md.push(passList.length ? passList.map(p => p.name).join(', ') : '_无_');
md.push('');

for (const r of list) if (r.status === 'referenceFailure') md.push(`- Reference failed for ${r.name} — ${r.reason}`);
const skipList = list.filter(r => r.status === 'skip');
md.push(`## skip（${skipList.length}）`);
md.push('');
if (skipList.length === 0) {
  md.push('_无_');
} else {
  md.push('| 示例 | 理由 |');
  md.push('|---|---|');
  for (const s of skipList) {
    md.push(`| ${s.name} | ${String(s.reason || '').replace(/\|/g, '\\|')} |`);
  }
}
md.push('');

writeFileSync(join(outBase, stem + '.md'), md.join('\n'));
console.log(`\nDone: pass=${counts.pass} wrong=${counts.wrong} unimplemented=${counts.unimplemented} crash=${counts.crash} referenceFailure=${counts.referenceFailure} skip=${counts.skip} | coverage=${coverage}% (${counts.pass}/${denom})`);
console.log(`Reports: ${resolve(outBase, stem + '.json')}, ${resolve(outBase, stem + '.md')}`);
