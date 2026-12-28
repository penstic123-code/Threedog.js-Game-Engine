#!/usr/bin/env node
import { raySkipReason } from './ray-path.mjs';
// 辐射缓存表（src/radianceCache.js）的装填，在相机移动的场景里量：活格子数（非空键）、表的槽数和字节、满桶丢掉的格子数。
// 判据：满桶丢格子数必须是 0（丢哪个格子看 GPU 线程顺序，丢了同一程序跑两次的画面就不逐位相同，cppscene-verify --same 会红）；
// 中途模拟拖窗口（连续 5 帧各缩几个像素）表不重建（rebuilds 0：表跟档位走，不跟窗口）。
// 量法：每组一个子进程，Quality 管线（固定曝光、auto 关），每 --every 帧读一次键缓冲数活格子，报最大值；结束时读丢格子计数。
// 相机：cppscene 的相机本来就绕场景转（半径 50 m），这里换成快 10 倍、半径在 20 到 80 m 之间来回、高度上下变，格子的层级（随相机距离）和
// 位置一直在换，旧键还要活 STALE_MAX 帧；landscape 是 500 m 的开阔地，相机贴地往前飞、左右转头。
// 用法：node examples/radiance-cache-check.mjs [--scenes cppscene,landscape] [--tiers low,high] [--sizes 960x540,1920x1080,3840x2160] [--frames 240] [--every 20]
import { spawnSync } from 'node:child_process';
import { exposureToEv100 } from '../../engine/render/units.js';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
const flag = (name, dflt) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : dflt; };
const frames = +flag('--frames', 240), every = +flag('--every', 20);

if (!Number.isSafeInteger(frames) || !Number.isSafeInteger(every) || every < 1 || every > frames) throw new Error('expected integers 1 <= every <= frames');

if (argv.includes('--child')) {
  await import('../src/register.js');
  const [width, height] = flag('--size').split('x').map(Number), tier = flag('--tier'), sceneName = flag('--scene');
  if (![width, height].every(n => Number.isSafeInteger(n) && n > 0)) throw new Error('invalid --size');
  const { build } = await import(`../scene/${sceneName}.js`);
  const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
  const { Quality, presetSettings } = await import('../src/quality.js');
  const { scene, camera, step } = build({});
  camera.aspect = width / height; camera.updateProjectionMatrix();
  const renderer = await new NativeRenderer({ width, height, streamline: true }).init();
  let quality;
  try {
    const skip = raySkipReason(renderer);
    console.log('RCC ' + JSON.stringify(skip ? { skip } : await measure()));
  } finally { quality?.dispose(); await renderer.dispose(); }
  process.exit(0);

  async function measure() {
    renderer.shadowMap.enabled = true;
    quality = new Quality(renderer, { rt: true, settings: () => presetSettings(tier === 'auto' || !tier ? 'high' : tier), log: false, exposure: { ev100: exposureToEv100(1) } });
    if (quality.caps.path !== 'rays') throw new Error('ray path did not activate');
    await quality.prepare(scene, camera);
    const c = renderer.engineGI?.perPixel?.cache;
    if (!c) throw new Error('missing radiance cache');
    const move = (f) => {
      const t = f / 60;
      if (sceneName === 'landscape') {
        camera.position.set(8 * Math.sin(t * 0.7), 2.2 + Math.sin(t) * 1.5, 6 - t * 12);
        camera.lookAt(camera.position.x + 60 * Math.sin(t * 1.3), 1.5, camera.position.z - 60 * Math.cos(t * 1.3));
      } else {
        const r = 50 + 30 * Math.sin(t * 0.9);
        camera.position.set(Math.sin(t * 3) * r, 14 + 10 * Math.sin(t * 1.7), Math.cos(t * 3) * r + 20);
        camera.lookAt(0, 4, 0);
      }
      camera.updateMatrixWorld();
    };
    let live = 0;
    const drag = Math.floor(frames / 2);
    for (let f = 0; f < frames; f++) {
      renderer.beginFrame();
      step?.(f);
      move(f);
      // a window drag: the size changes by a few pixels several times; the table follows the tier, not the window, so it must not be rebuilt
      if (f >= drag && f < drag + 5) renderer.setSize(Math.max(1, width - 7 * (f - drag + 1)), Math.max(1, height - 3 * (f - drag + 1)), false);
      quality.render(scene, camera);
      if ((f + 1) % every === 0) {
        const keys = new Uint32Array(await renderer.getArrayBufferAsync(c.keysAttribute(), null, 0, c.describe().capacity * 4));   // the table keeps no CPU copy: name the bytes
        if (!keys.length || keys.length !== c.describe().capacity) throw new Error('invalid cache readback');
        let n = 0;
        for (let i = 0; i < keys.length; i++) if (keys[i]) n++;
        live = Math.max(live, n);
      }
    }
    return { tier, size: [width, height], live, failures: await c.insertFailures(renderer), ...c.describe() };
  }
}

let failed = false, measured = 0;
for (const sceneName of flag('--scenes', 'cppscene,landscape').split(',')) for (const tier of flag('--tiers', 'low,high').split(',')) for (const size of flag('--sizes', '960x540,1920x1080,3840x2160').split(',')) {
  const r = spawnSync(process.execPath, [fileURLToPath(import.meta.url), '--child', '--scene', sceneName, '--tier', tier, '--size', size, '--frames', String(frames), '--every', String(every)], { encoding: 'utf8', maxBuffer: 1 << 26 });
  const line = r.status === 0 && r.stdout.split('\n').find(l => l.startsWith('RCC '));   // 原生侧（DLSS 日志等）也写 stdout，认前缀
  if (!line) { process.stdout.write(r.stdout); process.stderr.write(r.stderr); throw new Error(`radiance-cache-check: child ${sceneName} ${tier} ${size} exited with ${r.status}`); }
  const c = JSON.parse(line.slice(4));
  if (c.skip) { console.log(`skip radiance-cache-check ${sceneName} ${tier} ${size}: ${c.skip}`); continue; }
  measured++;
  const ok = c.live > 0 && c.failures === 0 && c.rebuilds === 0;
  if (!ok) failed = true;
  console.log(`  ${ok ? 'PASS' : 'FAIL'} ${sceneName} ${tier} ${size}: ${c.paths} paths, live cells max ${c.live}, table ${c.capacity} slots (${(c.bytes / 1e6).toFixed(1)} MB, ${(c.live / c.capacity * 100).toFixed(1)} % full), dropped at a full bucket ${c.failures}, rebuilds ${c.rebuilds}`);
}
if (!measured) { console.log('SKIP radiance-cache-check: no supported combinations'); process.exitCode = 77; }
else process.exitCode = failed ? 1 : 0;
