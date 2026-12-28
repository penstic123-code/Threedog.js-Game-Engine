// Check the actual generated instructions and commands from outside the checkout.
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync, writeFileSync, existsSync, copyFileSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { tempProject } from './fixtures/tempProject.mjs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';
const native = fileURLToPath(new URL('../',import.meta.url));
const dir=tempProject('ThreeDog author '), output=resolve(native,'out/R13/entry');
mkdirSync(output,{recursive:true});
const read=f=>readFileSync(join(dir,f),'utf8');
const json=f=>JSON.parse(read(f));
function run(entry, ...args){
  const r=spawnSync(process.execPath,[entry,...args],{cwd:dir,windowsHide:true,timeout:60000,encoding:'utf8'});
  assert.equal(r.status,0,[entry,...args,r.stdout,r.stderr].join(' ').slice(-2200));
  return r.stdout;
}
const npm=process.env.npm_execpath??join(dirname(process.execPath),'node_modules/npm/bin/npm-cli.js');
const command=(name,...args)=>run(npm,'run','--silent',name,'--',...args);
run(join(native,'bin/threedog-native.mjs'),'--init',dir);
assert(!existsSync(join(dir,'node_modules')));
assert(!existsSync(join(dir,'CLAUDE.md')));
const agents=read('AGENTS.md');
assert.match(agents,/Three\.js/); assert.match(agents,/services/); assert.match(agents,/handoff/);
const services=JSON.parse(command('schema','services'));
// Exercise the actual ignore rules without committing or inheriting the author's checkout config.
const clone = tempProject('ThreeDog tracked ');
const git = (...args) => execFileSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true });
git('init', '-q');
const files = git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
assert(files.includes('.threedog/run.mjs'));
mkdirSync(join(clone,'.threedog'));
for (const file of files) {
  assert(!read(file).includes(native.replaceAll('\\','/').replace(/\/$/,'')), file);
  copyFileSync(join(dir,file),join(clone,file));
}
const cloned = execFileSync(process.execPath,['.threedog/run.mjs','native','--schema','services'],
  {cwd:clone,env:{...process.env,THREEDOG_NATIVE_DIR:native},encoding:'utf8',windowsHide:true});
assert.deepEqual(JSON.parse(cloned),services);
for(const k of ['data','rays','jobs','threads','batching','assets','stream']) assert.ok(services[k],k);
assert.deepEqual(JSON.parse(command('schema','gen')).requires,[]);
for(const k of ['geometry.reuse','geometry.shape','geometry.generators','material.surface','renderProfile.world','handoff.bench','handoff.pixel'])
  assert.ok(JSON.parse(command('schema',k)));
const tsc=join(native,'../../node_modules/typescript/bin/tsc');
const check=()=>run(tsc,'--noEmit','-p','jsconfig.json');
check();
const args=['--headless','--no-rt','--no-upscale','--width','640','--height','360'];
command('shot','starter.png',...args,'--frames','35');
const entry=read('main.mjs');
writeFileSync(join(dir,'main.mjs'),`import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { Mesh, MeshStandardMaterial } from 'three';
import { gen } from 'threedog';
`+entry.replace("runGame({ saveKey:", "runGame({ threads:0, rays:true, data:true, saveKey:")
.replace('engine => {','async engine => {')
.replace('  camera.position.set',`  engine.use(gen({seed:7}));
  engine.gen.add({name:'posts',cell:32,run:ctx=>({x:ctx.cell.x0})});
  const {x}=await engine.gen.get('posts',[1,0]);
  if(x!==32)throw Error('gen.get');
  const frame=new RoundedBoxGeometry(.15,.65,.15,2,.05);
  const paint=new MeshStandardMaterial({color:0xb84532});
  const row=new THREE.Group();
  for(let i=0;i<10;i++){
    const m=new Mesh(frame,paint);m.position.set(i*.39-1.8,-.66,-1.2);row.add(m);
  }
  row.userData.batch=true;scene.add(row);
  engine.rays.addStatic(row,{fixed:true});
  engine.data.define.component('Item',{v:'f32'});
  engine.data.spawn({Item:{v:42}});
  void engine.jobs.add(()=>x);
  camera.position.set`));
check();
const handoff=command('handoff');
assert.ok(JSON.parse(handoff));
writeFileSync(join(output,'handoff.json'),handoff);
command('shot','added.png',...args,'--press','KeyF:5-6','--frames','80','--bench');
const stats=json('added.png.bench.json');
assert.ok(stats.startup.phases.setup >= 0 && stats.startup.phases.compile >= 0);
assert.ok(stats.startup.initParts.host.device >= 0);
assert.ok(stats.sun.reason);
assert.equal(stats.intervals,40);
assert.ok(stats.lastFrame);
assert.equal(stats.batching.instances,10);
command('start',...args,'--frames','8','--observe','pixel.json','--pixel','320,180','--surface');
const sample=json('pixel.json').pixel;
assert.ok(sample.candidates.length);
assert.equal(sample.candidates[0].thing,null);
writeFileSync(join(dir,'main.mjs'),entry);
command('shot','restored.png',...args,'--frames','35');
assert.deepEqual(readFileSync(join(dir,'starter.png')),readFileSync(join(dir,'restored.png')));
for (const f of ['starter.png','added.png','restored.png','added.png.bench.json','pixel.json','AGENTS.md','jsconfig.json']) copyFileSync(join(dir,f),join(output,f));
console.log('PASS',dir,'instructions',agents.length,'characters',JSON.stringify(stats.batching),JSON.stringify(stats.lastFrame));
