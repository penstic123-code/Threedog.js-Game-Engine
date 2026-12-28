#!/usr/bin/env node
// 建一个 Quality（high 预设：ReSTIR、光追 GI、探针网格、DLSS/FSR 超分）、画几帧、dispose，再建一个，N 轮；中间做一次 high -> low -> high 的画质级切换（运行时改 settings 源）。
// 另有一遍「路径与放大器切换」：光追 DLSS-RR -> 光栅 DLSS -> 光栅 FSR3 -> 光栅无放大器 -> 回光追，每步先 dispose 旧的再建新的（engine.js switchQuality 的顺序），整圈 N 轮。
// 判据：每轮 dispose 之后 describe().frame.memory 的句柄数、各类显存（buffer / texture / render target MB）、DLSS 视口数、FSR3 上下文数都回到同一水平
// （头一轮建好 pipeline 会留下一次性的东西——着色器缓存、全局 uniform——所以和第 2 轮比，不和第 1 轮比）。不支持光追的适配器上跳过。
import '../src/register.js';
import { raySkipReason } from './ray-path.mjs';
import { exposureToEv100 } from '../../engine/render/units.js';
const THREE = await import('three');
const { default: NativeRenderer } = await import('../src/NativeRenderer.js');
const { Quality, presetSettings } = await import('../src/quality.js');
const { describeRaytracingScene } = await import('../src/raytracing.js');

const ri = process.argv.indexOf('--rounds'), N = ri > 0 ? +process.argv[ri + 1] : 5;
if (!Number.isSafeInteger(N) || N < 3) throw Error('--rounds must be an integer >= 3 (warmup, baseline, comparison)');
const W = 640, H = 360;
const renderer = await new NativeRenderer({ width: W, height: H, headless: true, streamline: true }).init();
const skip = raySkipReason(renderer);
if (skip) { console.log('skip: ' + skip); await renderer.dispose(); process.exit(77); }
const fsr3 = renderer.backend.probeUpscale({ fsr3: true }).fsr3;
if (typeof fsr3 !== 'boolean') throw Error('FSR3 not probed');

const scene = new THREE.Scene();
const ground = new THREE.Mesh(new THREE.PlaneGeometry(20, 20).rotateX(-Math.PI / 2), new THREE.MeshStandardMaterial({ color: 0x888888 }));
const box = new THREE.Mesh(new THREE.BoxGeometry(2, 2, 2), new THREE.MeshStandardMaterial({ color: 0xaa5533 }));
box.position.y = 1; box.castShadow = true; ground.receiveShadow = true;
const sun = new THREE.DirectionalLight(0xffffff, 3); sun.position.set(3, 10, 4); sun.castShadow = true;
const lamp = new THREE.PointLight(0xffaa66, 20, 12); lamp.position.set(-3, 2, 2);
scene.add(ground, box, sun, lamp);
const camera = new THREE.PerspectiveCamera(50, W / H, 0.1, 100);
camera.position.set(6, 4, 8); camera.lookAt(0, 1, 0); camera.updateMatrixWorld();

const frames = (q, n) => { for (let i = 0; i < n; i++) { renderer.beginFrame(); q.render(scene, camera); } };
// blas / tlas: the ray scene's acceleration structures (handles are counted in 'handles' too; these name them): they stay resident across a path switch for the way back, but must not grow round by round
const mem = () => { renderer.readPixels(); const m = renderer.frame.describe().memory, rs = describeRaytracingScene(renderer.backend); return { handles: m.handles, bufMB: m.bufferMB, texMB: m.textureMB, rtMB: m.renderTargetMB, dlssVp: m.dlssViewports, fsrCtx: m.fsr3Contexts, scratch: m.scratch2d, blas: rs?.blas ?? 0, tlas: rs?.tlasId ? 1 : 0 }; };
const fmt = m => `handles ${m.handles}  buf ${m.bufMB} MB  tex ${m.texMB} MB  rt ${m.rtMB} MB  dlssVp ${m.dlssVp}  fsrCtx ${m.fsrCtx}  scratch2d ${m.scratch}  blas ${m.blas}  tlas ${m.tlas}`;

