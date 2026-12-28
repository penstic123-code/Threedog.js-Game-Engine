#!/usr/bin/env node
// 整图对比：绘制记录的捷径（src/scene/records.js）与 three 原路径画出的图必须逐像素相同。
// 固定场景（scene/cppscene.js，带 coverage：贴图背景与移动裁剪面的 ClippingGroup）在两个子进程里各画一遍：一个开捷径（records.enabled = true），一个关（每个物体走 three 的 _renderObjectDirect），
// 每 --every 帧读回整幅图写进文件，父进程逐字节比较。两个进程依次跑，同一时刻只有一个占 GPU。
// 为什么用两个进程而不是同一个 renderer 交替画两份场景：同进程的两条 Quality 管线共用 renderer 上的状态（renderer.lighting、engineGI、
// 光追的 TLAS 与 uniform 只能有一份），velocity 的上一帧矩阵在 three 模块私有的 WeakMap 里，互相污染后两份都走 three 原路径也对不上；
// 分进程后每一份都是从零开始的同一次运行，唯一的差别就是捷径开关。前提是同一个程序跑两次逐位相同：--same 两边都关捷径，验证这一点。
// 档：rt = 裸 renderer 开光追（与 cppscene-bench 默认相同）；low / high = 该档 Quality 管线、固定曝光。要求捷径那边在每个对比帧里确有物体走捷径。
// 诊断：node examples/cppscene-verify.mjs --child --tier rt --records --probe [--frames 30]：只跑一份，本该走捷径的物体改走 three 原路径，
// 把 three 写出的 uniform 组 / DRAW 字与捷径会写的逐字节比较，打印前 20 处不同（src/scene/records.js 的 probe）。
// 用法：node examples/cppscene-verify.mjs [--quality rt,low,high] [--frames 120] [--every 20] [--same]
import { spawnSync } from 'node:child_process';
import { exposureToEv100 } from '../../engine/render/units.js';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';

const argv = process.argv.slice(2);
const flag = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const frames = +flag('--frames', 120), every = +flag('--every', 20);

