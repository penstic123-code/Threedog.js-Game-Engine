import { pathToFileURL } from 'node:url';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { spawnSync } from 'node:child_process';
import { compareRegionPixels, computeRegionStats, detectSequenceAnomaly } from '../src/control/regionStats.js';

const temp = t => {
  const dir = mkdtempSync(join(tmpdir(), 'native-review-'));
  t.after(() => rmSync(dir, { recursive:true, force:true }));
  return dir;
};
test('region metrics require complete frames',()=>{
  const a = new Uint8Array(16);
  assert.ok(compareRegionPixels(a,a,2,2).ok);
  assert.throws(()=>compareRegionPixels(a,a.subarray(1),2,2),RangeError);
  assert.throws(()=>computeRegionStats(a,0,2),RangeError);
  assert.throws(()=>detectSequenceAnomaly([],2,2),RangeError);
  assert.ok(detectSequenceAnomaly([a,a],2,2).ok);
  for (const key of ['channelTol','bgTol','lumaTol','maxChangedRatio'])
    assert.throws(()=>detectSequenceAnomaly([a,a],2,2,null,{[key]:NaN}),RangeError);
});
test('lightmap CLI discovers mjs before validating flags without starting native',t=>{
  const dir=temp(t);
  writeFileSync(join(dir,'main.mjs'),'');
  const res=spawnSync(process.execPath,[join(import.meta.dirname,'../bin/bakeLightmap.mjs'),dir,'--keys','bad'],{encoding:'utf8'});
  assert.equal(res.status,2);
  assert.match(res.stderr,/--keys is auto/);
});
test('sky check distinguishes explicit skip from missing output and cleans up',t=>{
  const dir=temp(t), stub=join(dir,'stub.mjs');
  writeFileSync(stub, "import cp from 'node:child_process';import {syncBuiltinESMExports} from 'node:module';cp.spawnSync=()=>({status:0,stdout:process.env.REVIEW_STDOUT});syncBuiltinESMExports();");
  for(const [stdout,status] of [['',1],['skip: unavailable',0]]){
    const res=spawnSync(process.execPath,['--import',pathToFileURL(stub).href,join(import.meta.dirname,'sky-check.mjs')],{encoding:'utf8',env:{...process.env,TEMP:dir,TMP:dir,TMPDIR:dir,REVIEW_STDOUT:stdout}});
    assert.equal(res.status,status,res.stderr);
    if(status) assert.match(res.stderr,/missing.*rt.png/i);
    assert.equal(readdirSync(dir).filter(n=>n.startsWith('sky-check-')).length,0);
  }
});
