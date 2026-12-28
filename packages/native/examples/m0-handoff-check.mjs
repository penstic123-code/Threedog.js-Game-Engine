// End-to-end diagnostic run. No blind task, old game, external service or mutable fixture.
import assert from 'node:assert/strict';
import { join, resolve } from 'node:path';
import { mkdirSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tempProject } from './fixtures/tempProject.mjs';
import { spawnSync } from 'node:child_process';
import { handoff, handoffBrief } from '../bin/handoff.mjs';
import { compareObservation } from '../bin/compareObservation.mjs';
const cli = resolve(import.meta.dirname, '../bin/threedog-native.mjs');
const dir = tempProject('native-handoff-');
const file = name => join(dir, name);
const write = (name, text) => { writeFileSync(file(name), text); return file(name); };
const json = (name, data) => write(name, JSON.stringify(data));
const read = name => JSON.parse(readFileSync(file(name),'utf8'));
function run(...args) {
  const result = spawnSync(process.execPath, [cli, ...args], { cwd: dir, encoding:'utf8', timeout:90000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr + result.stdout);
  return result.stdout;
}
const main = write('main.mjs', [
  "import { runGame, THREE as T } from 'threedog-native/core';",
  "import { install } from './shop.mjs';",
  "import { score } from './score.mjs';",
  "await runGame({state:true,gameplay:true,quality:{rt:false,preset:'low',ddgi:false,upscaler:'off'},renderProfile:{exposure:'fixed'}}, engine => {",
  "  engine.camera.position.set(0,0,4); engine.camera.lookAt(0,0,0);",
  "  const box = new T.Mesh(new T.BoxGeometry(),new T.MeshStandardMaterial({color:0xcc5533,metalness:.2,roughness:.6}));",
  "  engine.add(box,{id:'sample'});",
  "  install(engine); score(engine);",
  "  const { input } = engine; input.bind({buy:['KeyB'], jump:['KeyJ']});",
  "  engine.onFixed(()=>{ if(input.pressed('buy')) engine.ops.run('shop.buy'); if(input.pressed('jump')) engine.events.emit('move:jump'); });",
  "});"
].join('\n'));
const shop = n => write('shop.mjs', [
  "import { debit as pay } from './wallet.mjs';",
  "// @intent op:shop.buy Pay once per accepted input.",
  "// @preserve op:shop.buy Jump count and camera must stay fixed.",
  "// @verify op:shop.buy KeyB:1,KeyJ:2 over four frames.",
  "export function install(e){",
  "  let total = 0;",
  "  e.ops.define('shop.buy',{run(){pay(e," + n + ");e.events.emit('shop:paid');}});",
  "  e.events.on('shop:paid',()=>{total++;});",
  "  e.saves.define('orders',{save:()=>({total:total}),load:d=>{total=d.total;}});",
  "  e.describe.add('orders',()=>({total}));",
  "}"
].join('\n'));
shop(2);
write('wallet.mjs',"export function debit(e,n) {e.vars.change('gold',-n);}");
write('score.mjs', [
  "export function score(e){",
  "  let total = 0;",
  "  e.events.on('move:jump',()=>{ total++; e.vars.change('jumps'); });",
  "  e.describe.add('score',()=>({total}));",
  "}",
  "export function dynamic(e,key){ e.vars.get(key); return import(key); }"
].join('\n'));
write('names.mjs', "export const ID='brake'");
const aliasFile = write('alias.mjs', "import {ID as key} from './names.mjs';const body={};export function step(e){if(e.input.down(key)) body.position.set(0,1,2)}");
const aliasMap = handoff(aliasFile, 'input:brake', null, true);
assert.ok(JSON.stringify(aliasMap.impact).includes('possible mutation'));
const map = JSON.parse(run('--handoff', 'main.mjs'));
const cube = resolve(import.meta.dirname,'cube-game/main.js');
const first = handoff(cube,'input:jump'), full = handoff(cube,'input:jump',null,true);
assert(first.check.includes('system:integrate') && first.check.includes('component:Position'));
assert(first.omitted.impact > 0 && first.impact.length + first.omitted.impact === full.impact.length);
assert(handoff(cube,'file:systems/movement.js').keys.includes('component:Velocity'));
console.log('cube source only',JSON.stringify({summary:Buffer.byteLength(JSON.stringify(handoff(cube))),focus:Buffer.byteLength(JSON.stringify(first)),full:Buffer.byteLength(JSON.stringify(full)),omitted:first.omitted}));
assert.equal(map.files.length,4);
assert.equal(map.gaps.length,2);
const path = handoff(main,'op:shop.buy');
assert.equal(path.notes.length,3);
assert(path.inputs.some(e => e.from === 'input:buy'));
for (const k of ['var:gold','event:shop:paid','state:orders','save:orders']) assert(path.check.includes(k), JSON.stringify(path));
assert(!path.check.includes('state:score'));
assert(handoff(main,'input:jump').check.includes('state:score'));
assert.throws(()=>handoff(main,'op:missing'),/Unknown focus/);
const isolated = write('untrusted.mjs',"import './cycle.mjs'; throw Error('must never run');");
const vanilla = write('plain.mjs', "let amount = 0; export function step(){amount++;} function view(){return amount;} const mesh=new T.Mesh(); mesh.name='plain'; scene.add(mesh);");
const materials = write('materials.mjs', [
  "const paint = new T.MeshStandardMaterial(), spare = new T.MeshStandardMaterial(); const trim=makePaint(); attach(trim);",
  "const roof = new T.Mesh(g,paint), table = new T.Mesh(g,spare);",
  "roof.name='top'; table.name='desk';",
  "function repaint(c){paint.color.set(c)}",
  "function changeOther(c){const paint={}; paint.color=c;}",
  "const lazy={run:()=>spare};"
].join('\n'));
const paints = handoff(materials).symbols.filter(k=>k.endsWith('/paint'));
assert.equal(paints.length,2);
assert(handoff(materials).symbols.some(k=>k.endsWith('/trim')));
const roofInputs = handoff(materials,'name:top',null,true).inputs;
assert(roofInputs.some(e=>e.from.endsWith('/repaint') && e.via==='possible mutation'));
assert(!roofInputs.some(e=>/\/(changeOther|table|spare)$/.test(e.from)));
const paint = paints.find(k=>roofInputs.some(e=>e.from===k));
assert(paint && handoff(materials,paint).impact.some(e=>e.to==='name:top'));
const plain = handoff(vanilla);
const local = plain.symbols.find(k=>k.endsWith('/amount'));
assert(local && handoff(vanilla,local).impact.some(e => e.to.endsWith('/view')));
assert(handoff(vanilla,'name:plain').inputs.some(e=>e.from.endsWith('/mesh')));
write('cycle.mjs',"import './untrusted.mjs'; import './absent.mjs';");
assert.equal(handoff(isolated).gaps[0].reason,'unresolved import');
assert.throws(()=>handoff(write('bad.mjs','let = ;')), /bad.mjs/);
console.log('source', JSON.stringify({dir, files:map.files, gaps:map.gaps.length, check:path.check, summaryBytes:Buffer.byteLength(JSON.stringify(map)), focusBytes:Buffer.byteLength(JSON.stringify(path))}));
const capture = name => {
  assert(!existsSync(file(name)));
  const saves = file(name+'-saves');
  mkdirSync(saves);
  writeFileSync(join(saves, 'keep.txt'), 'caller-owned');
  run(main,'--frames','4','--width','96','--height','64','--save-dir',saves,
      '--press','KeyB:1,KeyJ:2','--observe',file(name),'--pixel','48,32','--surface');
  assert.equal(readFileSync(join(saves, 'keep.txt'), 'utf8'), 'caller-owned');
  return read(name);
};
const before = capture('before.json');
assert.ok(before.sourceFiles.some(f => f.file === 'wallet.mjs'));
const nested = 'studies/folio/main.mjs';
mkdirSync(file('studies/folio'), { recursive: true });
mkdirSync(file('.threedog'), { recursive: true });
write('.threedog/run.mjs', '');
write('.threedog/obs.json', '{}');
write(nested, 'export const study = true;');
const verify = JSON.parse(run('--handoff', nested, '--brief')).verify;
assert.ok(verify.startsWith('node .threedog/run.mjs native "studies/folio/main.mjs" --observe .threedog/obs-2.json '), verify);
const dynamic = write('dynamic.mjs', `import { runGame } from 'threedog-native/core';
await runGame({ state: true, quality: { preset: 'low', rt: false, ddgi: false } }, async e => {
  for (const file of ['stage']) (await import('./' + file + '.mjs')).install(e);
  e.describe.add('probe', () => ({ n: e.probeValue }));
});`);
write('stage.mjs', 'export function install(e) { e.probeValue = 1; }');
run(dynamic, '--observe', 'dynamic.json', '--frames', '4', '--watch', 'probe');
const record = read('dynamic.json');
assert.equal(handoffBrief(dynamic, null, file('dynamic.json')).evidence.observed.probe.n, 1);
write('stage.mjs', 'export function install(e) { e.probeValue = 2; }');
assert.throws(() => handoff(dynamic, null, file('dynamic.json')), /Stale/);
assert.throws(() => handoffBrief(dynamic, null, file('dynamic.json')), /Stale/);
delete record.sourceFiles;
assert.match(handoffBrief(dynamic, null, json('legacy.json', record)).evidence.sourceScope, /Static revision only/);
assert.equal(before.conditions.noDdgi, false);
assert.equal(before.conditions.selectedQuality.ddgiRequested, false);
assert.equal(before.conditions.selectedQuality.ddgiSource, 'quality.ddgi');
const malformed = json('bad-watch.json', { ...before, conditions: { ...before.conditions, watch: [] } });
assert.throws(() => handoff(main, null, malformed), /incomplete observation/);
assert.throws(() => handoffBrief(main, 'op:shop.buy', malformed), /incomplete observation/);
assert.throws(() => handoffBrief(main, 'op:absent'), /Unknown focus/);
assert.throws(() => handoff(main, null, json('stale-pixel.json', { ...before, pixel: { ...before.pixel, drawTick: -1 } })), /Inconsistent pixel/);
const partial = json('partial.json', { ...before, conditions: { ...before.conditions, watch: ['score'] }, state: { score: before.state.score } });
const limited = handoffBrief(main, 'op:shop.buy', partial);
assert.deepEqual(limited.evidence.unobserved.sort(), ['state:orders', 'var:gold']);
assert.deepEqual(limited.evidence.observed, {});
assert.equal(limited.invariants.length, 3);
assert(limited.writers.some(x => x.target === 'var:gold' && x.at.startsWith('wallet.mjs:')));
assert(!limited.writers.some(x => x.target === 'var:jumps'));
assert.match(handoffBrief(vanilla).verifyScope, /engine only/i);
assert.match(handoffBrief(vanilla).validation, /English.*prerequisites.*No automated full playthrough.*human checks/);
assert.match(handoffBrief(vanilla).verify, /--watch time,camera/);
const joinedPixel = handoffBrief(main, 'thing:sample', file('before.json')).evidence.pixel;
assert.deepEqual(joinedPixel.attribution, before.pixel.attribution);
assert.deepEqual(joinedPixel.sourceKeys, ['thing:sample']);
assert.equal(joinedPixel.missing.world_normal, before.pixel.missing.world_normal);
assert.equal(joinedPixel.current.owner, before.pixel.current.owner);
const large = json('large.json', { ...before, state: { ...before.state, orders: { text: 'z'.repeat(5000) } },
  recent: { ...before.recent, ops: Array(22).fill(before.recent.ops[0]) } });
const short = handoffBrief(main, null, large);
assert.equal(short.omitted.ops, 14);
assert(short.omitted.observed > 0 && short.evidence.observed.availableKeys.includes('orders'));
assert.equal(handoff(main, null, large, true).evidence.observed.orders.text.length, 5000);
assert.equal(before.conditions.randomSeed,'--random-seed=1');
assert.equal(before.revision,map.revision);
const joined = JSON.parse(run('--handoff',main,'op:shop.buy','--record',file('before.json')));
assert.deepEqual(joined.evidence.vars,{gold:-2});
assert.deepEqual(joined.evidence.observed,{orders:{total:1}});
assert(!joined.evidence.trace.some(r=>r.key==='event:move:jump'));
assert.equal(before.meta.simTick,4);
assert.deepEqual(before.state, { vars:{gold:-2,jumps:1}, orders:{total:1}, score:{total:1} });
const buy = before.recent.ops.find(o => o.key === 'op:shop.buy');
assert(buy.ok);
for (const k of ['var:gold','event:shop:paid'])
  assert.equal(before.recent.trace.find(t=>t.key===k)?.parent, 'op:shop.buy#'+buy.seq);
assert(before.recent.trace.find(t=>t.key==='var:jumps').parent.startsWith('ev:'));
const p = before.pixel;
console.log('gpu', JSON.stringify({rgba:p.rgba,scene:p.scene,candidates:p.candidates}));
assert.equal(p.candidates[0].thing.key,'thing:sample');
assert.equal(p.attribution.verified, true);
assert.equal(p.attribution.thingId, 'sample');
assert(handoff(main,'thing:sample').inputs.some(e=>e.via==='creates'));
assert(p.scene.depth.value[0]>0);
assert(p.scene.view_normal.value[2]>.95);
assert(Math.abs(p.scene.metallic.value[0]-.2)<.01);
assert(Math.abs(p.scene.roughness.value[0]-.6)<.01);
assert(p.scene.diffuse.value[0]>p.scene.diffuse.value[1]);
assert(p.missing.world_normal && p.missing.albedo);
assert.equal(p.scene.metallic.texture,'metalRough');
json('contract.json',{'/state/vars/gold':[-2,-3],'/state/score/total':[1,1]});
shop(3);
assert.throws(()=>handoff(main,'op:shop.buy',file('before.json')), /Stale/);
const after = capture('after.json');
assert.notEqual(after.revision,before.revision);
const cmp = (a,b,c) => compareObservation(file(a),file(b),file(c));
const report = JSON.parse(run('--compare','before.json','after.json','contract.json'));
assert(report.ok && report.checked.length===2, JSON.stringify(report));
assert(!cmp('before.json','after.json','before.json').ok);
json('miss.json',{'/state/unknown':[null,null]});
assert.equal(cmp('before.json','after.json','miss.json').failureCount,2);
after.recent.ops[0].count++;
json('duplicate.json',after);
assert(!cmp('before.json','duplicate.json','contract.json').ok);
after.recent.ops[0].count--;
after.state.score.total++;
json('wrong.json',after);
assert(!cmp('before.json','wrong.json','contract.json').ok);
after.conditions.press = null;
json('other.json',after);
assert.throws(()=>cmp('before.json','other.json','contract.json'), /Incompatible/);
console.log('PASS project source -> observed parent -> predicted change + unchanged gameplay and surface, revisions',report.revisions);