if (argv.includes('--child')) {
  // 子进程：画一份，把检查帧的 RGBA 依次写进 --out，打印一行 VERIFY 摘要。
  // Math.random 换成定种子的：three 的 DenoiseNode（AO / SSGI 的降噪）用 SimplexNoise() 按 Math.random 生成噪声贴图，不定种子两次运行的图就不同
  let seed = 0x9e3779b9;
  Math.random = () => { seed = (seed + 0x6D2B79F5) >>> 0; let t = seed; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  await import('../src/register.js');
  const tier = flag('--tier', 'rt'), records = argv.includes('--records');
  const { build, SIZE } = await import('../scene/cppscene.js');
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
  const { updateRaytracingScene } = await import('../src/raytracing.js');
  const { scene, camera, step } = build({ coverage: true });
  const renderer = await new NativeRenderer({ ...SIZE }).init();
  renderer.shadowMap.enabled = true;
  const recs = renderer.records;
  recs.enabled = records;
  recs.probe = argv.includes('--probe');
  let quality = null;
  if (tier === 'rt') {
    if (!renderer.info.raytracing.supported) { console.log('VERIFY ' + JSON.stringify({ skip: `raytracing unsupported on ${renderer.backend.adapter}` })); await renderer.dispose(); process.exit(0); }
    renderer.raytracing = { shadows: true, reflections: true, sunAngularSize: 0 };
  } else {
    const { Quality, presetSettings } = await import('../src/quality.js');
    quality = new Quality(renderer, { settings: () => presetSettings(tier === 'auto' || !tier ? 'high' : tier), log: false, exposure: { ev100: exposureToEv100(1) } });
    await quality.prepare(scene, camera);
  }
  const out = [];
  let fastMin = Infinity, jsMax = 0, reasons = [];
  for (let f = 0; f < frames; f++) {
    renderer.beginFrame();
    step(f);
    updateRaytracingScene(renderer, scene);
    if (quality) quality.render(scene, camera); else renderer.render(scene, camera);
    const s = recs.summary();
    // 只看对比的那几帧：捷径必须在被比较的帧里真的走过（个别帧整批退回 three 原路径是正常的，例如 Quality 预热切换后第一帧裁剪上下文换了）
    if ((f + 1) % every === 0) { fastMin = Math.min(fastMin, s.fast); jsMax = Math.max(jsMax, s.js); reasons = s.reasons; }
    if ((f + 1) % every === 0) out.push(Buffer.from(renderer.readPixels().buffer.slice(0)));
  }
  if (recs.probe) { for (const l of recs.probeLog) console.log(JSON.stringify(l)); console.log(`probe: ${recs.probeLog.length} mismatches logged`); }
  if (flag('--out')) writeFileSync(flag('--out'), Buffer.concat(out));
  // 辐射缓存表（光追档）：满桶丢掉的格子数（radianceCache.js insertFailures）。丢哪个格子看 GPU 线程顺序，丢过一个整图就不再逐位相同，所以必须是 0；
  // 相机移动、各分辨率下的装填另见 examples/radiance-cache-check.mjs。
  let cache = null;
  const rc = renderer.engineGI?.perPixel?.cache;
  if (rc?.keysAttribute()) {
    const d = rc.describe();
    cache = { capacity: d.capacity, mb: +(d.bytes / 1e6).toFixed(1), paths: d.paths, failures: await rc.insertFailures(renderer) };
  }
  console.log('VERIFY ' + JSON.stringify({ adapter: renderer.backend.adapter, width: SIZE.width, fastMin, jsMax, reasons, cache }));
  await renderer.dispose();
  process.exit(0);
}

const tiers = flag('--quality', 'rt,low,high').split(',');
const same = argv.includes('--same');
const dir = mkdtempSync(join(tmpdir(), '3dog-cppscene-'));
console.log('cppscene-verify readbacks (kept on failure)', dir);

const run = (tier, records, file) => {
  const args = [fileURLToPath(import.meta.url), '--child', '--tier', tier, '--frames', String(frames), '--every', String(every), '--out', file];
  if (records) args.push('--records');
  const r = spawnSync(process.execPath, args, { encoding: 'utf8', maxBuffer: 1 << 26 });
  if (r.status !== 0) { process.stdout.write(r.stdout); process.stderr.write(r.stderr); throw new Error(`cppscene-verify: child (${tier}, records ${records}) exited with ${r.status}`); }
  // 原生侧（DLSS 的日志等）也往 stdout 写，摘要行带前缀找
  const line = r.stdout.split('\n').find(l => l.startsWith('VERIFY '));
  if (!line) { process.stdout.write(r.stdout); throw new Error('cppscene-verify: child printed no summary'); }
  return JSON.parse(line.slice(7));
};

let failed = false;
for (const [index, tier] of tiers.entries()) {
  const fa = join(dir, `${index}-a.rgba`), fb = join(dir, `${index}-b.rgba`);
  const A = run(tier, !same, fa);
  if (A.skip) { console.log(`skip cppscene-verify ${tier}: ${A.skip}`); continue; }
  run(tier, false, fb);
  const a = readFileSync(fa), b = readFileSync(fb);
  if (a.length !== b.length || a.length === 0) { failed = true; console.log(`FAIL cppscene-verify ${tier}: readback sizes differ (${a.length} vs ${b.length})`); break; }
  const frameBytes = a.length / Math.floor(frames / every);
  let diff = 0, compared = 0;
  for (let fi = 0; fi * frameBytes < a.length && diff === 0; fi++) {
    compared++;
    let maxd = 0, first = -1;
    for (let i = fi * frameBytes, e = i + frameBytes; i < e; i++) {
      const d = Math.abs(a[i] - b[i]);
      if (d !== 0) { if (first < 0) first = (i - fi * frameBytes) >> 2; diff++; if (d > maxd) maxd = d; }
    }
    if (diff !== 0) console.log(`FAIL cppscene-verify ${tier} frame ${(fi + 1) * every - 1}: ${diff} channel values differ (max ${maxd}), first at pixel ${first % A.width},${Math.floor(first / A.width)}`);
  }
  if (diff !== 0) failed = true;
  if (A.cache) {
    const c = A.cache;
    console.log(`cppscene-verify ${tier} radiance cache: ${c.capacity} slots (${c.mb} MB) for ${c.paths} paths, ${c.failures} cells dropped at a full bucket`);
    if (c.failures !== 0) { failed = true; console.log(`FAIL cppscene-verify ${tier}: the radiance cache dropped ${c.failures} cells at full buckets (must be 0)`); }
  }
  if (!same && !(A.fastMin > 0)) { failed = true; console.log(`FAIL cppscene-verify ${tier}: no object took the record path in a compared frame (fast min ${A.fastMin})`); }
  console.log(`cppscene-verify ${tier} on ${A.adapter}: ${compared} whole-picture compares${same ? ' (both sides three path)' : ''}, ${diff ? 'MISMATCH' : 'identical'}` +
    (same ? '' : `; per compared frame record path >= ${A.fastMin}, three path <= ${A.jsMax}${A.reasons.length ? `; three path reasons: ${A.reasons.map(r => `${r.reason} ${r.count}`).join(', ')}` : ''}`));
  if (failed) break;
}
if (!failed) rmSync(dir, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