// 一遍 = 一种配置反复建 / 拆 Quality。fsr: 光栅路径 + FSR3 超分（medium 预设；光追路径只能 DLSS-RR）
async function pass(label, { preset, fsr = false }) {
  if (fsr && !fsr3) { console.log(`${label}: skipped (no FSR3)`); return []; }
  const rows = [];
  for (let k = 0; k < N; k++) {
    const q = new Quality(renderer, { settings: () => presetSettings(preset), restir: preset === 'high' ? 'on' : 'auto', ...(fsr ? { rt: false, upscaler: 'fsr3' } : { rt: true }), log: false, exposure: { ev100: exposureToEv100(1) } });
    await q.prepare(scene, camera);
    frames(q, 6);
    if (fsr ? q.upscaleMode !== 'fsr3' : q.caps.path !== 'rays' || !q.restir) throw Error(label + ': requested pipeline not active');
    if (k === 0) console.log(`${label}: levels ${JSON.stringify(q.describe().levels)}, upscaler ${q.upscaler?.mode ?? 'none'}, restir ${!!q.restir}; alive: ${fmt(mem())}`);
    if (k === 1) {   // 最高 -> 最低 -> 回来，在同一个 Quality 里：运行时改 settings 源
      q.settingsSource = () => presetSettings('low');
      frames(q, 6);
      q.settingsSource = () => presetSettings(preset);
      frames(q, 6);
    }
    q.dispose();
    frames({ render: () => renderer.render(scene, camera) }, 4);   // 延迟释放的句柄在这几帧里落地
    rows.push(mem());
    console.log(`${label}: after dispose #${k + 1}: ${fmt(rows[k])}`);
  }
  return judge(label, rows);
}

// 判据：第 2 轮之后任何一项都不能比第 2 轮高；最后一轮不剩放大器状态
function judge(label, rows) {
  for (const row of rows) for (const [key, value] of Object.entries(row)) {
    if (!Number.isFinite(value) || value < 0) throw Error(label + ': invalid metric ' + key);
  }
  const bad = [], base = rows[1];
  for (let k = 2; k < rows.length; k++) for (const key of Object.keys(base)) if (rows[k][key] > base[key] + (key.endsWith('MB') ? 1 : 0)) bad.push(`${label} round ${k + 1}: ${key} ${rows[k][key]} > ${base[key]}`);
  const last = rows.at(-1);
  if (last.dlssVp !== 0 || last.fsrCtx !== 0) bad.push(`${label}: upscaler state left behind: dlssVp ${last.dlssVp}, fsrCtx ${last.fsrCtx}`);
  return bad;
}

// 路径与放大器切换：一圈里每种方法各建一次、先 dispose 旧的再建新的，圈与圈之间记显存与句柄
async function switchPass() {
  const label = 'switch', cycle = [{ rt: true }, { rt: false }, ...(fsr3 ? [{ rt: false, upscaler: 'fsr3' }] : []), { rt: false, upscaler: 'off' }];
  const rows = [];
  for (let k = 0; k < N; k++) {
    for (const m of cycle) {
      const q = new Quality(renderer, { settings: () => presetSettings('high'), ...m, log: false, exposure: { ev100: exposureToEv100(1) } });
      await q.prepare(scene, camera);
      frames(q, 4);
      if (q.caps.path !== (m.rt ? 'rays' : 'raster') || (m.upscaler && (q.upscaleMode ?? 'off') !== m.upscaler)) {
        throw Error('unexpected quality path for ' + JSON.stringify(m));
      }
      if (k === 0) console.log(`${label}: ${JSON.stringify(m)} -> path ${q.caps.path}, upscaler ${q.upscaleMode ?? 'none'}`);
      q.dispose();
      frames({ render: () => renderer.render(scene, camera) }, 3);
    }
    rows.push(mem());
    console.log(`${label}: after cycle #${k + 1}: ${fmt(rows[k])}`);
  }
  return judge(label, rows);
}

let bad;
try {
  bad = [...await pass('high', { preset: 'high' }), ...await pass('medium+fsr3', { preset: 'medium', fsr: true }), ...await switchPass()];
} finally { await renderer.dispose(); }
if (bad.length) { console.error(`FAIL: ${bad.join('; ')}`); process.exit(1); }
console.log('ok');
