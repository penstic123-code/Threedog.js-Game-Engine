#!/usr/bin/env node
// Auto GI (engine.gfx.gi.set({ auto: true })) follows the render path that runs, not the one asked for (engine/render/gi.js autoLive reads render/lit.js raysOwnIndirect):
//   node examples/gi-auto-path-check.mjs --path rays     ray tracing asked (the default): on a card with the ray path no probe pool is ever built (per-pixel rays own the bounce)
//                                                        and gi.autoReady resolves (loading never waits on gi:auto); the path switched to raster lays and bakes the auto bricks,
//                                                        switched back they go. A card without the ray path says skip
//   node examples/gi-auto-path-check.mjs --path raster   ray tracing off: the probe pool and its light are built after the host's prepare (Quality) and before the startup compile,
//                                                        then the bricks under the roof are laid and baked; switched to rays they go, back on raster they are laid and baked again
// The scene: a ground and a roofed hut, so the auto-lay has covered probes to lay bricks on.
import '../src/register.js';
import { optionReader } from '../src/cliOpt.js';

const opt = optionReader(process.argv.slice(2)), PATH = opt('--path') ?? 'rays';
if (!['raster', 'rays'].includes(PATH)) throw new Error(`gi-auto-path-check: --path ${PATH}`);
const THREE = await import('three/webgpu');
const { createEngine } = await import('../src/engine.js');
const { raysOwnIndirect } = await import('../../engine/render/lit.js');
let failed = 0;
const check = (ok, msg) => { if (!ok) { failed++; console.error(`FAIL ${msg}`); } else console.log(`ok   ${msg}`); };

const engine = createEngine({ tools: true, title: `gi-auto ${PATH}`, name: 'gi-auto-path-check', width: 320, height: 180, headless: true, lights: true, quality: { preset: 'low', log: false, rt: PATH === 'rays', upscaler: opt('--upscaler') ?? 'auto' } });
const scene = engine.scene, mat = new THREE.MeshStandardMaterial({ color: 0xb0a890, roughness: 1 });
const box = (w, h, d, x, y, z) => { const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat); m.position.set(x, y, z); m.castShadow = m.receiveShadow = true; scene.add(m); };
box(40, 0.2, 40, 0, -0.1, 0);                                       // ground
box(6, 0.2, 6, 0, 3, 0);                                            // roof
box(0.2, 3, 6, -3, 1.5, 0); box(0.2, 3, 6, 3, 1.5, 0); box(6, 3, 0.2, 0, 1.5, -3);   // three walls, open to the camera
engine.camera.position.set(0, 1.6, 9); engine.camera.lookAt(0, 1.2, 0); engine.camera.updateMatrixWorld(true);
engine.gfx.gi.set({ auto: true });
// whether the pool exists when the host's prepare is entered and when the startup compile is entered (core/engine/startup.js: prepare, gi._beforeCompile, compileAll)
const poolAt = {};
const prepare = engine.host.prepare.bind(engine.host), compileAll = engine.gfx.compileAll.bind(engine.gfx);
engine.host.prepare = (...a) => { poolAt.prepare ??= !!engine.gfx.gi.pool; return prepare(...a); };
engine.gfx.compileAll = (...a) => { poolAt.compile ??= !!engine.gfx.gi.pool; return compileAll(...a); };

const t0 = performance.now();
await engine.start();
const startMs = Math.round(performance.now() - t0);
const gi = engine.gfx.gi, frames = async n => { for (let i = 0; i < n; i++) await engine.dev.step(1 / 60); };
const settled = async () => { for (let i = 0; i < 400 && (engine.quality?.pending || !engine.quality?.prepared); i++) await engine.dev.step(1 / 60); };
const auto = () => gi.poolInfo()?.auto ?? null;
// frames until the auto bricks in view have their first pass (a cold pool bakes in batches)
const baked = async () => { for (let i = 0; i < 600 && !(auto()?.baked > 0 && auto()?.pending === 0); i++) await engine.dev.step(1 / 60); return auto(); };
const onPath = async wantRays => { engine.mod.get('render.rayTracing').take({ owner: 'gi-auto-check', layer: 'settings', set: wantRays }); await settled(); await frames(4); return engine.quality.caps.path; };

try {
  const path = engine.quality.caps.path;
  if (PATH === 'rays' && path !== 'rays') console.log(`skip: this card has no ray path (${engine.quality.caps.why})`);
  else if (PATH === 'rays') {
    check(raysOwnIndirect(engine.renderer), 'the ray path runs per-pixel GI (renderer.engineGI.perPixel) from the first frame');
    check(gi.pool === null && gi.lights().length === 0, `start() built no probe pool and no pool light (start ${startMs} ms)`);
    check(await Promise.race([gi.autoReady.then(() => true), new Promise(r => setTimeout(() => r(false), 2000))]), 'gi.autoReady resolved (nothing to bake on the ray path)');
    await frames(30);
    check(gi.pool === null, '30 frames later still no probe pool');
    check(await onPath(false) === 'raster', 'switched to the raster path');
    const a = await baked();
    check(!!a?.on && a.bricks > 0 && a.baked > 0, `on the raster path the auto bricks are laid and baked (${JSON.stringify(a && { on: a.on, bricks: a.bricks, baked: a.baked, pending: a.pending })})`);
    check(await onPath(true) === 'rays', 'switched back to the ray path');
    await frames(8);
    const b = auto();
    check(!!b && !b.on && b.bricks === 0 && !!b.off, `back on the ray path the auto bricks are gone (${JSON.stringify(b && { on: b.on, bricks: b.bricks, off: b.off })})`);
  } else {
    check(path === 'raster' && !raysOwnIndirect(engine.renderer), `on the raster path (${path})`);
    check(gi.pool !== null && gi.lights().length === 1 && !!auto()?.on, `start() built the probe pool and its light (start ${startMs} ms)`);
    check(poolAt.prepare === false && poolAt.compile === true, `the pool came after the host's prepare and before the startup compile (${JSON.stringify(poolAt)})`);
    const a = await baked();
    check(a?.candidates > 0 && a.bricks > 0 && a.baked > 0, `the auto bricks under the roof are laid and baked (${JSON.stringify(a && { candidates: a.candidates, bricks: a.bricks, baked: a.baked, pending: a.pending })})`);
    if (await onPath(true) !== 'rays') console.log(`skip raster -> rays -> raster: this card has no ray path (${engine.quality.caps.why})`);
    else {
      await frames(8);
      const b = auto();
      check(!!b && !b.on && b.bricks === 0, `on the ray path the auto bricks are gone (${JSON.stringify(b && { on: b.on, bricks: b.bricks, off: b.off })})`);
      check(await onPath(false) === 'raster', 'switched back to the raster path');
      const c = await baked();
      check(!!c?.on && c.bricks > 0 && c.baked > 0, `back on raster the auto bricks are laid and baked again (${JSON.stringify(c && { on: c.on, bricks: c.bricks, baked: c.baked, pending: c.pending })})`);
    }
  }
} finally { await engine.dispose(); }
process.exit(failed ? 1 : 0);
