#!/usr/bin/env node
// Run sequentially on each target PC: node examples/daylight-audit.mjs
// GPU times are delayed timestamps. Tracked resource MB excludes driver allocations.
// CPU time is summed across process threads. Loaded-to-first-frame time is excluded.
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';

const cwd = resolve(import.meta.dirname, '..'), dir = resolve(cwd, 'out/daylight');
mkdirSync(dir, {recursive:true});
const opts = ['--bench','--size','1280x720','--quality','low'];
const rows = [];
function run(name, args) {
  const p = spawnSync(process.execPath, args, { cwd, stdio: 'inherit' });
  if (p.error) throw p.error;
  assert.equal(p.status,0,name);
  const r = JSON.parse(readFileSync(resolve(dir, name+'.png.bench.json'),'utf8'));
  assert.match(r.sky ?? '', /Hillaire/);
  assert.equal(r.path.path,'raster');
  assert.equal(r.upscale,null);
  assert.ok(r.gpuMedianMs > 0 && r.frameMedianMs > 0 && r.peakTrackedMB > 0 && r.processCpuMsPerFrame > 0);
  rows.push({ name, cpu:r.processCpuMsPerFrame, gpu:r.gpuMedianMs, median:r.frameMedianMs, p95:r.frameP95Ms, trackedMB:r.peakTrackedMB, aliasChanges:r.aliasViolationsAtEnd-r.aliasViolationsAtStart });
}
for (const style of ['realistic','paint','toon']) {
  run(style,['bin/shot.mjs','bedroom',resolve(dir,style+'.png'),...opts,'--no-rt-quality','--upscale','off','--style',style,'--physical-sky','--frames','240','--exposure','0.057']);
}
run('town',['bin/shot.mjs','../engine/examples/procedural-town',resolve(dir,'town.png'),...opts,'--no-rt-quality','--no-upscale','--no-loading-ui','--frames','500']);
run('villa_mid_day-kitchen_island',['examples/lucent-view/main.js','--model','villa-day','--headless','--cams','kitchen_island','--out',dir,...opts,'--no-rt','--no-upscale','--frames','120']);
console.table(rows);
assert.ok(rows.every(r=>r.aliasChanges===0),'GPU memory alias layout changed unsafely in measured frames');
