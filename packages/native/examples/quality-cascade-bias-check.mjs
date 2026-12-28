#!/usr/bin/env node
// native 级联的 bias（high 档、无光追：级联是引擎的 CascadeNode，和浏览器同一份）：
// three 只在建级联时把太阳的 0-1 bias 克隆一次再乘 (i+1)，而引擎每帧按太阳单张图的框写太阳的 bias，级联因此拿到别的框的几厘米。
// 现在每帧逐级联从米换算（cascades.tsl.js CascadeNode.shadowParams -> writeCascadeBias）：给了米，第 i 级是「米 × 本级宽 / 最近级宽」；没给，是本级一个 texel。
// 判据：游戏给 { depth: 0.3, normal: 0.2 } 时每级的 depth / normal 米数等于 0.3k / 0.2k（k 随级数增大）；太阳下落、margin 推远 far 后仍然对。
import { spawnSync } from 'node:child_process';

if (!process.argv.includes('--child')) {
  const r = spawnSync(process.execPath, [import.meta.filename, '--child', ...process.argv.slice(2)], { encoding: 'utf8', maxBuffer: 64 << 20 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  console.log(out.split('\n').filter(l => /^(ok|FAIL)/.test(l)).join('\n'));
  if (r.status !== 0 || /FAIL/.test(out)) { console.error(out.split('\n').filter(l => !/^File '/.test(l)).slice(-30).join('\n')); process.exit(1); }
  console.log('ok  quality-cascade-bias');
  process.exit(0);
}

await import('../src/register.js');
const THREE = await import('three');
const { createEngine } = await import('../src/engine.js');

const engine = createEngine({ tools: true, title: 'quality-cascade-bias', name: 'quality-cascade-bias', width: 256, height: 144, headless: true, lights: false, warp: process.argv.includes('--warp'), quality: { preset: 'high', rt: false, log: false } });
await engine.start();
engine.camera.position.set(0, 4, 12); engine.camera.lookAt(0, 1, 0);
const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(30, 60, 0); sun.castShadow = true;
const ground = new THREE.Mesh(new THREE.PlaneGeometry(60, 60).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x888888 }));
ground.receiveShadow = true;
const tower = new THREE.Mesh(new THREE.BoxGeometry(2, 100, 2), new THREE.MeshStandardMaterial({ color: 0xaa5533 }));
tower.position.y = 50; tower.castShadow = true;
engine.scene.add(sun, sun.target, ground, tower);
for (let i = 0; i < 3; i++) await engine.dev.step(1 / 60);
engine.gfx.shadows.add({ kind: 'cascades', light: sun, count: 4, maxFar: 120, bias: { depth: 0.3, normal: 0.2 } });

let failed = 0;
const check = (ok, msg) => { if (!ok) failed++; console.log(`${ok ? 'ok  ' : 'FAIL'}  ${msg}`); };
const read = () => {
  const n = sun.shadow.shadowNode, ls = n?.lights ?? [];
  const w0 = ls[0] ? ls[0].shadow.camera.right - ls[0].shadow.camera.left : 0;
  return ls.map(l => {
    const c = l.shadow.camera, k = Math.min(8, Math.max(1, (c.right - c.left) / w0));
    return { k, depth: -l.shadow.bias * (c.far - c.near), normal: l.shadow.normalBias, far: c.far };
  });
};
const judge = (tag, cs) => {
  check(cs.length === 4, `${tag}: four cascades mounted (${cs.length})`);
  check(cs.every(c => Math.abs(c.depth - 0.3 * c.k) < 1e-3 && Math.abs(c.normal - 0.2 * c.k) < 1e-3), `${tag}: each cascade's bias is the given meters times its width over the nearest one's ${JSON.stringify(cs.map(c => [c.k.toFixed(2), c.depth.toFixed(3), c.normal.toFixed(3)]))}`);
  check(cs.length > 1 && cs.at(-1).k > cs[0].k, `${tag}: the farthest cascade's bias is wider than the nearest's`);
};
for (let i = 0; i < 6; i++) await engine.dev.step(1 / 60);
const high = read();
judge('sun at 63°', high);
// the sun sinks to about 11°: the margin (casters' height over the elevation) grows, every cascade's far plane moves out
sun.position.set(60, 12, 0);
for (let i = 0; i < 6; i++) await engine.dev.step(1 / 60);
const low = read();
check(low.length && high.length && low[0].far > high[0].far, `the low sun moved the cascades' far plane out (${high[0]?.far?.toFixed(1)} -> ${low[0]?.far?.toFixed(1)})`);
judge('sun at 11°', low);
await engine.dispose();
process.exit(failed ? 1 : 0);
