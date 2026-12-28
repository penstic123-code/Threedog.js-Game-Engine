#!/usr/bin/env node
// A2 Three.js behavior matrix runner (locked to three@0.188.0).
// Runs the exact same pure-JS fixture serially on:
//   (a) Real WebGPU Chromium (Three.js WebGPURenderer, WebGL2 fallback rejected)
//   (b) Native D3D12 (NativeRenderer, headless)
// Usage:
//   node examples/a2-three-matrix-check.mjs
//   node examples/a2-three-matrix-check.mjs --inject-fault=ignore-material-update
import '../src/register.js';
import { createServer } from 'node:http';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join, extname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';
import { launchRealGPU } from '../../tools/browser.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const pkgRoot = join(here, '..');
const require = createRequire(import.meta.url);
const threeDir = dirname(dirname(require.resolve('three')));
const pkgJson = JSON.parse(readFileSync(join(pkgRoot, 'package.json'), 'utf8'));
const lockedThree = pkgJson.dependencies?.three || 'unknown';

const faultArg = process.argv.find((a) => a.startsWith('--inject-fault='));
const injectFault = faultArg ? faultArg.slice('--inject-fault='.length) : null;
if (injectFault && injectFault !== 'ignore-material-update') {
  console.error(`Unknown --inject-fault value: ${injectFault}`);
  process.exit(2);
}

const MIME = {
  '.js': 'text/javascript',
  '.mjs': 'text/javascript',
  '.html': 'text/html',
};

const ROW_ORDER = [
  'sceneCamera',
  'materialLights',
  'animationInstancing',
  'sortingHooks',
  'offscreenResources',
  'customEffects',
];

const PIXEL_TOLERANCE = 18; // max per-channel delta (0..255) allowed across WebGPU vs D3D12

function maxChannelDelta(a, b) {
  let d = 0;
  for (let i = 0; i < 4; i++) d = Math.max(d, Math.abs((a[i] ?? 0) - (b[i] ?? 0)));
  return Math.round(d * 100) / 100;
}

async function runWebGPUReference() {
  const pageHtml = `<!doctype html><meta charset="utf-8"><body style="margin:0">
<script type="importmap">{"imports":{"three":"/three/build/three.webgpu.js","three/webgpu":"/three/build/three.webgpu.js","three/tsl":"/three/build/three.tsl.js"}}</script>
<script type="module">
import * as THREE from 'three/webgpu';
import * as TSL from 'three/tsl';
import { runA2Fixture } from '/fixtures/a2-three-matrix-fixture.js';
window.__runA2 = async (opts) => {
  const renderer = new THREE.WebGPURenderer({ antialias: false });
  renderer.toneMapping = THREE.NeutralToneMapping;
  renderer.setPixelRatio(1);
  renderer.setSize(128, 128);
  document.body.appendChild(renderer.domElement);
  await renderer.init();
  if (!renderer.backend?.isWebGPUBackend) {
    throw new Error('Refusing WebGL2 fallback: Chrome did not provide a real WebGPU backend');
  }
  try {
    const adapter = renderer.backend?.adapter?.info?.device || renderer.backend?.adapter?.info?.architecture || 'webgpu';
    const result = await runA2Fixture(THREE, TSL, renderer, {
      ...opts,
      advanceFrame: () => new Promise((resolve) => requestAnimationFrame(resolve)),
    });
    result.backend = { name: 'WebGPURenderer', isWebGPUBackend: true, adapter };
    return result;
  } finally {
    renderer.dispose();
  }
};
window.__ready = true;
</script>`;

  const server = createServer((req, res) => {
    const url = (req.url || '/').split('?')[0];
    try {
      const file = url === '/'
        ? null
        : url.startsWith('/three/')
          ? join(threeDir, url.slice(7))
          : url.startsWith('/fixtures/')
            ? join(here, 'fixtures', url.slice(10))
            : null;
      if (!file) {
        res.writeHead(200, { 'content-type': 'text/html' }).end(pageHtml);
        return;
      }
      res.writeHead(200, { 'content-type': MIME[extname(file)] ?? 'application/octet-stream' }).end(readFileSync(file));
    } catch {
      res.writeHead(404).end();
    }
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));

  let browser;
  try {
    browser = await launchRealGPU({ headless: true });
    const page = await browser.newPage({ viewport: { width: 256, height: 256 }, deviceScaleFactor: 1 });
    const pageErrors = [];
    page.on('pageerror', (e) => pageErrors.push(e.message));
    await page.goto(`http://127.0.0.1:${server.address().port}/`);
    await page.waitForFunction('window.__ready === true', null, { timeout: 60000 });
    const result = await page.evaluate((opts) => window.__runA2(opts), { injectFault });
    if (pageErrors.length) result.pageErrors = pageErrors;
    return result;
  } finally {
    if (browser) await browser.close().catch(() => {});
    await new Promise((resolve) => server.close(resolve));
  }
}

async function runNativeD3D12() {
  const THREE = await import('three/webgpu');
  const TSL = await import('three/tsl');
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
  const { runA2Fixture } = await import('./fixtures/a2-three-matrix-fixture.js');

  const renderer = new NativeRenderer({ width: 128, height: 128 });
  await renderer.init();
  try {
    const result = await runA2Fixture(THREE, TSL, renderer, { injectFault });
    result.backend = {
      name: 'NativeRenderer',
      adapter: renderer.backend?.adapter || 'unknown',
      raytracingSupported: Boolean(renderer.backend?.raytracingSupported),
    };
    return result;
  } finally {
    await renderer.dispose();
  }
}

