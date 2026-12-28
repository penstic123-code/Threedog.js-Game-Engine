// Same camera and raster budget for all routes. Historical failures remain in their own log.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { writeFileSync, mkdirSync } from 'node:fs';
import { createEngine, runFrames, THREE as T } from 'threedog-native/core';
import { writePng } from '../src/png.js';

const groups={surface:'surfaces',air:'air',tree:'tree',water:'waterSun'}, failures=[];
const selected=process.argv.slice(3);
for(const name of selected) assert.ok(Object.hasOwn(groups,name),'Unknown group '+name);
const out = resolve(process.argv[2] ?? 'out/m0-rebuild-24/basics');
mkdirSync(out, {recursive:true});
const width=480, height=270, results={}, captures={};
function report(name, metrics) {
  results[name]=metrics;
  console.log(name, JSON.stringify(metrics));
}
async function shot(name,{scene,camera,options={},frames=5,before,after}) {
  const start=performance.now();
  const e=createEngine({lights:false,autoExposure:false,ao:false,...options,argv:[],scene,camera,headless:true,width,height,
    saveDir:join(out,'slots'),quality:{preset:'high',rt:false,ddgi:false,upscaler:'off',log:false,...options.quality}});
  try {
    await before?.(e);
    await e.start();
    await after?.(e);
    await runFrames(e,frames);
    const pixels=Uint8Array.from(e.renderer.readPixels());
    assert.equal(pixels.length,width*height*4);
    captures[name]={frames,wallToReadMs:performance.now()-start,memory:e.renderer.frame.describe().memory};
    writePng(join(out,name+'.png'),pixels,width,height);
    console.log('captured',name,Math.round(captures[name].wallToReadMs));
    return pixels;
  } finally { await e.dispose(); }
}
for(const [file,fn] of Object.entries(groups)) {
  if(selected.length && !selected.includes(file))continue;
  try {
    const lib=await import('./rebuild-basics-'+file+'.mjs');
    await lib[fn]({T,shot,report});
  }catch(err){ failures.push(err);console.error(file,err); }
}
writeFileSync(join(out,'measure-'+(selected.join('-')||'all')+'.json'),JSON.stringify({results,captures},null,2));
if(failures.length) throw new AggregateError(failures,'Basic image contracts failed');
assert.ok(Object.keys(captures).length,'No captures');
console.log('PASS',Object.keys(captures).length,'captures');
