// Optional six-process cost comparison. Run separately from the fast handoff suite.
import { writeFileSync, readFileSync, mkdtempSync, mkdirSync, statSync } from 'node:fs';
import { resolve,join } from 'node:path';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import assert from 'node:assert/strict';
import { handoff } from '../bin/handoff.mjs';
const cli=resolve(import.meta.dirname,'../bin/threedog-native.mjs');
const tmp=mkdtempSync(join(tmpdir(),'native-choices-'));
const cases={
  local:"let count=0; e.onFixed(()=>{if(e.input.pressed('tap')) count++;});",
  variable:"e.onFixed(()=>{if(e.input.pressed('tap')) e.vars.change('count');});",
  action:"e.ops.define('item.take',{run(){e.vars.change('count');}}); e.onFixed(()=>{if(e.input.pressed('tap')) e.ops.run('item.take');});"
};
console.log('Evidence directory',tmp);
const stats=[];
for(const [name,src] of Object.entries(cases)){
  const dir=join(tmp,name);mkdirSync(dir);
  const extra=name==='local'?"e.describe.add('items',()=>({count}));":"";
  const check=name==='local'?'count':"e.vars.get('count')";
  const file=join(dir,'main.mjs');
  // Include the public activation cost. Vars belongs to gameplay, not to the minimal loop.
  const enable = name === 'local' ? '' : 'gameplay:true,';
  const script=projection=>["import {runGame,THREE as T} from 'threedog-native/core';",
    "await runGame({"+enable+"quality:{preset:'low',rt:false,upscaler:'off',ddgi:false,log:false}},e=>{",
    "e.camera.position.set(0,0,4);e.camera.lookAt(0,0,0);const m=new T.Mesh(new T.BoxGeometry(),new T.MeshBasicMaterial()); m.name='box';e.scene.add(m);",
    "e.input.bind({tap:['KeyT']});",src,projection,
    "e.onFixed(()=>{if(e.time.tick===4) console.log('COUNT',"+check+");});",
    "});"].join('\n');
  writeFileSync(file,script(''));
  const bare=handoff(file);
  if(name==='local') assert(bare.symbols.some(k=>k.endsWith('/count')));
  const start=(...options)=>execFileSync(process.execPath,[cli,file,'--headless','--width','96','--height','64','--frames','4','--press','KeyT:0,KeyT:2',...options],{cwd:dir,encoding:'utf8',timeout:90000,env:{...process.env,THREEDOG_NATIVE_GUIDE:'0'}});
  const noDiagnostic=start('--save-dir',join(dir,'saves'));
  assert.match(noDiagnostic,/COUNT 2/);
  writeFileSync(file,script(extra));
  const output=join(dir,'observed.json');
  const withDiagnostic=start('--observe',output);
  assert.match(withDiagnostic,/COUNT 2/);
  const data=JSON.parse(readFileSync(output,'utf8'));
  const p=handoff(file,'input:tap',output);
  assert.equal(data.state.items?.count ?? data.state.vars.count,2);
  assert.equal(data.recent.ops.length,name==='action'?2:0);
  assert.equal(data.recent.trace.filter(t=>t.key==='var:count').length,name==='local'?0:2);
  assert.equal(data.conditions.randomSeed,'--random-seed=1');
  const stat={name,projectBytes:Buffer.byteLength(enable+src),enable,extraBytes:Buffer.byteLength(extra),sourceKeys:bare.keys,impacts:p.check,observedState:data.state,ops:data.recent.ops.length,writes:data.recent.trace.filter(t=>t.key==='var:count').length,snapshotBytes:statSync(output).size};
  stats.push(stat);console.log(stat);
}
writeFileSync(join(tmp,'adoption.json'),JSON.stringify({tmp,stats},null,2));