function compareResults(ref, nat) {
  const report = {
    lockedThree,
    injectFault,
    refThreeRevision: ref.threeRevision,
    natThreeRevision: nat.threeRevision,
    refBackend: ref.backend,
    natBackend: nat.backend,
    pixelTolerance: PIXEL_TOLERANCE,
    rows: {},
    failures: [],
  };

  for (const id of ROW_ORDER) {
    const r = ref.rows[id];
    const n = nat.rows[id];
    const rowOut = {
      id,
      refOk: Boolean(r?.ok),
      natOk: Boolean(n?.ok),
      checks: [],
      pixelDeltas: {},
      refLimitations: r?.limitations || [],
      natLimitations: n?.limitations || [],
    };

    const refMap = new Map((r?.checks || []).map((c) => [c.name, c]));
    const natMap = new Map((n?.checks || []).map((c) => [c.name, c]));
    for (const [name, rc] of refMap) {
      const nc = natMap.get(name);
      const ok = Boolean(rc.ok && nc?.ok);
      rowOut.checks.push({
        name,
        refOk: rc.ok,
        natOk: Boolean(nc?.ok),
        refDetail: rc.detail,
        natDetail: nc?.detail ?? 'missing',
      });
      if (!ok) {
        report.failures.push(`[${id}/${name}] ref=${rc.ok} (${rc.detail}) | nat=${Boolean(nc?.ok)} (${nc?.detail ?? 'missing'})`);
      }
    }

    const refPixels = r?.pixels || {};
    const natPixels = n?.pixels || {};
    for (const key of Object.keys(refPixels)) {
      if (!natPixels[key]) continue;
      if (key === 'glslProbe') {
        rowOut.pixelDeltas[key] = { ref: refPixels[key], nat: natPixels[key], delta: maxChannelDelta(refPixels[key], natPixels[key]), enforced: false };
        continue;
      }
      const delta = maxChannelDelta(refPixels[key], natPixels[key]);
      const ok = delta <= PIXEL_TOLERANCE;
      rowOut.pixelDeltas[key] = { ref: refPixels[key], nat: natPixels[key], delta, ok };
      if (!ok) {
        report.failures.push(`[${id}/pixel:${key}] delta=${delta} > ${PIXEL_TOLERANCE} ref=${JSON.stringify(refPixels[key])} nat=${JSON.stringify(natPixels[key])}`);
      }
    }

    report.rows[id] = rowOut;
  }

  return report;
}

let exitCode = 0;
try {
  console.log(`[A2] locked three@${lockedThree}${injectFault ? ` (injectFault=${injectFault})` : ''}`);
  console.log('[A2] 1/2 running reference backend: real WebGPU Chromium...');
  const ref = await runWebGPUReference();
  console.log(`[A2] 1/2 WebGPU done: revision=${ref.threeRevision} adapter=${ref.backend.adapter}`);

  console.log('[A2] 2/2 running native backend: NativeRenderer D3D12...');
  const nat = await runNativeD3D12();
  console.log(`[A2] 2/2 Native done: revision=${nat.threeRevision} adapter=${nat.backend.adapter}`);

  const report = compareResults(ref, nat);

  const outDir = join(pkgRoot, 'out');
  mkdirSync(outDir, { recursive: true });
  const outName = injectFault ? 'a2-three-matrix-fault.json' : 'a2-three-matrix-result.json';
  writeFileSync(join(outDir, outName), JSON.stringify({ report, ref, nat }, null, 2));

  console.log('\n[A2] Summary:');
  for (const id of ROW_ORDER) {
    const row = report.rows[id];
    const passCount = row.checks.filter((c) => c.refOk && c.natOk).length;
    const maxPx = Object.values(row.pixelDeltas)
      .filter((p) => p.enforced !== false)
      .reduce((m, p) => Math.max(m, p.delta), 0);
    const lims = row.natLimitations.length ? ` | restricted=${row.natLimitations.length}` : '';
    console.log(`  ${passCount === row.checks.length ? 'ok  ' : 'FAIL'} ${id}: ${passCount}/${row.checks.length} checks, maxPixelDelta=${maxPx}${lims}`);
    for (const c of row.checks) {
      if (!c.refOk || !c.natOk) {
        console.log(`       FAIL ${c.name}: ref=${c.refOk} (${c.refDetail}) | nat=${c.natOk} (${c.natDetail})`);
      }
    }
    for (const [k, p] of Object.entries(row.pixelDeltas)) {
      if (p.enforced !== false && !p.ok) {
        console.log(`       FAIL pixel:${k}: delta=${p.delta} ref=${JSON.stringify(p.ref)} nat=${JSON.stringify(p.nat)}`);
      }
    }
  }

  if (report.failures.length) {
    console.error(`\n[A2] FAILED (${report.failures.length} issue(s)):`);
    for (const f of report.failures) console.error(`  - ${f}`);
    exitCode = 1;
  } else {
    console.log(`\n[A2] PASS: all 6 matrix rows verified (max cross-driver pixel tolerance ${PIXEL_TOLERANCE}).`);
    console.log(`[A2] report written: out/${outName}`);
  }
} catch (e) {
  console.error('[A2] FATAL:', e?.stack || e);
  exitCode = 1;
}
process.exit(exitCode);
